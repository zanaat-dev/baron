import { BaronError, CredentialRejectedError } from '@zanaat/baron-core';
import { GITHUB_PROVIDER } from './provider.js';

/**
 * What the browser sign-in writes beside GITHUB_TOKEN when GitHub issues a token that expires, and
 * what a renewal reads back. A personal access token has none of these.
 */
export const GITHUB_TOKEN_KEY = 'GITHUB_TOKEN';
export const GITHUB_REFRESH_TOKEN_KEY = 'GITHUB_REFRESH_TOKEN';
export const GITHUB_TOKEN_EXPIRES_AT_KEY = 'GITHUB_TOKEN_EXPIRES_AT';
/** The app the token was issued to: a renewal has to name it, and needs no secret for it. */
export const GITHUB_OAUTH_CLIENT_ID_KEY = 'GITHUB_OAUTH_CLIENT_ID';

/** Everything a browser sign-in stores beyond the token, so replacing the token can clear it. */
export const GITHUB_SIGN_IN_KEYS = [
  GITHUB_REFRESH_TOKEN_KEY,
  GITHUB_TOKEN_EXPIRES_AT_KEY,
  GITHUB_OAUTH_CLIENT_ID_KEY,
] as const;

export const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';

/** Asks GitHub for a token that expires, with a refresh token beside it, whatever the app's default. */
export const OFFLINE_ACCESS_SCOPE = 'offline_access';

/** The prefixes of tokens an app issues for a person: an OAuth App's and a GitHub App's. */
const APP_ISSUED_TOKEN = /^gh[ou]_/;

/** Renew this long before the expiry, so a request does not set off with a token about to die. */
const RENEW_AHEAD_MS = 60_000;

/** A renewal holds a lock others wait on, so it gives up rather than hang on a dead connection. */
const RENEWAL_TIMEOUT_MS = 15_000;

/**
 * What GitHub answers when a refresh token has been used or has ended and no client secret came with
 * it, in place of the documented `bad_refresh_token`. Its description blames the client id, which is
 * not what is wrong.
 */
const REFRESH_TOKEN_ENDED = 'incorrect_client_credentials';

/** The token endpoint's answer, for a first sign-in and for a renewal alike. */
export interface GithubTokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  error?: string;
  error_description?: string;
}

type Stored = Readonly<Record<string, string | undefined>>;

/**
 * The stored form of what GitHub issued beside the token. Empty when it issued a token that does not
 * expire: an app or a server that does not support expiring tokens ignores the scope that asks.
 */
export function signInExtras(
  token: GithubTokenResponse,
  clientId: string,
  now: number = Date.now(),
): Record<string, string> {
  if (token.refresh_token === undefined || token.refresh_token.length === 0) return {};
  return {
    [GITHUB_REFRESH_TOKEN_KEY]: token.refresh_token,
    ...(token.expires_in !== undefined
      ? { [GITHUB_TOKEN_EXPIRES_AT_KEY]: new Date(now + token.expires_in * 1000).toISOString() }
      : {}),
    [GITHUB_OAUTH_CLIENT_ID_KEY]: clientId,
  };
}

/** True when the stored expiry is past or about to be. An unknown expiry is left for GitHub to judge. */
export function isExpiring(expiresAt: string | undefined, now: number = Date.now()): boolean {
  if (expiresAt === undefined) return false;
  const at = Date.parse(expiresAt);
  return !Number.isNaN(at) && at - now < RENEW_AHEAD_MS;
}

function refusalReason(answer: GithubTokenResponse): string {
  if (answer.error === REFRESH_TOKEN_ENDED) {
    return `its refresh token was already used or is no longer valid (${answer.error})`;
  }
  return answer.error_description ?? answer.error ?? 'no token returned';
}

/**
 * Trade a refresh token for a new pair, which is returned in its stored form. No client secret:
 * GitHub does not ask for one when the token came from the device flow.
 */
async function renewed(
  doFetch: typeof fetch,
  refreshToken: string,
  clientId: string,
): Promise<Record<string, string>> {
  let answer: GithubTokenResponse;
  try {
    const response = await doFetch(GITHUB_TOKEN_URL, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(RENEWAL_TIMEOUT_MS),
    });
    answer = (await response.json()) as GithubTokenResponse;
  } catch (error) {
    // Not a refusal: the sign-in may be fine, so nobody should be sent to repeat it.
    throw new BaronError(
      `Could not reach GitHub to renew the sign-in: ${error instanceof Error ? error.message : String(error)}. Try again.`,
      'GITHUB_RENEWAL_FAILED',
    );
  }
  if (answer.access_token === undefined || answer.access_token.length === 0) {
    throw new CredentialRejectedError(
      GITHUB_PROVIDER,
      `the sign-in could not be renewed: ${refusalReason(answer)}`,
    );
  }
  return { [GITHUB_TOKEN_KEY]: answer.access_token, ...signInExtras(answer, clientId) };
}

/** Where a sign-in is kept, as its owner lends it to the renewal. */
export interface GithubSignInStore {
  /** The credentials in effect now: the environment over what is stored. */
  read(): Stored;
  /**
   * Change what is stored as one step no other process sharing it can interleave with. `change` gets
   * what is stored at that moment, without the environment, and returns the keys to write, or
   * undefined for none. Resolves to the credentials in effect afterwards.
   */
  update(
    change: (stored: Stored) => Promise<Readonly<Record<string, string>> | undefined>,
  ): Promise<Stored>;
}

export interface GithubToken {
  readonly token: string;
  readonly expiresAt?: string | undefined;
}

export function githubTokenIn(credentials: Stored): GithubToken {
  return {
    token: credentials[GITHUB_TOKEN_KEY] ?? '',
    expiresAt: credentials[GITHUB_TOKEN_EXPIRES_AT_KEY],
  };
}

/**
 * What to use instead of `used`, a token that is expiring or that GitHub rejected: the one stored
 * now if someone has already replaced it, otherwise a renewed one, otherwise undefined.
 *
 * A refresh token works once, and using it also ends the access token it came with. Several
 * transports in one process and several processes share one sign-in, so whoever gets here first
 * renews it for all of them: the store is read again inside the exclusive step, and a token that is
 * no longer `used` means the work is done.
 */
export async function replaceGithubToken(
  store: GithubSignInStore,
  used: string,
  doFetch: typeof fetch = fetch,
): Promise<GithubToken | undefined> {
  const now = githubTokenIn(store.read());
  if (now.token.length > 0 && now.token !== used) return now;
  // A personal token pasted over an old sign-in may still have that sign-in's refresh token beside
  // it. Renewing would quietly swap the token someone chose for one they had replaced.
  if (!APP_ISSUED_TOKEN.test(used)) return undefined;

  const after = githubTokenIn(
    await store.update(async (stored) => {
      const refreshToken = stored[GITHUB_REFRESH_TOKEN_KEY];
      const clientId = stored[GITHUB_OAUTH_CLIENT_ID_KEY];
      if (stored[GITHUB_TOKEN_KEY] !== used) return undefined;
      if (refreshToken === undefined || refreshToken.length === 0) return undefined;
      if (clientId === undefined || clientId.length === 0) return undefined;
      return renewed(doFetch, refreshToken, clientId);
    }),
  );
  return after.token.length > 0 && after.token !== used ? after : undefined;
}
