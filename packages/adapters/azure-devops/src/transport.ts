import {
  ASSIGNEE_ME,
  ASSIGNEE_OTHERS,
  BaronError,
  type IssueOrder,
  type IssuesTransport,
  type Iteration,
  type NativeComment,
  type NativeCreateInput,
  type NativeIssue,
  type NativeQuery,
  type NativeTarget,
  type NativeUpdateInput,
} from '@zanaat/baron-core';
import * as azdev from 'azure-devops-node-api';
import {
  CommentSortOrder,
  type WorkItem,
  WorkItemExpand,
} from 'azure-devops-node-api/interfaces/WorkItemTrackingInterfaces.js';
import { Operation } from 'azure-devops-node-api/interfaces/common/VSSInterfaces.js';
import type { JsonPatchOperation } from 'azure-devops-node-api/interfaces/common/VSSInterfaces.js';

export interface AzureDevOpsTransportOptions {
  readonly organization: string;
  readonly project: string;
  /** Personal access token. Read from env / secret-manager by the caller; never committed. */
  readonly token: string;
  /** Team whose iterations/sprints are read. Defaults to Azure's `${project} Team` default team. */
  readonly team?: string | undefined;
}

/** Work-item field reference names this transport reads/writes (provider-native, not role concepts). */
const FIELD = {
  ID: 'System.Id',
  TEAM_PROJECT: 'System.TeamProject',
  TITLE: 'System.Title',
  DESCRIPTION: 'System.Description',
  STATE: 'System.State',
  TYPE: 'System.WorkItemType',
  TAGS: 'System.Tags',
  ASSIGNED_TO: 'System.AssignedTo',
  CREATED_BY: 'System.CreatedBy',
  ITERATION_PATH: 'System.IterationPath',
  REPRO_STEPS: 'Microsoft.VSTS.TCM.ReproSteps',
} as const;

/**
 * Fields fetched for a query/list. Deliberately lean — a listing needs identity, role, type-role,
 * and labels, NOT the (potentially huge) Description body or the relations graph. `get` fetches the
 * full item; query is a lightweight projection so a large result can't blow the caller's context.
 */
const QUERY_FIELDS: readonly string[] = [
  FIELD.TITLE,
  FIELD.STATE,
  FIELD.TYPE,
  FIELD.TAGS,
  FIELD.ASSIGNED_TO,
  FIELD.CREATED_BY,
  FIELD.ITERATION_PATH,
];

/** The relation that points to the PARENT in Azure's native hierarchy. */
const PARENT_REL = 'System.LinkTypes.Hierarchy-Reverse';

/**
 * NativeTarget keys this transport reads VERBATIM (invariant #4): the role map already turned roles
 * into these in BaseIssuesAdapter. `state` is the workflow state; `boardColumn` is the separate
 * board axis, which lives in one of two places. A backlog-board item carries a per-board hidden
 * `WEF_<guid>_Kanban.Column` field, discovered at runtime (System.BoardColumn itself is read-only).
 * A Bug or Task on a sprint has no such field at all: its column is a record of the team's
 * Taskboard, written through the Work API's taskboard work-item endpoint.
 */
const TARGET = { STATE: 'state', BOARD_COLUMN: 'boardColumn' } as const;
const KANBAN_COLUMN_SUFFIX = '_Kanban.Column';

const COLUMN_HOME = {
  KANBAN: 'kanban',
  TASKBOARD: 'taskboard',
  /** An uncustomized Taskboard: its columns ARE the states, so writing the state places the card. */
  STATE: 'state',
  NONE: 'none',
} as const;
type ColumnHome =
  | { readonly kind: typeof COLUMN_HOME.KANBAN; readonly field: string; readonly column: string }
  | { readonly kind: typeof COLUMN_HOME.STATE }
  | {
      readonly kind: typeof COLUMN_HOME.TASKBOARD;
      readonly iterationId: string;
      readonly column: string;
    }
  | { readonly kind: typeof COLUMN_HOME.NONE; readonly reason: string };
/**
 * Azure answered a work-item call with nothing. The SDK resolves a 404 — and a success whose body is
 * not JSON, such as the HTML page a malformed URL gets — to `null` instead of rejecting, so without
 * this check the caller reads a property off null and sees a TypeError.
 */
export const AZURE_DEVOPS_NOT_FOUND = 'AZURE_DEVOPS_NOT_FOUND';

