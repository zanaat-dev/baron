import { describe, expect, it } from 'vitest';
import type { CapabilityManifest } from './capabilities.js';
import type { IssuesProviderConfig, NativeTarget } from './config.js';
import { BaseIssuesAdapter, type IssuesTransport, type NativeIssue } from './ports.js';

/**
 * These cases cannot be expressed in the conformance suite: its in-memory transport only reaches a
 * given state THROUGH Baron's own writes, and `transition` clears stale role labels on the way. The
 * drift here is created BEHIND Baron's back — GitHub closing an item itself when a PR with
 * `Closes #N` merges, or a human reopening one in the UI — so it takes a transport that can report
 * a combination Baron would never write.
 */

const manifest: CapabilityManifest = {
  provider: 'label-keyed',
  issues: {
    hierarchy: false,
    subIssues: false,
    separateBoardColumn: false,
    sprints: false,
    arbitraryStates: false,
    nativeLabels: true,
    nativeTypes: false,
    typeFiltering: false,
    comments: true,
    issueLinks: false,
    assignment: true,
  },
};

// A GitHub-shaped map: most roles ride labels, but `done` also pins the native closed state.
const cfg: IssuesProviderConfig = {
  provider: 'label-keyed',
  roleMap: {
    stateKey: 'label',
    states: {
      in_progress: { label: 'in-progress' },
      in_review: { label: 'in-review' },
      done: { state: 'closed', label: 'done' },
    },
  },
  typeMap: { epic: 'issue', story: 'issue', task: 'issue', subtask: 'issue', bug: 'issue' },
  linkMap: {},
  gapPolicy: {},
};

/** Build an adapter over a provider reporting the given state/label combination, recording writes. */
function adapterFor(discriminator: string, labels: readonly string[]) {
  const removed: string[] = [];
  const added: string[] = [];
  const native: NativeIssue = {
    id: '12',
    key: '#12',
    title: 'an item the provider changed on its own',
    nativeType: 'issue',
    discriminator,
    labels,
  };
  const transport: IssuesTransport = {
    async createIssue() {
      return native;
    },
    async getIssue() {
      return native;
    },
    async applyTarget(_id: string, _target: NativeTarget) {
      return native;
    },
    async addLabel() {},
    async queryIssues() {
      return [native];
    },
    async addComment(_id: string, body: string) {
      return { id: 'c1', body };
    },
    async listComments() {
      return [];
    },
    async assignIssue() {
      return native;
    },
    async setIteration() {
      return native;
    },
    async updateIssue() {
      return native;
    },
    async linkIssues() {},
    async currentUser() {
      return 'nobody';
    },
    async listIterations() {
      return [];
    },
  };
  const recording: IssuesTransport = {
    ...transport,
    async addLabel(_id: string, label: string) {
      added.push(label);
    },
    async removeLabel(_id: string, label: string) {
      removed.push(label);
    },
  };
  return { adapter: new BaseIssuesAdapter(manifest, cfg, recording), added, removed };
}

/** Read back an item the provider reports in the given state/label combination. */
function readIssue(discriminator: string, labels: readonly string[]) {
  return adapterFor(discriminator, labels).adapter.get('12');
}

describe('role read when the provider changed the item behind Baron', () => {
  it('reads done from the closed state even though a stale in-progress label remains', async () => {
    // The reported bug: a PR merges with `Closes #12`, GitHub closes the item, no transition ever
    // runs — so the label Baron wrote at task-start is still there and used to win the read.
    const issue = await readIssue('closed', ['in-progress', 'type:task']);
    expect(issue.role).toBe('done');
    expect(issue.nativeState).toBe('closed');
    // The label is still reported as-is: the read tells the truth, it does not quietly rewrite it.
    expect(issue.labels).toContain('in-progress');
  });

  it('still reads the label role while the provider state says nothing', async () => {
    const issue = await readIssue('open', ['in-progress']);
    expect(issue.role).toBe('in_progress');
  });

  it('reports no role rather than a stale done for a reopened item', async () => {
    // The mirror case: `done` pins the closed state, so a `done` label on an OPEN item is a
    // leftover from before the reopen. Claiming done here would report finished work as finished
    // twice over; claiming in-flight would invent a role nothing supports.
    const issue = await readIssue('open', ['done']);
    expect(issue.role).toBeUndefined();
  });
});

describe('reconcile: emulated labels must not outlive the state that contradicts them', () => {
  it('clears the stale in-progress label a merge left behind, and adds the one the state implies', async () => {
    // Reported three landings in a row: GitHub closes the item via `Closes #N`, no transition ever
    // runs, so the label task-start wrote survives and the board keeps showing finished work as
    // in-flight. The label is Baron's own emulation — Baron has to clear it.
    const { adapter, added, removed } = adapterFor('closed', ['in-progress', 'type:task']);
    const issue = await adapter.reconcile('12');

    expect(removed).toEqual(['in-progress']);
    expect(added).toEqual(['done']);
    expect(issue.role).toBe('done');
    expect(issue.labels).not.toContain('in-progress');
    // A label that carries no role is none of reconcile's business.
    expect(issue.labels).toContain('type:task');
  });

  it('is idempotent — a second run writes nothing', async () => {
    const { adapter, added, removed } = adapterFor('closed', ['done', 'type:task']);
    await adapter.reconcile('12');
    expect(removed).toEqual([]);
    expect(added).toEqual([]);
  });

  it('leaves an in-flight item alone: the state implies no role, so the label is the only truth', async () => {
    const { adapter, added, removed } = adapterFor('open', ['in-progress']);
    const issue = await adapter.reconcile('12');
    expect(removed).toEqual([]);
    expect(added).toEqual([]);
    expect(issue.role).toBe('in_progress');
  });
});

