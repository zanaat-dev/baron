import { BaronError } from './errors.js';
import { type Logger, silentLogger } from './logger.js';
import { type GapPolicy, resolveCapabilityGap } from './policy.js';

/**
 * What an `scm` adapter supports. Like the issues capabilities, the core consults this before an
 * operation and applies the gap policy for anything `false`. Source control is more uniform across
 * providers than issue tracking, so this set is small — but the manifest + gap pattern is the same.
 */
export interface ScmCapabilities {
  /** Pull requests can be opened in a draft state. */
  draftPullRequests: boolean;
  /** First-class PR discussion threads (vs. only a flat PR-level comment). */
  pullRequestThreads: boolean;
  /**
   * A pull request can carry ASSIGNEES — who owns getting it merged. GitHub has them (a PR is an
   * issue); Azure Repos does not (it has reviewers, a different role), so it negotiates the gap.
   */
  pullRequestAssignees: boolean;
  /**
   * "Merge it for me once the checks/policies pass" — Azure calls it auto-complete, GitHub calls it
   * auto-merge. Same semantic, so Baron exposes one switch.
   */
  autoComplete: boolean;
  /**
   * A pull request's stale checks can be queued again without pushing a commit: Azure re-queues
   * branch-policy evaluations that expired or were rejected, GitHub re-requests the check suites of
   * the head commit that did not pass.
   */
  requeueChecks: boolean;
  /**
   * An outside service can put its own check on a pull request: an Azure pull request status, a
   * GitHub commit status. A branch rule can then require it like any build.
   */
  checkReports: boolean;
}

export type ScmCapabilityName = keyof ScmCapabilities;

/** Self-description an `scm` adapter exposes so the core can negotiate gaps. */
export interface ScmManifest {
  provider: string;
  scm: ScmCapabilities;
}

/** A normalized branch reference, independent of the backing provider. */
export interface BranchRef {
  readonly name: string;
  readonly sha: string;
  readonly url?: string | undefined;
  /**
   * False when the branch already existed and was returned as-is (a resume). Lets a caller tell a
   * real creation from a no-op — e.g. only announce "branch created" on the run that created it.
   */
  readonly created: boolean;
}

/** What `scm.branches` searches by. */
export interface BranchQuery {
  /** Only branches whose name starts with exactly this (`feature/236-`). Every branch when omitted. */
  readonly prefix?: string | undefined;
  /** At most this many, in name order. Defaults to {@link BRANCH_LIST_DEFAULT_LIMIT}. */
  readonly limit?: number | undefined;
}

export const BRANCH_LIST_DEFAULT_LIMIT = 100;
export const BRANCH_LIST_MAX_LIMIT = 1000;

/**
 * A branch on the remote and who last committed to it: what an orchestrator reads to tell whether
 * somebody already works on an item. The commit's fields are absent when the provider returned no
 * commit for the head, which is "unknown", never "nobody".
 *
 * Git records no owner for a branch, only its commits: one just cut and not yet committed to shows
 * the author and date of the commit it was cut from.
 */
export interface RemoteBranch {
  readonly name: string;
  readonly sha: string;
  /**
   * The head commit's author as the provider names people, comparable with {@link PullRequest.author}.
   * Absent when the provider ties the commit to no account (an unknown email on GitHub; Azure DevOps
   * never says), which leaves the name and email git recorded.
   */
  readonly author?: string | undefined;
  readonly authorName?: string | undefined;
  readonly authorEmail?: string | undefined;
  /** When the head was committed, ISO 8601. The committer date: a rebase or an amend moves it. */
  readonly committedAt?: string | undefined;
}

/** Remote branches in name order. `truncated`: see {@link PullRequestList}. */
export interface RemoteBranchList {
  readonly branches: readonly RemoteBranch[];
  readonly truncated: boolean;
}

/** A normalized pull request, independent of the backing provider. */
export interface PullRequest {
  readonly id: string;
  /** Human-facing number where the provider has one (GitHub #N); may equal id. */
  readonly number?: string | undefined;
  readonly title: string;
  readonly url?: string | undefined;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly draft: boolean;
  /** Lifecycle state; populated by `prForBranch` (a freshly created PR is always `open`). */
  readonly state?: PrState | undefined;
  /**
   * Whether auto-complete/auto-merge was actually enabled, when it was requested. False means the
   * provider refused (e.g. GitHub repos with "Allow auto-merge" off) — reported, never silent.
   */
  readonly autoCompleteEnabled?: boolean | undefined;
  /**
   * Whether the provider confirms the PR is linked to `linkedIssueKey`, read back after creating it.
   * False means the link did not land, and the caller is told rather than left to assume it. Absent
   * when no item was named, or when the relation leaves the provider nothing to confirm: a GitHub
   * `relates` is a mention in the body, not a link GitHub records.
   */
  readonly issueLinked?: boolean | undefined;
  /**
   * The commit the merge left on the target branch (Azure `lastMergeCommit`, GitHub
   * `merge_commit_sha`): what the target branch's CI builds and deploys. Only a merged PR has one;
   * before merging both providers report a trial merge that no target-branch build ever runs on.
   */
  readonly mergeSha?: string | undefined;
  /** Who opened it, as the provider names people (GitHub login, Azure unique name). Set by `listPrs`. */
  readonly author?: string | undefined;
  /**
   * Whether the source branch lives in a fork. Set by `listPrs`: a fork's `main` is not this
   * repository's `main`, so a caller matching PRs to branches by name has to leave these out.
   */
  readonly fromFork?: boolean | undefined;
}

