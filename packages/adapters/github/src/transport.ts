import {
  ASSIGNEE_ME,
  ASSIGNEE_OTHERS,
  BaronError,
  type IssuesTransport,
  type NativeComment,
  type NativeCreateInput,
  type NativeIssue,
  type NativeQuery,
  type NativeTarget,
  type NativeUpdateInput,
} from '@zanaat/baron-core';
import type { Octokit } from 'octokit';
import { createLoginResolver } from './login.js';
import { type ReplaceToken, createGithubOctokit } from './octokit.js';

export interface GithubTransportOptions {
  readonly owner: string;
  readonly repo: string;
  /** Fine-grained PAT or token. Read from env / secret-manager by the caller; never committed. */
  readonly token: string;
  /** ISO time `token` stops working, when it came from a sign-in that says so. */
  readonly expiresAt?: string | undefined;
  /**
   * Where a newer token comes from when `token` expires or GitHub rejects it while the process runs.
   * Absent when the caller has nowhere to look, and then a rejection is final.
   */
  readonly replaceToken?: ReplaceToken | undefined;
  /**
   * Integration branch to fork from and target PRs at when omitted; defaults to the repo default
   * branch. Only the scm transport reads it (the issues transport ignores it).
   */
  readonly baseBranch?: string | undefined;
}

/** GitHub's binary issue states. */
const GH_STATE = { OPEN: 'open', CLOSED: 'closed' } as const;

/**
 * NativeTarget keys this transport reads VERBATIM (invariant #4: no role translation here — the
 * role map already resolved roles to these keys in BaseIssuesAdapter). `label` carries the workflow
 * role; `state` carries the binary open/closed transition.
 */
const TARGET = { STATE: 'state', LABEL: 'label' } as const;

/**
 * The type of an issue carrying no Issue Type — the only kind GitHub had before the feature, and
 * still what you get on any repo that has not adopted it. `introspector.ts` always offers this
 * alongside whatever `GET /issue-types` reports, so a policy written by `baron init` can map it.
 */
const GH_UNTYPED = 'issue';

type IssueResponse = Awaited<ReturnType<Octokit['rest']['issues']['get']>>['data'];

/**
 * Issue Types are newer than the octokit types we build against, so `type` is not on IssueResponse.
 * Read it defensively rather than widening the response type: absent field, absent object and empty
 * name all collapse to {@link GH_UNTYPED}, which is what an unadopted repo returns for every issue.
 */
function nativeTypeOf(data: IssueResponse): string {
  const name = (data as { type?: { name?: string } | null }).type?.name;
  return name !== undefined && name.length > 0 ? name : GH_UNTYPED;
}

function labelNames(labels: IssueResponse['labels']): string[] {
  return labels
    .map((label) => (typeof label === 'string' ? label : (label.name ?? '')))
    .filter((name) => name.length > 0);
}

/**
 * Live transport over the GitHub REST API (octokit). Baron's issue `id` is the per-repo issue
 * NUMBER (every REST path keys on `issue_number`); hierarchy is emulated by the core via labels, so
 * this transport never deals with parents. The role-bearing discriminator is a label, so writes
 * ECHO `target.label` back as the discriminator (a cold {@link getIssue} can only report open/closed
 * — recovering a mid-workflow role from labels would need the role map, which invariant #4 forbids
 * the transport from holding; this lossy cold read is the same documented debt as type-role reverse
 * resolution).
 */