/** The comments API serves at most 200 a page; a longer thread is followed by continuation token. */
const COMMENTS_PAGE = 200;
/** getWorkItems is server-capped at 200 ids; query results are fetched in batches of this size. */
const GET_WORK_ITEMS_BATCH = 200;

type WitApi = Awaited<ReturnType<InstanceType<typeof azdev.WebApi>['getWorkItemTrackingApi']>>;
type WorkApi = Awaited<ReturnType<InstanceType<typeof azdev.WebApi>['getWorkApi']>>;

function fieldPath(refName: string): string {
  return `/fields/${refName}`;
}

/** Escape a value for embedding in a single-quoted WIQL string literal. */
function escapeWiql(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Build the WIQL for a query. The project clause is ALWAYS present: a teamContext passed to
 * `queryByWiql` does NOT constrain `FROM WorkItems`, which otherwise spans the entire organization —
 * the source of a query leaking every project's items. Exported for unit testing without the SDK.
 */
export function buildWorkItemsWiql(
  project: string,
  state?: string,
  nativeType?: string,
  assignee?: string,
  iterationPath?: string,
  labels: readonly string[] = [],
  orderBy?: IssueOrder,
): string {
  const clauses = [`[${FIELD.TEAM_PROJECT}] = '${escapeWiql(project)}'`];
  if (state !== undefined) clauses.push(`[${FIELD.STATE}] = '${escapeWiql(state)}'`);
  if (nativeType !== undefined) clauses.push(`[${FIELD.TYPE}] = '${escapeWiql(nativeType)}'`);
  if (assignee !== undefined) {
    // '@me' rides WIQL's native @Me macro (no identity lookup needed); anything else is a literal.
    // `<> @Me` alone would also return what nobody is assigned to.
    clauses.push(
      assignee === ASSIGNEE_ME
        ? `[${FIELD.ASSIGNED_TO}] = @Me`
        : assignee === ASSIGNEE_OTHERS
          ? `[${FIELD.ASSIGNED_TO}] <> @Me AND [${FIELD.ASSIGNED_TO}] <> ''`
          : `[${FIELD.ASSIGNED_TO}] = '${escapeWiql(assignee)}'`,
    );
  }
  if (iterationPath !== undefined) {
    // UNDER matches the iteration and any child iterations (a leaf sprint matches exactly).
    clauses.push(`[${FIELD.ITERATION_PATH}] UNDER '${escapeWiql(iterationPath)}'`);
  }
  // On tags CONTAINS matches a whole tag in any case, not a part of one (checked live: 'design'
  // finds 38 items, 'desig' none).
  for (const label of labels) clauses.push(`[${FIELD.TAGS}] CONTAINS '${escapeWiql(label)}'`);
  const order =
    orderBy === undefined
      ? ''
      : ` ORDER BY [${orderBy === 'updated' ? 'System.ChangedDate' : 'System.CreatedDate'}] DESC`;
  return `SELECT [${FIELD.ID}] FROM WorkItems WHERE ${clauses.join(' AND ')}${order}`;
}

function parseTrailingId(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const tail = url.split('/').pop();
  return tail && tail.length > 0 ? tail : undefined;
}

function parseTags(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  return raw
    .split(';')
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
}

/**
 * Live transport over the Azure DevOps REST API (azure-devops-node-api). Azure models work richly:
 * roles ride native states (the discriminator is System.State, fully faithful on reads), hierarchy
 * is a native parent relation, and the board column is a separate, best-effort axis. The
 * WorkItemTracking client is built lazily and cached (its first call fetches resource-area metadata).
 */
export function createAzureDevOpsTransport(options: AzureDevOpsTransportOptions): IssuesTransport {
  const { organization, project, token } = options;
  // Azure names the default team "{Project} Team"; iterations are team-scoped, so default to it.
  const team = options.team ?? `${project} Team`;
  const orgUrl = `https://dev.azure.com/${organization}`;
  const webApi = new azdev.WebApi(orgUrl, azdev.getPersonalAccessTokenHandler(token));

  // A clickable Boards URL (the item's own `url` field is the REST API endpoint, not a web page).
  const workItemWebUrl = (id: string): string =>
    `${orgUrl}/${encodeURIComponent(project)}/_workitems/edit/${id}`;

  let witApi: Promise<WitApi> | undefined;
  const api = (): Promise<WitApi> => {
    witApi ??= webApi.getWorkItemTrackingApi();
    return witApi;
  };
  let workApi: Promise<WorkApi> | undefined;
  const work = (): Promise<WorkApi> => {
    workApi ??= webApi.getWorkApi();
    return workApi;
  };

  // Resolve the '@me' assignment sentinel to the token owner's identity. Unlike WIQL reads (which
  // ride the @Me macro server-side), System.AssignedTo needs a concrete handle, so we read it from
  // the connection's authenticated user. Prefer the account/UPN (email); fall back to the display
  // name, which AssignedTo also accepts. Cached — one lookup per transport.
  let cachedMe: Promise<string> | undefined;
  const resolveCurrentUser = (): Promise<string> => {
    cachedMe ??= (async () => {
      const connection = await webApi.connect();
      const user = connection.authenticatedUser;
      const properties = (user?.properties ?? {}) as Record<
        string,
        { $value?: string } | undefined
      >;
      const handle =
        properties.Account?.$value ?? properties.Mail?.$value ?? user?.providerDisplayName;
      if (handle === undefined || handle.length === 0) {
        throw new BaronError(
          "Could not resolve the current Azure DevOps user for '@me' assignment; assign by explicit email instead.",
          'ASSIGNEE_ME_UNRESOLVED',
        );
      }
      return handle;
    })();
    return cachedMe;
  };

  const toNative = (item: WorkItem, discriminator?: string): NativeIssue => {
    const fields = item.fields ?? {};
    const parent = item.relations?.find((relation) => relation.rel === PARENT_REL);
    const state = String(fields[FIELD.STATE] ?? '');
    // Bugs carry their body in ReproSteps, other types in Description — surface whichever is present.
    const description = fields[FIELD.DESCRIPTION] ?? fields[FIELD.REPRO_STEPS];
    // A person is an IdentityRef object on reads; the stable, writable handle is uniqueName (email).
    const person = (field: string): string | undefined => {
      const ref = fields[field] as { uniqueName?: string; displayName?: string } | undefined;
      return (ref?.uniqueName ?? ref?.displayName) || undefined;
    };
    const iterationPath = fields[FIELD.ITERATION_PATH];
    return {
      id: String(item.id ?? ''),
      key: `AB#${item.id ?? ''}`,
      title: String(fields[FIELD.TITLE] ?? ''),
      body: description != null ? String(description) : undefined,
      nativeType: String(fields[FIELD.TYPE] ?? ''),
      discriminator: discriminator ?? state,
      parentId: parseTrailingId(parent?.url),
      labels: parseTags(fields[FIELD.TAGS]),
      author: person(FIELD.CREATED_BY),
      assignee: person(FIELD.ASSIGNED_TO),
      iteration:
        typeof iterationPath === 'string' && iterationPath.length > 0 ? iterationPath : undefined,
      url: item.id != null ? workItemWebUrl(String(item.id)) : (item.url ?? undefined),
    };
  };

  const found = <T>(value: T | null | undefined, what: string, id?: string | number): T => {
    if (value != null) return value;
    const subject = id !== undefined ? `${what} of work item ${id}` : what;
    throw new BaronError(
      `Azure DevOps returned nothing for ${subject} in project '${project}' (HTTP 404, or a ` +
        'response that was not JSON): check the work item id, and that the project is the one ' +
        'it belongs to.',
      AZURE_DEVOPS_NOT_FOUND,
      { ...(id !== undefined ? { id: String(id) } : {}), project },
    );
  };

  const fetch = async (witApi: WitApi, id: number): Promise<WorkItem> =>
    found(
      await witApi.getWorkItem(id, undefined, undefined, WorkItemExpand.All, project),
      'the read',
      id,
    );

  const patchItem = async (
    witApi: WitApi,
    ops: JsonPatchOperation[],
    id: string | number,
  ): Promise<WorkItem> =>
    found(await witApi.updateWorkItem(null, ops, Number(id)), 'the update', id);

  const sameIterationPath = (a: string, b: string): boolean =>
    a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();
  const leafOf = (path: string): string => path.split(/[\\/]/).pop()?.toLowerCase() ?? '';

  /**
   * A backlog item's column lives in its board's `WEF_<board>_Kanban.Column` field, and holding the
   * field only says the item is on that board, not that the board has the column asked for (seen
   * live on BeeMaster: a PBI asked for 'In Progress' read as reachable, and only Azure's refusal of
   * the patch caught it, past the point where the gap policy could have decided). So the team's
   * boards are read, the one that owns one of the item's fields is found, and its columns are
   * checked as the Taskboard's are.
   */
  const kanbanHome = async (
    workApi: WorkApi,
    kanbanFields: readonly string[],
    want: {
      readonly column: string;
      readonly wanted: string;
      readonly type: string;
      readonly state: string | undefined;
    },
  ): Promise<ColumnHome> => {
    const refs = (await workApi.getBoards({ project, team })) ?? [];
    const boards = await Promise.all(
      refs
        .map((ref) => ref.id)
        .filter((id): id is string => id !== undefined)
        .map((id) => workApi.getBoard({ project, team }, id)),
    );
    const board = boards.find((b) => {
      const field = b?.fields?.columnField?.referenceName;
      return field !== undefined && kanbanFields.includes(field);
    });
    const field = board?.fields?.columnField?.referenceName;
    if (board === undefined || field === undefined) {
      // The item is on another team's board only, which this team's configuration cannot inspect.
      // Azure still validates the column on write, so this stays loud; it just cannot be negotiated.
      const [first = ''] = kanbanFields;
      return { kind: COLUMN_HOME.KANBAN, field: first, column: want.column };
    }
    const columns = board.columns ?? [];
    const match = columns.find((c) => c.name?.trim().toLowerCase() === want.wanted);
    if (match?.name === undefined) {
      const names = columns.map((c) => c.name).filter(Boolean);
      return {
        kind: COLUMN_HOME.NONE,
        reason:
          `team '${team}''s '${board.name ?? 'backlog'}' board has no column '${want.column}' ` +
          `(it has: ${names.length > 0 ? names.join(', ') : 'none'}).`,
      };
    }
    // A board column holds each type in one state; writing it with another state is refused by Azure.
    const mapped = match.stateMappings?.[want.type];
    if (want.state !== undefined && mapped !== undefined && mapped !== want.state) {
      return {
        kind: COLUMN_HOME.NONE,
        reason:
          `the '${board.name ?? 'backlog'}' board column '${match.name}' holds ${want.type} items in ` +
          `state '${mapped}', but the role map pairs it with '${want.state}'.`,
      };
    }
    return { kind: COLUMN_HOME.KANBAN, field, column: match.name };
  };

  /**
   * Where this item's board column can be written, or why it cannot. Asked by the core before a
   * transition (to apply the gap policy with nothing written yet) and again by applyTarget (to
   * write it), so the two can never disagree about the route.
   */
  const columnHome = async (item: WorkItem, target: NativeTarget): Promise<ColumnHome> => {
    const column = target[TARGET.BOARD_COLUMN] ?? '';
    const fields = item.fields ?? {};
    const type = String(fields[FIELD.TYPE] ?? '');
    const wanted = column.trim().toLowerCase();
    const state = target[TARGET.STATE];
    const workApi = await work();
    const kanbanFields = Object.keys(fields).filter((key) => key.endsWith(KANBAN_COLUMN_SUFFIX));
    if (kanbanFields.length > 0) {
      return kanbanHome(workApi, kanbanFields, { column, wanted, type, state });
    }

    const iterationPath = String(fields[FIELD.ITERATION_PATH] ?? '');
    const board = await workApi.getColumns({ project, team });
    // Measured on BeeMaster (2026-10-06): a team that never customized its Taskboard gets
    // `isCustomized: false` and no columns at all — the board shows one column per state.
    if (board?.isCustomized !== true && (board?.columns ?? []).length === 0) {
      return state !== undefined && state.trim().toLowerCase() === wanted
        ? { kind: COLUMN_HOME.STATE }
        : {
            kind: COLUMN_HOME.NONE,
            reason:
              `it is on no backlog board, and team '${team}''s Taskboard is not customized, so ` +
              `its columns are the states — '${column}' is not the target state '${state ?? '(none)'}'.`,
          };
    }
    const match = (board?.columns ?? []).find((c) => c.name?.trim().toLowerCase() === wanted);
    if (match?.name === undefined) {
      const names = (board?.columns ?? []).map((c) => c.name).filter(Boolean);
      return {
        kind: COLUMN_HOME.NONE,
        reason:
          `it is on no backlog board, and team '${team}''s Taskboard has no column '${column}' ` +
          `(it has: ${names.length > 0 ? names.join(', ') : 'none'}).`,
      };
    }
    const mapping = match.mappings?.find((m) => m.workItemType === type);
    if (mapping === undefined) {
      return {
        kind: COLUMN_HOME.NONE,
        reason: `the Taskboard column '${match.name}' does not take ${type || 'this type of'} items.`,
      };
    }
    // Writing a Taskboard column also sets the state its mapping names, so a pair whose states
    // disagree would land the item in a state nobody asked for.
    if (state !== undefined && mapping.state !== undefined && mapping.state !== state) {
      return {
        kind: COLUMN_HOME.NONE,
        reason:
          `the Taskboard column '${match.name}' holds ${type} items in state '${mapping.state}', ` +
          `but the role map pairs it with '${state}'.`,
      };
    }
    // Path first, then the leaf name: a team's iteration path and an item's IterationPath have
    // been seen to differ in their root segment while naming the same sprint.
    const iterations = (await workApi.getTeamIterations({ project, team })) ?? [];
    const iteration =
      iterations.find((it) => it.path !== undefined && sameIterationPath(it.path, iterationPath)) ??
      iterations.find((it) => it.name?.toLowerCase() === leafOf(iterationPath));
    if (iteration?.id === undefined) {
      return {
        kind: COLUMN_HOME.NONE,
        reason:
          `it is on no backlog board, and its iteration '${iterationPath}' is not one of team ` +
          `'${team}''s sprints, so it is on no Taskboard either.`,
      };
    }
    return { kind: COLUMN_HOME.TASKBOARD, iterationId: iteration.id, column: match.name };
  };

  return {
    async createIssue(input: NativeCreateInput): Promise<NativeIssue> {
      const witApi = await api();
      const ops: JsonPatchOperation[] = [
        { op: Operation.Add, path: fieldPath(FIELD.TITLE), value: input.title },
      ];
      if (input.body !== undefined) {
        // A Bug's primary body field is ReproSteps (what the triage/QA view shows), not Description —
        // route the abstract body there for the bug type role so repro steps land where Azure expects.
        const bodyField = input.typeRole === 'bug' ? FIELD.REPRO_STEPS : FIELD.DESCRIPTION;
        ops.push({ op: Operation.Add, path: fieldPath(bodyField), value: input.body });
      }
      if (input.labels.length > 0) {
        // System.Tags is the inverse of parseTags on read; without this, labels (and any emulated
        // parent:<id> label) would be silently dropped despite the nativeLabels capability.
        ops.push({
          op: Operation.Add,
          path: fieldPath(FIELD.TAGS),
          value: input.labels.join('; '),
        });
      }
      if (input.parentId !== undefined) {
        ops.push({
          op: Operation.Add,
          path: '/relations/-',
          value: { rel: PARENT_REL, url: `${orgUrl}/_apis/wit/workItems/${input.parentId}` },
        });
      }
      const created = await witApi.createWorkItem(null, ops, project, input.nativeType);
      return toNative(found(created, `the new ${input.nativeType}`));
    },

    async getIssue(id: string): Promise<NativeIssue> {
      const witApi = await api();
      return toNative(await fetch(witApi, Number(id)));
    },

    async applyTarget(id: string, target: NativeTarget): Promise<NativeIssue> {
      const witApi = await api();
      const numId = Number(id);
      const state = target[TARGET.STATE];
      const column = target[TARGET.BOARD_COLUMN];

      const ops: JsonPatchOperation[] = [];
      if (state !== undefined) {
        ops.push({ op: Operation.Add, path: fieldPath(FIELD.STATE), value: state });
      }
      let taskboard: { readonly iterationId: string; readonly column: string } | undefined;
      if (column !== undefined) {
        const home = await columnHome(await fetch(witApi, numId), target);
        if (home.kind === COLUMN_HOME.NONE) {
          // The core asks boardColumnUnreachable first and strips the column under `degrade`, so
          // reaching here means a caller skipped that negotiation. Loud rather than a quiet drop.
          throw new BaronError(
            `Cannot write board column '${column}' on ${id}: ${home.reason}`,
            'BOARD_COLUMN_UNREACHABLE',
          );
        }
        if (home.kind === COLUMN_HOME.KANBAN) {
          ops.push({ op: Operation.Add, path: fieldPath(home.field), value: home.column });
        } else if (home.kind === COLUMN_HOME.TASKBOARD) {
          taskboard = home;
        }
      }

      if (ops.length === 0 && taskboard === undefined) {
        return toNative(await fetch(witApi, numId), state);
      }
      // State + Kanban column go in ONE patch (atomic transition, per ARCHITECTURE decision #6).
      let updated = ops.length > 0 ? await patchItem(witApi, ops, numId) : undefined;
      if (taskboard !== undefined) {
        // A Taskboard column is not a field, so it cannot ride the same patch. State goes first: the
        // column's mapping was checked to agree with it, so this write moves only the column.
        await (await work()).updateWorkItemColumn(
          { newColumn: taskboard.column },
          { project, team },
          taskboard.iterationId,
          numId,
        );
        updated = await fetch(witApi, numId);
      }
      return toNative(updated ?? (await fetch(witApi, numId)), state);
    },

    async boardColumnUnreachable(id: string, target: NativeTarget): Promise<string | undefined> {
      if (target[TARGET.BOARD_COLUMN] === undefined) return undefined;
      const home = await columnHome(await fetch(await api(), Number(id)), target);
      return home.kind === COLUMN_HOME.NONE ? home.reason : undefined;
    },

    async addLabel(id: string, label: string): Promise<void> {
      const witApi = await api();
      const current = await fetch(witApi, Number(id));
      const tags = parseTags(current.fields?.[FIELD.TAGS]);
      if (tags.includes(label)) return;
      await patchItem(
        witApi,
        [{ op: Operation.Add, path: fieldPath(FIELD.TAGS), value: [...tags, label].join('; ') }],
        id,
      );
    },

    /**
     * The symmetric write. Optional on the transport contract for providers whose roles do not ride
     * labels — which Azure's do not — but Azure tags are perfectly removable, and leaving it out
     * made the orthogonal blocked flag a one-way door here: `block` wrote the tag and `unblock`
     * refused, so the only way out was the Azure UI.
     */
    async removeLabel(id: string, label: string): Promise<void> {
      const witApi = await api();
      const current = await fetch(witApi, Number(id));
      const tags = parseTags(current.fields?.[FIELD.TAGS]);
      if (!tags.includes(label)) return;
      await patchItem(
        witApi,
        [
          {
            op: Operation.Add,
            path: fieldPath(FIELD.TAGS),
            value: tags.filter((tag) => tag !== label).join('; '),
          },
        ],
        id,
      );
    },

    async addComment(id: string, body: string): Promise<NativeComment> {
      const witApi = await api();
      const comment = found(
        await witApi.addComment({ text: body }, project, Number(id)),
        'the new comment',
        id,
      );
      return {
        id: String(comment.id ?? ''),
        body: comment.text ?? body,
        author: comment.createdBy?.displayName,
        createdAt: comment.createdDate?.toISOString(),
        url: comment.url,
      };
    },

    async listComments(id: string): Promise<readonly NativeComment[]> {
      const witApi = await api();
      const comments: NativeComment[] = [];
      let continuationToken: string | undefined;
      do {
        const page = found(
          await witApi.getComments(
            project,
            Number(id),
            COMMENTS_PAGE,
            continuationToken,
            false,
            undefined,
            CommentSortOrder.Asc,
          ),
          'the comments',
          id,
        );
        for (const comment of page.comments ?? []) {
          comments.push({
            id: String(comment.id ?? ''),
            body: comment.text ?? '',
            author: comment.createdBy?.displayName,
            createdAt: comment.createdDate?.toISOString(),
            url: comment.url,
          });
        }
        continuationToken = page.continuationToken ?? undefined;
      } while (continuationToken !== undefined && continuationToken.length > 0);
      return comments;
    },

    async updateIssue(id: string, update: NativeUpdateInput): Promise<NativeIssue> {
      const witApi = await api();
      const ops: JsonPatchOperation[] = [];
      if (update.title !== undefined) {
        ops.push({ op: Operation.Add, path: fieldPath(FIELD.TITLE), value: update.title });
      }
      if (update.body !== undefined) {
        // Mirror createIssue: a bug's body is its repro steps, everything else's is the description.
        const bodyField = update.typeRole === 'bug' ? FIELD.REPRO_STEPS : FIELD.DESCRIPTION;
        ops.push({ op: Operation.Add, path: fieldPath(bodyField), value: update.body });
      }
      return toNative(await patchItem(witApi, ops, id));
    },

    currentUser(): Promise<string> {
      return resolveCurrentUser();
    },

    async assignIssue(id: string, assignee: string): Promise<NativeIssue> {
      const witApi = await api();
      // '@me' resolves to the token owner; anything else is a literal email/uniqueName Azure resolves.
      const handle = assignee === ASSIGNEE_ME ? await resolveCurrentUser() : assignee;
      const updated = await patchItem(
        witApi,
        [{ op: Operation.Add, path: fieldPath(FIELD.ASSIGNED_TO), value: handle }],
        id,
      );
      return toNative(updated);
    },

    async listIterations(): Promise<readonly Iteration[]> {
      const workApi = await work();
      const iterations = await workApi.getTeamIterations({ project, team });
      const now = Date.now();
      return (iterations ?? []).map((it): Iteration => {
        const start = it.attributes?.startDate;
        const finish = it.attributes?.finishDate;
        // Current = within [start, finish] by date. Undated iterations are never "current" — mirrors
        // Azure's own "no active sprint until dates are set" behaviour (the reference's warn case).
        const current =
          start != null && finish != null && start.getTime() <= now && now <= finish.getTime();
        return {
          id: String(it.id ?? it.path ?? ''),
          name: it.name ?? '',
          // System.IterationPath is backslash-separated; getTeamIterations returns a forward-slash
          // node path — normalize so setIteration's value round-trips as a valid IterationPath.
          path: (it.path ?? it.name ?? '').replace(/\//g, '\\'),
          ...(start != null ? { startDate: start.toISOString() } : {}),
          ...(finish != null ? { finishDate: finish.toISOString() } : {}),
          current,
        };
      });
    },

    async setIteration(id: string, iterationPath: string): Promise<NativeIssue> {
      const witApi = await api();
      const updated = await patchItem(
        witApi,
        [{ op: Operation.Add, path: fieldPath(FIELD.ITERATION_PATH), value: iterationPath }],
        id,
      );
      return toNative(updated);
    },

    async linkIssues(fromId: string, toId: string, nativeLinkType: string): Promise<void> {
      const witApi = await api();
      await patchItem(
        witApi,
        [
          {
            op: Operation.Add,
            path: '/relations/-',
            value: { rel: nativeLinkType, url: `${orgUrl}/_apis/wit/workItems/${toId}` },
          },
        ],
        fromId,
      );
    },

    async queryIssues(query: NativeQuery): Promise<readonly NativeIssue[]> {
      const witApi = await api();
      // Azure states belong to the project, so a role never expands past one target here and the
      // core passes exactly one. Reading only the first is correct rather than lossy — but it is
      // stated, so that a future scoped Azure concept does not inherit the assumption silently.
      const wiql = buildWorkItemsWiql(
        project,
        query.targets?.[0]?.[TARGET.STATE],
        query.nativeType,
        query.assignee,
        query.iterationPath,
        query.labels,
        query.orderBy,
      );

      const result = await witApi.queryByWiql({ query: wiql }, { project }, undefined, query.limit);
      const ids = (result.workItems ?? [])
        .map((ref) => ref.id)
        .filter((id): id is number => id !== undefined);
      if (ids.length === 0) return [];

      // getWorkItems is server-capped at 200 ids; batch so a query matching more than 200 items
      // returns them all instead of failing with an opaque 400. A lean field set (no body/relations)
      // is requested so a large listing stays small — `get` is the full-fidelity read.
      const items: WorkItem[] = [];
      for (let offset = 0; offset < ids.length; offset += GET_WORK_ITEMS_BATCH) {
        const batch = await witApi.getWorkItems(
          ids.slice(offset, offset + GET_WORK_ITEMS_BATCH),
          [...QUERY_FIELDS],
          undefined,
          undefined,
          undefined,
          project,
        );
        items.push(...batch);
      }
      // The batch read promises no order, so the query's is put back.
      const place = new Map(ids.map((id, index) => [id, index]));
      items.sort((a, b) => (place.get(a.id ?? 0) ?? 0) - (place.get(b.id ?? 0) ?? 0));
      return items.map((item) => toNative(item));
    },
  };
}
