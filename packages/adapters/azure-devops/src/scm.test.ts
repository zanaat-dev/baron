import { beforeEach, describe, expect, it, vi } from 'vitest';

// Stub the Azure SDK: like the GitHub counterpart, this covers what the conformance suite (in-memory)
// structurally cannot — the description the live adapter actually sends, including the native
// work-item mention that makes Azure associate the PR with the item.
const mocks = vi.hoisted(() => ({
  createPullRequest: vi.fn(),
  getPullRequestById: vi.fn(),
  getPullRequestWorkItemRefs: vi.fn(),
  updatePullRequest: vi.fn(),
  getPullRequests: vi.fn(),
  getRefs: vi.fn(),
  getCommitsBatch: vi.fn(),
  getPullRequestIterations: vi.fn(),
  createPullRequestIterationStatus: vi.fn(),
  getPullRequestIterationChanges: vi.fn(),
  getPolicyEvaluations: vi.fn(),
  requeueEvaluation: vi.fn(),
  connect: vi.fn(),
}));

vi.mock('azure-devops-node-api', () => ({
  // biome-ignore lint/complexity/useArrowFunction: vitest 4 calls a mocked class with new, and an arrow function cannot be constructed
  WebApi: vi.fn(function () {
    return {
      connect: mocks.connect,
      getGitApi: async () => ({
        createPullRequest: mocks.createPullRequest,
        getPullRequestById: mocks.getPullRequestById,
        getPullRequestWorkItemRefs: mocks.getPullRequestWorkItemRefs,
        updatePullRequest: mocks.updatePullRequest,
        getPullRequests: mocks.getPullRequests,
        getRefs: mocks.getRefs,
        getCommitsBatch: mocks.getCommitsBatch,
        getPullRequestIterations: mocks.getPullRequestIterations,
        createPullRequestIterationStatus: mocks.createPullRequestIterationStatus,
        getPullRequestIterationChanges: mocks.getPullRequestIterationChanges,
      }),
      getPolicyApi: async () => ({
        rest: { get: mocks.getPolicyEvaluations, update: mocks.requeueEvaluation },
      }),
    };
  }),
  getPersonalAccessTokenHandler: vi.fn(() => ({})),
}));

const { createAzureDevOpsScmTransport } = await import('./scm.js');

function transport() {
  return createAzureDevOpsScmTransport({
    organization: 'org',
    project: 'proj',
    repository: 'repo',
    token: 'x',
  });
}

describe('azure scm createPullRequest', () => {
  // Each case inspects calls[0], so recorded calls must not carry over between tests.
  beforeEach(() => vi.clearAllMocks());

  it('links the work item through workItemRefs, mentions it in the description, and reads the link back', async () => {
    mocks.createPullRequest.mockResolvedValue({ pullRequestId: 9, title: 't', isDraft: true });
    mocks.getPullRequestWorkItemRefs.mockResolvedValue([{ id: '1488', url: 'u' }]);
    const pr = await transport().createPullRequest({
      title: 't',
      body: 'What changed and why.',
      sourceBranch: 'bug/1488-x',
      targetBranch: 'dev',
      draft: true,
      linkedIssueKey: 'AB#1488',
    });

    const sent = mocks.createPullRequest.mock.calls[0]?.[0];
    expect(sent?.workItemRefs).toEqual([{ id: '1488' }]);
    expect(sent?.description).toContain('What changed and why.');
    expect(sent?.description).toContain('AB#1488');
    expect(mocks.getPullRequestWorkItemRefs).toHaveBeenCalledWith('repo', 9, 'proj');
    expect(pr.issueLinked).toBe(true);
  });

  it('reports a link that did not land, and one it could not confirm, as not linked', async () => {
    mocks.createPullRequest.mockResolvedValue({ pullRequestId: 11, title: 't', isDraft: false });
    mocks.getPullRequestWorkItemRefs.mockResolvedValueOnce([]);
    const missing = await transport().createPullRequest({
      title: 't',
      sourceBranch: 's',
      targetBranch: 'dev',
      draft: false,
      linkedIssueKey: '7',
    });
    expect(missing.issueLinked).toBe(false);

    mocks.getPullRequestWorkItemRefs.mockRejectedValueOnce(new Error('TF401019'));
    const unread = await transport().createPullRequest({
      title: 't',
      sourceBranch: 's',
      targetBranch: 'dev',
      draft: false,
      linkedIssueKey: '7',
    });
    expect(unread.issueLinked).toBe(false);
  });

  it('omits the description entirely when there is nothing to say', async () => {
    mocks.createPullRequest.mockResolvedValue({ pullRequestId: 10, title: 't', isDraft: true });
    await transport().createPullRequest({
      title: 't',
      sourceBranch: 's',
      targetBranch: 'dev',
      draft: true,
    });
    expect(mocks.createPullRequest.mock.calls[0]?.[0]?.description).toBeUndefined();
    expect(mocks.createPullRequest.mock.calls[0]?.[0]?.workItemRefs).toBeUndefined();
    expect(mocks.getPullRequestWorkItemRefs).not.toHaveBeenCalled();
  });
});