/** What `scm.pr.list` searches by. */
export interface PullRequestQuery {
  /** Lifecycle to list. Defaults to `open`. */
  readonly state?: PrStateFilter | undefined;
  /** Only pull requests into this branch. */
  readonly targetBranch?: string | undefined;
  /** At most this many, newest first. Defaults to {@link PR_LIST_DEFAULT_LIMIT}. */
  readonly limit?: number | undefined;
}

export const PR_LIST_DEFAULT_LIMIT = 100;
export const PR_LIST_MAX_LIMIT = 1000;

/**
 * A list of pull requests. `truncated` says that more matched than are here: a caller deciding "no
 * open PR touches this file" from a cut list would be wrong, so the cut is always reported.
 */
export interface PullRequestList {
  readonly pullRequests: readonly PullRequest[];
  readonly truncated: boolean;
}

/** How a pull request changes a file. `unknown` is a kind of change Baron has no name for. */
export const FILE_CHANGES = ['added', 'modified', 'deleted', 'renamed', 'unknown'] as const;
export type FileChange = (typeof FILE_CHANGES)[number];

export interface ChangedFile {
  /** Path from the repository root, without a leading slash. */
  readonly path: string;
  readonly change: FileChange;
  /** Where a renamed file was before. Two PRs collide on the old path as well as on the new one. */
  readonly previousPath?: string | undefined;
}

/** The files a pull request changes against its target. `truncated`: see {@link PullRequestList}. */
export interface ChangedFiles {
  readonly files: readonly ChangedFile[];
  readonly truncated: boolean;
}

/** A normalized PR discussion thread reference. */
export interface PullRequestThread {
  readonly id: string;
  readonly url?: string | undefined;
}

/** Input to `scm.branch.create`. */
export interface BranchDraft {
  readonly name: string;
  /** Existing branch to fork from. Defaults to the repository's default branch when omitted. */
  readonly fromBranch?: string | undefined;
}

/** Input to `scm.pr.create`. */
/**
 * What a pull request says about the work item it links.
 *
 *  - `closes`  : finishing it. The provider's closing keyword, where it has one.
 *  - `relates` : referencing it and nothing more.
 *
 * Providers differ in how much of this they can express: GitHub distinguishes them (`Closes #N` vs
 * `Refs #N`), Azure's `AB#N` links either way without closing. That is the provider being less
 * expressive, not a gap Baron hides.
 */
export const PR_ISSUE_RELATIONS = ['closes', 'relates'] as const;

export type PrIssueRelation = (typeof PR_ISSUE_RELATIONS)[number];

export function isPrIssueRelation(value: string): value is PrIssueRelation {
  return (PR_ISSUE_RELATIONS as readonly string[]).includes(value);
}

export interface PullRequestDraft {
  readonly title: string;
  readonly body?: string | undefined;
  readonly sourceBranch: string;
  /** Branch to merge into. Defaults to the repository's default branch when omitted. */
  readonly targetBranch?: string | undefined;
  readonly draft?: boolean | undefined;
  /**
   * The work item this PR implements. The adapter renders the provider's NATIVE linking syntax
   * (GitHub `Closes #12`, Azure `AB#12`) so the tracker actually associates the two — a comment
   * carrying a URL is not a link. Abstract here on purpose: recipes never spell a vendor's keyword.
   */
  readonly linkedIssueKey?: string | undefined;
  /**
   * What the PR claims about that item. Defaults to `closes`, which is what every caller got before
   * this existed — and the reason it needed to exist: closing is the strongest statement a PR can
   * make, and Baron was making it on the caller's behalf every time. A spike, a partial change, or
   * the first of several PRs serving one item all want `relates`.
   */
  readonly linkedIssueRelation?: PrIssueRelation | undefined;
  /**
   * Who owns this PR. Accepts the '@me' sentinel like the issues port, so a recipe can say "assign it
   * to whoever ran this" without knowing a handle. Negotiated where PRs have no assignees (Azure).
   */
  readonly assignees?: readonly string[] | undefined;
  /** Merge automatically once checks/policies pass (Azure auto-complete / GitHub auto-merge). */
  readonly autoComplete?: boolean | undefined;
}

