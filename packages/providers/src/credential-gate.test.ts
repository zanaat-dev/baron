import { BaronError } from '@zanaat/baron-core';
import { describe, expect, it, vi } from 'vitest';
import {
  CREDENTIALS_MISSING,
  type GateTarget,
  credentialGated,
  missingCredentials,
} from './credential-gate.js';
import { AZURE_DEVOPS_PROVIDER, type Env, buildIssuesPort, buildScmPort } from './index.js';

const caught = async (call: () => Promise<unknown>): Promise<BaronError> => {
  const error = await call().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(BaronError);
  return error as BaronError;
};

/**
 * Found on BeeMaster, in a git worktree that had no `.baron/credentials`: only the org and the token
 * were in the environment. The ports were built with an empty project and repository anyway, so a
 * read went through with a `<org>//_workitems` URL, a comment hit Azure's HTML 404, and a pull
 * request came back as Azure's raw "A valid repository name is required" under INTERNAL.
 */
describe('a port whose credentials are incomplete', () => {
  const partial: Env = { AZURE_DEVOPS_ORG: 'beekod', AZURE_DEVOPS_TOKEN: 't' };

  it('is still built, so the server starts and can say what is missing', () => {
    expect(() => buildScmPort(AZURE_DEVOPS_PROVIDER, partial)).not.toThrow();
  });

  it('refuses a pull request with CREDENTIALS_MISSING naming each missing key', async () => {
    const scm = buildScmPort(AZURE_DEVOPS_PROVIDER, partial);
    const error = await caught(() =>
      scm.createPullRequest({ sourceBranch: 'feature/x', targetBranch: 'main', title: 't' }),
    );
    expect(error.code).toBe(CREDENTIALS_MISSING);
    expect(error.message).toContain('AZURE_DEVOPS_PROJECT');
    expect(error.message).toContain('AZURE_DEVOPS_REPO');
    expect(error.message).not.toContain('AZURE_DEVOPS_ORG');
    expect(error.details).toMatchObject({
      provider: AZURE_DEVOPS_PROVIDER,
      port: 'scm',
      missing: ['AZURE_DEVOPS_PROJECT', 'AZURE_DEVOPS_REPO'],
    });
  });

  it('refuses an issue read instead of answering with a project-less URL', async () => {
    const issues = buildIssuesPort(
      {
        provider: AZURE_DEVOPS_PROVIDER,
        roleMap: { stateKey: 'state', states: { in_progress: { state: 'Doing' } } },
        typeMap: { task: 'Task' },
        gapPolicy: {},
      },
      partial,
    );
    const error = await caught(() => issues.get('3692'));
    expect(error.code).toBe(CREDENTIALS_MISSING);
    expect(error.message).toContain('AZURE_DEVOPS_PROJECT');
  });

  it('names where it looked when the installation says', async () => {
    const scm = buildScmPort(AZURE_DEVOPS_PROVIDER, partial, undefined, undefined, {
      credentialsLocation: '/work/tree/.baron/credentials',
    });
    const error = await caught(() => scm.prStatus('1'));
    expect(error.message).toContain('/work/tree/.baron/credentials');
  });
});

describe('missingCredentials', () => {
  it('counts an empty value as missing, as mergeCredentials does', () => {
    expect(missingCredentials(['A', 'B', 'C'], { A: 'x', B: '' })).toEqual(['B', 'C']);
  });
});

interface Echo {
  echo(value: string): Promise<string>;
  optional?(value: string): Promise<string>;
}

describe('credentialGated', () => {
  const keys = ['ORG', 'REPO'] as const;
  const create = vi.fn(
    (env: Env): Echo => ({
      echo: async (value) => `${env.ORG}/${env.REPO}/${value}`,
    }),
  );
  const target: GateTarget = { provider: 'p', port: 'scm' };

  it('hands back the transport itself when nothing is missing', () => {
    const env = { ORG: 'o', REPO: 'r' };
    const built = credentialGated(target, keys, env, create);
    expect(built).toEqual(create.mock.results.at(-1)?.value);
  });

  it('keeps an optional method the transport lacks absent, so the core still sees the gap', () => {
    const gated = credentialGated(target, keys, { ORG: 'o' }, create);
    expect(gated.optional).toBeUndefined();
    expect(typeof gated.echo).toBe('function');
  });

  // Credentials were read once, at server start: a `.baron/credentials` written afterwards changed
  // nothing until the server was restarted, and nothing said so.
  it('reads the credentials again on each refused call, and goes through once they are complete', async () => {
    let current: Env = { ORG: 'o' };
    const gated = credentialGated(target, keys, current, create, {
      reloadCredentials: () => current,
    });
    expect((await caught(() => gated.echo('x'))).code).toBe(CREDENTIALS_MISSING);
    current = { ORG: 'o', REPO: 'r' };
    await expect(gated.echo('x')).resolves.toBe('o/r/x');
  });

  it('says a restart is needed when it cannot read the credentials again', async () => {
    const gated = credentialGated(target, keys, { ORG: 'o' }, create);
    const error = await caught(() => gated.echo('x'));
    expect(error.message).toMatch(/restart/i);
  });
});
