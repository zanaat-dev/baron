import { beforeEach, describe, expect, it, vi } from 'vitest';

// Stub octokit: the conformance suite runs on the in-memory transport, so only a stub shows which
// GitHub field each normalized run field is read from.
const mocks = vi.hoisted(() => ({
  listWorkflowRunsForRepo: vi.fn(),
  pullsGet: vi.fn(),
}));

vi.mock('octokit', () => ({
  // biome-ignore lint/complexity/useArrowFunction: vitest 4 calls a mocked class with new, and an arrow function cannot be constructed
  Octokit: vi.fn(function () {
    return {
      hook: { before: vi.fn(), error: vi.fn() },
      rest: {
        actions: { listWorkflowRunsForRepo: mocks.listWorkflowRunsForRepo },
        pulls: { get: mocks.pullsGet },
      },
    };
  }),
}));

const { createGithubCiTransport } = await import('./ci.js');

describe('github ci listRuns', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reports the commit a run built, so it can be tied to a merge', async () => {
    mocks.listWorkflowRunsForRepo.mockResolvedValue({
      data: {
        workflow_runs: [
          {
            id: 77,
            workflow_id: 3,
            name: 'CI',
            status: 'completed',
            conclusion: 'success',
            head_branch: 'main',
            head_sha: '5b3dbbe',
            run_number: 12,
            html_url: 'https://example.test/runs/77',
          },
        ],
      },
    });
    const runs = await createGithubCiTransport({ owner: 'o', repo: 'r', token: 'x' }).listRuns({});
    expect(runs[0]).toMatchObject({ id: '77', branch: 'main', sha: '5b3dbbe' });
  });

  it('asks GitHub for the runs of a commit by head_sha, not a window filtered afterwards', async () => {
    mocks.listWorkflowRunsForRepo.mockResolvedValue({ data: { workflow_runs: [] } });
    await createGithubCiTransport({ owner: 'o', repo: 'r', token: 'x' }).listRuns({
      branch: 'main',
      sha: '502364e',
    });
    expect(mocks.listWorkflowRunsForRepo).toHaveBeenCalledWith(
      expect.objectContaining({ branch: 'main', head_sha: '502364e' }),
    );
  });
});

describe('github ci listRuns by pull request', () => {
  beforeEach(() => vi.clearAllMocks());

  const transport = () => createGithubCiTransport({ owner: 'o', repo: 'r', token: 'x' });
  const run = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    workflow_id: 3,
    status: 'completed',
    conclusion: 'success',
    event: 'pull_request',
    head_branch: 'feature/a',
    head_sha: 'abc',
    head_repository: { id: 1 },
    pull_requests: [],
    ...over,
  });
  const answer = (...runs: unknown[]) =>
    mocks.listWorkflowRunsForRepo.mockResolvedValue({ data: { workflow_runs: runs } });
  const ids = async (query: Parameters<ReturnType<typeof transport>['listRuns']>[0]) =>
    (await transport().listRuns(query)).map((r) => r.id);

  it("finds a merged pull request's runs, which no longer name it, and no others", async () => {
    mocks.pullsGet.mockResolvedValue({
      data: {
        created_at: '2026-10-12T09:50:58Z',
        closed_at: '2026-10-12T09:53:06Z',
        head: { ref: 'feature/a', repo: { id: 1 } },
      },
    });
    answer(
      run(5, { event: 'pull_request_target' }),
      run(4),
      run(3, { event: 'push' }),
      run(2, { head_repository: { id: 9 } }), // a fork's branch of the same name
      run(1, { pull_requests: [{ number: 300 }] }), // another pull request from the branch
    );
    const runs = await transport().listRuns({ pullRequestId: '288' });
    expect(runs.map((r) => [r.id, r.pullRequestId])).toEqual([
      ['5', '288'],
      ['4', '288'],
    ]);
    // The lifetime of the pull request, and long enough after it for the closed event's run.
    expect(mocks.listWorkflowRunsForRepo).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: 'feature/a',
        created: '2026-10-12T09:50:58Z..2026-10-12T09:58:06.000Z',
      }),
    );
  });

  it('leaves the end open while the pull request is, and reads on past runs that do not match', async () => {
    mocks.pullsGet.mockResolvedValue({
      data: {
        created_at: '2026-12-29T08:55:06Z',
        closed_at: null,
        head: { ref: 'feature/a', repo: { id: 1 } },
      },
    });
    const pushes = Array.from({ length: 100 }, (_, i) => run(1000 - i, { event: 'push' }));
    mocks.listWorkflowRunsForRepo
      .mockResolvedValueOnce({ data: { workflow_runs: pushes } })
      .mockResolvedValueOnce({ data: { workflow_runs: [run(7)] } });
    expect(await ids({ pullRequestId: '303', limit: 5 })).toEqual(['7']);
    expect(mocks.listWorkflowRunsForRepo.mock.calls.map(([q]) => [q.page, q.created])).toEqual([
      [1, '2026-12-29T08:55:06Z..*'],
      [2, '2026-12-29T08:55:06Z..*'],
    ]);
  });

  it('answers nothing for an id GitHub cannot have, and passes a failed lookup on', async () => {
    expect(await ids({ pullRequestId: 'no-such-pull-request' })).toEqual([]);
    expect(mocks.pullsGet).not.toHaveBeenCalled();
    mocks.pullsGet.mockRejectedValue(new Error('unreachable'));
    await expect(ids({ pullRequestId: '1' })).rejects.toThrow('unreachable');
  });

  it('names the pull request of a run in any other list while GitHub does', async () => {
    const pull_requests = [{ number: 303 }];
    answer(run(2, { pull_requests }), run(1, { pull_requests, event: 'push' }));
    const runs = await transport().listRuns({ branch: 'feature/a' });
    expect(runs.map((r) => r.pullRequestId)).toEqual(['303', undefined]);
  });
});