/** Native PR-create input the transport receives (abstract draft already gap-resolved). */
export interface NativePullRequestInput {
  readonly title: string;
  readonly body?: string | undefined;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly draft: boolean;
  /** Work item to link natively; the transport renders its provider's keyword into the body. */
  readonly linkedIssueKey?: string | undefined;
  /** Whether that link should close the item on merge, where the provider distinguishes the two. */
  readonly linkedIssueRelation?: PrIssueRelation | undefined;
  /** Resolved assignees (the port already turned '@me' into a handle); empty when unsupported. */
  readonly assignees?: readonly string[] | undefined;
  /** Enable the provider's auto-complete / auto-merge; only set when the manifest declares it. */
  readonly autoComplete?: boolean | undefined;
}

export interface NativeBranch {
  readonly name: string;
  readonly sha: string;
  readonly url?: string | undefined;
  /** True when this call created the ref; false when it already existed (idempotent no-op). */
  readonly created: boolean;
}

/** A branch and the commit it points at. */
export interface NativeBranchHead {
  /** Without a refs/heads/ prefix. */
  readonly name: string;
  readonly sha: string;
}

/** The part of a commit {@link RemoteBranch} reports, under the same names. */
export interface NativeCommit {
  readonly sha: string;
  readonly author?: string | undefined;
  readonly authorName?: string | undefined;
  readonly authorEmail?: string | undefined;
  readonly committedAt?: string | undefined;
}

export interface NativePullRequest {
  readonly id: string;
  readonly number?: string | undefined;
  readonly title: string;
  readonly url?: string | undefined;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly draft: boolean;
  /** Lifecycle state; set by `findPullRequestByBranch` so callers needn't a second status read. */
  readonly state?: PrState | undefined;
  /**
   * Whether auto-complete/auto-merge was actually enabled, when it was requested. False means the
   * provider refused (e.g. GitHub repos with "Allow auto-merge" off) — reported, never silent.
   */
  readonly autoCompleteEnabled?: boolean | undefined;
  /** See {@link PullRequest.issueLinked}; the transport reads the link back from the provider. */
  readonly issueLinked?: boolean | undefined;
  /**
   * The provider's merge commit, reported as-is whatever the state; the port keeps it only for a
   * merged PR (see {@link PullRequest.mergeSha}).
   */
  readonly mergeSha?: string | undefined;
  /** See {@link PullRequest.author}. */
  readonly author?: string | undefined;
  /** See {@link PullRequest.fromFork}. */
  readonly fromFork?: boolean | undefined;
}

/** The query as the transport gets it: every default already filled in by the port. */
export interface NativePullRequestQuery {
  readonly state: PrStateFilter;
  readonly targetBranch?: string | undefined;
  readonly limit: number;
}

export interface NativePullRequestList {
  readonly pullRequests: readonly NativePullRequest[];
  readonly truncated: boolean;
}

export interface NativeThread {
  readonly id: string;
  readonly url?: string | undefined;
}

/**
 * The thin, provider-specific transport an `scm` adapter delegates I/O to. Real implementations call
 * the vendor SDK; tests pass an in-memory fake — the same separation that keeps the conformance
 * suite network-free.
 */
/** Normalized PR lifecycle state. */
export const PR_STATES = ['open', 'merged', 'closed', 'unknown'] as const;
export type PrState = (typeof PR_STATES)[number];

/**
 * The lifecycle filter `prForBranch` searches by. `open` (default) powers finish-flow idempotency
 * (don't duplicate an open PR); `merged` powers drift detection (did this branch's work land while
 * its item stayed in progress?); `all` returns the most recent PR regardless of state.
 */
export const PR_STATE_FILTERS = ['open', 'merged', 'closed', 'all'] as const;
export type PrStateFilter = (typeof PR_STATE_FILTERS)[number];

export function isPrStateFilter(value: string): value is PrStateFilter {
  return (PR_STATE_FILTERS as readonly string[]).includes(value);
}

/**
 * How a merge lands. Every provider offers these three; the adapter maps them onto its own names
 * (Azure's GitPullRequestMergeStrategy enum, GitHub's merge_method).
 */
export const MERGE_STRATEGIES = ['merge', 'squash', 'rebase'] as const;
export type MergeStrategy = (typeof MERGE_STRATEGIES)[number];

export function isMergeStrategy(value: string): value is MergeStrategy {
  return (MERGE_STRATEGIES as readonly string[]).includes(value);
}

/** How to land a pull request. */
export interface MergeOptions {
  /** Defaults to the provider's own default when omitted. */
  readonly strategy?: MergeStrategy | undefined;
  /** Delete the source branch after a successful merge. */
  readonly deleteSourceBranch?: boolean | undefined;
}

/** Arm a pull request to merge by itself once its policies and checks pass, or take that back. */
export interface AutoCompleteOptions extends MergeOptions {
  /** `false` disarms. Defaults to true. */
  readonly enabled?: boolean | undefined;
}

/** What the provider holds after the change, read back from it rather than assumed. */
export interface AutoCompleteResult {
  readonly pullRequestId: string;
  readonly enabled: boolean;
  /**
   * Whether the merge will delete the source branch. On GitHub that is a setting of the repository,
   * not of the pull request, so it can differ from what was asked.
   */
  readonly deleteSourceBranch?: boolean | undefined;
}