/**
 * Azure's PR "checks" are branch-policy evaluations on a separate API, and for a long time this
 * adapter did not read them: every rollup came back `unknown`, so task-land's never-land-red guard
 * had nothing to look at on Azure and every land there passed through a warning instead of a gate.
 *
 * The status values are the REST API's own strings, read raw: the SDK's enum knows six of them and
 * turns any other into `queued`. The API is preview-only (`7.1-preview.1`), which no amount of
 * reading the types tells you.
 */
describe('azure scm branch-policy evaluations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPullRequestById.mockResolvedValue({
      pullRequestId: 9,
      status: 1,
      reviewers: [],
      repository: { project: { id: 'project-guid' } },
    });
  });

  const evaluation = (status: string, isEnabled = true, displayName = 'Build') => ({
    status,
    context: undefined as { isExpired?: boolean } | undefined,
    configuration: { isEnabled, isBlocking: true, type: { displayName } },
  });
  const evaluations = (...value: ReturnType<typeof evaluation>[]) => ({
    statusCode: 200,
    result: { value },
  });

  it('counts an approved policy as a passing check', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(evaluations(evaluation('approved')));
    const status = await transport().getPullRequestStatus('9');
    expect(status.checks.rollup).toBe('succeeded');
    expect(status.checks.total).toBe(1);
    expect(status.checks.succeeded).toBe(1);
    expect(status.checks.remedy).toBeUndefined();
    // The artifact id must carry the project GUID: a project NAME returns an empty list rather than
    // an error, which would read as "no policies" — the exact false green this path exists to avoid.
    const url = decodeURIComponent(mocks.getPolicyEvaluations.mock.calls[0]?.[0] as string);
    expect(url).toContain('vstfs:///CodeReview/CodeReviewId/project-guid/9');
    expect(url).toContain('api-version=7.1-preview.1');
  });

  it('goes red on a rejected policy and on a broken one', async () => {
    for (const status of ['rejected', 'broken']) {
      mocks.getPolicyEvaluations.mockResolvedValue(evaluations(evaluation(status)));
      const result = await transport().getPullRequestStatus('9');
      expect(result.checks.rollup, `status ${status}`).toBe('failed');
      expect(result.checks.failed).toBe(1);
    }
  });

  it('is pending while a policy is queued or running', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(
      evaluations(evaluation('approved'), evaluation('running'), evaluation('queued')),
    );
    const status = await transport().getPullRequestStatus('9');
    expect(status.checks.rollup).toBe('pending');
    expect(status.checks.pending).toBe(2);
  });

  // Measured on a live project (Beetegre-V2 PR #2169): the build succeeded, its policy expired when
  // the target branch moved, and the PR sat with auto-complete armed. The SDK read that as `queued`,
  // so task-land said "wait" about something Azure never re-runs on its own.
  it('counts an expired policy as failed and says to re-queue it, never as pending', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(
      evaluations(evaluation('approved', true, 'Required reviewers'), evaluation('expired')),
    );
    const status = await transport().getPullRequestStatus('9');
    expect(status.checks.rollup).toBe('failed');
    expect(status.checks.failed).toBe(1);
    expect(status.checks.pending).toBe(0);
    expect(status.checks.remedy).toContain('Build expired');
    expect(status.checks.remedy).toContain('Re-queue');
  });

  it('counts a queued policy flagged context.isExpired as failed, not pending', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(
      evaluations({ ...evaluation('queued'), context: { isExpired: true } }),
    );
    const status = await transport().getPullRequestStatus('9');
    expect(status.checks.rollup).toBe('failed');
    expect(status.checks.pending).toBe(0);
    expect(status.checks.remedy).toContain('Build expired');
  });

  it('keeps a queued policy that has not expired pending', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(
      evaluations({ ...evaluation('queued'), context: { isExpired: false } }),
    );
    expect((await transport().getPullRequestStatus('9')).checks.rollup).toBe('pending');
  });

  it('counts a status it does not recognise as not passing, and names it', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(evaluations(evaluation('somethingNew')));
    const status = await transport().getPullRequestStatus('9');
    expect(status.checks.rollup).toBe('failed');
    expect(status.checks.remedy).toContain("'somethingNew'");
  });

  it('ignores a policy that is switched off, and one that does not apply', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(
      evaluations(evaluation('rejected', false), evaluation('notApplicable')),
    );
    const status = await transport().getPullRequestStatus('9');
    // Neither can block a merge, so counting them would stop a land nothing is stopping.
    expect(status.checks.rollup).toBe('none');
    expect(status.checks.total).toBe(0);
  });

  it("says 'none' when the repository has no policies, which is not the same as not looking", async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(evaluations());
    const status = await transport().getPullRequestStatus('9');
    expect(status.checks.rollup).toBe('none');
    expect(status.checks.unreadable).toBeUndefined();
  });

  it("says 'unknown' when the evaluations come back empty-handed with a 404", async () => {
    mocks.getPolicyEvaluations.mockResolvedValue({ statusCode: 404, result: null });
    const status = await transport().getPullRequestStatus('9');
    expect(status.checks.rollup).toBe('unknown');
    expect(status.checks.remedy).toContain('HTTP 404');
  });

  it("says 'unknown' with a remedy when the policies cannot be read at all", async () => {
    mocks.getPolicyEvaluations.mockRejectedValue(new Error('403 Forbidden'));
    const status = await transport().getPullRequestStatus('9');
    // Never 'none' on a failure: that would tell a caller the merge is unblocked by CI when Baron
    // simply could not look — the false green the whole summary is shaped to prevent.
    expect(status.checks.rollup).toBe('unknown');
    expect(status.checks.unreadable).toEqual(['policy-evaluations']);
    expect(status.checks.remedy).toContain('403 Forbidden');
  });
});

