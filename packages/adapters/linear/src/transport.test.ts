import { describe, expect, it } from 'vitest';
import { createLinearTransport } from './transport.js';

describe('linear transport queryIssues', () => {
  it("asks for every label, for '@others' without the unassigned, and for the order", async () => {
    const sent: { variables: unknown }[] = [];
    const transport = createLinearTransport({
      apiKey: 'x',
      team: 'BAR',
      fetchImpl: (async (_url: unknown, init: { body: string }) => {
        sent.push(JSON.parse(init.body));
        return Response.json({ data: { issues: { nodes: [] } } });
      }) as unknown as typeof fetch,
    });
    await transport.queryIssues({
      assignee: '@others',
      labels: ['factory', 'design'],
      orderBy: 'updated',
    });
    expect(sent[0]?.variables).toEqual({
      filter: {
        assignee: { null: false, isMe: { eq: false } },
        and: [
          { labels: { some: { name: { eqIgnoreCase: 'factory' } } } },
          { labels: { some: { name: { eqIgnoreCase: 'design' } } } },
        ],
      },
      first: 50,
      orderBy: 'updatedAt',
    });
  });
});
