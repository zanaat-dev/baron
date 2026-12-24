import { CredentialRejectedError } from '@zanaat/baron-core';
import { describe, expect, it, vi } from 'vitest';
import { type GithubSignInStore, isExpiring, replaceGithubToken, signInExtras } from './oauth.js';

const HOUR = 3_600_000;
type Values = Record<string, string | undefined>;

/** A store whose updates run one at a time, as the credentials file's lock makes them. */
function memoryStore(
  stored: Values,
  environment: Values = {},
): GithubSignInStore & { stored: Values } {
  let last: Promise<unknown> = Promise.resolve();
  const self = {
    stored,
    read: () => ({ ...self.stored, ...environment }),
    update(change: Parameters<GithubSignInStore['update']>[0]) {
      const run = last.then(async () => {
        self.stored = { ...self.stored, ...(await change(self.stored)) };
        return self.read();
      });
      last = run.catch(() => undefined);
      return run;
    },
  };
  return self;
}

/** GitHub's side of a renewal: a refresh token works once, and the client secret is never sent. */
function tokenEndpoint(valid: string) {
  let refresh = valid;
  let issued = 0;
  return vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, string>;
    expect(body).not.toHaveProperty('client_secret');
    expect(body).toMatchObject({ grant_type: 'refresh_token', client_id: 'app' });
    if (body.refresh_token !== refresh) {
      // As the live service answers without a client secret; the docs promise `bad_refresh_token`.
      return Response.json({
        error: 'incorrect_client_credentials',
        error_description: 'The client_id and/or client_secret passed are incorrect.',
      });
    }
    issued += 1;
    refresh = `ghr_${issued}`;
    return Response.json({
      access_token: `gho_${issued}`,
      expires_in: 28_800,
      refresh_token: refresh,
    });
  });
}

const signedIn = (): Values => ({
  GITHUB_TOKEN: 'gho_0',
  GITHUB_REFRESH_TOKEN: 'ghr_0',
  GITHUB_TOKEN_EXPIRES_AT: new Date(Date.now() - HOUR).toISOString(),
  GITHUB_OAUTH_CLIENT_ID: 'app',
});

const asFetch = (f: unknown) => f as typeof fetch;

describe('what a sign-in stores beside the token', () => {
  it('keeps the refresh token, the expiry and the app that can renew it', () => {
    const now = Date.parse('2026-12-24T10:00:00.000Z');
    expect(
      signInExtras(
        { access_token: 'gho_x', refresh_token: 'ghr_x', expires_in: 28_800 },
        'app',
        now,
      ),
    ).toEqual({
      GITHUB_REFRESH_TOKEN: 'ghr_x',
      GITHUB_TOKEN_EXPIRES_AT: '2026-12-24T18:00:00.000Z',
      GITHUB_OAUTH_CLIENT_ID: 'app',
    });
  });

  it('is nothing for a token that does not expire', () => {
    expect(signInExtras({ access_token: 'gho_x' }, 'app')).toEqual({});
  });
});

describe('isExpiring', () => {
  const now = Date.parse('2026-12-24T10:00:00.000Z');
  it.each([
    ['2026-12-24T09:59:00.000Z', true],
    ['2026-12-24T10:00:30.000Z', true],
    ['2026-12-24T10:05:00.000Z', false],
    [undefined, false],
    ['not a date', false],
  ])('%s → %s', (at, expected) => expect(isExpiring(at, now)).toBe(expected));
});

describe('replacing a token', () => {
  it('renews the sign-in and stores the new pair', async () => {
    const store = memoryStore(signedIn());
    const github = tokenEndpoint('ghr_0');
    const next = await replaceGithubToken(store, 'gho_0', asFetch(github));
    expect(next?.token).toBe('gho_1');
    expect(isExpiring(next?.expiresAt)).toBe(false);
    expect(store.stored).toMatchObject({ GITHUB_TOKEN: 'gho_1', GITHUB_REFRESH_TOKEN: 'ghr_1' });
  });

  it('spends the refresh token once however many callers find the same token expired', async () => {
    // Four ports in one process, and any number of processes, hold the same token. A second renewal
    // would present a spent refresh token and lose the sign-in for everyone.
    const store = memoryStore(signedIn());
    const github = tokenEndpoint('ghr_0');
    const all = await Promise.all(
      Array.from({ length: 8 }, () => replaceGithubToken(store, 'gho_0', asFetch(github))),
    );
    expect(all.map((t) => t?.token)).toEqual(Array(8).fill('gho_1'));
    expect(github).toHaveBeenCalledTimes(1);
  });

  it('takes a token that is already there without renewing anything', async () => {
    const store = memoryStore({ ...signedIn(), GITHUB_TOKEN: 'gho_newer' });
    const github = tokenEndpoint('ghr_0');
    expect((await replaceGithubToken(store, 'gho_0', asFetch(github)))?.token).toBe('gho_newer');
    expect(github).not.toHaveBeenCalled();
  });

  it.each([
    ['a personal token pasted over a sign-in', { ...signedIn(), GITHUB_TOKEN: 'github_pat_1' }, {}],
    ['a token without a refresh token', { GITHUB_TOKEN: 'gho_0' }, {}],
    ['a token from the environment', signedIn(), { GITHUB_TOKEN: 'gho_env' }],
  ])('never renews %s', async (_label, stored: Values, environment: Values) => {
    const store = memoryStore(stored, environment);
    const github = tokenEndpoint('ghr_0');
    const used = store.read().GITHUB_TOKEN as string;
    expect(await replaceGithubToken(store, used, asFetch(github))).toBeUndefined();
    expect(github).not.toHaveBeenCalled();
    expect(store.stored).toEqual(stored);
  });

  it('says to sign in again when the refresh token has ended, not that the app is wrong', async () => {
    const store = memoryStore(signedIn());
    const error = await replaceGithubToken(
      store,
      'gho_0',
      asFetch(tokenEndpoint('something else')),
    ).catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(CredentialRejectedError);
    expect((error as Error).message).toMatch(/baron init.*refresh token was already used/s);
    expect((error as Error).message).not.toMatch(/client_secret passed|gh[or]_/);
  });

  it('passes on any other reason GitHub gives for a refusal', async () => {
    const refusal = { error: 'bad_refresh_token', error_description: 'It is spent.' };
    await expect(
      replaceGithubToken(
        memoryStore(signedIn()),
        'gho_0',
        asFetch(async () => Response.json(refusal)),
      ),
    ).rejects.toThrow(/baron init.*It is spent\./s);
  });

  it('does not send anyone to sign in again because the network was down', async () => {
    const store = memoryStore(signedIn());
    const down = asFetch(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(replaceGithubToken(store, 'gho_0', down)).rejects.toMatchObject({
      code: 'GITHUB_RENEWAL_FAILED',
    });
    expect(store.stored).toEqual(expect.objectContaining({ GITHUB_REFRESH_TOKEN: 'ghr_0' }));
  });
});