/**
 * Azure's trial-merge status has six values and the old boolean kept two: queued, a policy refusal
 * and a failure all read as "not computed", and a caller had no way to tell waiting from stopping.
 */
describe('azure scm mergeability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPolicyEvaluations.mockResolvedValue({ statusCode: 200, result: { value: [] } });
  });

  // PullRequestAsyncStatus, by value: the SDK enum is real here, only the client is stubbed.
  it.each([
    [3, 'mergeable', true],
    [2, 'conflicts', false],
    [1, 'computing', undefined],
    [4, 'blocked_by_policy', undefined],
    [5, 'failed', undefined],
    [0, 'unknown', undefined],
    [undefined, 'unknown', undefined],
  ])('reads mergeStatus %s as %s', async (mergeStatus, mergeability, mergeable) => {
    mocks.getPullRequestById.mockResolvedValue({
      pullRequestId: 9,
      status: 1,
      mergeStatus,
      reviewers: [],
      repository: { project: { id: 'project-guid' } },
    });
    const status = await transport().getPullRequestStatus('9');
    expect(status.mergeability).toBe(mergeability);
    expect(status.mergeable).toBe(mergeable);
  });
});

describe('azure scm mergePullRequest', () => {
  beforeEach(() => vi.clearAllMocks());

  const ACTIVE = 1;
  const ABANDONED = 2;
  const COMPLETED = 3;

  function patient() {
    const waits: number[] = [];
    const t = createAzureDevOpsScmTransport({
      organization: 'org',
      project: 'proj',
      repository: 'repo',
      token: 'x',
      completionTimeoutMs: 5000,
      completionPollMs: 1000,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    return { t, waits };
  }

  it('waits for Azure to finish completing the PR instead of judging the PATCH response', async () => {
    // Found live: the completion PATCH answers with the PR still Active (status 1) and the merge
    // lands about 1.6 s later. Reading the answer as the verdict reported a real merge as failed.
    mocks.getPullRequestById
      .mockResolvedValueOnce({ status: ACTIVE, lastMergeSourceCommit: { commitId: 'src' } })
      .mockResolvedValueOnce({ status: ACTIVE })
      .mockResolvedValueOnce({ status: COMPLETED, lastMergeCommit: { commitId: 'merged-sha' } });
    mocks.updatePullRequest.mockResolvedValue({ status: ACTIVE });
    const { t, waits } = patient();
    const result = await t.mergePullRequest('2436', {
      strategy: 'squash',
      deleteSourceBranch: true,
    });
    expect(result).toEqual({ pullRequestId: '2436', sha: 'merged-sha' });
    expect(waits).toEqual([1000, 1000]);
    // One read before the PATCH (for the source commit), two while waiting.
    expect(mocks.getPullRequestById).toHaveBeenCalledTimes(3);
  });

  it('returns at once when the PATCH already reports Completed', async () => {
    mocks.getPullRequestById.mockResolvedValueOnce({ status: ACTIVE });
    mocks.updatePullRequest.mockResolvedValue({
      status: COMPLETED,
      lastMergeCommit: { commitId: 'now' },
    });
    const { t, waits } = patient();
    expect(await t.mergePullRequest('1', {})).toEqual({ pullRequestId: '1', sha: 'now' });
    expect(waits).toEqual([]);
  });

  it('gives up after the bounded wait, naming how long it waited and what to do', async () => {
    mocks.getPullRequestById.mockResolvedValue({ status: ACTIVE });
    mocks.updatePullRequest.mockResolvedValue({ status: ACTIVE });
    const t = createAzureDevOpsScmTransport({
      organization: 'org',
      project: 'proj',
      repository: 'repo',
      token: 'x',
      completionTimeoutMs: 0,
      sleep: async () => {},
    });
    await expect(t.mergePullRequest('7', {})).rejects.toMatchObject({
      code: 'MERGE_FAILED',
      message: expect.stringMatching(
        /has not completed PR 7 after 0 s .*read the PR status before retrying/,
      ),
    });
  });

  it('reports an abandoned PR as a failed merge', async () => {
    mocks.getPullRequestById
      .mockResolvedValueOnce({ status: ACTIVE })
      .mockResolvedValueOnce({ status: ABANDONED });
    mocks.updatePullRequest.mockResolvedValue({ status: ACTIVE });
    const { t } = patient();
    await expect(t.mergePullRequest('9', {})).rejects.toMatchObject({
      code: 'MERGE_FAILED',
      message: expect.stringMatching(/abandoned PR 9/),
    });
  });
});

describe('azure scm findPullRequestByBranch', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads the merge commit a completed PR left on its target branch', async () => {
    // Live shape (BeeMaster PR 1869): lastMergeCommit is the commit dev's build 4284 ran on.
    mocks.getPullRequests.mockResolvedValue([
      {
        pullRequestId: 1869,
        title: 'fix(tenants): fold Turkish İ/I in the global filter',
        status: 3, // Completed
        sourceRefName: 'refs/heads/bug/1555-x',
        targetRefName: 'refs/heads/dev',
        lastMergeCommit: { commitId: '8d5a750e' },
      },
    ]);
    const pr = await transport().findPullRequestByBranch('bug/1555-x', 'all');
    expect(pr).toMatchObject({
      id: '1869',
      targetBranch: 'dev',
      state: 'merged',
      mergeSha: '8d5a750e',
    });
  });
});

