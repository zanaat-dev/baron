import { ASSIGNEE_ME } from '@zanaat/baron-core';
import type { Octokit } from 'octokit';

/**
 * Resolves an assignee to a GitHub login. '@me' has no REST equivalent, so the token's own login is
 * looked up once and kept. A lookup that failed is not kept: a long-lived server whose token was
 * rejected and then replaced would otherwise go on answering '@me' with the old refusal.
 *
 * Asked through GraphQL because REST's GET /user is closed to a GitHub App's token and to the one
 * GitHub Actions hands a job; `viewer` answers those with the bot's login.
 */
export function createLoginResolver(octokit: Octokit): (assignee: string) => Promise<string> {
  let myLogin: Promise<string> | undefined;
  return (assignee) => {
    if (assignee !== ASSIGNEE_ME) return Promise.resolve(assignee);
    myLogin ??= octokit
      .graphql<{ viewer: { login: string } }>('{ viewer { login } }')
      .then(({ viewer }) => viewer.login)
      .catch((error: unknown) => {
        myLogin = undefined;
        throw error;
      });
    return myLogin;
  };
}
