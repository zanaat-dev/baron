import { CredentialPermissionError } from '@zanaat/baron-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Stub octokit: the conformance suite runs on the in-memory transport, so it cannot see what the
// live adapter actually sends. This asserts the part that was broken in real use — a PR opened with
// no description and no link back to the work item.
const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  getRef: vi.fn(),
  createRef: vi.fn(),
  listMatchingRefs: vi.fn(),
  paginate: vi.fn(),
  prGet: vi.fn(),
  prList: vi.fn(),
  listFiles: vi.fn(),
  pullsUpdate: vi.fn(),
  listReviews: vi.fn(),
  checksListForRef: vi.fn(),
  listSuitesForRef: vi.fn(),
  rerequestSuite: vi.fn(),
  listWorkflowRuns: vi.fn(),
  combinedStatus: vi.fn(),
  createCommitStatus: vi.fn(),
  // By default GitHub records no closing reference; a case that needs one says so.
  // Typed `unknown`: the same mock answers several queries (closing references, a merge commit).
  graphql: vi.fn(
    async (_query: string, _variables?: Record<string, unknown>): Promise<unknown> => ({
      node: { closingIssuesReferences: { nodes: [] as { number: number }[] } },
    }),
  ),
}));

vi.mock('octokit', () => ({
  // biome-ignore lint/complexity/useArrowFunction: vitest 4 calls a mocked class with new, and an arrow function cannot be constructed
  Octokit: vi.fn(function () {
    return {
      // The real client carries hooks; the factory installs a version hook and, for a bound port,
      // a permission-error hook on it.
      hook: { before: vi.fn(), error: vi.fn() },
      graphql: mocks.graphql,
      paginate: mocks.paginate,
      rest: {
        pulls: {
          create: mocks.create,
          get: mocks.prGet,
          list: mocks.prList,
          listFiles: mocks.listFiles,
          update: mocks.pullsUpdate,
          listReviews: mocks.listReviews,
        },
        git: {
          getRef: mocks.getRef,
          createRef: mocks.createRef,
          listMatchingRefs: mocks.listMatchingRefs,
        },
        checks: {
          listForRef: mocks.checksListForRef,
          listSuitesForRef: mocks.listSuitesForRef,
          rerequestSuite: mocks.rerequestSuite,
        },
        actions: { listWorkflowRunsForRepo: mocks.listWorkflowRuns },
        repos: {
          get: vi.fn(),
          getCombinedStatusForRef: mocks.combinedStatus,
          createCommitStatus: mocks.createCommitStatus,
        },
      },
    };
  }),
}));

const { createGithubScmTransport } = await import('./scm.js');

function transport() {
  return createGithubScmTransport({ owner: 'o', repo: 'r', token: 'x' });
}

const CREATED_PR = {
  data: {
    number: 5,
    title: 'fix: something',
    html_url: 'https://example.test/pull/5',
    draft: true,
  },
};