describe('azure scm branches', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks for the refs under the prefix and names them as branches', async () => {
    mocks.getRefs.mockResolvedValue([{ name: 'refs/heads/feature/1-a', objectId: 's1' }]);
    expect(await transport().listBranchHeads('feature/')).toEqual([
      { name: 'feature/1-a', sha: 's1' },
    ]);
    expect(mocks.getRefs).toHaveBeenCalledWith('repo', 'proj', 'heads/feature/');
  });

  it('reads a hundred commits a call, with the author git recorded and the committer date', async () => {
    mocks.getCommitsBatch.mockImplementation(async ({ ids }: { ids: string[] }) =>
      ids.map((commitId) => ({
        commitId,
        author: { name: 'Kim', email: 'kim@example.test', date: new Date('2026-10-01T00:00:00Z') },
        committer: { name: 'Lee', date: new Date('2026-10-06T12:00:00Z') },
      })),
    );
    const commits = await transport().readCommits(Array.from({ length: 101 }, (_, i) => `s${i}`));
    expect(commits).toHaveLength(101);
    // `top` is sent: left out, the size of the answer is Azure's to choose.
    expect(mocks.getCommitsBatch.mock.calls.map((call) => call[4])).toEqual([100, 1]);
    expect(commits[0]).toEqual({
      sha: 's0',
      authorName: 'Kim',
      authorEmail: 'kim@example.test',
      committedAt: '2026-10-06T12:00:00.000Z',
    });
  });

  it('fails when Azure answers with nothing, which is a 404 and not an empty list', async () => {
    mocks.getRefs.mockResolvedValue(null);
    mocks.getCommitsBatch.mockResolvedValue(null);
    const code = 'BRANCHES_UNREADABLE';
    await expect(transport().listBranchHeads('')).rejects.toMatchObject({ code });
    await expect(transport().readCommits(['s1'])).rejects.toMatchObject({ code });
  });
});

