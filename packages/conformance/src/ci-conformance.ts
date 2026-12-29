import {
  type CiPort,
  type GapPolicy,
  RUN_STATUSES,
  type RecordingLogger,
} from '@zanaat/baron-core';
import { describe, expect, it } from 'vitest';

export interface CiConformanceTarget {
  readonly label: string;
  /** Build a fresh ci adapter (in-memory transport) with the given gap policy, plus its logger. */
  build(gapPolicy?: GapPolicy): { adapter: CiPort; logger: RecordingLogger };
}

const isRunStatus = (s: string): boolean => (RUN_STATUSES as readonly string[]).includes(s);

/**
 * The contract every `ci` adapter must satisfy. CI is uniform enough across providers that this
 * asserts the same shape for all of them — crucially that every run resolves to a {@link RunStatus}
 * from the shared vocabulary (never an unmapped native value) while preserving the raw `nativeStatus`.
 * Provider-specific status-map correctness is unit-tested in each adapter; the gap branch is covered
 * in core where a provider lacking a capability can be simulated.
 */
export function runCiConformance(target: CiConformanceTarget): void {
  describe(`ci conformance: ${target.label}`, () => {
    it('declares the ci capabilities as booleans', () => {
      const { adapter } = target.build();
      for (const key of [
        'canTrigger',
        'canCancel',
        'hasStages',
        'hasApprovalGates',
        'providesLogs',
        'hasArtifacts',
      ] as const) {
        expect(typeof adapter.manifest.ci[key]).toBe('boolean');
      }
    });

    it('lists pipelines as normalized definitions', async () => {
      const { adapter } = target.build();
      const pipelines = await adapter.pipelines();
      expect(pipelines.length).toBeGreaterThan(0);
      expect(typeof pipelines[0]?.id).toBe('string');
      expect(typeof pipelines[0]?.name).toBe('string');
    });

    it('lists runs with a normalized RunStatus and preserves the native value', async () => {
      const { adapter } = target.build();
      const runs = await adapter.runs();
      expect(runs.length).toBeGreaterThan(0);
      for (const run of runs) {
        expect(isRunStatus(run.status)).toBe(true);
        expect(run.nativeStatus.length).toBeGreaterThan(0);
        // A run carries the commit it built when the provider reports one, untouched.
        if (run.sha !== undefined) expect(run.sha.length).toBeGreaterThan(0);
      }
    });

    it('finds the runs that validate a pull request, which no branch query can', async () => {
      // Providers build a PR on a ref of their own (refs/pull/<n>/merge), not on the source branch.
      // A trace that only asked by branch missed every PR build — found live on Azure DevOps.
      const { adapter } = target.build();
      const all = await adapter.runs();
      const prRuns = all.filter((r) => r.pullRequestId !== undefined);
      for (const run of prRuns) {
        const found = await adapter.runs({ pullRequestId: run.pullRequestId });
        expect(found.map((r) => r.id)).toContain(run.id);
        for (const f of found) expect(f.pullRequestId).toBe(run.pullRequestId);
      }
      expect(await adapter.runs({ pullRequestId: 'no-such-pull-request' })).toEqual([]);
    });

    it('finds the runs that built a commit, and only those', async () => {
      // How a merged pull request's build on its target branch is found: by the merge commit.
      const { adapter } = target.build();
      const all = await adapter.runs();
      for (const run of all.filter((r) => r.sha !== undefined)) {
        const found = await adapter.runs({ sha: run.sha });
        expect(found.map((r) => r.id)).toContain(run.id);
        for (const f of found) expect(f.sha).toBe(run.sha);
        if (run.branch !== undefined) {
          const onBranch = await adapter.runs({ branch: run.branch, sha: run.sha });
          expect(onBranch.map((r) => r.id)).toContain(run.id);
        }
      }
      expect(await adapter.runs({ sha: 'no-such-commit' })).toEqual([]);
    });

    it('finds the runs in a status, and only those', async () => {
      const { adapter } = target.build();
      const all = await adapter.runs();
      for (const status of new Set(all.map((r) => r.status))) {
        const found = await adapter.runs({ status });
        const expected = all.filter((r) => r.status === status).map((r) => r.id);
        expect(found.map((r) => r.id)).toEqual(expected);
        expect(await adapter.runs({ status, limit: 1 })).toHaveLength(1);
      }
    });

    it('returns run detail with normalized stage statuses', async () => {
      const { adapter } = target.build();
      const runs = await adapter.runs();
      const id = runs[0]?.id as string;
      const detail = await adapter.run(id);
      expect(isRunStatus(detail.status)).toBe(true);
      // The commit a run built is what ties it to a merge; the detail and the listing must agree.
      expect(detail.sha).toBe(runs[0]?.sha);
      for (const stage of detail.stages) {
        expect(isRunStatus(stage.status)).toBe(true);
      }
    });

    it('returns a size-aware log chunk when logs are supported', async () => {
      const { adapter } = target.build();
      if (!adapter.manifest.ci.providesLogs) return;
      const runs = await adapter.runs();
      const chunk = await adapter.logs(runs[0]?.id as string);
      expect(typeof chunk.content).toBe('string');
      expect(typeof chunk.truncated).toBe('boolean');
    });

    it('triggers a run when supported (run, if returned, carries a RunStatus)', async () => {
      const { adapter } = target.build();
      if (!adapter.manifest.ci.canTrigger) return;
      const result = await adapter.trigger({ pipelineId: 'p1' });
      expect(typeof result.accepted).toBe('boolean');
      if (result.run !== undefined) expect(isRunStatus(result.run.status)).toBe(true);
    });

    it('cancels a run when supported and returns a normalized run', async () => {
      const { adapter } = target.build();
      if (!adapter.manifest.ci.canCancel) return;
      const cancelled = await adapter.cancel('1');
      expect(isRunStatus(cancelled.status)).toBe(true);
    });
  });
}