describe('github scm createPullRequest', () => {
  // Each case inspects calls[0], so the recorded calls must not carry over between tests.
  beforeEach(() => vi.clearAllMocks());

  it("links the work item with GitHub's closing keyword and keeps the description", async () => {
    mocks.create.mockResolvedValue(CREATED_PR);
    await transport().createPullRequest({
      title: 'fix: something',
      body: 'What changed and why.',
      sourceBranch: 'bug/3-x',
      targetBranch: 'main',
      draft: true,
      linkedIssueKey: '3',
    });

    const body = mocks.create.mock.calls[0]?.[0]?.body as string;
    // The description survives, and the native keyword is appended — that keyword (not the comment
    // the recipe posts) is what makes GitHub show the PR in the issue and close it on merge.
    expect(body).toContain('What changed and why.');
    expect(body).toContain('Closes #3');
  });

  it('accepts an issue key that already carries the # and does not double it', async () => {
    mocks.create.mockResolvedValue(CREATED_PR);
    await transport().createPullRequest({
      title: 't',
      sourceBranch: 's',
      targetBranch: 'main',
      draft: true,
      linkedIssueKey: '#7',
    });
    expect(mocks.create.mock.calls[0]?.[0]?.body).toBe('Closes #7');
  });

  it('sends no body when there is neither a description nor a linked item', async () => {
    mocks.create.mockResolvedValue(CREATED_PR);
    await transport().createPullRequest({
      title: 't',
      sourceBranch: 's',
      targetBranch: 'main',
      draft: true,
    });
    expect(mocks.create.mock.calls[0]?.[0]?.body).toBeUndefined();
    expect(mocks.graphql).not.toHaveBeenCalled();
  });

  it('reads a closing link back, and reports one GitHub did not record as not linked', async () => {
    mocks.create.mockResolvedValue({ data: { ...CREATED_PR.data, node_id: 'PR_n5' } });
    const refs = (...numbers: number[]) => ({
      node: { closingIssuesReferences: { nodes: numbers.map((number) => ({ number })) } },
    });
    const draft = { title: 't', sourceBranch: 's', targetBranch: 'main', draft: false };

    mocks.graphql.mockResolvedValueOnce(refs(3));
    const linked = await transport().createPullRequest({ ...draft, linkedIssueKey: '3' });
    expect(linked.issueLinked).toBe(true);
    expect(mocks.graphql.mock.calls[0]?.[1]).toEqual({ pr: 'PR_n5' });

    mocks.graphql.mockResolvedValueOnce(refs());
    const unresolved = await transport().createPullRequest({ ...draft, linkedIssueKey: '3' });
    expect(unresolved.issueLinked).toBe(false);

    mocks.graphql.mockRejectedValueOnce(new Error('Resource not accessible'));
    const unread = await transport().createPullRequest({ ...draft, linkedIssueKey: '3' });
    expect(unread.issueLinked).toBe(false);
  });

  it('claims nothing for a relates link, which GitHub keeps only as a mention', async () => {
    mocks.create.mockResolvedValue(CREATED_PR);
    const pr = await transport().createPullRequest({
      title: 't',
      sourceBranch: 's',
      targetBranch: 'main',
      draft: false,
      linkedIssueKey: '3',
      linkedIssueRelation: 'relates',
    });
    expect(pr.issueLinked).toBeUndefined();
    expect(mocks.graphql).not.toHaveBeenCalled();
  });
});

/**
 * A GitHub permission refusal as this transport actually receives it: `createGithubOctokit` turns
 * the 403 into a CredentialPermissionError before any transport code sees it, so the `status` is
 * gone. The tests used to hand the transport the RAW 403 instead, which is why they passed while
 * `task-land` on a private repository died on check-runs instead of falling back.
 */
function forbidden(): CredentialPermissionError {
  return new CredentialPermissionError(
    'github',
    'scm',
    'GET /repos/{owner}/{repo}/commits/{ref}/check-runs',
    'checks=read',
    'Resource not accessible by personal access token',
  );
}

/** The same refusal from a bare octokit, which still carries the status. Both shapes must count. */
function rawForbidden(): Error & { status: number } {
  return Object.assign(new Error('Resource not accessible by personal access token'), {
    status: 403,
  });
}

const OPEN_PR = {
  data: {
    number: 7,
    state: 'open',
    merged: false,
    mergeable: true,
    head: { sha: 'abc123' },
    html_url: 'https://example.test/pull/7',
  },
};

describe('github scm mergeability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listReviews.mockResolvedValue({ data: [] });
    mocks.checksListForRef.mockResolvedValue({ data: { check_runs: [] } });
    mocks.listWorkflowRuns.mockResolvedValue({ data: { workflow_runs: [] } });
    mocks.combinedStatus.mockResolvedValue({ data: { statuses: [] } });
  });

  it.each([
    ['clean', true, 'mergeable'],
    // Failing checks that do not block still merge; the rollup carries the failure.
    ['unstable', true, 'mergeable'],
    ['has_hooks', true, 'mergeable'],
    ['dirty', false, 'conflicts'],
    ['blocked', true, 'blocked_by_policy'],
    // Branch protection requiring an up-to-date branch.
    ['behind', true, 'blocked_by_policy'],
    // Draft and unknown say nothing about the merge; GitHub's boolean does, null meaning computing.
    ['draft', false, 'conflicts'],
    ['draft', true, 'mergeable'],
    ['unknown', null, 'computing'],
  ])('reads mergeable_state %s (mergeable %s) as %s', async (state, mergeable, mergeability) => {
    mocks.prGet.mockResolvedValue({
      data: { ...OPEN_PR.data, mergeable, mergeable_state: state },
    });
    const status = await transport().getPullRequestStatus('7');
    expect(status.mergeability).toBe(mergeability);
  });
});

