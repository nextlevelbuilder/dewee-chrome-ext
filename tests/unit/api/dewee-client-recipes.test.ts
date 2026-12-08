import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cloudBaseUrl, DeweeClient, gatewayBaseUrl, type AuthAdapter } from '../../../src/api/dewee-client';
import { DeweeApiError } from '../../../src/api/errors';
import type { RecipeDraft } from '../../../src/protocol/browser-recipes';

const BASE = gatewayBaseUrl('https://gw.example.test');
const rest = (JSON.parse(readFileSync(join(__dirname, '../../contract-fixtures/browser-recipes-proposed/contract.json'), 'utf8')) as { rest: { list_response: unknown; draft_request: RecipeDraft; draft_response: unknown } }).rest;

const auth = (): AuthAdapter => ({ authorization: vi.fn(async () => 'Bearer test-api-key') });
const client = (fetch: typeof globalThis.fetch, baseUrl = BASE) => new DeweeClient({ baseUrl, auth: auth(), fetch });
const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

describe('browser recipes (proposed routes)', () => {
  it('asks for the whole list of the workspace: no site, tab or page goes into the address', async () => {
    const fetch = vi.fn(async () => jsonResponse(rest.list_response));
    const recipes = await client(fetch).browserRecipes('ws 1');
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://gw.example.test/v1/extension/workspaces/ws%201/browser/recipes');
    expect(url).not.toContain('?');
    expect(init).toMatchObject({ method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error' });
    expect(init.body).toBeUndefined();
    expect(recipes.length).toBeGreaterThan(0);
    for (const recipe of recipes) expect(Object.keys(recipe).sort()).toEqual(['id', 'name', 'origin', 'shortcut', 'status']);
  });

  it('uses the same routes under the Cloud base', async () => {
    const fetch = vi.fn(async () => jsonResponse(rest.list_response));
    await client(fetch, cloudBaseUrl('https://app.dewee.test')).browserRecipes('ws_1');
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe('https://app.dewee.test/api/extension/v1/workspaces/ws_1/browser/recipes');
  });

  it('drops an entry it cannot read and keeps the rest', async () => {
    const good = { id: 'rcp_1', name: 'Export', shortcut: 'export', origin: 'https://shop.example.test', status: 'verified' };
    const fetch = vi.fn(async () => jsonResponse({ recipes: [good, { ...good, id: 'rcp_2', origin: 'https://*.example.test' }, { ...good, id: 'rcp_3', shortcut: 'Not A Shortcut' }, 'x'] }));
    expect(await client(fetch).browserRecipes('ws_1')).toEqual([good]);
  });

  it('refuses a list that is not the documented shape', async () => {
    const fetch = vi.fn(async () => jsonResponse({ items: [] }));
    await expect(client(fetch).browserRecipes('ws_1')).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('posts a draft exactly as reviewed: steps and parameter names, never a value', async () => {
    const fetch = vi.fn(async () => jsonResponse(rest.draft_response));
    const saved = await client(fetch).saveRecipeDraft('ws_1', rest.draft_request);
    expect(saved).toEqual({ id: 'rcp_export_invoices', status: 'draft' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://gw.example.test/v1/extension/workspaces/ws_1/browser/recipes');
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error' });
    expect(JSON.parse(init.body as string)).toEqual(rest.draft_request);
    expect(url).not.toContain('test-api-key');
    expect(init.body as string).not.toContain('test-api-key');
  });

  it('sends a draft once: a rate limit is reported, not retried', async () => {
    const fetch = vi.fn(async () => jsonResponse({ error: { code: 'rate_limited', message: 'slow down' } }, 429, { 'Retry-After': '1' }));
    await expect(client(fetch).saveRecipeDraft('ws_1', rest.draft_request)).rejects.toBeInstanceOf(DeweeApiError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports a server without the route as an error the panel can show', async () => {
    const fetch = vi.fn(async () => jsonResponse({ error: { code: 'not_found', message: 'no route' } }, 404));
    await expect(client(fetch).browserRecipes('ws_1')).rejects.toMatchObject({ status: 404 });
    await expect(client(fetch).saveRecipeDraft('ws_1', rest.draft_request)).rejects.toMatchObject({ status: 404 });
  });
});
