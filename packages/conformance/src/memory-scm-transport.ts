import {
  AUTO_COMPLETE_REFUSED,
  BaronError,
  type ChangedFile,
  type CheckSummary,
  type MergeOptions,
  type NativeBranch,
  type NativePullRequest,
  type NativePullRequestInput,
  type NativePullRequestQuery,
  type NativeThread,
  type PrState,
  type PrStateFilter,
  type PullRequestUpdate,
  type ReviewDecision,
  type ScmTransport,
} from '@zanaat/baron-core';

/**
 * In-memory stand-in for an `scm` transport. Deterministic and network-free so the scm conformance
 * suite (and the MCP/port logic) can be exercised without a live git provider; the live transports
 * are validated separately by gated smoke tests.
 */
export interface MemoryScmTransportOptions {
  /**
   * The check summary every PR reports. Defaults to a single passing check. Overridable because the
   * behavior that matters most here is what a caller does with a rollup it does not like, and a
   * transport that can only ever say 'succeeded' cannot be asked that question.
   */
  readonly checks?: CheckSummary | undefined;
  /**
   * The review decision every PR reports. Defaults to `review_required`, which is what a real
   * repository says when nobody has cast a formal vote — measured against a live Azure project whose
   * merged pull requests come back with an empty `reviewers` array. Overridable for the same reason
   * as `checks`: a transport that can only ever say one thing cannot be asked what a caller does
   * with a decision it should refuse to merge over.
   */
  readonly reviewDecision?: ReviewDecision | undefined;
  /**
   * Whether a PR that names a work item comes back linked to it. Defaults to true. Settable to false
   * because a link that silently fails to land is the defect this flag exists to expose.
   */
  readonly linksIssues?: boolean | undefined;
  /** The files each PR changes, by its source branch; a branch not named here changes `README.md`. */
  readonly files?: Readonly<Record<string, readonly ChangedFile[]>> | undefined;
  /** The checks every PR starts with stale, by name. Defaults to one; re-queuing clears them. */
  readonly staleChecks?: readonly string[] | undefined;
}

const ALL_GREEN: CheckSummary = {
  total: 1,
  succeeded: 1,
  failed: 0,
  pending: 0,
  rollup: 'succeeded',
};