describe('azure scm listPullRequests', () => {
  beforeEach(() => vi.clearAllMocks());

  const pr = (id: number, over: Record<string, unknown> = {}) => ({
    pullRequestId: id,
    title: `PR ${id}`,
    status: 1, // Active
    sourceRefName: `refs/heads/feature/${id}`,
    targetRefName: 'refs/heads/dev',
    createdBy: { uniqueName: 'kim@example.test', displayName: 'Kim' },
    ...over,
  });
  const answer = (total: number) =>
    mocks.getPullRequests.mockImplementation(
      async (_r: string, _c: unknown, _p: string, _l: undefined, skip: number, top: number) =>
        Array.from({ length: Math.max(0, Math.min(top, total - skip)) }, (_, i) =>
          pr(total - skip - i),
        ),
    );

  it('pages past one answer and tells a whole list from a cut one', async () => {
    answer(130);
    const whole = await transport().listPullRequests({ state: 'open', limit: 130 });
    expect(whole.pullRequests).toHaveLength(130);
    expect(new Set(whole.pullRequests.map((p) => p.id)).size).toBe(130);
    expect(whole.truncated).toBe(false);
    const cut = await transport().listPullRequests({ state: 'open', limit: 129 });
    expect(cut.pullRequests).toHaveLength(129);
    expect(cut.truncated).toBe(true);
  });

  it('strips the refs, names the author and marks a fork', async () => {
    mocks.getPullRequests.mockResolvedValue([
      pr(2, { forkSource: { name: 'refs/heads/x' } }),
      pr(1),
    ]);
    const list = await transport().listPullRequests({
      state: 'open',
      targetBranch: 'dev',
      limit: 10,
    });
    expect(mocks.getPullRequests.mock.calls[0]?.[1]).toEqual({
      status: 1,
      targetRefName: 'refs/heads/dev',
    });
    expect(list.pullRequests[0]).toMatchObject({
      sourceBranch: 'feature/2',
      targetBranch: 'dev',
      author: 'kim@example.test',
      fromFork: true,
    });
    expect(list.pullRequests[1]?.fromFork).toBe(false);
  });
});

