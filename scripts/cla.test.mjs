import { describe, expect, it } from 'vitest';
import { PHRASE, check, sign } from './cla.mjs';

const kim = { login: 'kim', id: 7, type: 'User' };
const lee = { login: 'lee', id: 8, type: 'User' };
const owner = { login: 'keparlak', id: 1, type: 'User' };
const bot = { login: 'helper[bot]', id: 2, type: 'Bot' };

/** A repository with one pull request, held in memory; `conflicts` writes are lost to somebody else. */
function repository({ author = kim, commits = [author], signed = [], conflicts = 0 } = {}) {
  const state = { signed: [...signed], messages: [], reruns: [] };
  let left = conflicts;
  const api = async (method, path, body) => {
    if (path.startsWith('/pulls/5/commits')) {
      const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
      return commits
        .slice((page - 1) * 100, page * 100)
        .map((user, i) => ({ sha: `${i}`.padStart(40, 'a'), author: user }));
    }
    if (path === '/pulls/5') return { number: 5, user: author, head: { sha: 'abc' } };
    if (path.startsWith('/actions/workflows/')) {
      return { workflow_runs: [{ id: 99, conclusion: 'failure' }] };
    }
    if (path.startsWith('/actions/runs/')) {
      state.reruns.push(path);
      return undefined;
    }
    if (method === 'GET') {
      const text = JSON.stringify({ signedContributors: state.signed });
      return { sha: `v${state.signed.length}`, content: Buffer.from(text).toString('base64') };
    }
    if (left > 0) {
      left -= 1;
      state.signed.push({ name: 'other', id: 100 + left });
      throw Object.assign(new Error('conflict'), { status: 409 });
    }
    state.signed = JSON.parse(Buffer.from(body.content, 'base64').toString()).signedContributors;
    state.messages.push(body.message);
    return {};
  };
  return { api, state };
}
const opened = (user) => ({ pull_request: { number: 5, user } });
const comment = (user, body = PHRASE, issue = {}) => ({
  comment: { id: 3, body, user, created_at: '2026-12-29T10:00:00Z' },
  issue: { number: 5, pull_request: {}, ...issue },
});

describe('the contribution terms check', () => {
  it('asks the author, and everybody else who wrote a commit, by name', async () => {
    const { api } = repository({ commits: [kim, lee, kim] });
    expect((await check(api, opened(kim)))[0]).toBe('Not signed yet: @kim, @lee.');
  });

  it('passes the maintainer, bots and those who signed', async () => {
    const { api } = repository({ author: bot, commits: [owner, bot, kim], signed: [{ id: 7 }] });
    expect(await check(api, opened(bot))).toEqual([]);
  });

  it('knows a signature by the account, not by a login somebody can take over', async () => {
    const { api } = repository({ signed: [{ name: 'kim', id: 999 }] });
    expect(await check(api, opened(kim))).toHaveLength(2);
  });

  it('does not pass over a commit without an account, nor one past the first page', async () => {
    const { api } = repository({ author: owner, commits: [...Array(100).fill(owner), null] });
    expect(await check(api, opened(owner))).toEqual([
      expect.stringContaining('No GitHub account for the author of'),
    ]);
  });
});

describe('signing the contribution terms', () => {
  it('records the commenter, keeps who signed meanwhile, and runs the check again', async () => {
    const { api, state } = repository({ conflicts: 2 });
    expect(await sign(api, comment(kim, ` ${PHRASE}\n`))).toBe('recorded @kim');
    expect(state.signed.map((s) => s.name)).toEqual(['other', 'other', 'kim']);
    expect(state.signed[2]).toMatchObject({ id: 7, comment_id: 3, pullRequestNo: 5 });
    expect(state.reruns).toEqual(['/actions/runs/99/rerun']);
    expect(await check(api, opened(kim))).toEqual([]);
  });

  it('writes nothing for a bystander, another sentence, or a plain issue', async () => {
    const { api, state } = repository();
    expect(await sign(api, comment(lee))).toBe('nothing to sign');
    expect(await sign(api, comment(kim, `Do not write: ${PHRASE}`))).toBe('not a signature');
    expect(await sign(api, comment(kim, PHRASE, { pull_request: undefined }))).toBe(
      'not a signature',
    );
    expect(state.messages).toEqual([]);
  });

  it('gives up loudly when the file cannot be written', async () => {
    const { api } = repository({ conflicts: 9 });
    await expect(sign(api, comment(kim))).rejects.toThrow('conflict');
  });
});
