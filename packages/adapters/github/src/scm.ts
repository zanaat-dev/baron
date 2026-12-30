import {
  AUTO_COMPLETE_REFUSED,
  type AutoCompleteResult,
  BaronError,
  BaseScmAdapter,
  type ChangedFile,
  type ChangedFiles,
  type CheckReport,
  type CheckReportState,
  type CheckRollup,
  type CheckSummary,
  CredentialPermissionError,
  type FileChange,
  type GapPolicy,
  type Logger,
  type MergeOptions,
  type MergeResult,
  type MergeStrategy,
  type Mergeability,
  type NativeBranch,
  type NativeBranchHead,
  type NativeCommit,
  type NativePullRequest,
  type NativePullRequestInput,
  type NativePullRequestList,
  type NativePullRequestQuery,
  type NativeThread,
  type PrIssueRelation,
  type PrState,
  type PrStateFilter,
  type PullRequestStatus,
  type PullRequestUpdate,
  type ReviewDecision,
  type ScmManifest,
  type ScmTransport,
} from '@zanaat/baron-core';
import { createLoginResolver } from './login.js';
import { createGithubOctokit } from './octokit.js';
import { GITHUB_PROVIDER } from './provider.js';
import type { GithubTransportOptions } from './transport.js';

const PAGE = 100;
const REFS_HEADS = 'refs/heads/';
/** GitHub lists at most this many files of a pull request, whatever the paging asks for. */
const MAX_PR_FILES = 3000;

/** GitHub's file status -> the normalized change. `copied` is a new file; `unchanged` has no name here. */
const FILE_CHANGE: Record<string, FileChange> = {
  added: 'added',
  copied: 'added',
  modified: 'modified',
  changed: 'modified',
  removed: 'deleted',
  renamed: 'renamed',
};

interface GraphqlCommit {
  readonly oid: string;
  readonly committedDate: string;
  readonly author: {
    readonly name: string | null;
    readonly email: string | null;
    /** Null when the email belongs to no user, and for every bot: a bot is not a GraphQL `User`. */
    readonly user: { readonly login: string } | null;
  } | null;
}

/**
 * The login in a bot's own noreply address (`123+name[bot]@users.noreply.github.com`), spelled as
 * REST spells it for the bot's pull requests, so the two can be matched.
 */
function botLogin(email: string | null | undefined): string | undefined {
  return /^(?:\d+\+)?([^+@]+\[bot\])@users\.noreply\.github\.com$/.exec(email ?? '')?.[1];
}

/** GitHub's `mergeable_state` values that decide the mergeability on their own. */
const MERGEABLE_STATE = {
  CLEAN: 'clean',
  UNSTABLE: 'unstable',
  HAS_HOOKS: 'has_hooks',
  DIRTY: 'dirty',
  BLOCKED: 'blocked',
  BEHIND: 'behind',
} as const;

/**
 * GitHub's view of a PR's merge -> the normalized mergeability. `unstable` (failing checks that do
 * not block) and `has_hooks` still merge; the checks rollup reports the failures. `behind` is branch
 * protection requiring an up-to-date branch, so it blocks like `blocked`. `draft` and `unknown` say
 * nothing about the merge itself, so GitHub's boolean answers, where null means still computing.
 */
function toMergeability(mergeable: boolean | null, mergeableState: string): Mergeability {
  switch (mergeableState) {
    case MERGEABLE_STATE.CLEAN:
    case MERGEABLE_STATE.UNSTABLE:
    case MERGEABLE_STATE.HAS_HOOKS:
      return 'mergeable';
    case MERGEABLE_STATE.DIRTY:
      return 'conflicts';
    case MERGEABLE_STATE.BLOCKED:
    case MERGEABLE_STATE.BEHIND:
      return 'blocked_by_policy';
  }
  if (mergeable === null) return 'computing';
  return mergeable ? 'mergeable' : 'conflicts';
}

const STATUS_STATE = {
  pending: 'pending',
  succeeded: 'success',
  failed: 'failure',
  error: 'error',
} as const satisfies Record<CheckReportState, string>;

/** GitHub refuses a longer description, and a result is worth more than its last words. */
const STATUS_DESCRIPTION_MAX = 140;

