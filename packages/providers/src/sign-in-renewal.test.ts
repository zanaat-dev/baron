import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CredentialRejectedError } from '@zanaat/baron-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GITHUB_PROVIDER,
  createCredentialsFileHooks,
  credentialsPath,
  getProviderDescriptor,
  locateCredentials,
  mergeCredentials,
  withRenewedCredentials,
} from './index.js';

/**
 * Found in use: GitHub issued a sign-in that lasts eight hours, with a refresh token Baron dropped.
 * Renewing one is only safe if everyone sharing the file does it together, because a refresh token
 * works once and ends the access token it came with. So these run against the real file and lock.
 */
const root = { path: '' };
const github = getProviderDescriptor(GITHUB_PROVIDER);
let renewals: number;
let requests: string[];

const EXPIRED = [
  '# my note',
  'GITHUB_OWNER=o',
  'GITHUB_REPO=r',
  'GITHUB_TOKEN=gho_0',
  'GITHUB_REFRESH_TOKEN=ghr_0',
  'GITHUB_TOKEN_EXPIRES_AT=2026-01-01T00:00:00.000Z',
  'GITHUB_OAUTH_CLIENT_ID=app',
  'LINEAR_API_KEY=untouched',
  '',
].join('\n');

const file = () => credentialsPath(root.path);
const contents = () => readFileSync(file(), 'utf8');

/** One running Baron: what it read at start, and its own hooks over the shared file. */
function start(environment: Record<string, string> = {}) {
  const hooks = createCredentialsFileHooks(root.path, environment);
  const env = mergeCredentials(environment, contents());
  return {
    env,
    hooks,
    // Each settles whatever GitHub answers; what matters is the token the request carried.
    reads: () => [
      github.createTransport?.(env, hooks).getIssue('1'),
      github.createScmTransport?.(env, hooks).defaultBranch(),
      github.createCiTransport?.(env, hooks).listRuns({}),
      github.createDeployTransport?.(env, hooks).listDeployments({}),
    ],
  };
}

beforeEach(() => {
  root.path = mkdtempSync(join(tmpdir(), 'baron-renewal-'));
  mkdirSync(join(root.path, '.baron'));
  writeFileSync(file(), EXPIRED, 'utf8');
  renewals = 0;
  requests = [];
  let refresh = 'ghr_0';
  let access = 'gho_0-expired';
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    if (String(input).endsWith('/login/oauth/access_token')) {
      const { refresh_token } = JSON.parse(String(init.body)) as { refresh_token: string };
      await new Promise((r) => setTimeout(r, 30)); // Long enough for everyone else to arrive.
      if (refresh_token !== refresh) return Response.json({ error: 'bad_refresh_token' });
      renewals += 1;
      refresh = `ghr_${renewals}`;
      access = `gho_${renewals}`;
      return Response.json({ access_token: access, refresh_token: refresh, expires_in: 28_800 });
    }
    const token = (new Headers(init.headers).get('authorization') ?? '').replace('token ', '');
    requests.push(token);
    return Response.json({ message: 'x' }, { status: token === access ? 410 : 401 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root.path, { recursive: true, force: true });
});

describe('an expired GitHub sign-in', () => {
  it('is renewed once for every port of every process that shares the file', async () => {
    const processes = [start(), start(), start()];
    const results = await Promise.allSettled(processes.flatMap((p) => p.reads()));
    expect(results).toHaveLength(12);
    for (const r of results) {
      expect(r.status === 'rejected' && r.reason).not.toBeInstanceOf(CredentialRejectedError);
    }
    expect(renewals).toBe(1);
    expect(new Set(requests)).toEqual(new Set(['gho_1']));
  });

  it('is written back in place: the rest of the file stays, and no lock or copy is left', async () => {
    await Promise.allSettled(start().reads());
    expect(contents()).toMatch(/^# my note\nGITHUB_OWNER=o\nGITHUB_REPO=r\nGITHUB_TOKEN=gho_1\n/);
    expect(contents()).toContain('GITHUB_REFRESH_TOKEN=ghr_1\n');
    expect(contents()).toContain('LINEAR_API_KEY=untouched\n');
    expect(contents()).not.toContain('2026-01-01');
    expect(readdirSync(join(root.path, '.baron'))).toEqual(['credentials']);
  });

  it('is left alone when the token in use comes from the environment', async () => {
    await Promise.allSettled(start({ GITHUB_TOKEN: 'gho_env' }).reads());
    expect(renewals).toBe(0);
    expect(contents()).toBe(EXPIRED);
  });

  it('is renewed for work that builds its client from the environment alone', async () => {
    const { env, hooks } = start();
    const renewed = await withRenewedCredentials(env, hooks);
    expect(renewed.GITHUB_TOKEN).toBe('gho_1');
    // Fresh now, so asking again costs nothing.
    expect(await withRenewedCredentials(renewed, hooks)).toBe(renewed);
    expect(renewals).toBe(1);
  });

  it('does not spend the refresh token when the new pair could not be saved', async () => {
    // Root ignores file modes, and there the premise does not hold.
    if (process.getuid?.() === 0) return;
    chmodSync(file(), 0o444);
    try {
      const { env, hooks } = start();
      await expect(github.createTransport?.(env, hooks).getIssue('1')).rejects.toThrow('read-only');
      expect(renewals).toBe(0);
    } finally {
      chmodSync(file(), 0o644);
    }
  });

  it('gets past a lock left by a process that died', async () => {
    const lock = `${file()}.lock`;
    writeFileSync(lock, 'someone else');
    const longAgo = new Date(Date.now() - 60_000);
    utimesSync(lock, longAgo, longAgo);
    await Promise.allSettled(start().reads());
    expect(renewals).toBe(1);
    expect(existsSync(lock)).toBe(false);
  });
});

describe('where the credentials of a git worktree are', () => {
  /** What `git worktree add` leaves on disk, with an absolute or a relative link. */
  function linkedWorktree(link: string): string {
    const worktree = join(root.path, 'wt');
    const gitDir = join(root.path, '.git', 'worktrees', 'wt');
    mkdirSync(join(worktree, '.baron'), { recursive: true });
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, 'commondir'), '../..\n');
    writeFileSync(
      join(worktree, '.git'),
      `gitdir: ${link === 'absolute' ? gitDir : '../.git/worktrees/wt'}\n`,
    );
    return worktree;
  }

  it.each(['absolute', 'relative'])(
    'is the main checkout, when it has none of its own (%s link)',
    (link) => {
      const worktree = linkedWorktree(link);
      expect(readFileSync(locateCredentials(worktree), 'utf8')).toBe(EXPIRED);
    },
  );

  it('is its own file as soon as it has one', () => {
    const worktree = linkedWorktree('absolute');
    writeFileSync(credentialsPath(worktree), 'GITHUB_TOKEN=own\n');
    expect(locateCredentials(worktree)).toBe(credentialsPath(worktree));
  });

  it('is its own path, to be named as missing, when the main checkout has none either', () => {
    const worktree = linkedWorktree('absolute');
    rmSync(file());
    expect(locateCredentials(worktree)).toBe(credentialsPath(worktree));
  });

  it('renews the main checkout’s sign-in rather than a copy', async () => {
    const worktree = linkedWorktree('absolute');
    const hooks = createCredentialsFileHooks(worktree, {});
    await withRenewedCredentials(hooks.reloadCredentials?.() ?? {}, hooks);
    expect(contents()).toContain('GITHUB_TOKEN=gho_1\n');
    expect(existsSync(credentialsPath(worktree))).toBe(false);
  });
});
