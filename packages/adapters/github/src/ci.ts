import {
  BaseCiAdapter,
  type CiManifest,
  type CiStatusMaps,
  type CiTransport,
  type GapPolicy,
  type LogOptions,
  type Logger,
  type NativeLog,
  type NativeRun,
  type NativeRunDetail,
  type NativeRunStage,
  type NativeTriggerResult,
  type Pipeline,
  type PipelineQuery,
  type RunQuery,
  type TriggerInput,
} from '@zanaat/baron-core';
import { createGithubOctokit } from './octokit.js';
import { GITHUB_PROVIDER } from './provider.js';
import type { GithubTransportOptions } from './transport.js';

/** GitHub Actions capabilities. A run's jobs are surfaced as stages in run detail. */
export const githubCiManifest: CiManifest = {
  provider: GITHUB_PROVIDER,
  ci: {
    canTrigger: true,
    canCancel: true,
    hasStages: true,
    hasApprovalGates: true,
    providesLogs: true,
    hasArtifacts: true,
  },
};

/**
 * GitHub Actions' fixed string enums → normalized RunStatus. A completed run is decided by its
 * `conclusion`; an in-flight run by its `status`. 'completed' is intentionally absent from the status
 * map so a finished run is always classified by its conclusion (which is null until then).
 */
export const githubCiStatusMaps: CiStatusMaps = {
  status: {
    queued: 'queued',
    in_progress: 'running',
    requested: 'queued',
    waiting: 'waiting',
    pending: 'queued',
  },
  result: {
    success: 'succeeded',
    failure: 'failed',
    cancelled: 'canceled',
    skipped: 'skipped',
    timed_out: 'failed',
    action_required: 'waiting',
    neutral: 'succeeded',
    startup_failure: 'failed',
  },
};

const DEFAULT_RUN_LIMIT = 50;
const DEFAULT_TAIL_LINES = 200;
const RUN_PAGE = 100;
/** GitHub answers at most this many runs to one filtered search, so there is nothing to page after. */
const RUN_SEARCH_MAX = 1000;
/** How long after a pull request closed a run may start and still be its own (the `closed` event's). */
const CLOSED_EVENT_GRACE_MS = 5 * 60_000;
/** Events that run for a pull request: pull_request, pull_request_target, pull_request_review, … */
const isPullRequestEvent = (event: string | undefined) =>
  event?.startsWith('pull_request') ?? false;

/** The workflow-run fields this transport reads (a structural subset of octokit's response type). */
interface GhRun {
  id: number;
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
  head_branch?: string | null;
  head_sha?: string;
  run_number?: number;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  workflow_id?: number;
  event?: string;
  pull_requests?: readonly { number: number }[] | null;
  head_repository?: { id: number } | null;
}

function toNativeRun(r: GhRun): NativeRun {
  return {
    id: String(r.id),
    pipelineId: String(r.workflow_id ?? ''),
    pipelineName: r.name ?? undefined,
    status: r.status ?? 'queued',
    // conclusion is null until the run finishes; treat that as "no result yet" so status classifies it.
    result: r.conclusion ?? undefined,
    branch: r.head_branch ?? undefined,
    // Only while the pull request is open and not from a fork: GitHub empties the list afterwards.
    // A query by pull request fills the id in itself (see runsOfPullRequest).
    pullRequestId:
      isPullRequestEvent(r.event) && r.pull_requests?.length === 1
        ? String(r.pull_requests[0]?.number)
        : undefined,
    number: r.run_number !== undefined ? String(r.run_number) : undefined,
    sha: r.head_sha,
    url: r.html_url,
    createdAt: r.created_at,
    finishedAt: r.updated_at,
  };
}

/**
 * Live `ci` transport over the GitHub Actions REST API (octokit). Read-only in slice 1. Run logs are
 * a zip archive on GitHub, so `fetchLogs` tails the last job's plain-text log instead.
 */
