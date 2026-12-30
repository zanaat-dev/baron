import { describe, expect, it, vi } from 'vitest';
import { CapabilityGapError } from './errors.js';
import { RecordingLogger } from './logger.js';
import {
  BaseScmAdapter,
  CHECK_REPORT_INVALID,
  type ScmManifest,
  type ScmTransport,
} from './scm.js';

const transport: ScmTransport = {
  // echo fromBranch into sha so a test can assert which base the port resolved
  async createBranch(name: string, fromBranch: string) {
    return { name, sha: `sha:${fromBranch}`, created: true };
  },
  async createPullRequest(input) {
    return {
      id: 'pr1',
      title: input.title,
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      draft: input.draft,
    };
  },
  async listBranchHeads() {
    return [];
  },
  async readCommits() {
    return [];
  },
  async addPullRequestThread() {
    return { id: 'thread1' };
  },
  async defaultBranch() {
    return 'release';
  },
  async findPullRequestByBranch(sourceBranch: string, stateFilter: string) {
    // Echo the filter into the returned state so a test can assert the base passed it through.
    return sourceBranch === 'feature/existing'
      ? {
          id: 'pr-existing',
          title: 'Existing',
          sourceBranch,
          targetBranch: 'release',
          draft: false,
          state: (stateFilter === 'merged' ? 'merged' : 'open') as 'merged' | 'open',
        }
      : undefined;
  },
  async markPullRequestReady(pullRequestId: string) {
    return {
      id: pullRequestId,
      title: 'ready',
      sourceBranch: 'feature/x',
      targetBranch: 'main',
      draft: false,
      state: 'open' as const,
    };
  },
  async mergePullRequest(pullRequestId: string) {
    return { pullRequestId, sha: `merge-${pullRequestId}` };
  },
  async setAutoComplete(pullRequestId: string, { enabled }) {
    return { pullRequestId, enabled, deleteSourceBranch: false };
  },
  async requeueStaleChecks() {
    return ['Build'];
  },
  async reportCheck() {
    return { current: true };
  },
  async updatePullRequest(id: string, { title }) {
    return { id, title: title ?? 't', sourceBranch: 'a', targetBranch: 'main', draft: false };
  },
  async listPullRequests() {
    return { pullRequests: [], truncated: false };
  },
  async listPullRequestFiles() {
    return { files: [], truncated: false };
  },
  async getPullRequestStatus(pullRequestId: string) {
    return {
      id: pullRequestId,
      state: 'open' as const,
      reviewDecision: 'approved' as const,
      mergeable: true,
      mergeability: 'mergeable' as const,
      checks: { total: 2, succeeded: 2, failed: 0, pending: 0, rollup: 'succeeded' as const },
    };
  },
};

const noDraft: ScmManifest = {
  provider: 'fake',
  scm: {
    draftPullRequests: false,
    pullRequestThreads: true,
    pullRequestAssignees: true,
    autoComplete: true,
    requeueChecks: true,
    checkReports: true,
  },
};
const withDraft: ScmManifest = {
  provider: 'fake',
  scm: {
    draftPullRequests: true,
    pullRequestThreads: true,
    pullRequestAssignees: true,
    autoComplete: true,
    requeueChecks: true,
    checkReports: true,
  },
};

const prDraft = {
  title: 'x',
  sourceBranch: 'feature/x',
  targetBranch: 'main',
  draft: true,
} as const;

describe('BaseScmAdapter default-branch resolution', () => {
  it('falls back to the provider default branch when fromBranch is omitted', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    const branch = await adapter.createBranch({ name: 'feature/y' });
    expect(branch.sha).toBe('sha:release');
  });

  it('falls back to the provider default branch when targetBranch is omitted', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    const pr = await adapter.createPullRequest({ title: 't', sourceBranch: 'feature/y' });
    expect(pr.targetBranch).toBe('release');
  });

  it('uses the explicit branch when one is provided', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    const branch = await adapter.createBranch({ name: 'feature/y', fromBranch: 'dev' });
    expect(branch.sha).toBe('sha:dev');
  });
});

