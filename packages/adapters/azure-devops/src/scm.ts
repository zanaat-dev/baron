import {
  AUTO_COMPLETE_REFUSED,
  type AutoCompleteResult,
  BaronError,
  BaseScmAdapter,
  CHECK_COMMIT_UNKNOWN,
  type ChangedFile,
  type ChangedFiles,
  type CheckReport,
  type CheckReportState,
  type CheckSummary,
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
  type PrState,
  type PrStateFilter,
  type PullRequestStatus,
  type PullRequestUpdate,
  type ReviewDecision,
  type ScmManifest,
  type ScmTransport,
} from '@zanaat/baron-core';
import * as azdev from 'azure-devops-node-api';
import type { IPolicyApi } from 'azure-devops-node-api/PolicyApi.js';
import {
  PullRequestStatus as AzurePrStatus,
  type GitPullRequest,
  GitPullRequestMergeStrategy,
  GitRefUpdateStatus,
  GitStatusState,
  PullRequestAsyncStatus,
  VersionControlChangeType,
} from 'azure-devops-node-api/interfaces/GitInterfaces.js';
import { AZURE_DEVOPS_PROVIDER } from './provider.js';

export interface AzureDevOpsScmTransportOptions {
  readonly organization: string;
  readonly project: string;
  /** Repository id or name. */
  readonly repository: string;
  /** Personal access token. Read from env / secret-manager by the caller; never committed. */
  readonly token: string;
  /**
   * Integration branch to fork from and target PRs at when a recipe omits the branch. Many teams
   * merge into `dev` while the repo default is `release`/`main`, so this is configurable; defaults
   * to the repository's default branch when unset.
   */
  readonly baseBranch?: string | undefined;
  /**
   * How long to wait for Azure to finish completing a pull request before calling the merge failed.
   * Azure answers the completion request with the PR as it was — still Active — and merges
   * afterwards, usually within a couple of seconds. Defaults to {@link COMPLETION_TIMEOUT_MS}.
   */
  readonly completionTimeoutMs?: number | undefined;
  /** How often to re-read the PR while waiting. Defaults to {@link COMPLETION_POLL_MS}. */
  readonly completionPollMs?: number | undefined;
  /** Injected for tests; defaults to a real timer. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** The evaluations API is preview-only; no GA version serves it. */
const POLICY_EVALUATIONS_API_VERSION = '7.1-preview.1';

/** Branch-policy evaluation statuses as Azure's REST API spells them. */
const POLICY_STATUS = {
  APPROVED: 'approved',
  REJECTED: 'rejected',
  BROKEN: 'broken',
  QUEUED: 'queued',
  RUNNING: 'running',
  NOT_APPLICABLE: 'notApplicable',
  /** The target branch moved past what the policy evaluated. Azure does not re-run it by itself. */
  EXPIRED: 'expired',
} as const;

interface RawPolicyEvaluation {
  readonly evaluationId?: string;
  readonly status?: string;
  /** Azure also reports an expired evaluation as `queued` with `context.isExpired` set. */
  readonly context?: { readonly isExpired?: boolean };
  readonly configuration?: {
    readonly isEnabled?: boolean;
    readonly type?: { readonly displayName?: string };
  };
}

/**
 * Expired comes in two shapes: the `expired` status, and `queued` with `context.isExpired` (seen on
 * live projects). The second would otherwise read as still waiting to run, which never ends.
 */
function isExpired(record: RawPolicyEvaluation): boolean {
  return (
    record.status === POLICY_STATUS.EXPIRED ||
    (record.status === POLICY_STATUS.QUEUED && record.context?.isExpired === true)
  );
}

function describeStalledPolicy(record: RawPolicyEvaluation): string {
  const name = record.configuration?.type?.displayName ?? 'A branch policy';
  return isExpired(record)
    ? `${name} expired: the target branch moved past what it evaluated, and Azure does not re-run it by itself. Re-queue it on the pull request.`
    : `${name} reports '${record.status ?? 'no status'}', which Baron does not recognise, so it is counted as not passing. Check it on the pull request.`;
}

/** The artifact id embeds the project GUID, not its name: a name returns an empty list, not an error. */
function policyArtifactId(projectId: string, pullRequestId: string): string {
  return `vstfs:///CodeReview/CodeReviewId/${projectId}/${pullRequestId}`;
}

/** The provider would not read the policy evaluations, so "nothing is stale" cannot be claimed. */
export const POLICY_EVALUATIONS_UNREADABLE = 'POLICY_EVALUATIONS_UNREADABLE';
/** The provider did not queue a stale check again. */
export const REQUEUE_REFUSED = 'REQUEUE_REFUSED';

const STATUS_STATE: Readonly<Record<CheckReportState, GitStatusState>> = {
  pending: GitStatusState.Pending,
  succeeded: GitStatusState.Succeeded,
  failed: GitStatusState.Failed,
  error: GitStatusState.Error,
};

/** A status policy matches genre and name separately, so `ci/tests` has to arrive as the two. */
function statusContext(name: string): { genre?: string; name: string } {
  const slash = name.indexOf('/');
  return slash > 0 && slash < name.length - 1
    ? { genre: name.slice(0, slash), name: name.slice(slash + 1) }
    : { name };
}

/** Azure's answer to re-queuing a policy that cannot be queued (a reviewer policy, say). */
const POLICY_NOT_REQUEUEABLE_STATUS = 400;

export const COMPLETION_TIMEOUT_MS = 20_000;
export const COMPLETION_POLL_MS = 1_000;

/** Azure Repos supports draft PRs and first-class PR comment threads. */
export const azureDevOpsScmManifest: ScmManifest = {
  provider: AZURE_DEVOPS_PROVIDER,
  scm: {
    draftPullRequests: true,
    pullRequestThreads: true,
    // Azure Repos PRs have REVIEWERS, not assignees — a different role (who approves vs who owns
    // getting it merged). Rather than pretend, declare the gap and let the policy decide.
    pullRequestAssignees: false,
    // Auto-complete: merge once branch policies pass (autoCompleteSetBy + completionOptions).
    autoComplete: true,
    // Re-queue an evaluation: PATCH policy/evaluations/{id}. Azure never re-runs an expired one.
    requeueChecks: true,
    // A pull request status on the iteration (the push) that was checked.
    checkReports: true,
  },
};

/** Auto-complete is cleared by naming this identity; leaving the field out changes nothing. */
const NOBODY = '00000000-0000-0000-0000-000000000000';

const ZERO_OBJECT_ID = '0000000000000000000000000000000000000000';

/** Azure PR status -> normalized PrState (shared by findPullRequestByBranch + getPullRequestStatus). */
function toPrState(status: AzurePrStatus | undefined): PrState {
  if (status === AzurePrStatus.Completed) return 'merged';
  if (status === AzurePrStatus.Abandoned) return 'closed';
  if (status === AzurePrStatus.Active) return 'open';
  return 'unknown';
}

/**
 * Azure's trial-merge status -> the normalized mergeability. `RejectedByPolicy` is a policy refusing
 * the trial merge itself; reviewer and build policies still arrive through the policy evaluations,
 * as checks.
 */
function toMergeability(status: PullRequestAsyncStatus | undefined): Mergeability {
  switch (status) {
    case PullRequestAsyncStatus.Succeeded:
      return 'mergeable';
    case PullRequestAsyncStatus.Conflicts:
      return 'conflicts';
    case PullRequestAsyncStatus.Queued:
      return 'computing';
    case PullRequestAsyncStatus.RejectedByPolicy:
      return 'blocked_by_policy';
    case PullRequestAsyncStatus.Failure:
      return 'failed';
    default:
      return 'unknown';
  }
}

const PR_PAGE = 100;
const COMMIT_PAGE = 100;
/** Azure returns at most 2000 changes in one answer and names where the next one starts. */
const CHANGES_PAGE = 2000;

/** Azure's change flags -> the normalized change. They combine (a rename with an edit is 10). */
function toFileChange(type: VersionControlChangeType | undefined): FileChange {
  const has = (flag: VersionControlChangeType): boolean => ((type ?? 0) & flag) !== 0;
  if (has(VersionControlChangeType.Delete)) return 'deleted';
  if (has(VersionControlChangeType.Rename)) return 'renamed';
  if (has(VersionControlChangeType.Add)) return 'added';
  if (has(VersionControlChangeType.Edit)) return 'modified';
  return 'unknown';
}

/** Normalized state filter -> the Azure PR status to search by. `all` searches every status. */
function toAzureStatusFilter(filter: PrStateFilter): AzurePrStatus {
  switch (filter) {
    case 'merged':
      return AzurePrStatus.Completed;
    case 'closed':
      return AzurePrStatus.Abandoned;
    case 'all':
      return AzurePrStatus.All;
    default:
      return AzurePrStatus.Active;
  }
}

/** Baron's abstract strategies -> Azure's merge-strategy enum. */
const MERGE_STRATEGY: Record<MergeStrategy, GitPullRequestMergeStrategy> = {
  merge: GitPullRequestMergeStrategy.NoFastForward,
  squash: GitPullRequestMergeStrategy.Squash,
  rebase: GitPullRequestMergeStrategy.Rebase,
};

type GitApi = Awaited<ReturnType<InstanceType<typeof azdev.WebApi>['getGitApi']>>;

/** The numeric work-item id inside a key, whether it is written `1488` or `AB#1488`. */
function workItemId(issueKey: string | undefined): string | undefined {
  const id = issueKey?.replace(/^AB#/i, '');
  return id === undefined || id.length === 0 ? undefined : id;
}

/**
 * Append the `AB#123` mention, so a reader of the description sees which item it serves. It is
 * not what links them: `AB#` is the syntax of the Azure Boards app for GitHub, and nothing showed
 * Azure Repos turning it into a link. The link is the `workItemRefs` sent with the create, read
 * back afterwards.
 */
function withIssueMention(body: string | undefined, id: string | undefined): string | undefined {
  if (id === undefined) return body;
  const mention = `AB#${id}`;
  return body === undefined || body.length === 0 ? mention : `${body}\n\n${mention}`;
}

/** Azure's limit on a pull request's description. */
const PR_BODY_MAX = 4000;
export const PR_BODY_TOO_LONG = 'PR_BODY_TOO_LONG';

/** Azure refuses a longer description with an error that names neither the field nor the limit. */
function checkedDescription(text: string | undefined): string | undefined {
  if (text !== undefined && text.length > PR_BODY_MAX) {
    throw new BaronError(
      `The pull request's description is ${text.length} characters and Azure DevOps takes at most ` +
        `${PR_BODY_MAX}. Shorten it, or put the rest in a comment.`,
      PR_BODY_TOO_LONG,
    );
  }
  return text;
}

/**
 * Live `scm` transport over the Azure DevOps REST API (azure-devops-node-api GitApi). Branches are
 * created with an atomic ref update from the base branch's tip; PRs use full `refs/heads/*` ref
 * names; a PR thread is a native comment thread. The GitApi client is built lazily and cached.
 */
export function createAzureDevOpsScmTransport(
  options: AzureDevOpsScmTransportOptions,
): ScmTransport {
  const { organization, project, repository, token, baseBranch } = options;
  const completionTimeoutMs = options.completionTimeoutMs ?? COMPLETION_TIMEOUT_MS;
  const completionPollMs = options.completionPollMs ?? COMPLETION_POLL_MS;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const orgUrl = `https://dev.azure.com/${organization}`;

  const webApi = new azdev.WebApi(orgUrl, azdev.getPersonalAccessTokenHandler(token));

  let gitApi: Promise<GitApi> | undefined;
  const api = (): Promise<GitApi> => {
    gitApi ??= webApi.getGitApi();
    return gitApi;
  };

  // A PR's "checks" on Azure are branch-policy evaluations, which live on a different API from the
  // pull request itself — which is why they went unread for so long and every rollup came back
  // 'unknown'.
  let policyApiPromise: Promise<IPolicyApi> | undefined;
  const policyApi = (): Promise<IPolicyApi> => {
    policyApiPromise ??= webApi.getPolicyApi();
    return policyApiPromise;
  };

  const evaluationsUrl = (artifactId: string): string =>
    `${orgUrl}/${encodeURIComponent(project)}/_apis/policy/evaluations` +
    `?artifactId=${encodeURIComponent(artifactId)}&api-version=${POLICY_EVALUATIONS_API_VERSION}`;

  /**
   * The evaluations for one pull request, mapped onto Baron's normalized check summary.
   *
   * Only ENABLED policies count. `notApplicable` ones are excluded by the API's own default and
   * would be misleading here anyway: a policy that does not apply cannot go red. Non-blocking
   * (advisory) policies ARE counted, so a failing one stops `task-land` even though Azure would let
   * the merge through — the same conservative reading GitHub's rollup already gives an optional
   * check, and the cheaper mistake of the two.
   *
   * An `expired` evaluation — or a status this adapter has never seen — counts as failed, with a
   * remedy naming it. Azure does not re-run an expired evaluation by itself, so `pending` would tell
   * the caller to wait for something that never comes; it blocks the merge until someone re-queues
   * it, which is what `failed` means to every caller of this summary.
   *
   * A failure to read them returns `unknown`, never `none`: claiming "no checks" would tell a caller
   * the merge is unblocked when Baron simply could not look.
   */
  const policyChecks = async (
    projectId: string | undefined,
    pullRequestId: string,
  ): Promise<CheckSummary> => {
    const unreadable = (why: string): CheckSummary => ({
      total: 0,
      succeeded: 0,
      failed: 0,
      pending: 0,
      rollup: 'unknown',
      unreadable: ['policy-evaluations'],
      remedy: `Could not read this pull request's branch-policy evaluations (${why}). Check the PR in Azure DevOps.`,
    });
    if (projectId === undefined) {
      return unreadable('the pull request did not report which project it belongs to');
    }
    try {
      // The artifact id embeds the project GUID, not its name — a name here returns an empty list
      // rather than an error, which would read as "no policies" and be exactly the false green this
      // whole path exists to avoid.
      const artifactId = policyArtifactId(projectId, pullRequestId);
      // Read raw rather than through getPolicyEvaluations: the SDK's enum deserializer knows six
      // statuses and turns any other string into 0, which is `queued` — so an expired evaluation
      // came back as one still waiting to run, and nothing downstream could tell them apart.
      const url = evaluationsUrl(artifactId);
      const response = await (await policyApi()).rest.get<{
        value?: readonly RawPolicyEvaluation[];
      }>(url);
      if (response.result === null) {
        // typed-rest-client answers a 404 with a null result instead of throwing.
        return unreadable(`HTTP ${response.statusCode}`);
      }
      let succeeded = 0;
      let failed = 0;
      let pending = 0;
      const notPassing: string[] = [];
      for (const record of response.result.value ?? []) {
        if (record.configuration?.isEnabled !== true) continue;
        if (isExpired(record)) {
          failed += 1;
          notPassing.push(describeStalledPolicy(record));
          continue;
        }
        switch (record.status) {
          case POLICY_STATUS.APPROVED:
            succeeded += 1;
            break;
          case POLICY_STATUS.REJECTED:
          case POLICY_STATUS.BROKEN:
            failed += 1;
            break;
          case POLICY_STATUS.QUEUED:
          case POLICY_STATUS.RUNNING:
            pending += 1;
            break;
          case POLICY_STATUS.NOT_APPLICABLE:
            break;
          default:
            failed += 1;
            notPassing.push(describeStalledPolicy(record));
            break;
        }
      }
      const total = succeeded + failed + pending;
      // 'none' is honest here in a way it never was before: the API answered, and this repository
      // has no branch policy gating the pull request.
      const rollup =
        total === 0
          ? ('none' as const)
          : failed > 0
            ? ('failed' as const)
            : pending > 0
              ? ('pending' as const)
              : ('succeeded' as const);
      return notPassing.length === 0
        ? { total, succeeded, failed, pending, rollup }
        : { total, succeeded, failed, pending, rollup, remedy: notPassing.join(' ') };
    } catch (error) {
      return unreadable(error instanceof Error ? error.message : String(error));
    }
  };

  // Auto-complete is attributed to an identity ("set by"), so it needs the token owner's id — not a
  // name. Read it from the connection once and cache it.
  let cachedIdentityId: Promise<string | undefined> | undefined;
  const currentIdentityId = (): Promise<string | undefined> => {
    cachedIdentityId ??= webApi
      .connect()
      .then((connection) => connection.authenticatedUser?.id)
      .catch(() => {
        // Not kept: one failed lookup must not answer for the life of a long-lived server.
        cachedIdentityId = undefined;
        return undefined;
      });
    return cachedIdentityId;
  };

  const REFS_HEADS = 'refs/heads/';
  const branchesUnreadable = () =>
    new BaronError(
      `Azure DevOps did not return the branches of repository '${repository}'. Check that it exists ` +
        'and that the token may read code.',
      'BRANCHES_UNREADABLE',
    );
  let cachedDefaultBranch: Promise<string> | undefined;

  const prWebUrl = (id: string): string =>
    `${orgUrl}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repository)}/pullrequest/${id}`;

  const isArmed = (pr: GitPullRequest): boolean =>
    pr.autoCompleteSetBy?.id !== undefined && pr.autoCompleteSetBy.id !== NOBODY;

  async function patchPullRequest(
    pullRequestId: string,
    patch: GitPullRequest,
  ): Promise<NativePullRequest> {
    const git = await api();
    const pr = await git.updatePullRequest(patch, repository, Number(pullRequestId), project);
    const id = String(pr.pullRequestId ?? pullRequestId);
    const strip = (ref: string | undefined): string =>
      ref?.startsWith(REFS_HEADS) ? ref.slice(REFS_HEADS.length) : (ref ?? '');
    return {
      id,
      number: id,
      title: pr.title ?? '',
      url: prWebUrl(id),
      sourceBranch: strip(pr.sourceRefName),
      targetBranch: strip(pr.targetRefName),
      draft: pr.isDraft ?? false,
      state: toPrState(pr.status),
    };
  }

  return {
    async createBranch(name: string, fromBranch: string): Promise<NativeBranch> {
      const git = await api();
      // Idempotent: if the branch already exists (a resumed task-start), return it instead of
      // failing, so the caller flows on to transition/assign rather than aborting here. getBranch
      // throws for a missing branch, so a rejection means "not found" → fall through to create.
      const existing = await git.getBranch(repository, name, project).catch(() => undefined);
      if (existing?.commit?.commitId !== undefined) {
        return { name, sha: existing.commit.commitId, created: false };
      }
      const base = await git.getBranch(repository, fromBranch, project);
      const baseSha = base.commit?.commitId;
      if (baseSha === undefined) {
        throw new BaronError(
          `Base branch '${fromBranch}' not found in repository '${repository}'.`,
          'BRANCH_NOT_FOUND',
        );
      }
      const [result] = await git.updateRefs(
        [{ name: `refs/heads/${name}`, oldObjectId: ZERO_OBJECT_ID, newObjectId: baseSha }],
        repository,
        project,
      );
      // Treat anything other than an explicit success as failure — an empty result array (undefined
      // result) or a missing `success` must not be reported as a created branch (invariant #5).
      if (result?.success !== true) {
        const status = result?.updateStatus;
        const statusName =
          status !== undefined ? (GitRefUpdateStatus[status] ?? String(status)) : undefined;
        const hint =
          status === GitRefUpdateStatus.StaleOldObjectId ? ' (the branch may already exist)' : '';
        const detail = result?.customMessage ?? statusName ?? 'ref update rejected';
        throw new BaronError(
          `Failed to create branch '${name}': ${detail}${hint}.`,
          'BRANCH_CREATE_FAILED',
        );
      }
      return { name, sha: baseSha, created: true };
    },

    async createPullRequest(input: NativePullRequestInput): Promise<NativePullRequest> {
      const git = await api();
      const issueId = workItemId(input.linkedIssueKey);
      const description = checkedDescription(withIssueMention(input.body, issueId));
      const toCreate: GitPullRequest = {
        sourceRefName: `refs/heads/${input.sourceBranch}`,
        targetRefName: `refs/heads/${input.targetBranch}`,
        title: input.title,
        isDraft: input.draft,
        ...(description !== undefined ? { description } : {}),
        // What `az repos pr create --work-items` sends: Azure records the PR on the item's links.
        ...(issueId !== undefined ? { workItemRefs: [{ id: issueId }] } : {}),
      };
      const pr = await git.createPullRequest(toCreate, repository, project);
      const id = String(pr.pullRequestId ?? '');

      // Read the link back instead of trusting the request: a PR whose link did not land looks
      // exactly like one whose link did, until someone opens the item. A failed read is reported
      // as not linked, because nothing confirmed it.
      const issueLinked =
        issueId === undefined
          ? undefined
          : await git
              .getPullRequestWorkItemRefs(repository, Number(id), project)
              .then((refs) => refs.some((ref) => ref.id === issueId))
              .catch(() => false);

      // Auto-complete is a follow-up update: Azure needs the PR to exist, then records WHO enabled it
      // plus what to do on completion. Report the outcome rather than failing the created PR — an
      // org that forbids it (or a missing identity) is a provider condition, not a Baron error.
      let autoCompleteEnabled: boolean | undefined;
      if (input.autoComplete === true) {
        const identityId = await currentIdentityId();
        autoCompleteEnabled =
          identityId === undefined
            ? false
            : await git
                .updatePullRequest(
                  {
                    autoCompleteSetBy: { id: identityId },
                    completionOptions: { deleteSourceBranch: true, transitionWorkItems: false },
                  },
                  repository,
                  Number(id),
                  project,
                )
                .then(() => true)
                .catch(() => false);
      }

      return {
        autoCompleteEnabled,
        issueLinked,
        id,
        number: id,
        title: pr.title ?? input.title,
        url: prWebUrl(id),
        sourceBranch: input.sourceBranch,
        targetBranch: input.targetBranch,
        draft: pr.isDraft ?? input.draft,
      };
    },

    async addPullRequestThread(pullRequestId: string, body: string): Promise<NativeThread> {
      const git = await api();
      const thread = await git.createThread(
        { comments: [{ content: body }] },
        repository,
        Number(pullRequestId),
        project,
      );
      return { id: String(thread.id ?? '') };
    },

    async findPullRequestByBranch(
      sourceBranch: string,
      stateFilter: PrStateFilter,
    ): Promise<NativePullRequest | undefined> {
      const git = await api();
      // Newest first (getPullRequests returns creation-desc); take the most recent match.
      const matches = await git.getPullRequests(
        repository,
        {
          sourceRefName: `${REFS_HEADS}${sourceBranch}`,
          status: toAzureStatusFilter(stateFilter),
        },
        project,
        undefined,
        undefined,
        1,
      );
      const pr = matches[0];
      if (pr?.pullRequestId === undefined) return undefined;
      const id = String(pr.pullRequestId);
      const stripRef = (ref: string | undefined): string =>
        ref?.startsWith(REFS_HEADS) ? ref.slice(REFS_HEADS.length) : (ref ?? '');
      return {
        id,
        number: id,
        title: pr.title ?? '',
        url: prWebUrl(id),
        sourceBranch: stripRef(pr.sourceRefName),
        targetBranch: stripRef(pr.targetRefName),
        draft: pr.isDraft ?? false,
        state: toPrState(pr.status),
        mergeSha: pr.lastMergeCommit?.commitId,
      };
    },

    async listBranchHeads(prefix: string): Promise<readonly NativeBranchHead[]> {
      const git = await api();
      // Asked without `$top`, Azure answers with every match. The client cannot send one anyway.
      const refs = await git.getRefs(repository, project, `heads/${prefix}`);
      // The client turns a 404 into null, which must not read as "no branches".
      if (refs == null) throw branchesUnreadable();
      return refs.map((ref) => {
        if (ref.name === undefined || ref.objectId === undefined) throw branchesUnreadable();
        return { name: ref.name.slice(REFS_HEADS.length), sha: ref.objectId };
      });
    },

    async readCommits(shas: readonly string[]): Promise<readonly NativeCommit[]> {
      const git = await api();
      const commits: NativeCommit[] = [];
      for (let from = 0; from < shas.length; from += COMMIT_PAGE) {
        const ids = shas.slice(from, from + COMMIT_PAGE);
        const page = await git.getCommitsBatch({ ids }, repository, project, 0, ids.length);
        if (page == null) throw branchesUnreadable();
        for (const { commitId, author, committer } of page) {
          if (commitId === undefined) continue;
          commits.push({
            sha: commitId,
            authorName: author?.name,
            authorEmail: author?.email,
            committedAt: committer?.date?.toISOString(),
          });
        }
      }
      return commits;
    },

    async listPullRequests(query: NativePullRequestQuery): Promise<NativePullRequestList> {
      const git = await api();
      const strip = (ref: string | undefined): string =>
        ref?.startsWith(REFS_HEADS) ? ref.slice(REFS_HEADS.length) : (ref ?? '');
      const found: NativePullRequest[] = [];
      for (;;) {
        // One more than asked is what tells a full list from a cut one.
        const top = Math.min(PR_PAGE, query.limit + 1 - found.length);
        const page = await git.getPullRequests(
          repository,
          {
            status: toAzureStatusFilter(query.state),
            ...(query.targetBranch !== undefined
              ? { targetRefName: `${REFS_HEADS}${query.targetBranch}` }
              : {}),
          },
          project,
          undefined,
          found.length,
          top,
        );
        for (const pr of page) {
          const id = String(pr.pullRequestId);
          found.push({
            id,
            number: id,
            title: pr.title ?? '',
            url: prWebUrl(id),
            sourceBranch: strip(pr.sourceRefName),
            targetBranch: strip(pr.targetRefName),
            draft: pr.isDraft ?? false,
            state: toPrState(pr.status),
            author: pr.createdBy?.uniqueName ?? pr.createdBy?.displayName,
            fromFork: pr.forkSource != null,
          });
        }
        if (found.length > query.limit)
          return { pullRequests: found.slice(0, query.limit), truncated: true };
        if (page.length < top) return { pullRequests: found, truncated: false };
      }
    },

    async listPullRequestFiles(pullRequestId: string): Promise<ChangedFiles> {
      const git = await api();
      const id = Number(pullRequestId);
      // An iteration is a push. The last one compared with 0 is the whole PR against its merge base;
      // compared with the one before, it would be that push alone.
      const iterations = await git.getPullRequestIterations(repository, id, project);
      const last = Math.max(0, ...iterations.map((iteration) => iteration.id ?? 0));
      if (last === 0) {
        throw new BaronError(
          `Azure DevOps lists no iteration for pull request ${pullRequestId}, so its files cannot be read.`,
          'PR_FILES_UNREADABLE',
        );
      }
      const files: ChangedFile[] = [];
      for (let skip = 0; ; ) {
        const page = await git.getPullRequestIterationChanges(
          repository,
          id,
          last,
          project,
          CHANGES_PAGE,
          skip,
          0,
        );
        for (const entry of page.changeEntries ?? []) {
          // A deleted file has no new path: its item is empty and the old path is all there is.
          const raw = entry.item?.path ?? entry.originalPath ?? entry.sourceServerItem;
          if (raw === undefined || entry.item?.isFolder === true) continue;
          const change = toFileChange(entry.changeType);
          const previous = entry.originalPath ?? entry.sourceServerItem;
          files.push({
            path: raw.replace(/^\//, ''),
            change,
            ...(change === 'renamed' && previous !== undefined
              ? { previousPath: previous.replace(/^\//, '') }
              : {}),
          });
        }
        const next = page.nextSkip ?? 0;
        if (next <= skip) return { files, truncated: false };
        skip = next;
      }
    },

    markPullRequestReady(pullRequestId: string): Promise<NativePullRequest> {
      return patchPullRequest(pullRequestId, { isDraft: false });
    },

    async updatePullRequest(
      pullRequestId: string,
      update: PullRequestUpdate,
    ): Promise<NativePullRequest> {
      const description = checkedDescription(update.body);
      return patchPullRequest(pullRequestId, {
        ...(update.title !== undefined ? { title: update.title } : {}),
        ...(description !== undefined ? { description } : {}),
      });
    },

    async requeueStaleChecks(pullRequestId: string): Promise<readonly string[]> {
      const git = await api();
      const pr = await git.getPullRequestById(Number(pullRequestId), project);
      const projectId = pr.repository?.project?.id;
      if (projectId === undefined) {
        throw new BaronError(
          `Azure DevOps did not say which project pull request ${pullRequestId} belongs to, so its ` +
            'policy evaluations cannot be read.',
          POLICY_EVALUATIONS_UNREADABLE,
        );
      }
      const rest = (await policyApi()).rest;
      const listed = await rest.get<{ value?: readonly RawPolicyEvaluation[] }>(
        evaluationsUrl(policyArtifactId(projectId, String(pr.pullRequestId ?? pullRequestId))),
      );
      // Unlike the status read, a caller that asked for a re-queue must not be told "nothing was
      // stale" when Baron could not look.
      if (listed.result === null) {
        throw new BaronError(
          `Azure DevOps did not return the policy evaluations of pull request ${pullRequestId} ` +
            `(HTTP ${listed.statusCode}).`,
          POLICY_EVALUATIONS_UNREADABLE,
        );
      }
      const queued: string[] = [];
      const refused: string[] = [];
      for (const record of listed.result.value ?? []) {
        if (record.configuration?.isEnabled !== true) continue;
        if (!isExpired(record) && record.status !== POLICY_STATUS.REJECTED) continue;
        if (record.evaluationId === undefined) continue;
        const url =
          `${orgUrl}/${encodeURIComponent(project)}/_apis/policy/evaluations/` +
          `${encodeURIComponent(record.evaluationId)}?api-version=${POLICY_EVALUATIONS_API_VERSION}`;
        const label = record.configuration?.type?.displayName ?? record.evaluationId;
        // typed-rest-client throws for most non-2xx answers (400/403/5xx, a network failure) and
        // returns a null result only for a 404, so both shapes have to count as a refusal.
        let refusal: string | undefined;
        let statusCode: number | undefined;
        try {
          const response = await rest.update<unknown>(url, {});
          if (response.statusCode < 200 || response.statusCode >= 300) {
            statusCode = response.statusCode;
            refusal = `HTTP ${response.statusCode}`;
          }
        } catch (error) {
          statusCode = (error as { statusCode?: number }).statusCode;
          refusal =
            statusCode !== undefined
              ? `HTTP ${statusCode}`
              : error instanceof Error
                ? error.message
                : String(error);
        }
        if (refusal === undefined) {
          queued.push(label);
        } else if (
          record.status === POLICY_STATUS.REJECTED &&
          statusCode === POLICY_NOT_REQUEUEABLE_STATUS
        ) {
          // Azure's own "this policy cannot be queued again" (required reviewers, say): a verdict,
          // not a stale check. The status read still reports it as failed.
        } else {
          // Anything else (no permission, a 5xx, a dropped connection) says nothing about whether
          // the check is stale, so it is reported, never read as "nothing to queue".
          refused.push(`${label} (${refusal})`);
        }
      }
      if (refused.length > 0) {
        throw new BaronError(
          `Azure DevOps did not re-queue every stale policy on pull request ${pullRequestId}: ` +
            `${refused.join(', ')}. Queued: ${queued.length === 0 ? 'none' : queued.join(', ')}.`,
          REQUEUE_REFUSED,
        );
      }
      return queued;
    },

    async setAutoComplete(
      pullRequestId: string,
      options: MergeOptions & { readonly enabled: boolean },
    ): Promise<AutoCompleteResult> {
      const refuse = (reason: string): never => {
        throw new BaronError(
          `Azure did not ${options.enabled ? 'arm' : 'disarm'} PR ${pullRequestId}: ${reason}`,
          AUTO_COMPLETE_REFUSED,
        );
      };
      const git = await api();
      const current = await git.getPullRequestById(Number(pullRequestId), project);
      const state = toPrState(current.status);
      if (state !== 'open') refuse(`it is ${state}.`);
      const identityId = options.enabled ? await currentIdentityId() : NOBODY;
      if (identityId === undefined) {
        return refuse(
          "the token's own identity, which it is set by, could not be read. Try again.",
        );
      }
      // completionOptions is written as a whole, so what somebody chose on the pull request before
      // is carried over. transitionWorkItems stays off: Baron moves the item, not the merge.
      const deleteSourceBranch =
        options.deleteSourceBranch ?? current.completionOptions?.deleteSourceBranch ?? true;
      const updated = await git
        .updatePullRequest(
          {
            autoCompleteSetBy: { id: identityId },
            ...(options.enabled
              ? {
                  completionOptions: {
                    ...current.completionOptions,
                    ...(options.strategy !== undefined
                      ? { mergeStrategy: MERGE_STRATEGY[options.strategy] }
                      : {}),
                    deleteSourceBranch,
                    transitionWorkItems: false,
                  },
                }
              : {}),
          },
          repository,
          Number(pullRequestId),
          project,
        )
        .catch((error: unknown) => refuse(error instanceof Error ? error.message : `${error}`));
      // With nothing left to wait for Azure completes at once, and that is what was asked for.
      const enabled = isArmed(updated) || toPrState(updated.status) === 'merged';
      if (enabled !== options.enabled) refuse('it answered without an error but kept its state.');
      return { pullRequestId, enabled, ...(enabled ? { deleteSourceBranch } : {}) };
    },

    async mergePullRequest(pullRequestId: string, options: MergeOptions): Promise<MergeResult> {
      const git = await api();
      // Azure completes a PR by PATCHing it to Completed, and it demands the source commit it is
      // completing — so read the PR first rather than guessing.
      const current = await git.getPullRequestById(Number(pullRequestId), project);
      const completed = await git.updatePullRequest(
        {
          status: AzurePrStatus.Completed,
          ...(current.lastMergeSourceCommit !== undefined
            ? { lastMergeSourceCommit: current.lastMergeSourceCommit }
            : {}),
          completionOptions: {
            ...(options.strategy !== undefined
              ? { mergeStrategy: MERGE_STRATEGY[options.strategy] }
              : {}),
            ...(options.deleteSourceBranch !== undefined
              ? { deleteSourceBranch: options.deleteSourceBranch }
              : {}),
          },
        },
        repository,
        Number(pullRequestId),
        project,
      );
      // Azure completes asynchronously: the PATCH answers with the PR still Active and the merge
      // lands a moment later. Reading the response as the verdict reported a real merge as
      // MERGE_FAILED (found live: status 1 in the answer, Completed 1.6 s later) — and a user who
      // believed it would have run task-land against an already-merged PR. So wait for Azure to
      // finish, bounded, and only then decide.
      let latest = completed;
      const deadline = Date.now() + completionTimeoutMs;
      while (
        latest.status !== AzurePrStatus.Completed &&
        latest.status !== AzurePrStatus.Abandoned
      ) {
        if (Date.now() >= deadline) {
          throw new BaronError(
            `Azure has not completed PR ${pullRequestId} after ${Math.round(completionTimeoutMs / 1000)} s (status ${String(latest.status)}). It may still finish; read the PR status before retrying. If it stays open, check branch policies and conflicts.`,
            'MERGE_FAILED',
          );
        }
        await sleep(completionPollMs);
        latest = await git.getPullRequestById(Number(pullRequestId), project);
      }
      if (latest.status === AzurePrStatus.Abandoned) {
        throw new BaronError(
          `Azure abandoned PR ${pullRequestId} instead of completing it; check branch policies and conflicts.`,
          'MERGE_FAILED',
        );
      }
      return { pullRequestId, sha: latest.lastMergeCommit?.commitId };
    },

    async reportCheck(pullRequestId: string, report: CheckReport): Promise<{ current: boolean }> {
      const git = await api();
      const id = Number(pullRequestId);
      const iterations = await git.getPullRequestIterations(repository, id, project);
      // A status on the pull request itself would count for whatever is pushed next. A force push
      // back to an old commit makes a second iteration of it, so the newest one is the match.
      const latest = Math.max(0, ...iterations.map((iteration) => iteration.id ?? 0));
      const checked = Math.max(
        0,
        ...iterations
          .filter(
            (it) => it.sourceRefCommit?.commitId?.toLowerCase() === report.commit.toLowerCase(),
          )
          .map((it) => it.id ?? 0),
      );
      if (checked === 0) {
        throw new BaronError(
          `Pull request ${pullRequestId} has no iteration for commit ${report.commit}, so the ` +
            `result of '${report.name}' was not reported.`,
          CHECK_COMMIT_UNKNOWN,
        );
      }
      await git.createPullRequestIterationStatus(
        {
          state: STATUS_STATE[report.state],
          context: statusContext(report.name),
          ...(report.description !== undefined ? { description: report.description } : {}),
          ...(report.url !== undefined ? { targetUrl: report.url } : {}),
        },
        repository,
        id,
        checked,
        project,
      );
      return { current: checked === latest };
    },

    async getPullRequestStatus(pullRequestId: string): Promise<PullRequestStatus> {
      const git = await api();
      const pr = await git.getPullRequestById(Number(pullRequestId), project);
      const state = toPrState(pr.status);
      // Azure reviewer votes: 10/5 approve, 0 none, -5 waiting-for-author, -10 rejected.
      const votes = (pr.reviewers ?? []).map((r) => r.vote ?? 0);
      const hasReject = votes.some((v) => v <= -10);
      const hasApprove = votes.some((v) => v >= 5);
      const hasWaiting = votes.some((v) => v === -5);
      const reviewDecision: ReviewDecision = hasReject
        ? 'changes_requested'
        : hasApprove && !hasWaiting
          ? 'approved'
          : hasApprove || hasWaiting
            ? 'pending'
            : 'review_required';
      const mergeability = toMergeability(pr.mergeStatus);
      const mergeable =
        mergeability === 'mergeable' ? true : mergeability === 'conflicts' ? false : undefined;
      const id = String(pr.pullRequestId ?? pullRequestId);
      const checks = await policyChecks(pr.repository?.project?.id, id);
      return {
        id,
        state,
        reviewDecision,
        ...(mergeable !== undefined ? { mergeable } : {}),
        mergeability,
        checks,
        autoComplete: isArmed(pr),
        url: prWebUrl(id),
      };
    },

    defaultBranch(): Promise<string> {
      // A configured integration branch (e.g. 'dev') wins over the repo default (often 'release'),
      // so branch.create forks from it and pr.create targets it — matching the team's real flow.
      if (baseBranch !== undefined && baseBranch.length > 0) return Promise.resolve(baseBranch);
      cachedDefaultBranch ??= (async () => {
        const git = await api();
        const repo = await git.getRepository(repository, project);
        const ref = repo.defaultBranch; // e.g. 'refs/heads/release'
        if (ref === undefined || ref.length === 0) {
          throw new BaronError(
            `Repository '${repository}' has no default branch; pass an explicit branch.`,
            'DEFAULT_BRANCH_UNKNOWN',
          );
        }
        return ref.startsWith(REFS_HEADS) ? ref.slice(REFS_HEADS.length) : ref;
      })();
      return cachedDefaultBranch;
    },
  };
}

export function defineAzureDevOpsScmAdapter(
  transport: ScmTransport,
  gapPolicy?: GapPolicy,
  logger?: Logger,
): BaseScmAdapter {
  return new BaseScmAdapter(azureDevOpsScmManifest, transport, gapPolicy, logger);
}