export function createGithubTransport(options: GithubTransportOptions): IssuesTransport {
  const { owner, repo, replaceToken } = options;
  const octokit = createGithubOctokit(options, 'issues', replaceToken);
  const resolveAssignee = createLoginResolver(octokit);

  const toNative = (data: IssueResponse, discriminator?: string): NativeIssue => ({
    id: String(data.number),
    key: `#${data.number}`,
    title: data.title,
    body: data.body ?? undefined,
    nativeType: nativeTypeOf(data),
    discriminator: discriminator ?? data.state ?? GH_STATE.OPEN,
    parentId: undefined,
    labels: labelNames(data.labels),
    // Found live: the pinned REST version (2026-03-10) no longer returns `assignee`, only the list.
    author: data.user?.login,
    assignee: data.assignees?.[0]?.login,
    url: data.html_url,
  });

  return {
    async createIssue(input: NativeCreateInput): Promise<NativeIssue> {
      const { data } = await octokit.rest.issues.create({
        owner,
        repo,
        title: input.title,
        ...(input.body !== undefined ? { body: input.body } : {}),
        labels: [...input.labels],
      });
      // A fresh issue carries the default 'open' discriminator, which resolves to no role by design.
      return toNative(data);
    },

    async getIssue(id: string): Promise<NativeIssue> {
      const { data } = await octokit.rest.issues.get({ owner, repo, issue_number: Number(id) });
      return toNative(data);
    },

    async applyTarget(id: string, target: NativeTarget): Promise<NativeIssue> {
      const issue_number = Number(id);
      const roleLabel = target[TARGET.LABEL];
      const state = target[TARGET.STATE];

      if (roleLabel !== undefined) {
        await octokit.rest.issues.addLabels({ owner, repo, issue_number, labels: [roleLabel] });
      }
      // A role that pins no native state must not leave a terminal one in place. Only `done` pins
      // 'closed' here, so moving a closed item anywhere else IS a reopen — and without this the
      // label said in_progress while GitHub said closed, which is precisely the drift `reconcile`
      // treats as authoritative: it would clear the new label and put `done` back, undoing the move.
      // Read first rather than always writing 'open': a transition between two open roles is the
      // common case and should not cost a state write.
      if (state === undefined && roleLabel !== undefined) {
        const { data: before } = await octokit.rest.issues.get({ owner, repo, issue_number });
        if (before.state === GH_STATE.CLOSED) {
          await octokit.rest.issues.update({
            owner,
            repo,
            issue_number,
            state: GH_STATE.OPEN,
            state_reason: 'reopened',
          });
        }
      }
      if (state === GH_STATE.CLOSED) {
        await octokit.rest.issues.update({
          owner,
          repo,
          issue_number,
          state: GH_STATE.CLOSED,
          state_reason: 'completed',
        });
      } else if (state === GH_STATE.OPEN) {
        await octokit.rest.issues.update({
          owner,
          repo,
          issue_number,
          state: GH_STATE.OPEN,
          state_reason: 'reopened',
        });
      }

      const { data } = await octokit.rest.issues.get({ owner, repo, issue_number });
      // Echo the role-bearing token we just applied so reverse role lookup resolves immediately.
      return toNative(data, roleLabel ?? state);
    },

    async addLabel(id: string, label: string): Promise<void> {
      await octokit.rest.issues.addLabels({
        owner,
        repo,
        issue_number: Number(id),
        labels: [label],
      });
    },

    async removeLabel(id: string, label: string): Promise<void> {
      // 404 when the label isn't on the issue — the goal ("not labelled") is already true.
      await octokit.rest.issues
        .removeLabel({ owner, repo, issue_number: Number(id), name: label })
        .catch(() => undefined);
    },

    async ensureLabels(labels): Promise<void> {
      if (labels.length === 0) return;
      // List once, create only the missing — idempotent, and it never clobbers a color the user
      // already set. (Without this, GitHub auto-creates a role label grey + description-less on first
      // transition; provisioning makes them deliberate.)
      const existing = new Set(
        (
          await octokit.paginate(octokit.rest.issues.listLabelsForRepo, {
            owner,
            repo,
            per_page: 100,
          })
        ).map((label) => label.name.toLowerCase()),
      );
      for (const spec of labels) {
        if (existing.has(spec.name.toLowerCase())) continue;
        // Swallow a 422 (a race, or created between the list and now) — the goal is "exists", reached.
        await octokit.rest.issues
          .createLabel({
            owner,
            repo,
            name: spec.name,
            color: spec.color,
            description: spec.description,
          })
          .catch(() => undefined);
      }
    },

    async updateIssue(id: string, update: NativeUpdateInput): Promise<NativeIssue> {
      // GitHub has one body field for every type, so typeRole needs no routing here.
      const { data } = await octokit.rest.issues.update({
        owner,
        repo,
        issue_number: Number(id),
        ...(update.title !== undefined ? { title: update.title } : {}),
        ...(update.body !== undefined ? { body: update.body } : {}),
      });
      return toNative(data as IssueResponse);
    },

    currentUser(): Promise<string> {
      // Same resolver '@me' assignment uses, so the handle matches what reads report (login).
      return resolveAssignee(ASSIGNEE_ME);
    },

    async addComment(id: string, body: string): Promise<NativeComment> {
      const { data } = await octokit.rest.issues.createComment({
        owner,
        repo,
        issue_number: Number(id),
        body,
      });
      return {
        id: String(data.id),
        body: data.body ?? body,
        author: data.user?.login,
        createdAt: data.created_at,
        url: data.html_url,
      };
    },

    async listComments(id: string): Promise<readonly NativeComment[]> {
      // GitHub lists an issue's comments oldest first; paginate so a long thread is read whole.
      const comments = await octokit.paginate(octokit.rest.issues.listComments, {
        owner,
        repo,
        issue_number: Number(id),
        per_page: 100,
      });
      return comments.map((c) => ({
        id: String(c.id),
        body: c.body ?? '',
        author: c.user?.login,
        createdAt: c.created_at,
        url: c.html_url,
      }));
    },

    async assignIssue(id: string, assignee: string): Promise<NativeIssue> {
      // '@me' must resolve to the token owner's login — GitHub rejects the literal '@me' as an
      // assignee (it's not a real login), which broke task-start's `issue.assign @me` on GitHub.
      const login = await resolveAssignee(assignee);
      // Baron's single-assignee model maps to GitHub's assignees ARRAY: setting replaces the set
      // with exactly this login (update, not addAssignees, so a previous assignee doesn't linger).
      const { data } = await octokit.rest.issues.update({
        owner,
        repo,
        issue_number: Number(id),
        assignees: [login],
      });
      return toNative(data);
    },

    async linkIssues(): Promise<void> {
      // Unreachable: githubManifest.issues.issueLinks is false, so the core negotiates the gap
      // (emulate via labels / degrade) and never calls this. Fail loudly if that ever changes.
      throw new BaronError(
        'GitHub has no native typed issue links; links are handled by the gap policy, not the ' +
          'transport.',
        'NOT_SUPPORTED',
      );
    },

    async listIterations(): Promise<never> {
      // Unreachable: githubManifest.issues.sprints is false, so the core negotiates the gap (the
      // issues port returns [] / degrades) and never calls this. GitHub issues have no sprints.
      throw new BaronError(
        'GitHub issues have no native iterations/sprints; handled by the gap policy, not the transport.',
        'NOT_SUPPORTED',
      );
    },

    async setIteration(): Promise<never> {
      throw new BaronError(
        'GitHub issues have no native iterations/sprints; handled by the gap policy, not the transport.',
        'NOT_SUPPORTED',
      );
    },

    async queryIssues(query: NativeQuery): Promise<readonly NativeIssue[]> {
      // GitHub's labels and open/closed state belong to the repository, so a role never expands
      // past one target here and the core passes exactly one. Stated rather than assumed.
      const target = query.targets?.[0];
      const stateValue = target?.[TARGET.STATE];
      const label = target?.[TARGET.LABEL];
      // A label-only filter should still match closed issues; default to 'all' unless the target
      // pins a state. GitHub's union enum is open | closed | all.
      const state =
        stateValue === GH_STATE.CLOSED
          ? GH_STATE.CLOSED
          : stateValue === GH_STATE.OPEN
            ? GH_STATE.OPEN
            : 'all';
      const { limit, orderBy } = query;
      // GitHub has "anyone" ('*') but no "anyone else", so '@others' asks for the first and drops
      // what is mine below.
      const notMe =
        query.assignee === ASSIGNEE_OTHERS ? await resolveAssignee(ASSIGNEE_ME) : undefined;
      const assignee =
        query.assignee === undefined
          ? undefined
          : notMe !== undefined
            ? '*'
            : await resolveAssignee(query.assignee);
      // The API takes labels as one comma-separated string and requires all of them. A name with a
      // comma in it cannot be sent that way, so every wanted label is also checked on the item.
      const wanted = (query.labels ?? []).map((name) => name.toLowerCase());
      const labels = [label, ...wanted].filter((l) => l !== undefined && !l.includes(','));

      // Paginate (per_page caps at 100) and stop once `limit` non-PR issues are collected, so a
      // limit > 100 is honored rather than silently truncated. GitHub models PRs as issues — skip
      // them, which also keeps `limit` counting actual issues.
      const results: NativeIssue[] = [];
      for await (const { data } of octokit.paginate.iterator(octokit.rest.issues.listForRepo, {
        owner,
        repo,
        state,
        ...(labels.length > 0 ? { labels: labels.join(',') } : {}),
        ...(orderBy !== undefined ? { sort: orderBy, direction: 'desc' as const } : {}),
        ...(assignee !== undefined ? { assignee } : {}),
        per_page: 100,
      })) {
        for (const item of data) {
          if (item.pull_request !== undefined) continue;
          if (notMe !== undefined && item.assignees?.some((a) => a.login === notMe)) continue;
          const native = toNative(item as unknown as IssueResponse);
          const has = new Set(native.labels.map((name) => name.toLowerCase()));
          if (wanted.some((name) => !has.has(name))) continue;
          results.push(native);
          if (limit !== undefined && results.length >= limit) return results;
        }
      }
      return results;
    },
  };
}