describe('BaseScmAdapter prStatus', () => {
  it('delegates a normalized pull-request status from the transport', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    const status = await adapter.prStatus('5');
    expect(status.id).toBe('5');
    expect(status.state).toBe('open');
    expect(status.reviewDecision).toBe('approved');
    expect(status.checks.rollup).toBe('succeeded');
    expect(status.mergeability).toBe('mergeable');
  });

  it('reports no mergeability for a PR that is no longer open, whatever the provider last computed', async () => {
    // Azure keeps its last trial merge as succeeded after the PR completes; read as-is, a merged PR
    // would claim it can still merge.
    const merged: ScmTransport = {
      ...transport,
      async getPullRequestStatus(pullRequestId: string) {
        return {
          ...(await transport.getPullRequestStatus(pullRequestId)),
          state: 'merged' as const,
        };
      },
    };
    const status = await new BaseScmAdapter(withDraft, merged).prStatus('5');
    expect(status.state).toBe('merged');
    expect(status.mergeability).toBe('unknown');
  });
});

describe('BaseScmAdapter landing a PR', () => {
  it('marks a draft ready and reports it un-drafted', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    expect((await adapter.markPrReady('pr1')).draft).toBe(false);
  });

  it('merges and returns the merge commit', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    const result = await adapter.mergePr('pr1', { strategy: 'squash' });
    expect(result.pullRequestId).toBe('pr1');
    expect(result.sha).toBeTruthy();
  });
});

describe('BaseScmAdapter prForBranch', () => {
  it('defaults the state filter to open and copies the transport-reported state', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    const pr = await adapter.prForBranch('feature/existing');
    expect(pr?.id).toBe('pr-existing');
    expect(pr?.state).toBe('open'); // default filter passed through
  });

  it('passes the explicit filter to the transport (merged -> drift probe)', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    const pr = await adapter.prForBranch('feature/existing', 'merged');
    expect(pr?.state).toBe('merged');
  });

  it('returns undefined when the branch has no matching PR', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    expect(await adapter.prForBranch('feature/none')).toBeUndefined();
  });
});

describe('BaseScmAdapter listPrs', () => {
  it('fills in the defaults, drops the merge commit and never leaves fromFork open', async () => {
    const asked: unknown[] = [];
    const adapter = new BaseScmAdapter(withDraft, {
      ...transport,
      async listPullRequests(query) {
        asked.push(query);
        const pr = { id: '1', title: 't', sourceBranch: 'a', targetBranch: 'main', draft: false };
        return {
          pullRequests: [{ ...pr, state: 'merged' as const, mergeSha: 'abc', author: 'kim' }],
          truncated: true,
        };
      },
    });
    const list = await adapter.listPrs();
    expect(asked).toEqual([{ state: 'open', targetBranch: undefined, limit: 100 }]);
    expect(list.truncated).toBe(true);
    expect(list.pullRequests[0]).toMatchObject({ author: 'kim', fromFork: false });
    expect(list.pullRequests[0]?.mergeSha).toBeUndefined();
  });

  it('refuses a limit that is not a whole number in range before asking the provider', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    for (const limit of [0, 1.5, 1001, Number.NaN]) {
      await expect(adapter.listPrs({ limit })).rejects.toMatchObject({ code: 'INVALID_LIMIT' });
    }
  });
});