export function createMemoryScmTransport(opts: MemoryScmTransportOptions = {}): ScmTransport {
  let prSeq = 0;
  let threadSeq = 0;
  const prs: NativePullRequest[] = [];
  const branches = new Map<string, NativeBranch>();
  const armed = new Set<string>();
  const stale = new Map<string, readonly string[]>();

  return {
    async createBranch(name: string, fromBranch: string): Promise<NativeBranch> {
      // Idempotent (contract): a second create of the same name returns the existing branch, and
      // reports created:false so callers can tell a real creation from a resume no-op.
      const existing = branches.get(name);
      if (existing !== undefined) return { ...existing, created: false };
      const branch: NativeBranch = {
        name,
        sha: `sha-${fromBranch}->${name}`,
        url: `mem://branch/${name}`,
        created: true,
      };
      branches.set(name, branch);
      return branch;
    },

    async listBranchHeads(prefix: string) {
      return [...branches.values()]
        .filter((branch) => branch.name.startsWith(prefix))
        .map(({ name, sha }) => ({ name, sha }));
    },

    async readCommits(shas: readonly string[]) {
      return shas.map((sha) => ({
        sha,
        author: 'mem-user',
        authorName: 'Mem User',
        authorEmail: 'mem-user@example.test',
        committedAt: '2026-01-01T00:00:00.000Z',
      }));
    },

    async createPullRequest(input: NativePullRequestInput): Promise<NativePullRequest> {
      prSeq += 1;
      const pr: NativePullRequest = {
        id: `mem-pr-${prSeq}`,
        number: String(prSeq),
        title: input.title,
        url: `mem://pr/${prSeq}`,
        sourceBranch: input.sourceBranch,
        targetBranch: input.targetBranch,
        draft: input.draft,
        state: 'open',
        // Like both real providers, an open PR already reports a (trial) merge commit; the port must
        // not pass it on until the PR has merged.
        mergeSha: `sha-trial-${prSeq}`,
        ...(input.linkedIssueKey !== undefined ? { issueLinked: opts.linksIssues ?? true } : {}),
      };
      prs.push(pr);
      return pr;
    },

    async findPullRequestByBranch(
      sourceBranch: string,
      stateFilter: PrStateFilter,
    ): Promise<NativePullRequest | undefined> {
      // Memory PRs are created open; a test drives merged/closed by setting `.state` on the record.
      const forBranch = [...prs].reverse().filter((pr) => pr.sourceBranch === sourceBranch);
      const state = (pr: NativePullRequest): PrState => pr.state ?? 'open';
      return stateFilter === 'all'
        ? forBranch[0]
        : forBranch.find((pr) => state(pr) === stateFilter);
    },

    async listPullRequests(query: NativePullRequestQuery) {
      const matching = [...prs]
        .reverse()
        .filter((pr) => query.state === 'all' || (pr.state ?? 'open') === query.state)
        .filter((pr) => query.targetBranch === undefined || pr.targetBranch === query.targetBranch)
        .map((pr) => ({ ...pr, author: 'mem-user', fromFork: false }));
      return {
        pullRequests: matching.slice(0, query.limit),
        truncated: matching.length > query.limit,
      };
    },

    async listPullRequestFiles(pullRequestId: string) {
      const pr = prs.find((p) => p.id === pullRequestId);
      if (pr === undefined) throw new Error(`memory scm: PR '${pullRequestId}' not found`);
      const files = opts.files?.[pr.sourceBranch] ?? [
        { path: 'README.md', change: 'modified' as const },
      ];
      return { files, truncated: false };
    },

    async addPullRequestThread(pullRequestId: string, _body: string): Promise<NativeThread> {
      threadSeq += 1;
      return {
        id: `mem-thread-${threadSeq}`,
        url: `mem://pr/${pullRequestId}/thread/${threadSeq}`,
      };
    },

    async defaultBranch(): Promise<string> {
      return 'main';
    },

    async markPullRequestReady(pullRequestId: string) {
      const pr = prs.find((p) => p.id === pullRequestId);
      if (pr === undefined) throw new Error(`memory scm: PR '${pullRequestId}' not found`);
      const ready = { ...pr, draft: false };
      prs[prs.indexOf(pr)] = ready;
      return ready;
    },

    async mergePullRequest(pullRequestId: string, _options: MergeOptions) {
      const pr = prs.find((p) => p.id === pullRequestId);
      if (pr === undefined) throw new Error(`memory scm: PR '${pullRequestId}' not found`);
      const sha = `sha-merge-${pullRequestId}`;
      prs[prs.indexOf(pr)] = { ...pr, state: 'merged' as const, mergeSha: sha };
      return { pullRequestId, sha };
    },

    async setAutoComplete(
      pullRequestId: string,
      options: MergeOptions & { readonly enabled: boolean },
    ) {
      const pr = prs.find((p) => p.id === pullRequestId);
      if (pr === undefined || pr.state !== 'open') {
        throw new BaronError(
          `memory scm: PR '${pullRequestId}' is ${pr?.state ?? 'not there'}`,
          AUTO_COMPLETE_REFUSED,
        );
      }
      if (options.enabled) armed.add(pullRequestId);
      else armed.delete(pullRequestId);
      return {
        pullRequestId,
        enabled: armed.has(pullRequestId),
        deleteSourceBranch: options.deleteSourceBranch,
      };
    },

    async requeueStaleChecks(pullRequestId: string) {
      const pr = prs.find((p) => p.id === pullRequestId);
      if (pr === undefined) throw new Error(`memory scm: PR '${pullRequestId}' not found`);
      const names = stale.get(pullRequestId) ?? opts.staleChecks ?? ['memory-build'];
      // Queued again, they are no longer stale: a second call finds nothing to do.
      stale.set(pullRequestId, []);
      return names;
    },

    async reportCheck(pullRequestId: string) {
      if (!prs.some((p) => p.id === pullRequestId)) {
        throw new Error(`memory scm: PR '${pullRequestId}' not found`);
      }
      return { current: true };
    },

    async updatePullRequest(pullRequestId: string, update: PullRequestUpdate) {
      const pr = prs.find((p) => p.id === pullRequestId);
      if (pr === undefined) throw new Error(`memory scm: PR '${pullRequestId}' not found`);
      const changed = { ...pr, ...(update.title !== undefined ? { title: update.title } : {}) };
      prs[prs.indexOf(pr)] = changed;
      return changed;
    },

    async getPullRequestStatus(pullRequestId: string) {
      return {
        id: pullRequestId,
        state: 'open' as const,
        reviewDecision: opts.reviewDecision ?? ('review_required' as const),
        mergeable: true,
        mergeability: 'mergeable' as const,
        checks: opts.checks ?? ALL_GREEN,
        autoComplete: armed.has(pullRequestId),
        url: `mem://pr/${pullRequestId}`,
      };
    },
  };
}