/** The provider did not arm (or disarm) the pull request; the message carries its reason. */
export const AUTO_COMPLETE_REFUSED = 'AUTO_COMPLETE_REFUSED';

/** What re-queuing a pull request's stale checks did. */
export interface RequeueResult {
  readonly pullRequestId: string;
  /**
   * The checks that were queued again, by the provider's name for them. Empty means nothing was
   * stale (or, under a `degrade` policy, that the provider cannot do it): never "everything passed".
   */
  readonly requeued: readonly string[];
}

/**
 * What a reported check says. `failed` is a verdict about the code; `error` means the check itself
 * could not finish, so it says nothing about the code.
 */
export const CHECK_REPORT_STATES = ['pending', 'succeeded', 'failed', 'error'] as const;
export type CheckReportState = (typeof CHECK_REPORT_STATES)[number];

export function isCheckReportState(value: string): value is CheckReportState {
  return (CHECK_REPORT_STATES as readonly string[]).includes(value);
}

/** One result an outside check puts on a pull request. */
export interface CheckReport {
  /**
   * The check's name. Reporting the same name again on the same commit replaces its answer, and a
   * branch rule requires the check by this name. On Azure the part before the first `/` is the
   * status genre (`ci/tests` is genre `ci`, name `tests`).
   */
  readonly name: string;
  readonly state: CheckReportState;
  /**
   * The full SHA that was checked. Required, so a result is never counted for a push that arrived
   * while the check was running.
   */
  readonly commit: string;
  /** One line for the reader. GitHub keeps 140 characters; a longer text is cut there. */
  readonly description?: string | undefined;
  /** Where the full log is. */
  readonly url?: string | undefined;
}

export interface CheckReportResult {
  readonly pullRequestId: string;
  readonly commit: string;
  /** False only when a `degrade` policy skipped a provider that cannot do it. */
  readonly reported: boolean;
  /**
   * Whether that commit is still the head of the pull request. False means a newer push has no
   * answer yet: the report stands on the old commit and does not count for the pull request.
   */
  readonly current: boolean;
}

/** A report that no provider could place: an empty name, a shortened SHA. */
export const CHECK_REPORT_INVALID = 'CHECK_REPORT_INVALID';
/** The reported commit is not one the pull request has had. */
export const CHECK_COMMIT_UNKNOWN = 'CHECK_COMMIT_UNKNOWN';

const FULL_COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** New values for a pull request's own text. A field left out keeps its value. */
export interface PullRequestUpdate {
  readonly title?: string | undefined;
  /** Replaces the whole description, including a closing keyword that was in it. */
  readonly body?: string | undefined;
}

/** The outcome of landing a PR. */
export interface MergeResult {
  readonly pullRequestId: string;
  /** The merge commit, when the provider reports one. */
  readonly sha?: string | undefined;
}

/** Normalized review decision across providers (Azure reviewer votes / GitHub review states). */
export const REVIEW_DECISIONS = [
  'approved',
  'changes_requested',
  'review_required',
  'pending',
  'unknown',
] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

/**
 * Normalized rollup of a PR's checks (CI/policy validations).
 *
 * `none` and `unknown` are NOT interchangeable and conflating them is a safety bug: `none` means the
 * provider was asked and reports no checks at all — nothing can go red, so merging is unblocked.
 * `unknown` means Baron could not find out (the credential cannot read them, the provider does not
 * expose them). A caller that treats `unknown` as `none` merges on the assumption that green is
 * green when nothing was ever looked at.
 */
export const CHECK_ROLLUPS = ['succeeded', 'failed', 'pending', 'none', 'unknown'] as const;
export type CheckRollup = (typeof CHECK_ROLLUPS)[number];

/**
 * The provider's own verdict on whether a pull request can merge right now.
 *
 * A boolean could not tell "conflicts" from "still computing" from "a rule refuses it", and a
 * caller acts on each differently: ask for a rebase, wait, or name the rule and stop. `computing` is
 * the provider not having finished its trial merge yet; `blocked_by_policy` is a branch rule that
 * refuses the merge as things stand (an Azure merge policy, GitHub branch protection, which also
 * counts its required reviews and checks); `failed` is the provider's trial merge erroring for some
 * other reason. `unknown` means the provider did not say, or the PR is no longer open, and never
 * "fine": a merged PR is not mergeable, it is done.
 */
export const MERGEABILITIES = [
  'mergeable',
  'conflicts',
  'computing',
  'blocked_by_policy',
  'failed',
  'unknown',
] as const;
export type Mergeability = (typeof MERGEABILITIES)[number];