describe('BaseScmAdapter listBranches', () => {
  function build(heads: { name: string; sha: string }[], known: string[]) {
    const asked: unknown[] = [];
    const logger = new RecordingLogger();
    const adapter = new BaseScmAdapter(
      withDraft,
      {
        ...transport,
        async listBranchHeads(prefix) {
          asked.push(prefix);
          return heads;
        },
        async readCommits(shas) {
          asked.push(shas);
          return known.map((sha) => ({ sha, author: `author-${sha}` }));
        },
      },
      {},
      logger,
    );
    return { adapter, asked, logger };
  }

  it('sorts, keeps the exact prefix, and reads only the commits it lists, each once', async () => {
    const { adapter, asked, logger } = build(
      [
        { name: 'feature/c', sha: 's3' },
        { name: 'feature/b', sha: 's1' },
        { name: 'Feature/x', sha: 's9' },
        { name: 'feature/a', sha: 's1' },
      ],
      ['s1'],
    );
    const list = await adapter.listBranches({ prefix: 'refs/heads/feature/', limit: 2 });
    expect(asked).toEqual(['feature/', ['s1']]);
    expect(list.branches.map((b) => [b.name, b.author])).toEqual([
      ['feature/a', 'author-s1'],
      ['feature/b', 'author-s1'],
    ]);
    expect(list.truncated).toBe(true);
    expect(logger.entries).toHaveLength(0);
  });

  it('keeps a branch whose commit the provider did not return, and says so', async () => {
    const { adapter, logger } = build([{ name: 'feature/a', sha: 's1' }], []);
    const { branches } = await adapter.listBranches();
    expect(branches[0]).toMatchObject({ name: 'feature/a', sha: 's1' });
    expect(branches[0]?.author).toBeUndefined();
    expect(logger.entries).toMatchObject([
      { level: 'warn', message: expect.stringContaining('feature/a') },
    ]);
  });

  it('asks for no commits when no branch matches', async () => {
    const { adapter, asked } = build([], []);
    expect(await adapter.listBranches({ prefix: 'x/' })).toEqual({
      branches: [],
      truncated: false,
    });
    expect(asked).toEqual(['x/']);
  });

  it('refuses a pattern and a limit out of range before asking the provider', async () => {
    const { adapter, asked } = build([], []);
    await expect(adapter.listBranches({ prefix: 'feature/*' })).rejects.toMatchObject({
      code: 'INVALID_PREFIX',
    });
    for (const limit of [0, 1.5, 1001]) {
      await expect(adapter.listBranches({ limit })).rejects.toMatchObject({
        code: 'INVALID_LIMIT',
      });
    }
    expect(asked).toEqual([]);
  });
});

describe('BaseScmAdapter setAutoComplete', () => {
  const manifest = (autoComplete: boolean): ScmManifest => ({
    ...withDraft,
    scm: { ...withDraft.scm, autoComplete },
  });

  it('negotiates a provider without it: an error by default, never a pretended yes', async () => {
    await expect(
      new BaseScmAdapter(manifest(false), transport).setAutoComplete('1'),
    ).rejects.toBeInstanceOf(CapabilityGapError);
    const soft = new BaseScmAdapter(manifest(false), transport, {
      autoComplete: { kind: 'degrade' },
    });
    expect(await soft.setAutoComplete('1')).toEqual({ pullRequestId: '1', enabled: false });
  });

  it('warns when the source branch will not be treated as asked', async () => {
    const logger = new RecordingLogger();
    const adapter = new BaseScmAdapter(manifest(true), transport, {}, logger);
    await adapter.setAutoComplete('1');
    await adapter.setAutoComplete('1', { deleteSourceBranch: false });
    expect(logger.entries).toHaveLength(0);
    await adapter.setAutoComplete('1', { deleteSourceBranch: true });
    expect(logger.entries[0]?.message).toContain('will not be deleted');
  });
});

describe('BaseScmAdapter reportCheck', () => {
  const commit = 'a'.repeat(40);
  const report = { name: 'ci/tests', state: 'succeeded' as const, commit };
  const without: ScmManifest = {
    ...withDraft,
    scm: { ...withDraft.scm, checkReports: false },
  };

  it('says whether the reported commit is still the head', async () => {
    const stale: ScmTransport = { ...transport, reportCheck: async () => ({ current: false }) };
    expect(await new BaseScmAdapter(withDraft, stale).reportCheck('7', report)).toEqual({
      pullRequestId: '7',
      commit,
      reported: true,
      current: false,
    });
  });

  it('refuses a report no provider could place, before any provider call', async () => {
    const reportCheck = vi.fn();
    const scm = new BaseScmAdapter(withDraft, { ...transport, reportCheck });
    for (const bad of [
      { ...report, commit: 'abc1234' },
      { ...report, name: ' ' },
    ]) {
      await expect(scm.reportCheck('7', bad)).rejects.toMatchObject({ code: CHECK_REPORT_INVALID });
    }
    expect(reportCheck).not.toHaveBeenCalled();
  });

  it('negotiates a provider without it: an error by default, a warned "not reported" on degrade', async () => {
    await expect(
      new BaseScmAdapter(without, transport).reportCheck('7', report),
    ).rejects.toBeInstanceOf(CapabilityGapError);
    const logger = new RecordingLogger();
    const soft = new BaseScmAdapter(
      without,
      transport,
      { checkReports: { kind: 'degrade' } },
      logger,
    );
    expect(await soft.reportCheck('7', report)).toMatchObject({ reported: false, current: false });
    expect(logger.entries.some((e) => e.level === 'warn')).toBe(true);
  });
});