describe('azure scm listPullRequestFiles', () => {
  beforeEach(() => vi.clearAllMocks());

  it('compares the last push with the merge base and follows every page', async () => {
    mocks.getPullRequestIterations.mockResolvedValue([{ id: 1 }, { id: 3 }, { id: 2 }]);
    mocks.getPullRequestIterationChanges
      .mockResolvedValueOnce({
        changeEntries: [
          { changeType: 1, item: { path: '/a.ts' } },
          { changeType: 10, item: { path: '/new.ts' }, originalPath: '/old.ts' },
        ],
        nextSkip: 2,
        nextTop: 2000,
      })
      .mockResolvedValueOnce({
        changeEntries: [{ changeType: 16, item: {}, originalPath: '/gone.ts' }],
        nextSkip: 0,
        nextTop: 0,
      });
    expect(await transport().listPullRequestFiles('42')).toEqual({
      files: [
        { path: 'a.ts', change: 'added' },
        { path: 'new.ts', change: 'renamed', previousPath: 'old.ts' },
        { path: 'gone.ts', change: 'deleted' },
      ],
      truncated: false,
    });
    const calls = mocks.getPullRequestIterationChanges.mock.calls;
    expect(calls.map((c) => [c[2], c[5], c[6]])).toEqual([
      [3, 0, 0],
      [3, 2, 0],
    ]);
  });

  it('fails loudly without an iteration instead of saying that nothing changed', async () => {
    mocks.getPullRequestIterations.mockResolvedValue([]);
    await expect(transport().listPullRequestFiles('42')).rejects.toMatchObject({
      code: 'PR_FILES_UNREADABLE',
    });
  });
});

describe('azure scm setAutoComplete', () => {
  const NOBODY = '00000000-0000-0000-0000-000000000000';
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue({ authenticatedUser: { id: 'me-guid' } });
  });

  it('arms an existing PR and keeps the completion options somebody already chose', async () => {
    mocks.getPullRequestById.mockResolvedValue({
      status: 1,
      completionOptions: { mergeCommitMessage: 'kept', transitionWorkItems: true },
    });
    mocks.updatePullRequest.mockResolvedValue({ status: 1, autoCompleteSetBy: { id: 'me-guid' } });
    expect(await transport().setAutoComplete('42', { enabled: true, strategy: 'squash' })).toEqual({
      pullRequestId: '42',
      enabled: true,
      deleteSourceBranch: true,
    });
    expect(mocks.updatePullRequest.mock.calls[0]?.[0]).toEqual({
      autoCompleteSetBy: { id: 'me-guid' },
      completionOptions: {
        mergeCommitMessage: 'kept',
        mergeStrategy: 2,
        deleteSourceBranch: true,
        transitionWorkItems: false,
      },
    });
  });

  it('disarms by naming nobody, and leaves the completion options alone', async () => {
    mocks.getPullRequestById.mockResolvedValue({ status: 1 });
    mocks.updatePullRequest.mockResolvedValue({ status: 1, autoCompleteSetBy: { id: NOBODY } });
    expect(await transport().setAutoComplete('42', { enabled: false })).toEqual({
      pullRequestId: '42',
      enabled: false,
    });
    expect(mocks.updatePullRequest.mock.calls[0]?.[0]).toEqual({
      autoCompleteSetBy: { id: NOBODY },
    });
  });

  it('refuses a finished PR, an answer that changed nothing, and an unreadable identity', async () => {
    const refused = (t: ReturnType<typeof transport>, message: string) =>
      expect(t.setAutoComplete('42', { enabled: true })).rejects.toMatchObject({
        code: 'AUTO_COMPLETE_REFUSED',
        message: expect.stringContaining(message),
      });
    mocks.getPullRequestById.mockResolvedValueOnce({ status: 3 });
    await refused(transport(), 'it is merged');
    mocks.getPullRequestById.mockResolvedValue({ status: 1 });
    mocks.updatePullRequest.mockResolvedValueOnce({ status: 1 });
    await refused(transport(), 'kept its state');

    // The failed lookup is not remembered: the next call asks again and arms.
    const same = transport();
    mocks.connect.mockRejectedValueOnce(new Error('unreachable'));
    await refused(same, 'identity');
    mocks.updatePullRequest.mockResolvedValue({ status: 1, autoCompleteSetBy: { id: 'me-guid' } });
    expect((await same.setAutoComplete('42', { enabled: true })).enabled).toBe(true);
  });
});