describe('github scm prStatus when the credential cannot read checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prGet.mockResolvedValue(OPEN_PR);
    mocks.listReviews.mockResolvedValue({ data: [] });
  });

  it('falls back to Actions + commit statuses, which a fine-grained token CAN be granted', async () => {
    // "Checks" is not among the permissions a fine-grained PAT can hold at all, so this 403 is the
    // normal case for a human's token — not an edge case.
    mocks.checksListForRef.mockRejectedValue(forbidden());
    mocks.listWorkflowRuns.mockResolvedValue({
      data: { workflow_runs: [{ status: 'completed', conclusion: 'failure' }] },
    });
    mocks.combinedStatus.mockResolvedValue({ data: { statuses: [] } });

    const status = await transport().getPullRequestStatus('7');
    expect(status.checks.rollup).toBe('failed');
    expect(status.checks.failed).toBe(1);
  });

  it("reports 'unknown' — never 'none' — when nothing is readable", async () => {
    mocks.checksListForRef.mockRejectedValue(forbidden());
    mocks.listWorkflowRuns.mockRejectedValue(forbidden());
    mocks.combinedStatus.mockRejectedValue(forbidden());

    const status = await transport().getPullRequestStatus('7');
    // 'none' would mean "asked, and there is no CI" — a green light to merge. Baron never looked.
    expect(status.checks.rollup).toBe('unknown');
    expect(status.checks.total).toBe(0);
    // One missing permission must not blind the whole call: what the token CAN read still comes back.
    expect(status.state).toBe('open');
    expect(status.mergeable).toBe(true);
  });

  it("reports 'none' when checks ARE readable and there genuinely are none", async () => {
    mocks.checksListForRef.mockResolvedValue({ data: { check_runs: [] } });

    const status = await transport().getPullRequestStatus('7');
    expect(status.checks.rollup).toBe('none');
    expect(mocks.listWorkflowRuns).not.toHaveBeenCalled(); // no needless fallback
  });

  it("a readable-but-empty commit-status view must NOT be read as 'none'", async () => {
    // The false green this whole path exists to prevent. GitHub Actions never writes legacy commit
    // statuses, so reading that API successfully and finding it empty proves nothing about whether a
    // workflow is red. A token holding Commit statuses but not Actions used to land here and get
    // 'none' — "no CI, safe to merge" — while a workflow was failing.
    mocks.checksListForRef.mockRejectedValue(forbidden());
    mocks.listWorkflowRuns.mockRejectedValue(forbidden());
    mocks.combinedStatus.mockResolvedValue({ data: { statuses: [] } });

    const status = await transport().getPullRequestStatus('7');
    expect(status.checks.rollup).toBe('unknown');
    expect(status.checks.rollup).not.toBe('none');
    // And it names WHY, so an unexplained 'unknown' is not mistaken for a broken integration.
    expect(status.checks.unreadable).toEqual(['check-runs', 'actions-runs']);
  });

  it('a definite failure stays definite even when the view is partial', async () => {
    mocks.checksListForRef.mockRejectedValue(forbidden());
    mocks.listWorkflowRuns.mockRejectedValue(forbidden());
    mocks.combinedStatus.mockResolvedValue({ data: { statuses: [{ state: 'failure' }] } });

    const status = await transport().getPullRequestStatus('7');
    expect(status.checks.rollup).toBe('failed');
  });

  it('falls back from check-runs to workflow runs whichever shape the 403 arrives in', async () => {
    // The translated shape (what the wrapped octokit throws) and the raw one (a bare client) are
    // both "this credential may not look": a fine-grained token on a private repository gets the
    // first on check-runs and reads Actions fine, and must land on 'succeeded', not on an error.
    for (const refusal of [forbidden(), rawForbidden()]) {
      mocks.checksListForRef.mockRejectedValue(refusal);
      mocks.listWorkflowRuns.mockResolvedValue({
        data: { workflow_runs: [{ status: 'completed', conclusion: 'success' }] },
      });
      mocks.combinedStatus.mockResolvedValue({ data: { statuses: [] } });

      const status = await transport().getPullRequestStatus('7');
      expect(status.checks.rollup).toBe('succeeded');
      expect(status.checks.unreadable).toEqual(['check-runs']);
    }
  });

  it('reports a green check run as succeeded when check-runs IS readable', async () => {
    // Guards the happy path: a credential that can read check runs must see them, not fall through.
    mocks.checksListForRef.mockResolvedValue({
      data: { check_runs: [{ status: 'completed', conclusion: 'success' }] },
    });

    const status = await transport().getPullRequestStatus('7');
    expect(status.checks.rollup).toBe('succeeded');
    expect(status.checks.total).toBe(1);
    expect(status.checks.unreadable).toBeUndefined();
  });

  it('surfaces a non-permission failure instead of swallowing it as unknown', async () => {
    mocks.checksListForRef.mockRejectedValue(
      Object.assign(new Error('server error'), { status: 500 }),
    );
    await expect(transport().getPullRequestStatus('7')).rejects.toThrow('server error');
  });
});