export function createGithubCiTransport(options: GithubTransportOptions): CiTransport {
  const { owner, repo, replaceToken } = options;
  const octokit = createGithubOctokit(options, 'ci', replaceToken);

  /**
   * The newest runs GitHub returns for `filter` that also match `keep`, page by page: matching only
   * the first page would lose a run to newer ones that do not match.
   */
  async function searchRuns(
    filter: { branch?: string; head_sha?: string; created?: string },
    limit: number,
    keep?: (run: GhRun) => boolean,
  ): Promise<GhRun[]> {
    const perPage = keep === undefined ? Math.min(limit, RUN_PAGE) : RUN_PAGE;
    const found: GhRun[] = [];
    for (let page = 1; (page - 1) * perPage < RUN_SEARCH_MAX; page++) {
      const { data } = await octokit.rest.actions.listWorkflowRunsForRepo({
        owner,
        repo,
        ...filter,
        per_page: perPage,
        page,
      });
      const runs: readonly GhRun[] = data.workflow_runs;
      found.push(...(keep === undefined ? runs : runs.filter(keep)));
      if (found.length >= limit || runs.length < perPage) break;
    }
    return found.slice(0, limit);
  }

  /**
   * GitHub has no filter by pull request, and a run names its pull requests only while they are open:
   * found live, every run of a merged pull request has an empty list. So a run is matched by what it
   * keeps: a pull-request event, on the head branch of the same repository, in the pull request's
   * lifetime (a branch name can be used again).
   */
  async function runsOfPullRequest(
    id: string,
    query: RunQuery,
    limit: number,
  ): Promise<NativeRun[]> {
    const number = Number(id);
    if (!Number.isInteger(number) || number < 1) return [];
    const { data: pr } = await octokit.rest.pulls.get({ owner, repo, pull_number: number });
    const until =
      pr.closed_at != null
        ? new Date(Date.parse(pr.closed_at) + CLOSED_EVENT_GRACE_MS).toISOString()
        : '*';
    const runs = await searchRuns(
      {
        branch: pr.head.ref,
        created: `${pr.created_at}..${until}`,
        ...(query.sha !== undefined ? { head_sha: query.sha } : {}),
      },
      limit,
      (r) =>
        isPullRequestEvent(r.event) &&
        r.head_repository?.id === pr.head.repo?.id &&
        (!r.pull_requests?.length || r.pull_requests.some((p) => p.number === number)) &&
        (query.pipelineId === undefined || String(r.workflow_id) === query.pipelineId),
    );
    return runs.map((r) => ({ ...toNativeRun(r), pullRequestId: id }));
  }

  return {
    async listPipelines(query: PipelineQuery): Promise<readonly Pipeline[]> {
      const { data } = await octokit.rest.actions.listRepoWorkflows({
        owner,
        repo,
        per_page: query.limit ?? 100,
      });
      return data.workflows.map((w) => ({ id: String(w.id), name: w.name, url: w.html_url }));
    },

    async listRuns(query: RunQuery): Promise<readonly NativeRun[]> {
      const { pipelineId, pullRequestId } = query;
      const limit = query.limit ?? DEFAULT_RUN_LIMIT;
      if (pullRequestId !== undefined) return runsOfPullRequest(pullRequestId, query, limit);
      const runs = await searchRuns(
        {
          ...(query.branch !== undefined ? { branch: query.branch } : {}),
          ...(query.sha !== undefined ? { head_sha: query.sha } : {}),
        },
        limit,
        pipelineId !== undefined ? (r) => String(r.workflow_id) === pipelineId : undefined,
      );
      return runs.map(toNativeRun);
    },

    async getRun(id: string): Promise<NativeRunDetail> {
      const { data } = await octokit.rest.actions.getWorkflowRun({
        owner,
        repo,
        run_id: Number(id),
      });
      // A run's jobs are its stages; they carry the same status/conclusion enums as the run.
      const jobsResp = await octokit.rest.actions.listJobsForWorkflowRun({
        owner,
        repo,
        run_id: Number(id),
        per_page: 100,
      });
      const stages: NativeRunStage[] = jobsResp.data.jobs.map((j) => ({
        name: j.name,
        status: j.status,
        result: j.conclusion ?? undefined,
      }));
      return { ...toNativeRun(data), stages };
    },

    async fetchLogs(runId: string, options: LogOptions): Promise<NativeLog> {
      const jobs = await octokit.rest.actions.listJobsForWorkflowRun({
        owner,
        repo,
        run_id: Number(runId),
        per_page: 100,
      });
      const list = jobs.data.jobs;
      const last = list[list.length - 1];
      if (last === undefined) return { content: '', truncated: false };
      const logResp = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
        owner,
        repo,
        job_id: last.id,
      });
      const lines = String(logResp.data ?? '').split('\n');
      const tail = options.tailLines ?? DEFAULT_TAIL_LINES;
      const start = Math.max(0, lines.length - tail);
      return { content: lines.slice(start).join('\n'), truncated: start > 0 || list.length > 1 };
    },

    async triggerRun(input: TriggerInput): Promise<NativeTriggerResult> {
      // workflow_dispatch returns 204 with no run id, so the created run can't be reported back.
      const ref = input.ref ?? (await octokit.rest.repos.get({ owner, repo })).data.default_branch;
      await octokit.rest.actions.createWorkflowDispatch({
        owner,
        repo,
        workflow_id: Number(input.pipelineId),
        ref,
        ...(input.variables !== undefined ? { inputs: input.variables } : {}),
      });
      return { accepted: true };
    },

    async cancelRun(runId: string): Promise<NativeRun> {
      // cancelWorkflowRun returns 202 with no body; re-read the run to report its updated state.
      await octokit.rest.actions.cancelWorkflowRun({ owner, repo, run_id: Number(runId) });
      const { data } = await octokit.rest.actions.getWorkflowRun({
        owner,
        repo,
        run_id: Number(runId),
      });
      return toNativeRun(data);
    },
  };
}

export function defineGithubCiAdapter(
  transport: CiTransport,
  gapPolicy?: GapPolicy,
  logger?: Logger,
): BaseCiAdapter {
  return new BaseCiAdapter(githubCiManifest, githubCiStatusMaps, transport, gapPolicy, logger);
}