export interface CheckSummary {
  /** Checks actually counted. Always 0 for `none`; may be partial when the view was incomplete. */
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly pending: number;
  readonly rollup: CheckRollup;
  /**
   * Sources that did not contribute — refused by the credential, or not read by this adapter.
   * Present whenever the view was incomplete, so a caller can tell "this token may not look" from
   * "the integration is broken". Without it an unexplained `unknown` reads as a Baron bug, which
   * cost a real investigation before this field existed.
   */
  readonly unreadable?: readonly string[] | undefined;
  /**
   * What the caller can do about an incomplete view, in the provider's own terms — a permission to
   * grant, or the fact that this adapter does not read that source yet. Also set when a check is
   * counted as failed for a reason that waiting will not fix (an Azure policy that expired), because
   * "failing checks" alone sends the caller looking for a broken build that does not exist.
   *
   * Provider knowledge, so the provider supplies it. A recipe telling an Azure user to grant
   * "Actions (Read)" is worse than saying nothing: those permissions do not exist there, the rollup
   * is unknown on every Azure pull request, and an unactionable warning that fires every time is one
   * people learn to skip — which is how you lose the one that matters.
   */
  readonly remedy?: string | undefined;
}

/**
 * A normalized pull-request status — the "is this PR ready to merge?" view (scm monitoring). The
 * review/check aggregation is irreducibly provider-specific (Azure reviewer votes + policy vs GitHub
 * review states + checks), so each adapter computes it; the shape is uniform.
 */
export interface PullRequestStatus {
  readonly id: string;
  readonly state: PrState;
  readonly reviewDecision: ReviewDecision;
  /**
   * Whether the PR can merge cleanly; undefined when the provider hasn't computed it. Kept for the
   * callers that read it; `mergeability` says which of the ways it can be false applies.
   */
  readonly mergeable?: boolean | undefined;
  readonly mergeability: Mergeability;
  readonly checks: CheckSummary;
  /** Whether it is armed to merge by itself; undefined where the provider cannot say. */
  readonly autoComplete?: boolean | undefined;
  readonly url?: string | undefined;
}

export interface ScmTransport {
  /**
   * Create the branch and return it. **Idempotent**: if a branch of that name already exists, return
   * the existing ref instead of failing — a resumed task-start (branch cut on a prior run) must flow
   * on to the transition/assign steps, not abort at branch creation.
   */
  createBranch(name: string, fromBranch: string): Promise<NativeBranch>;
  createPullRequest(input: NativePullRequestInput): Promise<NativePullRequest>;
  addPullRequestThread(pullRequestId: string, body: string): Promise<NativeThread>;
  /** The repository's default branch (e.g. 'main', 'release'), without a refs/heads/ prefix. */
  defaultBranch(): Promise<string>;
  /** Normalized PR status (state + review decision + mergeability + checks rollup). */
  getPullRequestStatus(pullRequestId: string): Promise<PullRequestStatus>;
  /** Take a draft PR out of draft so reviewers are asked / policies start (GitHub "ready for review"). */
  markPullRequestReady(pullRequestId: string): Promise<NativePullRequest>;
  /**
   * Land the PR. A provider that refuses (conflicts, unmet policy, already closed) must throw rather
   * than report success — a merge that silently didn't happen is the worst possible lie.
   */
  mergePullRequest(pullRequestId: string, options: MergeOptions): Promise<MergeResult>;
  /**
   * Arm or disarm auto-complete and report what the provider then holds. Setting the state it is
   * already in succeeds; a refusal throws {@link AUTO_COMPLETE_REFUSED} with the provider's reason.
   * Never called on a provider whose manifest lacks `autoComplete`.
   */
  setAutoComplete(
    pullRequestId: string,
    options: MergeOptions & { readonly enabled: boolean },
  ): Promise<AutoCompleteResult>;
  /**
   * Queue the PR's stale checks again and return their names; none stale is an empty list, not an
   * error. It is NOT a no-op for a check that is still red: a rejected Azure policy or a failed GitHub
   * check suite is queued again on every call, so calling it unconditionally on each poll puts a
   * genuinely failing build into an endless CI loop. The caller must bound it. Never called on a provider whose manifest lacks
   * `requeueChecks`.
   */
  requeueStaleChecks(pullRequestId: string): Promise<readonly string[]>;
  /**
   * Put a check's result on the commit it was run for, and say whether that commit is still the
   * PR's head. Never called on a provider whose manifest lacks `checkReports`.
   */
  reportCheck(pullRequestId: string, report: CheckReport): Promise<{ readonly current: boolean }>;
  /** Write the given fields; text the provider cannot hold must throw, never be cut. */
  updatePullRequest(pullRequestId: string, update: PullRequestUpdate): Promise<NativePullRequest>;
  /**
   * The most recent PR whose source is `sourceBranch` and whose state matches `stateFilter`, or
   * undefined when none. The transport sets the returned PR's `state`.
   */
  findPullRequestByBranch(
    sourceBranch: string,
    stateFilter: PrStateFilter,
  ): Promise<NativePullRequest | undefined>;
  /**
   * The repository's PRs matching the query, newest first, at most `limit`. Must page as far as the
   * limit asks, and must say `truncated` when it stopped before the end.
   */
  listPullRequests(query: NativePullRequestQuery): Promise<NativePullRequestList>;
  /** Every file the PR changes against its target, `truncated` when the provider would not list them all. */
  listPullRequestFiles(pullRequestId: string): Promise<ChangedFiles>;
  /**
   * EVERY branch whose name starts with `prefix` (all of them for ''), in any order. The port sorts
   * and cuts, so a transport that stops early would turn "I did not look" into "no such branch".
   */
  listBranchHeads(prefix: string): Promise<readonly NativeBranchHead[]>;
  /** The commits with these shas, in any order; one the provider does not return is left out. */
  readCommits(shas: readonly string[]): Promise<readonly NativeCommit[]>;
}

