import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CredentialRejectedError } from '@zanaat/baron-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Env,
  GITHUB_PROVIDER,
  createCredentialsFileHooks,
  credentialsPath,
  getProviderDescriptor,
} from './index.js';

/**
 * Found in use on a project whose browser sign-in had expired: after `baron init` wrote a new token,
 * the MCP server that was already running went on failing with the old one until it was restarted.
 */
describe('a GitHub port whose token was replaced in the credentials file after it was built', () => {
  let root: string;
  let tokens: string[];

  const save = (token: string) =>
    writeFileSync(
      credentialsPath(root),
      `GITHUB_OWNER=o\nGITHUB_REPO=r\nGITHUB_TOKEN=${token}\n`,
      'utf8',
    );

  const started: Env = { GITHUB_OWNER: 'o', GITHUB_REPO: 'r', GITHUB_TOKEN: 'expired' };
  const github = getProviderDescriptor(GITHUB_PROVIDER);

  /** One read through each port, on a transport built with the token that was there at start. */
  const reads: Array<[string, (hooks: ReturnType<typeof createCredentialsFileHooks>) => unknown]> =
    [
      ['issues', (hooks) => github.createTransport?.(started, hooks).getIssue('1')],
      ['scm', (hooks) => github.createScmTransport?.(started, hooks).defaultBranch()],
      ['ci', (hooks) => github.createCiTransport?.(started, hooks).listRuns({})],
      ['deploy', (hooks) => github.createDeployTransport?.(started, hooks).listDeployments({})],
    ];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'baron-rejected-token-'));
    mkdirSync(join(root, '.baron'));
    save('expired');
    tokens = [];
    vi.stubGlobal('fetch', async (_input: unknown, init: RequestInit) => {
      const token = (new Headers(init.headers).get('authorization') ?? '').replace(/^token /, '');
      tokens.push(token);
      // Any refusal other than 401 will do for "accepted": the payloads are not what is tested.
      return new Response(
        JSON.stringify({ message: token === 'fresh' ? 'gone' : 'Bad credentials' }),
        {
          status: token === 'fresh' ? 410 : 401,
          headers: { 'content-type': 'application/json' },
        },
      );
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(reads)('%s: uses the new token without a restart', async (_port, read) => {
    const hooks = createCredentialsFileHooks(root, {});
    save('fresh');
    const error = await Promise.resolve(read(hooks)).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(CredentialRejectedError);
    expect(tokens.slice(0, 2)).toEqual(['expired', 'fresh']);
  });

  it.each(reads)(
    '%s: says the token was rejected when the file holds the same one',
    async (_port, read) => {
      const hooks = createCredentialsFileHooks(root, {});
      await expect(read(hooks)).rejects.toBeInstanceOf(CredentialRejectedError);
      expect(tokens).toEqual(['expired']);
    },
  );

  it('keeps to the environment, which wins over the file, when the token came from there', async () => {
    const hooks = createCredentialsFileHooks(root, { GITHUB_TOKEN: 'expired' });
    save('fresh');
    await expect(github.createTransport?.(started, hooks).getIssue('1')).rejects.toBeInstanceOf(
      CredentialRejectedError,
    );
    expect(tokens).toEqual(['expired']);
  });
});