// Closing is the strongest thing a PR can say about an item, and it was said unconditionally — so a
// spike, a partial change, or the first of several PRs serving one item all closed it on merge.
describe('github PR issue link relation', () => {
  beforeEach(() => {
    mocks.create.mockReset();
    mocks.create.mockResolvedValue(CREATED_PR);
  });

  const bodyOf = () => (mocks.create.mock.calls[0]?.[0] as { body?: string }).body ?? '';

  it('closes by default, which is what every caller got before', async () => {
    await transport().createPullRequest({
      title: 't',
      sourceBranch: 'feature/x',
      targetBranch: 'main',
      draft: false,
      linkedIssueKey: '12',
    });
    expect(bodyOf()).toContain('Closes #12');
  });

  it('references without closing when the caller says relates', async () => {
    await transport().createPullRequest({
      title: 't',
      sourceBranch: 'feature/x',
      targetBranch: 'main',
      draft: false,
      linkedIssueKey: '12',
      linkedIssueRelation: 'relates',
    });
    const body = bodyOf();
    expect(body).toContain('Refs #12');
    // The distinction is the whole point: GitHub only auto-closes on a closing keyword.
    expect(body).not.toContain('Closes');
  });

  it('links nothing when there is no key, whatever the relation says', async () => {
    await transport().createPullRequest({
      title: 't',
      sourceBranch: 'feature/x',
      targetBranch: 'main',
      draft: false,
      linkedIssueRelation: 'relates',
    });
    expect(bodyOf()).not.toContain('#');
  });
});