/** The normalized primitive surface the core exposes for the `scm` port. */
export interface ScmPort {
  readonly manifest: ScmManifest;
  /** Create (or, if it already exists, return) the branch — idempotent, so start/resume re-runs safely. */
  createBranch(draft: BranchDraft): Promise<BranchRef>;
  createPullRequest(draft: PullRequestDraft): Promise<PullRequest>;
  addPullRequestThread(pullRequestId: string, body: string): Promise<PullRequestThread>;
  /** Read a PR's normalized status (scm monitoring): state, review decision, mergeability, checks. */
  prStatus(pullRequestId: string): Promise<PullRequestStatus>;
  /** Take a draft PR out of draft. task-finish opens drafts deliberately; this is how you land-ready it. */
  markPrReady(pullRequestId: string): Promise<PullRequest>;
  /** Merge the PR (the last mile of the flow: create → start → PR → land). Throws if refused. */
  mergePr(pullRequestId: string, options?: MergeOptions): Promise<MergeResult>;
  /** Arm an existing PR to merge once its policies pass (after review, say), or disarm it. */
  setAutoComplete(
    pullRequestId: string,
    options?: AutoCompleteOptions,
  ): Promise<AutoCompleteResult>;
  /**
   * Queue a PR's stale checks again: an expired Azure policy never re-runs by itself, and a GitHub
   * check suite that failed on a flake needs a nudge. Repeating it is only free while nothing is stale: a check that is
   * still rejected or failed runs again on EVERY call, so the caller must limit how often it asks
   * (once per head commit, a retry budget) rather than call it on each poll.
   */
  requeueChecks(pullRequestId: string): Promise<RequeueResult>;
  /** Put an outside check's result on the commit it was run for. */
  reportCheck(pullRequestId: string, report: CheckReport): Promise<CheckReportResult>;
  /** Change a PR's title and/or description. */
  updatePr(pullRequestId: string, update: PullRequestUpdate): Promise<PullRequest>;
  /**
   * The most recent PR for a source branch matching `stateFilter` (default `open`), with its `state`
   * populated; undefined when none. `open` is the finish-flow idempotency probe (don't duplicate an
   * open PR); `merged` is the drift probe (did this branch land while its item stayed in progress?).
   */
  prForBranch(sourceBranch: string, stateFilter?: PrStateFilter): Promise<PullRequest | undefined>;
  /**
   * The repository's pull requests, newest first (default: the open ones). `mergeSha` is not part of
   * a list: some providers need a call per PR for it, so read it with `prForBranch`.
   */
  listPrs(query?: PullRequestQuery): Promise<PullRequestList>;
  /** The files a PR changes: what an orchestrator compares to keep two items off the same file. */
  prFiles(pullRequestId: string): Promise<ChangedFiles>;
  /** The remote's branches under a prefix, each with its head commit's author and date. */
  listBranches(query?: BranchQuery): Promise<RemoteBranchList>;
}

const REFS_HEADS = 'refs/heads/';

function requireLimit(limit: number, max: number): void {
  if (Number.isInteger(limit) && limit >= 1 && limit <= max) return;
  throw new BaronError(
    `'limit' must be a whole number from 1 to ${max}, got ${limit}.`,
    'INVALID_LIMIT',
  );
}

/**
 * Provider-agnostic implementation of the `scm` primitives. Capability-gap negotiation lives here
 * (e.g. a `draft` PR requested on a provider that lacks draft support is degraded or errored per
 * policy, never silently downgraded). A concrete adapter supplies only a {@link ScmManifest} and an
 * {@link ScmTransport}.
 */
export class BaseScmAdapter implements ScmPort {
  constructor(
    readonly manifest: ScmManifest,
    private readonly transport: ScmTransport,
    private readonly gapPolicy: GapPolicy = {},
    private readonly logger: Logger = silentLogger,
  ) {}

  async createBranch(draft: BranchDraft): Promise<BranchRef> {
    // A recipe should never have to hardcode the base branch (it varies per repo: main / release /
    // master); fall back to the provider's default branch so recipes stay portable (decision #4).
    const fromBranch = draft.fromBranch ?? (await this.transport.defaultBranch());
    const native = await this.transport.createBranch(draft.name, fromBranch);
    return { name: native.name, sha: native.sha, url: native.url, created: native.created };
  }