describe('azure scm pull request text', () => {
  beforeEach(() => vi.clearAllMocks());

  it("names the limit when a description is over Azure's 4000 characters, before asking", async () => {
    const t = transport();
    const tooLong = { code: 'PR_BODY_TOO_LONG', message: expect.stringContaining('4001') };
    await expect(t.updatePullRequest('42', { body: 'x'.repeat(4001) })).rejects.toMatchObject(
      tooLong,
    );
    const draft = { title: 't', sourceBranch: 'a', targetBranch: 'dev', draft: false };
    await expect(t.createPullRequest({ ...draft, body: 'x'.repeat(4001) })).rejects.toMatchObject(
      tooLong,
    );
    expect(mocks.updatePullRequest).not.toHaveBeenCalled();
    expect(mocks.createPullRequest).not.toHaveBeenCalled();
  });

  it('sends only the text it is given', async () => {
    mocks.updatePullRequest.mockResolvedValue({ pullRequestId: 42, title: 'New', status: 1 });
    expect((await transport().updatePullRequest('42', { title: 'New' })).title).toBe('New');
    expect(mocks.updatePullRequest.mock.calls[0]?.[0]).toEqual({ title: 'New' });
  });
});

describe('azure scm re-queue stale checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPullRequestById.mockResolvedValue({
      pullRequestId: 9,
      status: 1,
      repository: { project: { id: 'project-guid' } },
    });
    mocks.requeueEvaluation.mockResolvedValue({ statusCode: 200, result: {} });
  });

  const evaluation = (evaluationId: string, status: string, isEnabled = true, name = 'Build') => ({
    evaluationId,
    status,
    context: undefined as { isExpired?: boolean } | undefined,
    configuration: { isEnabled, type: { displayName: name } },
  });
  const listed = (...value: ReturnType<typeof evaluation>[]) => ({
    statusCode: 200,
    result: { value },
  });

  it('re-queues the expired and the rejected evaluations, and only those', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(
      listed(
        evaluation('e1', 'expired'),
        evaluation('e2', 'rejected', true, 'Required reviewers'),
        evaluation('e3', 'approved'),
        evaluation('e4', 'running'),
        evaluation('e5', 'expired', false),
        evaluation('e6', 'broken'),
      ),
    );
    expect(await transport().requeueStaleChecks('9')).toEqual(['Build', 'Required reviewers']);
    const urls = mocks.requeueEvaluation.mock.calls.map((call) => call[0] as string);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('/_apis/policy/evaluations/e1?api-version=7.1-preview.1');
    expect(urls[1]).toContain('/_apis/policy/evaluations/e2?');
  });

  it('queues a still-rejected policy again on every call, which is why callers must bound it', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(listed(evaluation('e1', 'rejected')));
    await transport().requeueStaleChecks('9');
    await transport().requeueStaleChecks('9');
    expect(mocks.requeueEvaluation).toHaveBeenCalledTimes(2);
  });

  it('re-queues a queued evaluation flagged context.isExpired, and not an unexpired one', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(
      listed(
        { ...evaluation('e1', 'queued'), context: { isExpired: true } },
        { ...evaluation('e2', 'queued', true, 'Fresh'), context: { isExpired: false } },
      ),
    );
    expect(await transport().requeueStaleChecks('9')).toEqual(['Build']);
    expect(mocks.requeueEvaluation).toHaveBeenCalledTimes(1);
  });

  it('queues nothing when nothing is stale', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(listed(evaluation('e1', 'approved')));
    expect(await transport().requeueStaleChecks('9')).toEqual([]);
    expect(mocks.requeueEvaluation).not.toHaveBeenCalled();
  });

  it('refuses to answer "nothing stale" when the evaluations could not be read', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue({ statusCode: 404, result: null });
    await expect(transport().requeueStaleChecks('9')).rejects.toMatchObject({
      code: 'POLICY_EVALUATIONS_UNREADABLE',
    });
  });

  it('leaves a rejected policy Azure will not queue again, and still queues the expired one', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(
      listed(evaluation('e1', 'rejected', true, 'Required reviewers'), evaluation('e2', 'expired')),
    );
    mocks.requeueEvaluation
      .mockRejectedValueOnce(Object.assign(new Error('Failed request: (400)'), { statusCode: 400 }))
      .mockResolvedValueOnce({ statusCode: 200, result: {} });
    expect(await transport().requeueStaleChecks('9')).toEqual(['Build']);
  });

  it('reports a rejected policy it could not queue for any reason but "cannot be queued"', async () => {
    for (const failure of [
      Object.assign(new Error('Failed request: (403)'), { statusCode: 403 }),
      Object.assign(new Error('Failed request: (503)'), { statusCode: 503 }),
      new Error('socket hang up'),
    ]) {
      mocks.getPolicyEvaluations.mockResolvedValue(listed(evaluation('e1', 'rejected')));
      mocks.requeueEvaluation.mockRejectedValueOnce(failure);
      await expect(transport().requeueStaleChecks('9')).rejects.toMatchObject({
        code: 'REQUEUE_REFUSED',
        message: expect.stringContaining('Queued: none'),
      });
    }
  });

  it('says so when Azure refuses to re-queue an expired policy, naming what was queued', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(
      listed(evaluation('e1', 'expired'), evaluation('e2', 'expired', true, 'Other')),
    );
    mocks.requeueEvaluation
      .mockResolvedValueOnce({ statusCode: 200, result: {} })
      .mockRejectedValueOnce(
        Object.assign(new Error('Failed request: (403)'), { statusCode: 403 }),
      );
    await expect(transport().requeueStaleChecks('9')).rejects.toMatchObject({
      code: 'REQUEUE_REFUSED',
      message: expect.stringContaining('Queued: Build'),
    });
  });

  it('keeps going past a refusal that throws, and reports a network failure by its message', async () => {
    mocks.getPolicyEvaluations.mockResolvedValue(
      listed(evaluation('e1', 'expired', true, 'First'), evaluation('e2', 'expired')),
    );
    mocks.requeueEvaluation
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce({ statusCode: 200, result: {} });
    await expect(transport().requeueStaleChecks('9')).rejects.toMatchObject({
      code: 'REQUEUE_REFUSED',
      message: expect.stringMatching(/First \(socket hang up\).*Queued: Build/),
    });
    expect(mocks.requeueEvaluation).toHaveBeenCalledTimes(2);
  });
});