function cutDescription(text: string): string {
  const chars = [...text];
  return chars.length <= STATUS_DESCRIPTION_MAX
    ? text
    : `${chars.slice(0, STATUS_DESCRIPTION_MAX - 1).join('')}…`;
}

/** GitHub supports draft PRs and PR discussion (PR-level issue comments). */
export const githubScmManifest: ScmManifest = {
  provider: GITHUB_PROVIDER,
  scm: {
    draftPullRequests: true,
    pullRequestThreads: true,
    // A GitHub PR is an issue, so it carries assignees.
    pullRequestAssignees: true,
    // "Auto-merge": enabling it is GraphQL-only (REST has no endpoint) and the repo must allow it.
    autoComplete: true,
    // Re-requesting a check suite asks its app to run again; no new commit needed.
    requeueChecks: true,
    // A commit status, not a check run: only a GitHub App may write check runs.
    checkReports: true,
  },
};

/**
 * Check-suite conclusions that are over and did not pass. `action_required` is left out: it waits
 * for a person to approve, and asking again would only add a second prompt.
 */
const SUITE_STATUS_COMPLETED = 'completed';
const STALE_SUITE_CONCLUSIONS: readonly (string | null)[] = [
  'failure',
  'timed_out',
  'cancelled',
  'stale',
  'startup_failure',
];

/**
 * Live `scm` transport over the GitHub REST API (octokit). Branches are created via the git refs
 * API (read the base ref's sha, create a new ref). A PR "thread" is a PR-level discussion comment —
 * GitHub models PRs as issues, so it is an issue comment on the PR number (a positioned review
 * thread would need a diff location, which the abstract primitive does not carry).
 */
/**
 * Append GitHub's native linking keyword so the PR is genuinely LINKED to the work item — it appears
 * in the issue's Development panel. A comment carrying the PR URL (which the recipe also posts) is
 * not a link; this is.
 *
 * `Closes` also closes the item on merge, and rendering it unconditionally made every PR claim to
 * finish the item it mentioned — a spike or the first of several PRs included. `Refs` references
 * without closing.
 */
const GITHUB_LINK_KEYWORD: Record<PrIssueRelation, string> = { closes: 'Closes', relates: 'Refs' };

/**
 * GitHub's closing keywords, as it documents them. It scans the WHOLE pull-request body for these,
 * not just the line Baron appends — and it does not parse negation, so a sentence written to say an
 * item will NOT be closed closes it.
 */
const CLOSING_KEYWORD = 'close[sd]?|fix(e[sd])?|resolve[sd]?';

/**
 * Refuse a body that contradicts the relation the caller asked for.
 *
 * This is not defensive politeness. `relates` was added so a spike, a partial change or the first of
 * several PRs could reference an item without finishing it — and then a description reading "does
 * not close #62" closed #62 anyway, one second after the merge, because GitHub reads the keyword and
 * not the sentence. Baron composed that body and was told `relates`; it held both halves and checked
 * neither against the other, which is the same silence invariant #5 forbids.
 *
 * Scoped to the SAME key on purpose: a body that legitimately says "closes #12" while linking #62 is
 * describing other work, not contradicting itself.
 */
function refuseContradictoryBody(body: string, issueNumber: string): void {
  const contradiction = new RegExp(`\\b(${CLOSING_KEYWORD})\\s+#${issueNumber}\\b`, 'i').exec(body);
  if (contradiction === null) return;
  throw new BaronError(
    `This pull request asks to RELATE to #${issueNumber}, but its description says ` +
      `"${contradiction[0]}" — GitHub reads that keyword anywhere in the body and will close the ` +
      'item on merge, negation included. Reword that phrase (for example "does not finish #' +
      `${issueNumber}"), or pass linkedIssueRelation 'closes' if closing is what you meant.`,
    'PR_LINK_CONTRADICTION',
  );
}