  async createPullRequest(draft: PullRequestDraft): Promise<PullRequest> {
    let draftState = draft.draft ?? false;
    if (draftState && !this.manifest.scm.draftPullRequests) {
      // Provider can't open a draft PR: negotiate rather than silently opening a ready PR.
      resolveCapabilityGap(
        false,
        'draftPullRequests',
        this.manifest.provider,
        this.gapPolicy,
        this.logger,
      );
      // 'error' already threw; 'degrade'/'emulate' proceed as a non-draft PR (warning logged).
      draftState = false;
    }

    // Assignees and auto-complete each exist on one provider and not the other, so both are
    // negotiated rather than silently dropped: 'error' throws, 'degrade'/'emulate' proceed without
    // the feature after resolveCapabilityGap has logged a warning (invariant #5).
    let assignees = draft.assignees;
    if (
      assignees !== undefined &&
      assignees.length > 0 &&
      !this.manifest.scm.pullRequestAssignees
    ) {
      resolveCapabilityGap(
        false,
        'pullRequestAssignees',
        this.manifest.provider,
        this.gapPolicy,
        this.logger,
      );
      assignees = undefined;
    }
    let autoComplete = draft.autoComplete;
    if (autoComplete === true && !this.manifest.scm.autoComplete) {
      resolveCapabilityGap(
        false,
        'autoComplete',
        this.manifest.provider,
        this.gapPolicy,
        this.logger,
      );
      autoComplete = undefined;
    }

    const targetBranch = draft.targetBranch ?? (await this.transport.defaultBranch());
    const native = await this.transport.createPullRequest({
      title: draft.title,
      body: draft.body,
      sourceBranch: draft.sourceBranch,
      targetBranch,
      draft: draftState,
      linkedIssueKey: draft.linkedIssueKey,
      // Default here rather than in each adapter, so every provider is asked the same question.
      linkedIssueRelation: draft.linkedIssueRelation ?? PR_ISSUE_RELATIONS[0],
      assignees,
      autoComplete,
    });

    // A freshly created PR is open by definition — surface it uniformly with prForBranch results.
    return this.toPullRequest({ ...native, state: 'open' });
  }

  async markPrReady(pullRequestId: string): Promise<PullRequest> {
    const native = await this.transport.markPullRequestReady(pullRequestId);
    return this.toPullRequest(native);
  }

  mergePr(pullRequestId: string, options: MergeOptions = {}): Promise<MergeResult> {
    // No gap negotiation: every provider can merge. A refusal (conflict, unmet policy) surfaces as
    // the transport's error, which is exactly what the caller must see.
    return this.transport.mergePullRequest(pullRequestId, options);
  }

  async setAutoComplete(
    pullRequestId: string,
    options: AutoCompleteOptions = {},
  ): Promise<AutoCompleteResult> {
    const enabled = options.enabled ?? true;
    if (!this.manifest.scm.autoComplete) {
      resolveCapabilityGap(
        false,
        'autoComplete',
        this.manifest.provider,
        this.gapPolicy,
        this.logger,
      );
      // 'error' already threw; otherwise nothing was armed, and the answer says so.
      return { pullRequestId, enabled: false };
    }
    const result = await this.transport.setAutoComplete(pullRequestId, { ...options, enabled });
    const { deleteSourceBranch } = options;
    if (
      result.enabled &&
      deleteSourceBranch !== undefined &&
      result.deleteSourceBranch !== undefined &&
      result.deleteSourceBranch !== deleteSourceBranch
    ) {
      this.logger.warn(
        `Pull request ${pullRequestId} is armed, but its source branch will ` +
          `${result.deleteSourceBranch ? '' : 'not '}be deleted: on '${this.manifest.provider}' ` +
          'the repository decides that, not the pull request.',
      );
    }
    return result;
  }

  async requeueChecks(pullRequestId: string): Promise<RequeueResult> {
    if (!this.manifest.scm.requeueChecks) {
      resolveCapabilityGap(
        false,
        'requeueChecks',
        this.manifest.provider,
        this.gapPolicy,
        this.logger,
      );
      // 'error' already threw; otherwise nothing was queued, and the answer says so.
      return { pullRequestId, requeued: [] };
    }
    return { pullRequestId, requeued: await this.transport.requeueStaleChecks(pullRequestId) };
  }

  async reportCheck(pullRequestId: string, report: CheckReport): Promise<CheckReportResult> {
    const { commit } = report;
    if (report.name.trim().length === 0) {
      throw new BaronError('A reported check needs a name.', CHECK_REPORT_INVALID);
    }
    if (!FULL_COMMIT_SHA.test(commit)) {
      throw new BaronError(
        `'${commit}' is not a full commit SHA; a check is reported on the exact commit it ran for.`,
        CHECK_REPORT_INVALID,
      );
    }
    if (!this.manifest.scm.checkReports) {
      resolveCapabilityGap(
        false,
        'checkReports',
        this.manifest.provider,
        this.gapPolicy,
        this.logger,
      );
      // 'error' already threw; otherwise nothing was written, and the answer says so.
      return { pullRequestId, commit, reported: false, current: false };
    }
    const { current } = await this.transport.reportCheck(pullRequestId, report);
    return { pullRequestId, commit, reported: true, current };
  }