// The failure that produced this guard: a PR opened with relation `relates` whose description said
// "Does not close #62" closed #62 one second after the merge. GitHub reads the keyword, not the
// sentence — and Baron composed that body while holding the caller's `relates` instruction.
describe('github PR body contradicting the relation', () => {
  beforeEach(() => {
    mocks.create.mockReset();
    mocks.create.mockResolvedValue(CREATED_PR);
  });

  const open = (body: string, linkedIssueKey = '62') =>
    transport().createPullRequest({
      title: 't',
      sourceBranch: 'feature/x',
      targetBranch: 'main',
      draft: false,
      linkedIssueKey,
      linkedIssueRelation: 'relates',
      body,
    });

  it('refuses the exact sentence that caused this, negation and all', async () => {
    await expect(open('Does not close #62: the migration is still to do.')).rejects.toMatchObject({
      code: 'PR_LINK_CONTRADICTION',
    });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('quotes the offending phrase and says both ways out', async () => {
    await expect(open('This fixes #62 partially.')).rejects.toThrow(/fixes #62/i);
    await expect(open('This fixes #62 partially.')).rejects.toThrow(/linkedIssueRelation/);
  });

  it('catches every keyword GitHub honours', async () => {
    for (const phrase of [
      'close #62',
      'closes #62',
      'closed #62',
      'fix #62',
      'fixed #62',
      'resolve #62',
      'resolves #62',
    ]) {
      await expect(open(`Note: ${phrase} eventually.`), phrase).rejects.toMatchObject({
        code: 'PR_LINK_CONTRADICTION',
      });
    }
  });

  it('leaves a body describing OTHER work alone', async () => {
    // "closes #12" while linking #62 is a description of other work, not a contradiction.
    await open('Also closes #12 as a side effect.');
    expect((mocks.create.mock.calls[0]?.[0] as { body: string }).body).toContain('Refs #62');
  });

  it('does not police a body when the caller asked to close', async () => {
    await transport().createPullRequest({
      title: 't',
      sourceBranch: 'feature/x',
      targetBranch: 'main',
      draft: false,
      linkedIssueKey: '62',
      body: 'This closes #62.',
    });
    expect(mocks.create).toHaveBeenCalled();
  });
});

describe('github scm findPullRequestByBranch', () => {
  beforeEach(() => vi.clearAllMocks());

  const listed = (mergedAt: string | null) => ({
    data: [
      {
        number: 288,
        title: 'feat: read an item comments',
        html_url: 'https://example.test/pull/288',
        state: mergedAt === null ? 'open' : 'closed',
        merged_at: mergedAt,
        draft: false,
        base: { ref: 'main' },
        // What the pinned REST version returns: no merge_commit_sha at all (found live).
      },
    ],
  });

  it('reads the merge commit of a merged PR through GraphQL, which REST no longer returns', async () => {
    mocks.prList.mockResolvedValue(listed('2026-10-12T09:53:06Z'));
    mocks.graphql.mockResolvedValueOnce({
      repository: { pullRequest: { mergeCommit: { oid: '502364e' } } },
    });
    const pr = await transport().findPullRequestByBranch('task/237-x', 'all');
    expect(pr).toMatchObject({
      number: '288',
      targetBranch: 'main',
      state: 'merged',
      mergeSha: '502364e',
    });
    expect(mocks.graphql.mock.calls[0]?.[1]).toEqual({ owner: 'o', repo: 'r', pr: 288 });
  });

  it('spends no call on the merge commit of a PR that has not merged', async () => {
    mocks.prList.mockResolvedValue(listed(null));
    const pr = await transport().findPullRequestByBranch('task/237-x', 'open');
    expect(pr).toMatchObject({ state: 'open', mergeSha: undefined });
    expect(mocks.graphql).not.toHaveBeenCalled();
  });
});

describe('github scm branches', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks for the refs under the prefix, every page of them, and names them as branches', async () => {
    mocks.paginate.mockResolvedValueOnce([
      { ref: 'refs/heads/feature/1-a', object: { sha: 's1' } },
      { ref: 'refs/heads/feature/2-b', object: { sha: 's2' } },
    ]);
    expect(await transport().listBranchHeads('feature/')).toEqual([
      { name: 'feature/1-a', sha: 's1' },
      { name: 'feature/2-b', sha: 's2' },
    ]);
    expect(mocks.paginate).toHaveBeenCalledWith(mocks.listMatchingRefs, {
      owner: 'o',
      repo: 'r',
      ref: 'heads/feature/',
    });
  });

  it('reads a hundred commits a call and skips one GitHub does not have', async () => {
    const commit = (oid: string) => ({
      oid,
      committedDate: '2026-10-06T12:00:00Z',
      author: { name: 'Kim', email: 'kim@example.test', user: { login: 'kim' } },
    });
    mocks.graphql.mockImplementation(async (_query, { owner, repo, ...oids } = {}) => ({
      repository: Object.fromEntries(
        Object.entries(oids).map(([alias, oid]) => [
          alias,
          oid === 's7' ? null : commit(String(oid)),
        ]),
      ),
    }));
    const commits = await transport().readCommits(Array.from({ length: 101 }, (_, i) => `s${i}`));
    expect(mocks.graphql).toHaveBeenCalledTimes(2);
    expect(commits).toHaveLength(100);
    expect(commits[0]).toEqual({
      sha: 's0',
      author: 'kim',
      authorName: 'Kim',
      authorEmail: 'kim@example.test',
      committedAt: '2026-10-06T12:00:00.000Z',
    });
  });

  it('leaves the account out when the email belongs to none', async () => {
    mocks.graphql.mockResolvedValueOnce({
      repository: {
        c0: {
          oid: 's1',
          committedDate: '2026-10-06T12:00:00Z',
          author: { name: 'Lee', email: 'lee@localhost', user: null },
        },
      },
    });
    const [commit] = await transport().readCommits(['s1']);
    expect(commit).toMatchObject({ authorName: 'Lee', authorEmail: 'lee@localhost' });
    expect(commit?.author).toBeUndefined();
  });

  it("names a bot by its noreply address, as the bot's pull requests do", async () => {
    mocks.graphql.mockResolvedValueOnce({
      repository: {
        c0: {
          oid: 's1',
          committedDate: '2026-10-06T12:00:00Z',
          author: {
            name: 'my-agent[bot]',
            email: '123+my-agent[bot]@users.noreply.github.com',
            user: null,
          },
        },
      },
    });
    expect((await transport().readCommits(['s1']))[0]?.author).toBe('my-agent[bot]');
  });
});

