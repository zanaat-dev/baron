import { BaronError } from '@zanaat/baron-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Stub the Azure SDK: only a stub shows the transport following Azure's continuation token, which a
// live thread rarely runs long enough to exercise.
const mocks = vi.hoisted(() => ({
  getComments: vi.fn(),
  addComment: vi.fn(),
  getWorkItem: vi.fn(),
  updateWorkItem: vi.fn(),
}));

vi.mock('azure-devops-node-api', () => ({
  // biome-ignore lint/complexity/useArrowFunction: vitest 4 calls a mocked class with new, and an arrow function cannot be constructed
  WebApi: vi.fn(function () {
    return {
      getWorkItemTrackingApi: async () => ({
        getComments: mocks.getComments,
        addComment: mocks.addComment,
        getWorkItem: mocks.getWorkItem,
        updateWorkItem: mocks.updateWorkItem,
      }),
    };
  }),
  getPersonalAccessTokenHandler: vi.fn(() => ({})),
}));

const { AZURE_DEVOPS_NOT_FOUND, createAzureDevOpsTransport } = await import('./transport.js');

describe('azure listComments', () => {
  beforeEach(() => vi.clearAllMocks());

  it('follows the continuation token and keeps the oldest-first order it asked for', async () => {
    const comment = (id: number) => ({
      id,
      text: `<p>note ${id}</p>`,
      createdBy: { displayName: 'Dev' },
      createdDate: new Date(`2026-10-0${id}T00:00:00Z`),
      url: `u/${id}`,
    });
    mocks.getComments
      .mockResolvedValueOnce({ comments: [comment(1), comment(2)], continuationToken: 'next' })
      .mockResolvedValueOnce({ comments: [comment(3)] });
    const t = createAzureDevOpsTransport({ organization: 'org', project: 'Proj', token: 'x' });
    const comments = await t.listComments('7');

    expect(comments.map((c) => c.id)).toEqual(['1', '2', '3']);
    // Azure keeps comments as HTML; the body is handed on as stored.
    expect(comments[0]).toMatchObject({ body: '<p>note 1</p>', author: 'Dev' });
    expect(mocks.getComments.mock.calls[1]?.[3]).toBe('next');
    expect(mocks.getComments.mock.calls[0]?.[6]).toBe(1); // CommentSortOrder.Asc
  });
});

/**
 * The SDK answers a 404 — and a 2xx whose body is not JSON — with `null` rather than an error. Found
 * on BeeMaster: a comment posted to `<org>//_apis/...` (no project) got Azure's HTML 404 page, and
 * the transport read `.id` off the null, so the agent saw "Cannot read properties of null".
 */
describe('azure answers with nothing', () => {
  beforeEach(() => vi.clearAllMocks());
  const transport = () =>
    createAzureDevOpsTransport({ organization: 'org', project: 'Proj', token: 'x' });

  const expectNotFound = async (call: Promise<unknown>, mentions: string) => {
    const error = await call.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(BaronError);
    expect((error as BaronError).code).toBe(AZURE_DEVOPS_NOT_FOUND);
    expect((error as BaronError).message).toContain(mentions);
    expect((error as BaronError).message).toContain("'Proj'");
  };

  it('refuses a comment Azure did not create', async () => {
    mocks.addComment.mockResolvedValueOnce(null);
    await expectNotFound(transport().addComment('3692', 'hi'), '3692');
  });

  it('refuses to read an item Azure did not return', async () => {
    mocks.getWorkItem.mockResolvedValueOnce(null);
    await expectNotFound(transport().getIssue('3692'), '3692');
  });

  it('refuses an update Azure did not acknowledge', async () => {
    mocks.updateWorkItem.mockResolvedValueOnce(null);
    await expectNotFound(transport().updateIssue('3692', { title: 't' }), '3692');
  });

  it('refuses a comment page Azure did not return', async () => {
    mocks.getComments.mockResolvedValueOnce(null);
    await expectNotFound(transport().listComments('3692'), '3692');
  });
});

describe('azure identities', () => {
  it('reads who created the item and who has it by their stable handle', async () => {
    mocks.getWorkItem.mockResolvedValueOnce({
      id: 7,
      fields: {
        'System.CreatedBy': { displayName: 'Kim', uniqueName: 'kim@example.com' },
        'System.AssignedTo': { displayName: 'Dev', uniqueName: '' },
      },
    });
    const transport = createAzureDevOpsTransport({ organization: 'o', project: 'p', token: 'x' });
    const issue = await transport.getIssue('7');
    expect([issue.author, issue.assignee]).toEqual(['kim@example.com', undefined]);
  });
});