  async updatePr(pullRequestId: string, update: PullRequestUpdate): Promise<PullRequest> {
    if (update.title === undefined && update.body === undefined) {
      throw new BaronError(
        `Nothing to update on pull request ${pullRequestId}: give a title, a body or both.`,
        'EMPTY_UPDATE',
      );
    }
    return this.toPullRequest(await this.transport.updatePullRequest(pullRequestId, update));
  }

  async prStatus(pullRequestId: string): Promise<PullRequestStatus> {
    // Aggregation is provider-specific (votes/policy vs reviews/checks), so the transport computes
    // the normalized status. One rule holds everywhere, so it lives here: only an open PR has a
    // mergeability. Azure keeps reporting its last trial merge as succeeded after completion, which
    // a careless caller would read as "merged".
    const status = await this.transport.getPullRequestStatus(pullRequestId);
    return status.state === 'open' ? status : { ...status, mergeability: 'unknown' };
  }

  private toPullRequest(native: NativePullRequest): PullRequest {
    return {
      id: native.id,
      number: native.number,
      title: native.title,
      url: native.url,
      sourceBranch: native.sourceBranch,
      targetBranch: native.targetBranch,
      draft: native.draft,
      state: native.state,
      autoCompleteEnabled: native.autoCompleteEnabled,
      issueLinked: native.issueLinked,
      // One rule for every provider, so it lives here: an unmerged PR's merge commit is the trial
      // merge, which nothing on the target branch ever built — reporting it would invite a false join.
      mergeSha: native.state === 'merged' ? native.mergeSha : undefined,
    };
  }

  async prForBranch(
    sourceBranch: string,
    stateFilter: PrStateFilter = 'open',
  ): Promise<PullRequest | undefined> {
    const native = await this.transport.findPullRequestByBranch(sourceBranch, stateFilter);
    return native === undefined ? undefined : this.toPullRequest(native);
  }

  async listPrs(query: PullRequestQuery = {}): Promise<PullRequestList> {
    const limit = query.limit ?? PR_LIST_DEFAULT_LIMIT;
    requireLimit(limit, PR_LIST_MAX_LIMIT);
    const native = await this.transport.listPullRequests({
      state: query.state ?? 'open',
      targetBranch: query.targetBranch,
      limit,
    });
    return {
      pullRequests: native.pullRequests.map((pr) => ({
        ...this.toPullRequest(pr),
        mergeSha: undefined,
        author: pr.author,
        fromFork: pr.fromFork ?? false,
      })),
      truncated: native.truncated,
    };
  }

  prFiles(pullRequestId: string): Promise<ChangedFiles> {
    return this.transport.listPullRequestFiles(pullRequestId);
  }

  async listBranches(query: BranchQuery = {}): Promise<RemoteBranchList> {
    const limit = query.limit ?? BRANCH_LIST_DEFAULT_LIMIT;
    requireLimit(limit, BRANCH_LIST_MAX_LIMIT);
    const given = query.prefix ?? '';
    const prefix = given.startsWith(REFS_HEADS) ? given.slice(REFS_HEADS.length) : given;
    // `git ls-remote` takes a pattern, this takes a prefix. No branch name can hold a '*', so a
    // pattern would match nothing and read as "nobody works on this".
    if (prefix.includes('*')) {
      throw new BaronError(
        `'prefix' is the start of a branch name, not a pattern: drop the '*' from '${given}'.`,
        'INVALID_PREFIX',
      );
    }
    const heads = (await this.transport.listBranchHeads(prefix))
      // Providers differ in how they treat case; the contract is an exact prefix.
      .filter((head) => head.name.startsWith(prefix))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const listed = heads.slice(0, limit);
    const shas = [...new Set(listed.map((head) => head.sha))];
    const commits = new Map(
      (shas.length === 0 ? [] : await this.transport.readCommits(shas)).map((c) => [c.sha, c]),
    );
    const unknown = listed.filter((head) => !commits.has(head.sha));
    if (unknown.length > 0) {
      this.logger.warn(
        `'${this.manifest.provider}' returned no head commit for ${unknown.map((h) => h.name).join(', ')}: ` +
          'the author and date of these branches are unknown.',
      );
    }
    return {
      branches: listed.map(({ name, sha }) => {
        const commit = commits.get(sha);
        return {
          name,
          sha,
          author: commit?.author,
          authorName: commit?.authorName,
          authorEmail: commit?.authorEmail,
          committedAt: commit?.committedAt,
        };
      }),
      truncated: heads.length > limit,
    };
  }

  async addPullRequestThread(pullRequestId: string, body: string): Promise<PullRequestThread> {
    if (!this.manifest.scm.pullRequestThreads) {
      // Provider lacks first-class PR threads: negotiate rather than failing with a raw error.
      resolveCapabilityGap(
        false,
        'pullRequestThreads',
        this.manifest.provider,
        this.gapPolicy,
        this.logger,
      );
    }
    const native = await this.transport.addPullRequestThread(pullRequestId, body);
    return { id: native.id, url: native.url };
  }
}