describe('github scm listPullRequests', () => {
  beforeEach(() => vi.clearAllMocks());

  const pr = (number: number, over: Record<string, unknown> = {}) => ({
    number,
    title: `PR ${number}`,
    html_url: `https://example.test/pull/${number}`,
    state: 'open',
    merged_at: null,
    draft: false,
    user: { login: 'kim' },
    head: { ref: `feature/${number}`, repo: { full_name: 'o/r' } },
    base: { ref: 'main', repo: { full_name: 'o/r' } },
    ...over,
  });
  const page = (from: number, count: number) => ({
    data: Array.from({ length: count }, (_, i) => pr(from - i)),
  });

  it('reads every page and says the list is whole', async () => {
    mocks.prList.mockResolvedValueOnce(page(130, 100)).mockResolvedValueOnce(page(30, 30));
    const list = await transport().listPullRequests({ state: 'open', limit: 1000 });
    expect(list.pullRequests).toHaveLength(130);
    expect(list.truncated).toBe(false);
    expect(mocks.prList.mock.calls.map(([q]) => q.page)).toEqual([1, 2]);
    expect(list.pullRequests[0]).toMatchObject({ author: 'kim', fromFork: false, state: 'open' });
  });

  it('is cut only when one more matches, not when exactly the limit does', async () => {
    mocks.prList.mockResolvedValue(page(3, 3));
    const list = (limit: number) => transport().listPullRequests({ state: 'open', limit });
    expect(await list(3)).toMatchObject({ truncated: false });
    expect(await list(2)).toMatchObject({ truncated: true, pullRequests: { length: 2 } });
  });

  it('tells merged from closed, which GitHub lists as one', async () => {
    const merged = pr(2, { state: 'closed', merged_at: '2026-10-12T09:53:06Z' });
    mocks.prList.mockResolvedValue({ data: [merged, pr(1, { state: 'closed' })] });
    const numbers = async (state: 'merged' | 'closed') =>
      (await transport().listPullRequests({ state, limit: 10 })).pullRequests.map((p) => p.number);
    expect(await numbers('merged')).toEqual(['2']);
    expect(await numbers('closed')).toEqual(['1']);
    expect(mocks.prList.mock.calls[0]?.[0].state).toBe('closed');
    // A merge commit costs a call per PR, so a list never asks for it.
    expect(mocks.graphql).not.toHaveBeenCalled();
  });

  it("marks a fork's pull request, also when the fork is gone", async () => {
    const fork = pr(2, { head: { ref: 'main', repo: { full_name: 'someone/r' } } });
    mocks.prList.mockResolvedValue({ data: [fork, pr(1, { head: { ref: 'main', repo: null } })] });
    const list = await transport().listPullRequests({ state: 'open', limit: 10 });
    expect(list.pullRequests.map((p) => p.fromFork)).toEqual([true, true]);
  });
});

describe('github scm listPullRequestFiles', () => {
  beforeEach(() => vi.clearAllMocks());

  it('normalizes the change and keeps the old path of a renamed file', async () => {
    mocks.listFiles.mockResolvedValue({
      data: [
        { filename: 'a.ts', status: 'added' },
        { filename: 'b.ts', status: 'removed' },
        { filename: 'new.ts', status: 'renamed', previous_filename: 'old.ts' },
        { filename: 'c.ts', status: 'something-new' },
      ],
    });
    expect(await transport().listPullRequestFiles('7')).toEqual({
      files: [
        { path: 'a.ts', change: 'added' },
        { path: 'b.ts', change: 'deleted' },
        { path: 'new.ts', change: 'renamed', previousPath: 'old.ts' },
        { path: 'c.ts', change: 'unknown' },
      ],
      truncated: false,
    });
  });

  it("stops at GitHub's own limit of 3000 files and says so", async () => {
    const full = {
      data: Array.from({ length: 100 }, (_, i) => ({ filename: `${i}`, status: 'modified' })),
    };
    mocks.listFiles.mockResolvedValue(full);
    const { files, truncated } = await transport().listPullRequestFiles('7');
    expect(files).toHaveLength(3000);
    expect(truncated).toBe(true);
    expect(mocks.listFiles).toHaveBeenCalledTimes(30);
  });
});

