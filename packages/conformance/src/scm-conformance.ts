import {
  CHECK_ROLLUPS,
  FILE_CHANGES,
  type GapPolicy,
  MERGEABILITIES,
  type RecordingLogger,
  type ScmPort,
} from '@zanaat/baron-core';
import { describe, expect, it } from 'vitest';

export interface ScmConformanceTarget {
  readonly label: string;
  /** Build a fresh scm adapter (in-memory transport) with the given gap policy, plus its logger. */
  build(gapPolicy?: GapPolicy): { adapter: ScmPort; logger: RecordingLogger };
}

/**
 * The contract every `scm` adapter must satisfy. Source control is uniform enough across providers
 * that this asserts the same shape for all of them; the manifest + gap pattern still governs
 * divergent capabilities (e.g. draft PRs) — that branch is unit-tested in core where a provider
 * without the capability can be simulated.
 */
export function runScmConformance(target: ScmConformanceTarget): void {
  describe(`scm conformance: ${target.label}`, () => {
    it('declares the scm capabilities', () => {
      const { adapter } = target.build();
      expect(typeof adapter.manifest.scm.draftPullRequests).toBe('boolean');
      expect(typeof adapter.manifest.scm.pullRequestThreads).toBe('boolean');
    });

    it('PR assignees and auto-complete are honored or negotiated, never silently dropped', async () => {
      // Both exist on one provider and not the other (GitHub has PR assignees, Azure does not; both
      // have auto-complete). Whatever the manifest says, asking for them must not fail an otherwise
      // valid PR under a degrade policy — and must not pretend under the strict default.
      const soft = target.build({
        pullRequestAssignees: { kind: 'degrade' },
        autoComplete: { kind: 'degrade' },
      });
      const pr = await soft.adapter.createPullRequest({
        title: 'PR',
        sourceBranch: 'feature/x',
        targetBranch: 'main',
        assignees: ['@me'],
        autoComplete: true,
      });
      expect(pr.id).toBeTruthy();

      const caps = soft.adapter.manifest.scm;
      if (!caps.pullRequestAssignees || !caps.autoComplete) {
        // A dropped capability is announced, per invariant #5.
        expect(soft.logger.entries.some((e) => e.level === 'warn')).toBe(true);
      }
    });

    it('createBranch returns a normalized branch', async () => {
      const { adapter } = target.build();
      const branch = await adapter.createBranch({ name: 'feature/x', fromBranch: 'main' });
      expect(branch.name).toBe('feature/x');
      expect(branch.sha).toBeTruthy();
    });

    it('createBranch is idempotent and reports whether it actually created the ref', async () => {
      // A resumed task-start re-creates the canonical branch; it must not abort (which would skip the
      // downstream transition/assign), so a repeat create returns the same branch. `created`
      // distinguishes the two runs — callers announce "branch created" only on the real one, so a
      // resume doesn't repeat the comment (and doesn't claim a creation that never happened).
      const { adapter } = target.build();
      const first = await adapter.createBranch({ name: 'feature/resume', fromBranch: 'main' });
      expect(first.created).toBe(true);
      const second = await adapter.createBranch({ name: 'feature/resume', fromBranch: 'main' });
      expect(second.name).toBe(first.name);
      expect(second.sha).toBeTruthy();
      expect(second.created).toBe(false);
    });

    it('createPullRequest returns a normalized PR and honors draft when supported', async () => {
      const { adapter } = target.build();
      const pr = await adapter.createPullRequest({
        title: 'Wire it',
        sourceBranch: 'feature/x',
        targetBranch: 'main',
        draft: true,
      });
      expect(pr.id).toBeTruthy();
      expect(pr.title).toBe('Wire it');
      expect(pr.sourceBranch).toBe('feature/x');
      expect(pr.targetBranch).toBe('main');
      if (adapter.manifest.scm.draftPullRequests) {
        expect(pr.draft).toBe(true);
      }
    });

    it('reports whether a PR that names a work item is linked to it, and says nothing otherwise', async () => {
      const { adapter } = target.build();
      const linked = await adapter.createPullRequest({
        title: 'Linked',
        sourceBranch: 'feature/linked',
        targetBranch: 'main',
        linkedIssueKey: '42',
      });
      expect(typeof linked.issueLinked).toBe('boolean');
      const plain = await adapter.createPullRequest({
        title: 'Plain',
        sourceBranch: 'feature/plain',
        targetBranch: 'main',
      });
      expect(plain.issueLinked).toBeUndefined();
    });

    it('defaults the base branch to the repo default when fromBranch/targetBranch are omitted', async () => {
      const { adapter } = target.build();
      // Omitting the base must not throw — the port resolves it from the provider's default branch,
      // so recipes never hardcode 'main'.
      const branch = await adapter.createBranch({ name: 'feature/defaulted' });
      expect(branch.name).toBe('feature/defaulted');
      expect(branch.sha).toBeTruthy();

      const pr = await adapter.createPullRequest({
        title: 'PR',
        sourceBranch: 'feature/defaulted',
      });
      expect(pr.targetBranch).toBeTruthy();
    });

    it('reports a normalized pull-request status (state + review decision + mergeability + checks rollup)', async () => {
      const { adapter } = target.build();
      const pr = await adapter.createPullRequest({ title: 'PR', sourceBranch: 'feature/x' });
      const status = await adapter.prStatus(pr.id);
      expect(['open', 'merged', 'closed', 'unknown']).toContain(status.state);
      expect(['approved', 'changes_requested', 'review_required', 'pending', 'unknown']).toContain(
        status.reviewDecision,
      );
      expect(CHECK_ROLLUPS).toContain(status.checks.rollup);
      expect(MERGEABILITIES).toContain(status.mergeability);
      // The boolean is kept for compatibility and must never contradict the enum.
      if (status.mergeable === true) expect(status.mergeability).toBe('mergeable');
      if (status.mergeable === false) expect(status.mergeability).toBe('conflicts');
      // Only an open PR can be mergeable; a merged or closed one reports 'unknown'.
      if (status.state !== 'open') expect(status.mergeability).toBe('unknown');
      // The rollup must agree with the counts it summarizes, and both ways of reporting "no green
      // to show" must be distinguishable: 'none' means asked-and-there-are-none, 'unknown' means
      // could-not-look. Neither may carry counted checks, and a caller must never see one as green.
      const { total, succeeded, failed, pending, rollup } = status.checks;
      expect(total).toBe(succeeded + failed + pending);
      // 'none' claims there is nothing to run, so it must have counted nothing. 'unknown' may carry
      // a partial tally — it means the view was incomplete, not that it was empty.
      if (rollup === 'none') expect(total).toBe(0);
      if (rollup === 'failed') expect(failed).toBeGreaterThan(0);
      if (rollup === 'pending') expect(failed).toBe(0);
      if (rollup === 'succeeded') expect(total).toBeGreaterThan(0);
    });

    it('prForBranch finds the open PR (default filter) with its state, undefined otherwise', async () => {
      const { adapter } = target.build();
      // The idempotency primitive behind "finish" flows: nothing yet -> undefined.
      expect(await adapter.prForBranch('feature/nothing-here')).toBeUndefined();
      const created = await adapter.createPullRequest({
        title: 'PR',
        sourceBranch: 'feature/find-me',
        targetBranch: 'main',
      });
      const found = await adapter.prForBranch('feature/find-me');
      expect(found?.id).toBe(created.id);
      expect(found?.sourceBranch).toBe('feature/find-me');
      // A just-opened PR is open — the state is populated, not left blank.
      expect(found?.state).toBe('open');
    });

    it('prForBranch filters by lifecycle state (a fresh PR is open, not merged)', async () => {
      const { adapter } = target.build();
      await adapter.createPullRequest({ title: 'PR', sourceBranch: 'feature/fresh' });
      // The drift probe: a brand-new PR has not merged, so the merged filter finds nothing.
      expect(await adapter.prForBranch('feature/fresh', 'merged')).toBeUndefined();
      // The open filter still finds it, and `all` returns the most recent regardless of state.
      expect((await adapter.prForBranch('feature/fresh', 'open'))?.state).toBe('open');
      expect((await adapter.prForBranch('feature/fresh', 'all'))?.sourceBranch).toBe(
        'feature/fresh',
      );
    });

    it('reports a merge commit for a merged PR only, the one its merge returned', async () => {
      const { adapter } = target.build();
      const created = await adapter.createPullRequest({
        title: 'PR',
        sourceBranch: 'feature/land-me',
        targetBranch: 'main',
      });
      // Before merging, a provider's merge commit is a trial merge nothing on the target branch
      // built: joining on it would attach the wrong build, so it is not reported.
      expect(created.mergeSha).toBeUndefined();
      expect((await adapter.prForBranch('feature/land-me'))?.mergeSha).toBeUndefined();
      const merged = await adapter.mergePr(created.id);
      const found = await adapter.prForBranch('feature/land-me', 'merged');
      expect(found?.state).toBe('merged');
      if (merged.sha !== undefined) expect(found?.mergeSha).toBe(merged.sha);
      if (found?.mergeSha !== undefined) expect(found.mergeSha.length).toBeGreaterThan(0);
    });

    it('listPrs lists the open pull requests, newest first, and says when it cut the list', async () => {
      const { adapter } = target.build();
      const first = await adapter.createPullRequest({
        title: 'one',
        sourceBranch: 'feature/one',
        targetBranch: 'main',
      });
      const second = await adapter.createPullRequest({
        title: 'two',
        sourceBranch: 'feature/two',
        targetBranch: 'release',
      });
      const all = await adapter.listPrs();
      expect(all.pullRequests.map((pr) => pr.id)).toEqual([second.id, first.id]);
      expect(all.truncated).toBe(false);
      for (const pr of all.pullRequests) {
        expect(pr.state).toBe('open');
        expect(pr.sourceBranch).toBeTruthy();
        expect(typeof pr.fromFork).toBe('boolean');
        // Not part of a list on any provider, so no caller learns to rely on one that has it.
        expect(pr.mergeSha).toBeUndefined();
      }
      const cut = await adapter.listPrs({ limit: 1 });
      expect(cut.pullRequests.map((pr) => pr.id)).toEqual([second.id]);
      expect(cut.truncated).toBe(true);
      const into = await adapter.listPrs({ targetBranch: 'main' });
      expect(into.pullRequests.map((pr) => pr.id)).toEqual([first.id]);
    });

    it('listPrs filters by lifecycle state', async () => {
      const { adapter } = target.build();
      const landed = await adapter.createPullRequest({ title: 'PR', sourceBranch: 'feature/a' });
      await adapter.createPullRequest({ title: 'PR', sourceBranch: 'feature/b' });
      await adapter.mergePr(landed.id);
      const branches = async (state: 'open' | 'merged' | 'closed' | 'all') =>
        (await adapter.listPrs({ state })).pullRequests.map((pr) => pr.sourceBranch);
      expect(await branches('open')).toEqual(['feature/b']);
      expect(await branches('merged')).toEqual(['feature/a']);
      expect(await branches('closed')).toEqual([]);
      expect(await branches('all')).toEqual(['feature/b', 'feature/a']);
    });

    it('listPrs refuses a limit it cannot honor instead of returning a list that looks whole', async () => {
      const { adapter } = target.build();
      await expect(adapter.listPrs({ limit: 0 })).rejects.toThrow(/limit/);
      await expect(adapter.listPrs({ limit: 5000 })).rejects.toThrow(/limit/);
    });

    it('prFiles returns root-relative paths with a normalized change', async () => {
      const { adapter } = target.build();
      const pr = await adapter.createPullRequest({ title: 'PR', sourceBranch: 'feature/x' });
      const { files, truncated } = await adapter.prFiles(pr.id);
      expect(files.length).toBeGreaterThan(0);
      expect(typeof truncated).toBe('boolean');
      for (const file of files) {
        expect(file.path.startsWith('/')).toBe(false);
        expect(FILE_CHANGES).toContain(file.change);
      }
    });

    it('listBranches lists the branches under a prefix, by name, with who last committed', async () => {
      const { adapter } = target.build();
      for (const name of ['feature/2-b', 'feature/1-a', 'bug/3-c']) {
        await adapter.createBranch({ name, fromBranch: 'main' });
      }
      const { branches, truncated } = await adapter.listBranches({ prefix: 'feature/' });
      expect(branches.map((b) => b.name)).toEqual(['feature/1-a', 'feature/2-b']);
      expect(truncated).toBe(false);
      for (const branch of branches) {
        expect(branch.sha).toBeTruthy();
        expect(branch.authorName).toBeTruthy();
        expect(new Date(branch.committedAt ?? '').toISOString()).toBe(branch.committedAt);
      }
      const all = await adapter.listBranches();
      expect(all.branches.map((b) => b.name)).toEqual(['bug/3-c', 'feature/1-a', 'feature/2-b']);
      expect(await adapter.listBranches({ prefix: 'nobody/' })).toEqual({
        branches: [],
        truncated: false,
      });
    });

    it('listBranches says when it cut the list, and refuses what would read as an empty one', async () => {
      const { adapter } = target.build();
      await adapter.createBranch({ name: 'feature/a', fromBranch: 'main' });
      await adapter.createBranch({ name: 'feature/b', fromBranch: 'main' });
      const cut = await adapter.listBranches({ limit: 1 });
      expect(cut.branches.map((b) => b.name)).toEqual(['feature/a']);
      expect(cut.truncated).toBe(true);
      await expect(adapter.listBranches({ limit: 0 })).rejects.toThrow(/limit/);
      await expect(adapter.listBranches({ prefix: 'feature/*' })).rejects.toMatchObject({
        code: 'INVALID_PREFIX',
      });
    });

    it('setAutoComplete arms and disarms an open PR, and the status shows it', async () => {
      const { adapter } = target.build();
      if (!adapter.manifest.scm.autoComplete) return;
      const pr = await adapter.createPullRequest({ title: 'PR', sourceBranch: 'feature/arm' });
      // Twice: a caller that resumes must be able to ask for the state it already set.
      for (const enabled of [true, true, false, false]) {
        const result = await adapter.setAutoComplete(pr.id, { enabled });
        expect(result).toMatchObject({ pullRequestId: pr.id, enabled });
        expect((await adapter.prStatus(pr.id)).autoComplete).toBe(enabled);
      }
      await adapter.mergePr(pr.id);
      await expect(adapter.setAutoComplete(pr.id)).rejects.toMatchObject({
        code: 'AUTO_COMPLETE_REFUSED',
      });
    });

    it('requeueChecks queues the stale checks once and finds nothing the second time', async () => {
      const { adapter } = target.build();
      if (!adapter.manifest.scm.requeueChecks) return;
      const pr = await adapter.createPullRequest({ title: 'PR', sourceBranch: 'feature/stale' });
      const first = await adapter.requeueChecks(pr.id);
      expect(first.pullRequestId).toBe(pr.id);
      expect(first.requeued.length).toBeGreaterThan(0);
      // With nothing stale left the answer is an empty list, not a failure. That is all this proves:
      // a check that is still red would be queued again, so callers must bound how often they ask.
      expect((await adapter.requeueChecks(pr.id)).requeued).toEqual([]);
    });

    it('reportCheck answers for the commit it was given, or negotiates the gap', async () => {
      const report = { name: 'ci/tests', state: 'succeeded' as const, commit: 'a'.repeat(40) };
      const soft = target.build({ checkReports: { kind: 'degrade' } });
      const pr = await soft.adapter.createPullRequest({ title: 'PR', sourceBranch: 'feature/r' });
      const result = await soft.adapter.reportCheck(pr.id, report);
      expect(result).toMatchObject({ pullRequestId: pr.id, commit: report.commit });
      expect(result.reported).toBe(soft.adapter.manifest.scm.checkReports);
      if (!result.reported) {
        expect(soft.logger.entries.some((e) => e.level === 'warn')).toBe(true);
        await expect(target.build().adapter.reportCheck(pr.id, report)).rejects.toMatchObject({
          capability: 'checkReports',
        });
      }
    });

    it('requeueChecks is negotiated, never silently skipped, where the provider cannot', async () => {
      const soft = target.build({ requeueChecks: { kind: 'degrade' } });
      const pr = await soft.adapter.createPullRequest({ title: 'PR', sourceBranch: 'feature/q' });
      const result = await soft.adapter.requeueChecks(pr.id);
      if (!soft.adapter.manifest.scm.requeueChecks) {
        expect(result.requeued).toEqual([]);
        expect(soft.logger.entries.some((e) => e.level === 'warn')).toBe(true);
      }
      const strict = target.build();
      if (!strict.adapter.manifest.scm.requeueChecks) {
        await expect(strict.adapter.requeueChecks(pr.id)).rejects.toMatchObject({
          capability: 'requeueChecks',
        });
      }
    });

    it('updatePr changes what it is given and refuses to change nothing', async () => {
      const { adapter } = target.build();
      const pr = await adapter.createPullRequest({ title: 'PR', sourceBranch: 'feature/text' });
      expect((await adapter.updatePr(pr.id, { title: 'New' })).title).toBe('New');
      expect((await adapter.updatePr(pr.id, { body: 'after review' })).title).toBe('New');
      await expect(adapter.updatePr(pr.id, {})).rejects.toMatchObject({ code: 'EMPTY_UPDATE' });
    });

    it('addPullRequestThread returns a thread reference', async () => {
      const { adapter } = target.build();
      const pr = await adapter.createPullRequest({
        title: 'PR',
        sourceBranch: 'feature/x',
        targetBranch: 'main',
      });
      const thread = await adapter.addPullRequestThread(pr.id, 'looks good');
      expect(thread.id).toBeTruthy();
    });
  });
}
