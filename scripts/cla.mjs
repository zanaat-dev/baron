#!/usr/bin/env node
// Records consent to the contribution terms (CONTRIBUTING.md). Run by .github/workflows/cla.yml:
//   node scripts/cla.mjs check   on pull_request: fails while somebody who wrote in it has not signed
//   node scripts/cla.mjs sign    on issue_comment: records the commenter, then runs the check again
// Both run this file from the default branch, never from the pull request.
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PHRASE = 'I have read the contribution terms and I hereby sign them';
const SIGNATURES = '.github/cla-signatures.json';
/** The maintainer holds the copyright already. */
const MAINTAINERS = ['keparlak'];
const WRITE_ATTEMPTS = 5;
const PAGE = 100;

/** GitHub's REST API as `(method, path, body) => json`; a refusal throws with its status. */
function githubApi(token, repo) {
  return async (method, path, body) => {
    const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2026-03-10',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) {
      const error = new Error(`GitHub said ${response.status} to ${method} ${path}: ${text}`);
      error.status = response.status;
      throw error;
    }
    return text === '' ? undefined : JSON.parse(text);
  };
}

async function readSignatures(api) {
  const file = await api('GET', `/contents/${SIGNATURES}`);
  const data = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
  return { sha: file.sha, signed: data.signedContributors };
}

/**
 * Who still has to sign: the author of the pull request and of every commit in it. A bot cannot
 * agree to anything. A commit whose email belongs to no GitHub account has nobody to ask, so it is
 * returned by itself rather than passed over.
 */
export async function unsigned(api, pull) {
  const commits = [];
  for (let page = 1; ; page++) {
    const found = await api('GET', `/pulls/${pull.number}/commits?per_page=${PAGE}&page=${page}`);
    commits.push(...found);
    if (found.length < PAGE) break;
  }
  const { signed } = await readSignatures(api);
  // By id: a login can be given up and taken by somebody else.
  const known = new Set(signed.map((s) => s.id));
  const people = new Map();
  for (const user of [pull.user, ...commits.map((c) => c.author)]) {
    if (!user?.login || user.type === 'Bot' || MAINTAINERS.includes(user.login)) continue;
    if (!known.has(user.id)) people.set(user.id, user);
  }
  return {
    people: [...people.values()],
    commits: commits.filter((c) => !c.author?.login).map((c) => c.sha.slice(0, 7)),
  };
}

export async function check(api, event) {
  const missing = await unsigned(api, event.pull_request);
  const lines = [];
  if (missing.people.length > 0) {
    lines.push(
      `Not signed yet: ${missing.people.map((p) => `@${p.login}`).join(', ')}.`,
      `Read the contribution terms in CONTRIBUTING.md, then post this line as a comment here: ${PHRASE}`,
    );
  }
  if (missing.commits.length > 0) {
    lines.push(
      `No GitHub account for the author of ${missing.commits.join(', ')}: add that email to the ` +
        'account, or write the commit again with one that belongs to it.',
    );
  }
  return lines;
}

/** Returns what was done, for the log. Nothing is written for a comment that is not a signature. */
export async function sign(api, event) {
  const { comment, issue } = event;
  if (issue.pull_request === undefined || comment.body.trim() !== PHRASE) return 'not a signature';
  const pull = await api('GET', `/pulls/${issue.number}`);
  const missing = await unsigned(api, pull);
  // Only somebody this pull request waits for: otherwise any comment could write to main.
  if (!missing.people.some((p) => p.id === comment.user.id)) return 'nothing to sign';

  for (let attempt = 1; ; attempt++) {
    const { sha, signed } = await readSignatures(api);
    if (signed.some((s) => s.id === comment.user.id)) break;
    const entry = {
      name: comment.user.login,
      id: comment.user.id,
      comment_id: comment.id,
      created_at: comment.created_at,
      pullRequestNo: issue.number,
    };
    const next = `${JSON.stringify({ signedContributors: [...signed, entry] }, null, 2)}\n`;
    try {
      await api('PUT', `/contents/${SIGNATURES}`, {
        message: `chore: @${entry.name} signed the contribution terms (#${issue.number}) [skip ci]`,
        content: Buffer.from(next).toString('base64'),
        sha,
      });
      break;
    } catch (error) {
      // 409: somebody else signed in between, so read the file again and add to that.
      if (error.status !== 409 || attempt >= WRITE_ATTEMPTS) throw error;
    }
  }

  const { workflow_runs: runs } = await api(
    'GET',
    `/actions/workflows/cla.yml/runs?event=pull_request&head_sha=${pull.head.sha}&per_page=1`,
  );
  if (runs[0]?.conclusion === 'failure') await api('POST', `/actions/runs/${runs[0].id}/rerun`);
  return `recorded @${comment.user.login}`;
}

async function main(command) {
  const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_EVENT_PATH, GITHUB_STEP_SUMMARY } = process.env;
  const api = githubApi(GITHUB_TOKEN, GITHUB_REPOSITORY);
  const event = JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8'));
  if (command === 'sign') {
    console.log(await sign(api, event));
    return;
  }
  if (command !== 'check') throw new Error('usage: cla.mjs check | sign');
  const lines = await check(api, event);
  if (lines.length === 0) {
    console.log('Everybody who wrote in this pull request has signed the contribution terms.');
    return;
  }
  for (const line of lines) console.log(`::error title=Contribution terms::${line}`);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `${lines.join('\n\n')}\n`);
  process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.argv[2]);
