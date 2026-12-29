import { CredentialRejectedError } from '@zanaat/baron-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGithubCredentialProbe } from './credential.js';
import { createGithubIntrospector } from './introspector.js';
import { createGithubTransport } from './transport.js';

// The real octokit over a stubbed fetch, unlike the other suites here: what is under test is the
// header GitHub receives and how often, which a mocked client cannot show.
interface Sent {
  readonly method: string;
  readonly path: string;
  readonly token: string;
}

const sent: Sent[] = [];
/** The tokens GitHub accepts at this moment; everything else is answered 401. */
let accepted: Set<string>;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const issue = (number: number) => ({
  number,
  title: 't',
  body: '',
  state: 'open',
  labels: [],
  html_url: `https://github.test/${number}`,
});

beforeEach(() => {
  sent.length = 0;
  accepted = new Set(['fresh']);
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const token = (new Headers(init.headers).get('authorization') ?? '').replace(/^token /, '');
    sent.push({ method: init.method ?? 'GET', path, token });
    if (!accepted.has(token)) return json(401, { message: 'Bad credentials' });
    if (path === '/graphql') {
      return json(200, { data: { viewer: { login: `owner-of-${token}` } } });
    }
    return json(200, issue(7));
  });
});

afterEach(() => vi.unstubAllGlobals());

const repo = { owner: 'o', repo: 'r' };

describe('a token GitHub rejects', () => {
  it('is named as such, with the command that replaces it, instead of "Bad credentials" alone', async () => {
    const error = await createGithubTransport({ ...repo, token: 'gho_secret' })
      .getIssue('7')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CredentialRejectedError);
    expect((error as CredentialRejectedError).code).toBe('CREDENTIAL_REJECTED');
    expect((error as Error).message).toMatch(/baron init.*Bad credentials/s);
    // The message is read by a person and by an agent's log; the token has no place in either.
    expect((error as Error).message).not.toContain('gho_secret');
  });

  it('is exchanged once for the stored one, which later requests then use from the start', async () => {
    const replaceToken = vi.fn(async () => ({ token: 'fresh' }));
    const transport = createGithubTransport({ ...repo, token: 'expired', replaceToken });
    await expect(transport.getIssue('7')).resolves.toMatchObject({ key: '#7' });
    await transport.getIssue('7');
    expect(sent.map((s) => s.token)).toEqual(['expired', 'fresh', 'fresh']);
    expect(replaceToken).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the same token', 'expired'],
    ['an empty one', ''],
    ['nothing', undefined],
  ])('is not retried when the store holds %s', async (_label, stored) => {
    const transport = createGithubTransport({
      ...repo,
      token: 'expired',
      replaceToken: async () => (stored === undefined ? undefined : { token: stored }),
    });
    await expect(transport.getIssue('7')).rejects.toBeInstanceOf(CredentialRejectedError);
    expect(sent).toHaveLength(1);
  });

  it('is retried once, not in a loop, when the stored one is rejected too', async () => {
    const transport = createGithubTransport({
      ...repo,
      token: 'expired',
      replaceToken: async () => ({ token: 'also-expired' }),
    });
    await expect(transport.getIssue('7')).rejects.toBeInstanceOf(CredentialRejectedError);
    expect(sent.map((s) => s.token)).toEqual(['expired', 'also-expired']);
  });

  it('repeats the rejected request only, so a write already made is not made twice', async () => {
    // The token dies between two requests of ONE transport call: the label is added, then the issue
    // is read. Repeating the call instead of the request would have sent the write again.
    accepted = new Set(['old']);
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const response = await answer(input, init);
      accepted = new Set(['fresh']);
      return response;
    });
    const transport = createGithubTransport({
      ...repo,
      token: 'old',
      replaceToken: async () => ({ token: 'fresh' }),
    });
    await transport.applyTarget('7', { label: 'in-progress' });
    expect(sent.map((s) => `${s.method} ${s.token}`)).toEqual([
      'POST old',
      'GET old',
      'GET fresh',
      'GET fresh',
    ]);
  });

  it("does not leave '@me' answering with the old refusal once the token works again", async () => {
    const store: { token?: string } = {};
    const transport = createGithubTransport({
      ...repo,
      token: 'expired',
      replaceToken: async () => (store.token === undefined ? undefined : { token: store.token }),
    });
    await expect(transport.currentUser?.()).rejects.toBeInstanceOf(CredentialRejectedError);
    store.token = 'fresh';
    await expect(transport.currentUser?.()).resolves.toBe('owner-of-fresh');
  });
});

describe('a token that is about to expire', () => {
  const expired = { token: 'expired', expiresAt: '2026-01-01T00:00:00.000Z' };
  const later = new Date(Date.now() + 3_600_000).toISOString();

  it('is replaced before the request, so nothing is sent only to be refused', async () => {
    const replaceToken = vi.fn(async () => ({ token: 'fresh', expiresAt: later }));
    const transport = createGithubTransport({ ...repo, ...expired, replaceToken });
    await transport.getIssue('7');
    await transport.getIssue('7');
    expect(sent.map((s) => s.token)).toEqual(['fresh', 'fresh']);
    expect(replaceToken).toHaveBeenCalledTimes(1);
  });

  it('is still used when it could not be replaced and GitHub accepts it', async () => {
    accepted = new Set(['expired']);
    const replaceToken = vi.fn(async () => Promise.reject(new Error('no network')));
    const transport = createGithubTransport({ ...repo, ...expired, replaceToken });
    await expect(transport.getIssue('7')).resolves.toMatchObject({ key: '#7' });
  });

  it('fails with why it could not be replaced, which says more than the refusal, asked once', async () => {
    const replaceToken = vi.fn(async () => Promise.reject(new Error('no network')));
    const transport = createGithubTransport({ ...repo, ...expired, replaceToken });
    await expect(transport.getIssue('7')).rejects.toThrow('no network');
    expect(replaceToken).toHaveBeenCalledTimes(1);
  });
});

describe('reading a repository with a token GitHub rejects', () => {
  it('fails introspection instead of reporting a repository without Issue Types', async () => {
    const introspector = createGithubIntrospector({ ...repo, token: 'expired' });
    await expect(introspector.introspect()).rejects.toBeInstanceOf(CredentialRejectedError);
  });

  it('is reported by the probe as rejected, not as a missing permission or an unknown', async () => {
    const probe = createGithubCredentialProbe({ ...repo, token: 'expired' });
    const findings = await probe.probe(['issues:read', 'scm:write']);
    expect(findings.map((f) => f.status)).toEqual(['rejected', 'rejected']);
    expect(findings[0]?.detail).toContain('baron init');
  });
});
