import { describe, expect, it } from 'vitest';
import { AZURE_DEVOPS_PROVIDER, getProviderDescriptor } from './index.js';
import { type NativeHttp, azureBasicAuth, jiraBasicAuth, nativeRequestPlan } from './native.js';

describe('jiraBasicAuth', () => {
  it('is HTTP Basic with the account email as the username, the shape the adapter sends', () => {
    expect(jiraBasicAuth('dev@acme.test', 'tok')).toBe(
      `Basic ${Buffer.from('dev@acme.test:tok').toString('base64')}`,
    );
  });
});

const http: NativeHttp = {
  baseUrl: (env) => `https://dev.azure.com/${env.ORG ?? ''}`,
  authHeader: (env) => azureBasicAuth(env.TOKEN ?? ''),
};

describe('nativeRequestPlan', () => {
  it('builds the URL from base + path + query and attaches the auth header', () => {
    const plan = nativeRequestPlan(
      http,
      { ORG: 'beekod', TOKEN: 't' },
      { method: 'get', path: '/_apis/projects', query: { 'api-version': '7.1' } },
    );
    expect(plan.url).toBe('https://dev.azure.com/beekod/_apis/projects?api-version=7.1');
    expect(plan.method).toBe('GET');
    expect(plan.headers.authorization).toBe(`Basic ${Buffer.from(':t').toString('base64')}`);
    expect(plan.body).toBeUndefined();
  });

  it('serializes a JSON body and sets content-type', () => {
    const plan = nativeRequestPlan(http, {}, { method: 'post', path: 'x', body: { a: 1 } });
    expect(plan.url).toBe('https://dev.azure.com/x');
    expect(plan.headers['content-type']).toBe('application/json');
    expect(plan.body).toBe('{"a":1}');
  });

  it('sends the content type the caller names instead of plain JSON', () => {
    const plan = nativeRequestPlan(
      http,
      {},
      { method: 'post', path: 'x', body: { a: 1 }, contentType: 'application/merge-patch+json' },
    );
    expect(plan.headers['content-type']).toBe('application/merge-patch+json');
    expect(plan.body).toBe('{"a":1}');
  });

  it('appends query with & when the path already carries a query string', () => {
    const plan = nativeRequestPlan(
      http,
      {},
      { method: 'get', path: '/x?foo=1', query: { bar: '2' } },
    );
    expect(plan.url).toBe('https://dev.azure.com/x?foo=1&bar=2');
  });
});

describe('the Azure DevOps escape hatch', () => {
  const azure = getProviderDescriptor(AZURE_DEVOPS_PROVIDER).nativeHttp;
  const env = { AZURE_DEVOPS_ORG: 'beekod', AZURE_DEVOPS_TOKEN: 't' };
  if (azure === undefined) throw new Error('Azure DevOps has an escape hatch');

  // Found from BeeMaster: adding an ArtifactLink to a work item through the escape hatch was
  // refused with VssRequestContentTypeNotSupportedException, because a work-item PATCH takes
  // only a JSON Patch document and the hatch always said plain JSON.
  it('sends a JSON Patch document as application/json-patch+json', () => {
    const plan = nativeRequestPlan(azure, env, {
      method: 'patch',
      path: '/BeeMaster/_apis/wit/workitems/3692',
      query: { 'api-version': '7.1' },
      body: [
        { op: 'add', path: '/relations/-', value: { rel: 'ArtifactLink', url: 'vstfs:///x' } },
      ],
    });
    expect(plan.headers['content-type']).toBe('application/json-patch+json');
  });

  it('keeps plain JSON for a PATCH whose body is an object, and for every other method', () => {
    const patchObject = nativeRequestPlan(azure, env, {
      method: 'PATCH',
      path: '/BeeMaster/_apis/git/repositories/r/pullrequests/9',
      body: { status: 'completed' },
    });
    const postArray = nativeRequestPlan(azure, env, {
      method: 'POST',
      path: '/_apis/wit/workitemsbatch',
      body: [1, 2],
    });
    expect(patchObject.headers['content-type']).toBe('application/json');
    expect(postArray.headers['content-type']).toBe('application/json');
  });

  it('lets the caller override the PATCH default', () => {
    const plan = nativeRequestPlan(azure, env, {
      method: 'PATCH',
      path: '/x',
      body: [],
      contentType: 'application/json',
    });
    expect(plan.headers['content-type']).toBe('application/json');
  });
});