describe('Azure DevOps reportCheck', () => {
  const [first, second] = ['a'.repeat(40), 'b'.repeat(40)];
  const push = (id: number, commitId: string) => ({ id, sourceRefCommit: { commitId } });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createPullRequestIterationStatus.mockResolvedValue({});
    mocks.getPullRequestIterations.mockResolvedValue([push(1, first), push(2, second)]);
  });

  const sent = () => mocks.createPullRequestIterationStatus.mock.calls[0] ?? [];

  it('puts the status on the push that was checked, with the genre a policy matches', async () => {
    const result = await transport().reportCheck('9', {
      name: 'ci/tests',
      state: 'succeeded',
      commit: second,
      description: '3661 tests',
      url: 'https://ci.example.com/7',
    });
    expect(result).toEqual({ current: true });
    expect(sent()[0]).toEqual({
      state: 2,
      context: { genre: 'ci', name: 'tests' },
      description: '3661 tests',
      targetUrl: 'https://ci.example.com/7',
    });
    expect(sent()[2]).toBe(9);
    expect(sent()[3]).toBe(2);
  });

  it('leaves an old result on its own push and says it is not current', async () => {
    const report = { name: 'tests', state: 'failed' as const, commit: first };
    expect(await transport().reportCheck('9', report)).toEqual({ current: false });
    expect(sent()[0]).toEqual({ state: 3, context: { name: 'tests' } });
    expect(sent()[3]).toBe(1);
  });

  it('takes the newest push when the branch was forced back to an old commit', async () => {
    mocks.getPullRequestIterations.mockResolvedValue([
      push(1, first),
      push(2, second),
      push(3, first),
    ]);
    const report = { name: 'tests', state: 'pending' as const, commit: first };
    expect(await transport().reportCheck('9', report)).toEqual({ current: true });
    expect(sent()[3]).toBe(3);
  });

  it('refuses a commit the pull request never had, instead of marking the whole PR', async () => {
    await expect(
      transport().reportCheck('9', { name: 'tests', state: 'succeeded', commit: 'c'.repeat(40) }),
    ).rejects.toMatchObject({ code: 'CHECK_COMMIT_UNKNOWN' });
    expect(mocks.createPullRequestIterationStatus).not.toHaveBeenCalled();
  });
});