describe('BaseScmAdapter requeueChecks', () => {
  const manifest = (requeueChecks: boolean): ScmManifest => ({
    ...withDraft,
    scm: { ...withDraft.scm, requeueChecks },
  });

  it('names what the provider queued again', async () => {
    expect(await new BaseScmAdapter(manifest(true), transport).requeueChecks('7')).toEqual({
      pullRequestId: '7',
      requeued: ['Build'],
    });
  });

  it('negotiates a provider without it: an error by default, a warned empty answer on degrade', async () => {
    await expect(
      new BaseScmAdapter(manifest(false), transport).requeueChecks('7'),
    ).rejects.toBeInstanceOf(CapabilityGapError);
    const logger = new RecordingLogger();
    const soft = new BaseScmAdapter(
      manifest(false),
      transport,
      { requeueChecks: { kind: 'degrade' } },
      logger,
    );
    expect(await soft.requeueChecks('7')).toEqual({ pullRequestId: '7', requeued: [] });
    expect(logger.entries.some((e) => e.level === 'warn')).toBe(true);
  });
});

describe('BaseScmAdapter draft-PR gap', () => {
  it('opens a draft PR when the provider supports it', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    const pr = await adapter.createPullRequest(prDraft);
    expect(pr.draft).toBe(true);
  });

  it('degrades to a non-draft PR and warns when draft is unsupported', async () => {
    const log = new RecordingLogger();
    const adapter = new BaseScmAdapter(
      noDraft,
      transport,
      { draftPullRequests: { kind: 'degrade' } },
      log,
    );
    const pr = await adapter.createPullRequest(prDraft);
    expect(pr.draft).toBe(false);
    expect(log.entries.some((e) => e.level === 'warn')).toBe(true);
  });

  it('errors on a draft PR under the strict default policy (never silent)', async () => {
    const adapter = new BaseScmAdapter(noDraft, transport);
    await expect(adapter.createPullRequest(prDraft)).rejects.toBeInstanceOf(CapabilityGapError);
  });

  it('opens a ready PR without invoking the gap', async () => {
    const adapter = new BaseScmAdapter(noDraft, transport);
    const pr = await adapter.createPullRequest({ ...prDraft, draft: false });
    expect(pr.draft).toBe(false);
  });
});

const noThreads: ScmManifest = {
  provider: 'fake',
  scm: {
    draftPullRequests: true,
    pullRequestThreads: false,
    pullRequestAssignees: true,
    autoComplete: true,
    requeueChecks: true,
    checkReports: true,
  },
};

describe('BaseScmAdapter pull-request-thread gap', () => {
  it('adds a thread when the provider supports threads', async () => {
    const adapter = new BaseScmAdapter(withDraft, transport);
    const thread = await adapter.addPullRequestThread('pr1', 'hi');
    expect(thread.id).toBeTruthy();
  });

  it('degrades and warns when threads are unsupported', async () => {
    const log = new RecordingLogger();
    const adapter = new BaseScmAdapter(
      noThreads,
      transport,
      { pullRequestThreads: { kind: 'degrade' } },
      log,
    );
    const thread = await adapter.addPullRequestThread('pr1', 'hi');
    expect(thread.id).toBeTruthy();
    expect(log.entries.some((e) => e.level === 'warn')).toBe(true);
  });

  it('errors on a thread under the strict default policy (never silent)', async () => {
    const adapter = new BaseScmAdapter(noThreads, transport);
    await expect(adapter.addPullRequestThread('pr1', 'hi')).rejects.toBeInstanceOf(
      CapabilityGapError,
    );
  });
});