function withIssueLink(
  body: string | undefined,
  issueKey: string | undefined,
  relation: PrIssueRelation = 'closes',
): string | undefined {
  if (issueKey === undefined || issueKey.length === 0) return body;
  const issueNumber = issueKey.replace(/^#/, '');
  if (relation === 'relates' && body !== undefined) refuseContradictoryBody(body, issueNumber);
  const link = `${GITHUB_LINK_KEYWORD[relation]} #${issueNumber}`;
  return body === undefined || body.length === 0 ? link : `${body}\n\n${link}`;
}

/** Baron's abstract strategies -> GitHub's merge_method. */
const MERGE_METHOD: Record<MergeStrategy, 'merge' | 'squash' | 'rebase'> = {
  merge: 'merge',
  squash: 'squash',
  rebase: 'rebase',
};

export function createGithubScmTransport(options: GithubTransportOptions): ScmTransport {
  const { owner, repo, baseBranch, replaceToken } = options;
  const octokit = createGithubOctokit(options, 'scm', replaceToken);
  // Same resolver as the issues transport, so a PR and its work item go to the same person.
  const resolveAssignee = createLoginResolver(octokit);

  /** The commit a merged pull request left on its base branch (squash, merge or rebase). */
  async function mergeCommitOf(prNumber: number): Promise<string | undefined> {
    const result = await octokit.graphql<{
      repository: { pullRequest: { mergeCommit: { oid: string } | null } | null };
    }>(
      'query($owner: String!, $repo: String!, $pr: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr) { mergeCommit { oid } } } }',
      { owner, repo, pr: prNumber },
    );
    return result.repository.pullRequest?.mergeCommit?.oid;
  }

  /**
   * A PR head's CI state, read through whichever door this credential can actually open.
   *
   * Check runs are the complete picture, but a fine-grained PAT can NEVER see them: "Checks" is not
   * among the repository permissions a fine-grained token can be granted at all — it exists only for
   * GitHub Apps. So the common case for a human's token is a 403 here, and failing the whole status
   * call on it would also throw away the review decision and mergeability the token CAN read.
   *
   * The fallbacks are the two permissions a fine-grained PAT can hold: `Actions` sees the workflow
   * runs GitHub Actions produces, and `Commit statuses` sees what third-party CI posts. They cover
   * different producers, so counting both is not double-counting.
   */
  async function checkSummary(sha: string): Promise<CheckSummary> {
    let succeeded = 0;
    let failed = 0;
    let pending = 0;
    const unreadable: string[] = [];
    /**
     * Only a source that would surface GitHub Actions can justify concluding "there is no CI here".
     * The combined-status API is NOT one: Actions never writes legacy commit statuses, so reading it
     * successfully and finding it empty proves nothing about whether a workflow is red. Letting that
     * read alone count as "I saw the picture" turned a blind spot into `none` — a green light.
     */
    let sawActionsCapableSource = false;

    // A 403 is "this credential may not look", which is a different fact from "there is nothing to
    // see" — swallow only that, so a real outage still surfaces as an error. It arrives in two
    // shapes: the octokit this transport is built on translates a 403 into CredentialPermissionError
    // BEFORE it gets here (so `status` is gone), and a bare client still carries `status`. Matching
    // only the second let the first through — on a private repository with a fine-grained token,
    // task-land died on check-runs instead of falling back, exactly the case the fallbacks exist for.
    const ifPermitted = async (source: string, read: () => Promise<void>): Promise<boolean> => {
      try {
        await read();
        return true;
      } catch (error) {
        const denied =
          error instanceof CredentialPermissionError ||
          (error as { status?: number }).status === 403;
        if (!denied) throw error;
        unreadable.push(source);
        return false;
      }
    };

    sawActionsCapableSource = await ifPermitted('check-runs', async () => {
      const { data } = await octokit.rest.checks.listForRef({
        owner,
        repo,
        ref: sha,
        per_page: 100,
      });
      for (const run of data.check_runs) {
        if (run.status !== 'completed') pending += 1;
        else if (
          run.conclusion === 'success' ||
          run.conclusion === 'neutral' ||
          run.conclusion === 'skipped'
        )
          succeeded += 1;
        else failed += 1;
      }
    });

    if (!sawActionsCapableSource) {
      sawActionsCapableSource = await ifPermitted('actions-runs', async () => {
        const { data } = await octokit.rest.actions.listWorkflowRunsForRepo({
          owner,
          repo,
          head_sha: sha,
          per_page: 100,
        });
        for (const run of data.workflow_runs) {
          if (run.status !== 'completed') pending += 1;
          else if (
            run.conclusion === 'success' ||
            run.conclusion === 'neutral' ||
            run.conclusion === 'skipped'
          )
            succeeded += 1;
          else failed += 1;
        }
      });
      // Counted, but deliberately does NOT set sawActionsCapableSource: third-party CI that posts
      // legacy statuses is real signal, yet its absence says nothing about a workflow.
      await ifPermitted('commit-statuses', async () => {
        const { data } = await octokit.rest.repos.getCombinedStatusForRef({
          owner,
          repo,
          ref: sha,
        });
        for (const status of data.statuses) {
          if (status.state === 'pending') pending += 1;
          else if (status.state === 'success') succeeded += 1;
          else failed += 1;
        }
      });
    }

    const total = succeeded + failed + pending;
    // A failure or a run still going is DEFINITE — it stays definite even when the view is partial.
    // Only the reassuring conclusions ("all green", "nothing to run") need to have seen everything,
    // because those are the ones a caller merges on.
    const rollup: CheckRollup =
      failed > 0
        ? 'failed'
        : pending > 0
          ? 'pending'
          : !sawActionsCapableSource
            ? 'unknown'
            : total === 0
              ? 'none'
              : 'succeeded';
    return {
      total,
      succeeded,
      failed,
      pending,
      rollup,
      ...(unreadable.length > 0
        ? {
            unreadable,
            // Named here because it is GitHub's answer, not a recipe's guess. Checks itself cannot
            // be granted to a fine-grained token at all — that permission exists only for GitHub
            // Apps — so these two are the only way in.
            remedy:
              'Add Actions (Read) and Commit statuses (Read) to the token. A fine-grained token ' +
              'cannot be granted Checks at all; those two are the only way to see workflow results.',
          }
        : {}),
    };
  }

  return {
    async createBranch(name: string, fromBranch: string): Promise<NativeBranch> {
      // getRef takes the ref WITHOUT a leading 'refs/'; createRef requires it WITH 'refs/'.
      // Idempotent: a resumed task-start finds the branch already there — return it, don't fail
      // (getRef 404s for a missing branch, so a rejection means "not found" → create it).
      const existing = await octokit.rest.git
        .getRef({ owner, repo, ref: `heads/${name}` })
        .then((r) => r.data)
        .catch(() => undefined);
      if (existing !== undefined) {
        return { name, sha: existing.object.sha, url: existing.url, created: false };
      }
      const base = await octokit.rest.git.getRef({ owner, repo, ref: `heads/${fromBranch}` });
      const created = await octokit.rest.git.createRef({
        owner,
        repo,
        ref: `refs/heads/${name}`,
        sha: base.data.object.sha,
      });
      return { name, sha: created.data.object.sha, url: created.data.url, created: true };
    },

    async createPullRequest(input: NativePullRequestInput): Promise<NativePullRequest> {
      const body = withIssueLink(input.body, input.linkedIssueKey, input.linkedIssueRelation);
      const { data } = await octokit.rest.pulls.create({
        owner,
        repo,
        title: input.title,
        ...(body !== undefined ? { body } : {}),
        head: input.sourceBranch,
        base: input.targetBranch,
        draft: input.draft,
      });

      // A PR is an issue here, so assignees go through the issues endpoint. '@me' resolves to the
      // token owner — the person finishing the task should own the PR without a manual UI step.
      if (input.assignees !== undefined && input.assignees.length > 0) {
        const logins = await Promise.all(input.assignees.map((a) => resolveAssignee(a)));
        await octokit.rest.issues.addAssignees({
          owner,
          repo,
          issue_number: data.number,
          assignees: logins,
        });
      }

      // Auto-merge is GraphQL-only (no REST endpoint) and requires the repo to allow it. A repo with
      // it disabled rejects the mutation — a provider setting, not a Baron failure — so report the
      // outcome instead of either failing the created PR or silently pretending it worked.
      let autoCompleteEnabled: boolean | undefined;
      if (input.autoComplete === true) {
        autoCompleteEnabled = await octokit
          .graphql(
            'mutation($pr: ID!) { enablePullRequestAutoMerge(input: {pullRequestId: $pr}) { clientMutationId } }',
            { pr: data.node_id },
          )
          .then(() => true)
          .catch(() => false);
      }

      // A closing keyword is a link GitHub records, so read it back. It does not record one for a
      // keyword it cannot resolve (an issue in another repository named without its owner/repo),
      // and that PR would otherwise look linked. `relates` leaves nothing to read: `Refs #N` is
      // a mention, so issueLinked stays absent rather than claiming either way.
      const issueNumber = input.linkedIssueKey?.replace(/^#/, '');
      let issueLinked: boolean | undefined;
      if (
        issueNumber !== undefined &&
        issueNumber.length > 0 &&
        input.linkedIssueRelation !== 'relates'
      ) {
        issueLinked = await octokit
          .graphql<{ node: { closingIssuesReferences: { nodes: { number: number }[] } } }>(
            'query($pr: ID!) { node(id: $pr) { ... on PullRequest { closingIssuesReferences(first: 50) { nodes { number } } } } }',
            { pr: data.node_id },
          )
          .then((r) =>
            r.node.closingIssuesReferences.nodes.some((n) => String(n.number) === issueNumber),
          )
          .catch(() => false);
      }

      return {
        autoCompleteEnabled,
        issueLinked,
        id: String(data.number),
        number: String(data.number),
        title: data.title,
        url: data.html_url,
        sourceBranch: input.sourceBranch,
        targetBranch: input.targetBranch,
        draft: data.draft ?? input.draft,
      };
    },

    async addPullRequestThread(pullRequestId: string, body: string): Promise<NativeThread> {
      const { data } = await octokit.rest.issues.createComment({
        owner,
        repo,
        issue_number: Number(pullRequestId),
        body,
      });
      return { id: String(data.id), url: data.html_url };
    },

    async findPullRequestByBranch(
      sourceBranch: string,
      stateFilter: PrStateFilter,
    ): Promise<NativePullRequest | undefined> {
      // GitHub has no "merged" list state — merged is a subset of `closed` (merged_at set). So for
      // merged/closed we list closed and filter client-side; open/all map directly.
      const listState = stateFilter === 'open' ? 'open' : stateFilter === 'all' ? 'all' : 'closed';
      // `head` must be owner-qualified or it matches nothing (GitHub treats it as a full ref filter).
      const { data } = await octokit.rest.pulls.list({
        owner,
        repo,
        state: listState,
        head: `${owner}:${sourceBranch}`,
        sort: 'created',
        direction: 'desc',
        per_page: stateFilter === 'open' || stateFilter === 'all' ? 1 : 20,
      });
      type PrItem = (typeof data)[number];
      const isMerged = (pr: PrItem): boolean => pr.merged_at != null;
      const prState = (pr: PrItem): PrState =>
        isMerged(pr) ? 'merged' : pr.state === 'closed' ? 'closed' : 'open';
      const match =
        stateFilter === 'merged'
          ? data.find(isMerged)
          : stateFilter === 'closed'
            ? data.find((pr) => pr.state === 'closed' && !isMerged(pr))
            : data[0];
      if (match === undefined) return undefined;
      // Found live: the pinned REST version (2026-03-10) no longer returns merge_commit_sha on a pull
      // request, listed or fetched; GraphQL still has it. Only a merged PR's is worth a call — the
      // port drops an open PR's trial merge anyway.
      const mergeSha = isMerged(match) ? await mergeCommitOf(match.number) : undefined;
      return {
        id: String(match.number),
        number: String(match.number),
        title: match.title,
        url: match.html_url,
        sourceBranch,
        targetBranch: match.base.ref,
        draft: match.draft ?? false,
        state: prState(match),
        mergeSha,
      };
    },

    async listBranchHeads(prefix: string): Promise<readonly NativeBranchHead[]> {
      const refs = await octokit.paginate(octokit.rest.git.listMatchingRefs, {
        owner,
        repo,
        ref: `heads/${prefix}`,
      });
      return refs.map(({ ref, object }) => ({
        name: ref.slice(REFS_HEADS.length),
        sha: object.sha,
      }));
    },

    async readCommits(shas: readonly string[]): Promise<readonly NativeCommit[]> {
      // GraphQL, because REST reads one commit per call. An alias per commit, since `object` takes
      // one id; the shas travel as variables.
      const commits: NativeCommit[] = [];
      for (let from = 0; from < shas.length; from += PAGE) {
        const page = shas.slice(from, from + PAGE);
        const variables = page.map((_, i) => `$c${i}: GitObjectID!`).join(', ');
        const fields = page.map((_, i) => `c${i}: object(oid: $c${i}) { ...head }`).join(' ');
        const { repository } = await octokit.graphql<{
          repository: Record<string, GraphqlCommit | null>;
        }>(
          `query($owner: String!, $repo: String!, ${variables}) { repository(owner: $owner, name: $repo) { ${fields} } } fragment head on Commit { oid committedDate author { name email user { login } } }`,
          { owner, repo, ...Object.fromEntries(page.map((sha, i) => [`c${i}`, sha])) },
        );
        for (const commit of Object.values(repository)) {
          if (commit === null) continue;
          commits.push({
            sha: commit.oid,
            author: commit.author?.user?.login ?? botLogin(commit.author?.email),
            authorName: commit.author?.name ?? undefined,
            authorEmail: commit.author?.email ?? undefined,
            committedAt: new Date(commit.committedDate).toISOString(),
          });
        }
      }
      return commits;
    },

    async listPullRequests(query: NativePullRequestQuery): Promise<NativePullRequestList> {
      // As in findPullRequestByBranch: "merged" is not a state GitHub lists by, so merged and closed
      // are told apart here, and the pages are read until enough of the asked kind are found.
      const listState = query.state === 'open' || query.state === 'all' ? query.state : 'closed';
      const found: NativePullRequest[] = [];
      for (let page = 1; ; page += 1) {
        const { data } = await octokit.rest.pulls.list({
          owner,
          repo,
          state: listState,
          ...(query.targetBranch !== undefined ? { base: query.targetBranch } : {}),
          sort: 'created',
          direction: 'desc',
          per_page: PAGE,
          page,
        });
        for (const pr of data) {
          const state: PrState =
            pr.merged_at != null ? 'merged' : pr.state === 'closed' ? 'closed' : 'open';
          if (query.state !== 'all' && state !== query.state) continue;
          // One more than asked is what tells a full list from a cut one.
          if (found.length === query.limit) return { pullRequests: found, truncated: true };
          found.push({
            id: String(pr.number),
            number: String(pr.number),
            title: pr.title,
            url: pr.html_url,
            sourceBranch: pr.head.ref,
            targetBranch: pr.base.ref,
            draft: pr.draft ?? false,
            state,
            author: pr.user?.login,
            // A deleted fork leaves no head repository; it was not this one either.
            fromFork: pr.head.repo?.full_name !== pr.base.repo.full_name,
          });
        }
        if (data.length < PAGE) return { pullRequests: found, truncated: false };
      }
    },

    async listPullRequestFiles(pullRequestId: string): Promise<ChangedFiles> {
      const files: ChangedFile[] = [];
      for (let page = 1; ; page += 1) {
        const { data } = await octokit.rest.pulls.listFiles({
          owner,
          repo,
          pull_number: Number(pullRequestId),
          per_page: PAGE,
          page,
        });
        for (const file of data) {
          files.push({
            path: file.filename,
            change: FILE_CHANGE[file.status] ?? 'unknown',
            ...(file.previous_filename !== undefined && file.status === 'renamed'
              ? { previousPath: file.previous_filename }
              : {}),
          });
        }
        if (files.length >= MAX_PR_FILES) return { files, truncated: true };
        if (data.length < PAGE) return { files, truncated: false };
      }
    },

    async defaultBranch(): Promise<string> {
      // A configured integration branch wins over the repo default (branch from + PR to it).
      if (baseBranch !== undefined && baseBranch.length > 0) return baseBranch;
      const { data } = await octokit.rest.repos.get({ owner, repo });
      return data.default_branch;
    },

    async markPullRequestReady(pullRequestId: string): Promise<NativePullRequest> {
      // Un-drafting is GraphQL-only on GitHub (no REST route), and the mutation keys on the node id.
      const { data } = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: Number(pullRequestId),
      });
      await octokit.graphql(
        'mutation($pr: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $pr}) { clientMutationId } }',
        { pr: data.node_id },
      );
      return {
        id: String(data.number),
        number: String(data.number),
        title: data.title,
        url: data.html_url,
        sourceBranch: data.head.ref,
        targetBranch: data.base.ref,
        draft: false,
        state: 'open',
      };
    },

    async mergePullRequest(pullRequestId: string, options: MergeOptions): Promise<MergeResult> {
      const { data } = await octokit.rest.pulls.merge({
        owner,
        repo,
        pull_number: Number(pullRequestId),
        ...(options.strategy !== undefined ? { merge_method: MERGE_METHOD[options.strategy] } : {}),
      });
      // GitHub answers 405 when it refuses (conflict / unmet protection), which octokit throws —
      // so reaching here means it really landed. Guard the flag anyway rather than assume.
      if (data.merged !== true) {
        throw new BaronError(
          `GitHub did not merge PR #${pullRequestId}: ${data.message}`,
          'MERGE_FAILED',
        );
      }
      if (options.deleteSourceBranch === true) {
        const { data: pr } = await octokit.rest.pulls.get({
          owner,
          repo,
          pull_number: Number(pullRequestId),
        });
        await octokit.rest.git
          .deleteRef({ owner, repo, ref: `heads/${pr.head.ref}` })
          .catch(() => undefined); // already gone / protected — the merge itself stands
      }
      return { pullRequestId, sha: data.sha };
    },

    async setAutoComplete(
      pullRequestId: string,
      options: MergeOptions & { readonly enabled: boolean },
    ): Promise<AutoCompleteResult> {
      const refuse = (reason: string): never => {
        throw new BaronError(
          `GitHub did not ${options.enabled ? 'arm' : 'disarm'} PR #${pullRequestId}: ${reason}`,
          AUTO_COMPLETE_REFUSED,
        );
      };
      const { repository } = await octokit.graphql<{
        repository: {
          deleteBranchOnMerge: boolean;
          autoMergeAllowed: boolean;
          pullRequest: {
            id: string;
            state: string;
            autoMergeRequest: { mergeMethod: string } | null;
          };
        };
      }>(
        'query($owner: String!, $repo: String!, $pr: Int!) { repository(owner: $owner, name: $repo) { deleteBranchOnMerge autoMergeAllowed pullRequest(number: $pr) { id state autoMergeRequest { mergeMethod } } } }',
        { owner, repo, pr: Number(pullRequestId) },
      );
      const { pullRequest: pr, deleteBranchOnMerge, autoMergeAllowed } = repository;
      if (pr.state !== 'OPEN') refuse(`it is ${pr.state.toLowerCase()}.`);
      const method =
        options.strategy === undefined ? undefined : MERGE_METHOD[options.strategy].toUpperCase();
      const current = pr.autoMergeRequest?.mergeMethod;
      const mutate = (mutation: string, variables: Record<string, unknown> = {}) =>
        octokit
          .graphql(mutation, { pr: pr.id, ...variables })
          .catch((error: unknown) => refuse(error instanceof Error ? error.message : `${error}`));

      const fits = options.enabled
        ? current !== undefined && (method === undefined || method === current)
        : current === undefined;
      if (!fits) {
        if (options.enabled && !autoMergeAllowed) {
          refuse(
            'the repository does not allow auto-merge. Turn on "Allow auto-merge" in its settings.',
          );
        }
        // Armed already means disarming, or another method: GitHub changes neither in place.
        if (current !== undefined) {
          await mutate(
            'mutation($pr: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $pr}) { clientMutationId } }',
          );
        }
        if (options.enabled) {
          await mutate(
            'mutation($pr: ID!, $method: PullRequestMergeMethod) { enablePullRequestAutoMerge(input: {pullRequestId: $pr, mergeMethod: $method}) { clientMutationId } }',
            { method },
          );
        }
      }
      // The mutation throws when it is refused, so the state asked for is the state it holds.
      return {
        pullRequestId,
        enabled: options.enabled,
        ...(options.enabled ? { deleteSourceBranch: deleteBranchOnMerge } : {}),
      };
    },

    async updatePullRequest(
      pullRequestId: string,
      update: PullRequestUpdate,
    ): Promise<NativePullRequest> {
      const { data } = await octokit.rest.pulls.update({
        owner,
        repo,
        pull_number: Number(pullRequestId),
        ...(update.title !== undefined ? { title: update.title } : {}),
        ...(update.body !== undefined ? { body: update.body } : {}),
      });
      return {
        id: String(data.number),
        number: String(data.number),
        title: data.title,
        url: data.html_url,
        sourceBranch: data.head.ref,
        targetBranch: data.base.ref,
        draft: data.draft ?? false,
        state: data.merged ? 'merged' : data.state === 'closed' ? 'closed' : 'open',
      };
    },

    async requeueStaleChecks(pullRequestId: string): Promise<readonly string[]> {
      const { data: pr } = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: Number(pullRequestId),
      });
      const { data } = await octokit.rest.checks.listSuitesForRef({
        owner,
        repo,
        ref: pr.head.sha,
        per_page: PAGE,
      });
      // Past one page the rest would read as "nothing was stale".
      if (data.total_count > data.check_suites.length) {
        throw new BaronError(
          `Pull request ${pullRequestId} has ${data.total_count} check suites, more than the ` +
            `${data.check_suites.length} one read returns; refusing to re-queue a partial view.`,
          'CHECK_SUITES_TRUNCATED',
        );
      }
      const stale = data.check_suites.filter(
        (suite) =>
          suite.status === SUITE_STATUS_COMPLETED &&
          STALE_SUITE_CONCLUSIONS.includes(suite.conclusion),
      );
      const queued: string[] = [];
      for (const suite of stale) {
        try {
          await octokit.rest.checks.rerequestSuite({ owner, repo, check_suite_id: suite.id });
        } catch (error) {
          // Say what already went, so a retry does not start those again unknowingly.
          if (queued.length === 0) throw error;
          throw new BaronError(
            `Re-queued ${queued.join(', ')} on pull request ${pullRequestId}, then GitHub refused ` +
              `check suite ${suite.id}: ${error instanceof Error ? error.message : String(error)}`,
            'REQUEUE_REFUSED',
          );
        }
        queued.push(suite.app?.name ?? `check suite ${suite.id}`);
      }
      return [...new Set(queued)];
    },

    async reportCheck(pullRequestId: string, report: CheckReport): Promise<{ current: boolean }> {
      const { description, url } = report;
      await octokit.rest.repos.createCommitStatus({
        owner,
        repo,
        sha: report.commit,
        state: STATUS_STATE[report.state],
        context: report.name,
        ...(description !== undefined ? { description: cutDescription(description) } : {}),
        ...(url !== undefined ? { target_url: url } : {}),
      });
      // Read after the write: a push that lands in between must not be called answered.
      const { data: pr } = await octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: Number(pullRequestId),
      });
      return { current: pr.head.sha.toLowerCase() === report.commit.toLowerCase() };
    },

    async getPullRequestStatus(pullRequestId: string): Promise<PullRequestStatus> {
      const prNum = Number(pullRequestId);
      const { data: pr } = await octokit.rest.pulls.get({ owner, repo, pull_number: prNum });
      const state = pr.merged
        ? 'merged'
        : pr.state === 'closed'
          ? 'closed'
          : pr.state === 'open'
            ? 'open'
            : 'unknown';

      // Latest decisive review per author → an aggregate decision.
      const { data: reviews } = await octokit.rest.pulls.listReviews({
        owner,
        repo,
        pull_number: prNum,
        per_page: 100,
      });
      const latest = new Map<string, string>();
      let hadComment = false;
      for (const r of reviews) {
        const login = r.user?.login;
        if (login === undefined) continue;
        if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED') latest.set(login, r.state);
        // A dismissed review no longer counts — drop the author's prior decisive review.
        else if (r.state === 'DISMISSED') latest.delete(login);
        else if (r.state === 'COMMENTED') hadComment = true;
      }
      const states = [...latest.values()];
      const reviewDecision: ReviewDecision = states.includes('CHANGES_REQUESTED')
        ? 'changes_requested'
        : states.includes('APPROVED')
          ? 'approved'
          : // engaged (commented) but undecided → pending; no engagement at all → review_required.
            hadComment
            ? 'pending'
            : 'review_required';

      const checks = await checkSummary(pr.head.sha);

      return {
        id: String(pr.number),
        state,
        reviewDecision,
        ...(pr.mergeable != null ? { mergeable: pr.mergeable } : {}),
        mergeability: toMergeability(pr.mergeable, pr.mergeable_state),
        checks,
        autoComplete: pr.auto_merge != null,
        url: pr.html_url,
      };
    },
  };
}

export function defineGithubScmAdapter(
  transport: ScmTransport,
  gapPolicy?: GapPolicy,
  logger?: Logger,
): BaseScmAdapter {
  return new BaseScmAdapter(githubScmManifest, transport, gapPolicy, logger);
}
