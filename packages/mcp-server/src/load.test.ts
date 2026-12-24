import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaronError, type BaronPolicyFile, serializePolicy } from '@zanaat/baron-core';
import { CREDENTIALS_MISSING, credentialsPath, policyPath } from '@zanaat/baron-providers';
import { describe, expect, it, vi } from 'vitest';
import { loadPorts } from './load.js';

const githubPolicy: BaronPolicyFile = {
  version: 1,
  providers: { issues: 'github', scm: 'github' },
  roleMap: {
    github: {
      stateKey: 'label',
      states: {
        in_progress: { label: 'in-progress' },
        done: { state: 'closed', label: 'done' },
      },
    },
  },
  typeMap: { github: { task: 'issue' } },
};

const dummyEnv = { GITHUB_OWNER: 'o', GITHUB_REPO: 'r', GITHUB_TOKEN: 't' };

function withTempRoot(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'baron-mcp-'));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('loadPorts', () => {
  it('throws POLICY_NOT_FOUND when no policy exists', () => {
    withTempRoot((root) => {
      expect(() => loadPorts(root, dummyEnv)).toThrow(BaronError);
    });
  });

  it('builds the issues and scm ports bound by the policy', () => {
    withTempRoot((root) => {
      mkdirSync(join(root, '.baron'), { recursive: true });
      writeFileSync(policyPath(root), serializePolicy(githubPolicy), 'utf8');
      const ports = loadPorts(root, dummyEnv);
      expect(ports.issues?.manifest.provider).toBe('github');
      expect(ports.scm?.manifest.provider).toBe('github');
      // The knowledge loop is always available (local-md store), regardless of provider bindings.
      expect(ports.knowledge).toBeDefined();
    });
  });

  // Found on BeeMaster: in a git worktree with no `.baron/credentials`, the server started on a
  // partial environment, and a credentials file written afterwards changed nothing until restart.
  it('names the missing keys and the file, and reads the file again on the next call', async () => {
    await withTempRootAsync(async (root) => {
      mkdirSync(join(root, '.baron'), { recursive: true });
      writeFileSync(policyPath(root), serializePolicy(githubPolicy), 'utf8');
      const ports = loadPorts(root, { GITHUB_OWNER: 'o' });

      const first = await refusal(() => ports.scm?.prStatus('1'));
      expect(first.code).toBe(CREDENTIALS_MISSING);
      expect(first.details?.missing).toEqual(['GITHUB_REPO', 'GITHUB_TOKEN']);
      expect(first.message).toContain(credentialsPath(root));

      writeFileSync(credentialsPath(root), 'GITHUB_REPO=r\n', 'utf8');
      const second = await refusal(() => ports.scm?.prStatus('1'));
      expect(second.details?.missing).toEqual(['GITHUB_TOKEN']);
    });
  });

  it('renews an expired sign-in before the escape hatch uses it', async () => {
    const authorization: Array<string | null> = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      if (String(input).endsWith('/login/oauth/access_token')) {
        return Response.json({ access_token: 'gho_1', refresh_token: 'ghr_1', expires_in: 28_800 });
      }
      authorization.push(new Headers(init.headers).get('authorization'));
      return Response.json({});
    });
    try {
      await withTempRootAsync(async (root) => {
        mkdirSync(join(root, '.baron'), { recursive: true });
        writeFileSync(policyPath(root), serializePolicy(githubPolicy), 'utf8');
        writeFileSync(
          credentialsPath(root),
          'GITHUB_OWNER=o\nGITHUB_REPO=r\nGITHUB_TOKEN=gho_0\nGITHUB_REFRESH_TOKEN=ghr_0\nGITHUB_TOKEN_EXPIRES_AT=2026-01-01T00:00:00.000Z\nGITHUB_OAUTH_CLIENT_ID=app\n',
          'utf8',
        );
        await loadPorts(root, {}).nativeAccess?.('github', { method: 'GET', path: '/x' });
        expect(authorization).toEqual([expect.stringContaining('gho_1')]);
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

async function withTempRootAsync(fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'baron-mcp-'));
  try {
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function refusal(call: () => Promise<unknown> | undefined): Promise<BaronError> {
  const error = await Promise.resolve()
    .then(call)
    .then(
      () => undefined,
      (e: unknown) => e,
    );
  expect(error).toBeInstanceOf(BaronError);
  return error as BaronError;
}
