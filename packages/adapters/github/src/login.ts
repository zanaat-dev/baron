import { ASSIGNEE_ME } from '@zanaat/baron-core';
import type { Octokit } from 'octokit';

/**
 * Resolves an assignee to a GitHub login. '@me' has no REST equivalent, so the token's own login is
 * looked up once and kept. A lookup that failed is not kept: a long-lived server whose token was
 * rejected and then replaced would otherwise go on answering '@me' with the old refusal.
 */
export function createLoginResolver(octokit: Octokit): (assignee: string) => Promise<string> {
  let myLogin: Promise<string> | undefined;
  return (assignee) => {
    if (assignee !== ASSIGNEE_ME) return Promise.resolve(assignee);
    myLogin ??= octokit.rest.users
      .getAuthenticated()
      .then(({ data }) => data.login)
      .catch((error: unknown) => {
        myLogin = undefined;
        throw error;
      });
    return myLogin;
  };
}