// The same GitHub-shaped map, but backlog is a plain `open` — which is also what an item in progress
// looks like on a flat provider.
const backlogOpenCfg: IssuesProviderConfig = {
  ...cfg,
  roleMap: {
    stateKey: 'label',
    states: {
      backlog: { state: 'open' },
      in_progress: { label: 'in-progress' },
      in_review: { label: 'in-review' },
      done: { state: 'closed', label: 'done' },
    },
  },
};

function backlogAdapter(items: readonly NativeIssue[], cfgOverride = backlogOpenCfg) {
  const transport = adapterFor('open', []).adapter as unknown as { transport: IssuesTransport };
  const base = transport.transport;
  const recording: IssuesTransport = {
    ...base,
    async getIssue(id: string) {
      const found = items.find((item) => item.id === id);
      if (found === undefined) throw new Error(`no item ${id}`);
      return found;
    },
    async queryIssues(query) {
      // Like a provider matching by its own state: `open` matches everything open.
      const wantsOpen = query.targets?.some((target) => target.state === 'open') ?? false;
      return items.filter((item) => !wantsOpen || item.discriminator === 'open');
    },
  };
  return new BaseIssuesAdapter(manifest, cfgOverride, recording);
}

function item(id: string, discriminator: string, labels: readonly string[]): NativeIssue {
  return { id, key: `#${id}`, title: id, nativeType: 'issue', discriminator, labels };
}

describe('role read when backlog maps to the plain open state', () => {
  it('reads in_progress for an open item with the in-progress label', async () => {
    const adapter = backlogAdapter([item('1', 'open', ['in-progress'])]);
    expect((await adapter.get('1')).role).toBe('in_progress');
  });

  it('reads backlog for an open item with no role label', async () => {
    const adapter = backlogAdapter([item('1', 'open', ['type:task'])]);
    expect((await adapter.get('1')).role).toBe('backlog');
  });

  it('still reads done for a closed item with a leftover in-progress label', async () => {
    const adapter = backlogAdapter([item('1', 'closed', ['in-progress'])]);
    expect((await adapter.get('1')).role).toBe('done');
  });

  it('reads backlog, not done, for a reopened item with a leftover done label', async () => {
    const adapter = backlogAdapter([item('1', 'open', ['done'])]);
    expect((await adapter.get('1')).role).toBe('backlog');
  });

  it('skips a stale done label and still reads the live role label beside it', async () => {
    const adapter = backlogAdapter([item('1', 'open', ['done', 'in-review'])]);
    expect((await adapter.get('1')).role).toBe('in_review');
  });

  it('query by role agrees with get: backlog leaves out the item in progress', async () => {
    const adapter = backlogAdapter([
      item('1', 'open', ['in-progress']),
      item('2', 'open', []),
      item('3', 'open', ['done']),
    ]);
    const backlog = await adapter.query({ role: 'backlog' });
    expect(backlog.map((issue) => issue.id)).toEqual(['2', '3']);
    for (const issue of backlog) expect((await adapter.get(issue.id)).role).toBe('backlog');
  });

  it('applies the limit after the role filter', async () => {
    const adapter = backlogAdapter([item('1', 'open', ['in-progress']), item('2', 'open', [])]);
    const backlog = await adapter.query({ role: 'backlog', limit: 1 });
    expect(backlog.map((issue) => issue.id)).toEqual(['2']);
  });

  it('does not reconcile away the label of an open item in progress', async () => {
    const adapter = backlogAdapter([item('1', 'open', ['in-progress'])]);
    const issue = await adapter.reconcile('1');
    expect(issue.role).toBe('in_progress');
    expect(issue.labels).toContain('in-progress');
  });

  it('reads as before when the map has no backlog', async () => {
    const adapter = backlogAdapter(
      [item('1', 'open', ['in-progress']), item('2', 'open', [])],
      cfg,
    );
    expect((await adapter.get('1')).role).toBe('in_progress');
    expect((await adapter.get('2')).role).toBeUndefined();
  });

  it('reads a state-keyed provider by its state alone', async () => {
    const stateKeyed: IssuesProviderConfig = {
      ...cfg,
      roleMap: {
        stateKey: 'state',
        states: { backlog: { state: 'New' }, in_progress: { state: 'Active' } },
      },
    };
    const adapter = backlogAdapter(
      [item('1', 'New', ['in-progress']), item('2', 'Active', [])],
      stateKeyed,
    );
    expect((await adapter.get('1')).role).toBe('backlog');
    expect((await adapter.get('2')).role).toBe('in_progress');
  });
});