describe('github scm setAutoComplete', () => {
  beforeEach(() => vi.clearAllMocks());

  const pr = (mergeMethod: string | null, over: Record<string, unknown> = {}) => ({
    repository: {
      deleteBranchOnMerge: false,
      autoMergeAllowed: true,
      pullRequest: {
        id: 'PR_n7',
        state: 'OPEN',
        autoMergeRequest: mergeMethod === null ? null : { mergeMethod },
      },
      ...over,
    },
  });
  /** The names of the mutations sent after the read. */
  const mutations = () =>
    mocks.graphql.mock.calls.slice(1).map(([text]) => /\{ (\w+)\(/.exec(String(text))?.[1]);

  it('arms with the asked method and reports that the repository keeps the branch', async () => {
    mocks.graphql.mockResolvedValueOnce(pr(null)).mockResolvedValueOnce({});
    expect(await transport().setAutoComplete('7', { enabled: true, strategy: 'squash' })).toEqual({
      pullRequestId: '7',
      enabled: true,
      deleteSourceBranch: false,
    });
    expect(mutations()).toEqual(['enablePullRequestAutoMerge']);
    expect(mocks.graphql.mock.calls[1]?.[1]).toEqual({ pr: 'PR_n7', method: 'SQUASH' });
  });

  it('writes nothing when it is already so, and arms again for another method', async () => {
    mocks.graphql.mockResolvedValueOnce(pr('SQUASH'));
    await transport().setAutoComplete('7', { enabled: true });
    expect(mutations()).toEqual([]);
    vi.clearAllMocks();
    mocks.graphql.mockResolvedValueOnce(pr(null));
    await transport().setAutoComplete('7', { enabled: false });
    expect(mutations()).toEqual([]);
    vi.clearAllMocks();
    mocks.graphql
      .mockResolvedValueOnce(pr('MERGE'))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    await transport().setAutoComplete('7', { enabled: true, strategy: 'squash' });
    expect(mutations()).toEqual(['disablePullRequestAutoMerge', 'enablePullRequestAutoMerge']);
  });

  it("refuses with the reason: the repository's setting, the state, or GitHub's own words", async () => {
    const refused = (message: string) =>
      expect(transport().setAutoComplete('7', { enabled: true })).rejects.toMatchObject({
        code: 'AUTO_COMPLETE_REFUSED',
        message: expect.stringContaining(message),
      });
    mocks.graphql.mockResolvedValueOnce(pr(null, { autoMergeAllowed: false }));
    await refused('Allow auto-merge');
    mocks.graphql.mockResolvedValueOnce(pr(null, { pullRequest: { id: 'x', state: 'MERGED' } }));
    await refused('it is merged');
    mocks.graphql
      .mockResolvedValueOnce(pr(null))
      .mockRejectedValueOnce(new Error('Pull request is in clean status'));
    await refused('clean status');
  });

  it('updates only the text it is given', async () => {
    mocks.pullsUpdate.mockResolvedValue({
      data: { ...CREATED_PR.data, state: 'open', head: { ref: 'a' }, base: { ref: 'main' } },
    });
    await transport().updatePullRequest('5', { body: 'after review' });
    expect(mocks.pullsUpdate).toHaveBeenCalledWith({
      owner: 'o',
      repo: 'r',
      pull_number: 5,
      body: 'after review',
    });
  });
});

describe('github scm re-queue stale checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prGet.mockResolvedValue({ data: { number: 5, head: { sha: 'abc123' } } });
    mocks.rerequestSuite.mockResolvedValue({});
  });

  const suite = (id: number, status: string, conclusion: string | null, app = `App ${id}`) => ({
    id,
    status,
    conclusion,
    app: { name: app },
  });

  it("re-requests the suites of the PR's head that ended without passing, and only those", async () => {
    mocks.listSuitesForRef.mockResolvedValue({
      data: {
        check_suites: [
          suite(1, 'completed', 'failure', 'CI'),
          suite(2, 'completed', 'success'),
          suite(3, 'in_progress', null),
          suite(4, 'completed', 'timed_out', 'Lint'),
          suite(5, 'completed', 'action_required'),
          suite(6, 'completed', 'neutral'),
        ],
      },
    });
    expect(await transport().requeueStaleChecks('5')).toEqual(['CI', 'Lint']);
    expect(mocks.listSuitesForRef.mock.calls[0]?.[0]).toMatchObject({ ref: 'abc123' });
    expect(mocks.rerequestSuite.mock.calls.map((c) => c[0].check_suite_id)).toEqual([1, 4]);
  });

  it('says what it already re-requested when GitHub refuses a later suite', async () => {
    mocks.listSuitesForRef.mockResolvedValue({
      data: {
        check_suites: [suite(1, 'completed', 'failure', 'CI'), suite(4, 'completed', 'failure')],
      },
    });
    mocks.rerequestSuite.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('nope'));
    await expect(transport().requeueStaleChecks('5')).rejects.toMatchObject({
      code: 'REQUEUE_REFUSED',
      message: expect.stringContaining('Re-queued CI'),
    });
  });

  it('refuses a partial view of the suites rather than call it "nothing stale"', async () => {
    mocks.listSuitesForRef.mockResolvedValue({
      data: { total_count: 150, check_suites: [suite(2, 'completed', 'success')] },
    });
    await expect(transport().requeueStaleChecks('5')).rejects.toMatchObject({
      code: 'CHECK_SUITES_TRUNCATED',
    });
  });

  it('re-requests a still-failed suite on every call, which is why callers must bound it', async () => {
    mocks.listSuitesForRef.mockResolvedValue({
      data: { check_suites: [suite(1, 'completed', 'failure')] },
    });
    await transport().requeueStaleChecks('5');
    await transport().requeueStaleChecks('5');
    expect(mocks.rerequestSuite).toHaveBeenCalledTimes(2);
  });

  it('queues nothing when nothing failed', async () => {
    mocks.listSuitesForRef.mockResolvedValue({
      data: { check_suites: [suite(2, 'completed', 'success')] },
    });
    expect(await transport().requeueStaleChecks('5')).toEqual([]);
    expect(mocks.rerequestSuite).not.toHaveBeenCalled();
  });
});

describe('GitHub reportCheck', () => {
  const commit = 'a'.repeat(40);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createCommitStatus.mockResolvedValue({});
    mocks.prGet.mockResolvedValue({ data: { number: 5, head: { sha: commit } } });
  });

  it('writes a commit status on the checked commit', async () => {
    const result = await transport().reportCheck('5', {
      name: 'ci/tests',
      state: 'failed',
      commit,
      description: '2 tests failed',
      url: 'https://ci.example.com/7',
    });
    expect(result).toEqual({ current: true });
    expect(mocks.createCommitStatus.mock.calls[0]?.[0]).toMatchObject({
      sha: commit,
      state: 'failure',
      context: 'ci/tests',
      description: '2 tests failed',
      target_url: 'https://ci.example.com/7',
    });
  });

  it('says the result is for an old commit when the branch moved on', async () => {
    mocks.prGet.mockResolvedValue({ data: { number: 5, head: { sha: 'b'.repeat(40) } } });
    const report = { name: 'ci/tests', state: 'succeeded' as const, commit };
    expect(await transport().reportCheck('5', report)).toEqual({ current: false });
    expect(mocks.createCommitStatus.mock.calls[0]?.[0]).toMatchObject({ sha: commit });
  });

  it('cuts a description GitHub would refuse', async () => {
    await transport().reportCheck('5', {
      name: 'ci/tests',
      state: 'pending',
      commit,
      description: 'x'.repeat(200),
    });
    const sent = mocks.createCommitStatus.mock.calls[0]?.[0].description as string;
    expect(sent).toHaveLength(140);
    expect(sent.endsWith('…')).toBe(true);
  });
});
