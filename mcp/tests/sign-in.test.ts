import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { GOOGLE_SCOPES } from '@/constants';
import { setServiceRuntime } from '@/services/runtime';
import { createSignInMcpServer } from '../server';
import { handlers } from './google-fixtures';

const mocks = vi.hoisted(() => ({ open: vi.fn(), save: vi.fn(), load: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: (...args: unknown[]) => {
    mocks.open(...args);
    return { on() {}, unref() {} };
  },
}));
vi.mock('../credentials', async (original) => {
  const { MissingSessionError } = await original<typeof import('../credentials')>();
  return {
    MissingSessionError,
    loadClientCredentials: async () => ({ client_id: 'fake-client', client_secret: 'fake-oauth-config' }),
    loadRefreshToken: mocks.load,
    saveRefreshToken: mocks.save,
  };
});

const scope = [...GOOGLE_SCOPES, 'https://www.googleapis.com/auth/userinfo.email'].join(' ');
const network = setupServer(
  ...handlers,
  http.post('https://oauth2.googleapis.com/token', async ({ request }) => {
    const body = new URLSearchParams(await request.text());
    if (body.get('grant_type') === 'authorization_code') {
      expect(body.get('code')).toBe('provider-code');
      expect(body.get('code_verifier')).toBeTruthy();
      return HttpResponse.json({ refresh_token: 'fresh-refresh-token', access_token: 'test-access-token', scope, expires_in: 3600 });
    }
    if (body.get('refresh_token') === 'revoked') return HttpResponse.json({ error: 'invalid_grant' }, { status: 400 });
    return HttpResponse.json({
      access_token: 'test-access-token', expires_in: 3600,
      scope: body.get('refresh_token') === 'limited' ? GOOGLE_SCOPES[0] : scope,
    });
  }),
  http.get('https://www.googleapis.com/oauth2/v2/userinfo', () => HttpResponse.json({ email: 'developer@example.test' })),
);
let stored: string | undefined;

beforeAll(() => network.listen({ onUnhandledRequest: ({ url }) => {
  if (new URL(url).hostname !== '127.0.0.1') throw new Error(`Unexpected request: ${url}`);
} }));
afterAll(() => network.close());
beforeEach(() => {
  stored = undefined;
  mocks.open.mockClear();
  mocks.save.mockReset().mockImplementation(async (token: string) => { stored = token; });
  mocks.load.mockReset().mockImplementation(async () => {
    if (stored) return stored;
    const { MissingSessionError } = await import('../credentials');
    throw new MissingSessionError();
  });
});
afterEach(() => setServiceRuntime(undefined));

async function connect() {
  const server = createSignInMcpServer('folder-id');
  const client = new Client({ name: 'sign-in-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    call: (name = 'get_repository') => client.callTool({ name, arguments: {} }),
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function consentUrl(result: Awaited<ReturnType<Awaited<ReturnType<typeof connect>>['call']>>) {
  expect(result).toMatchObject({ structuredContent: { status: 'sign_in_required', url: expect.any(String) } });
  const url = new URL(String((result.structuredContent as { url: string }).url));
  expect(url.origin).toBe('https://accounts.google.com');
  return url;
}

it('starts one interactive login on first use and services tools without restarting after consent', async () => {
  const mcp = await connect();
  try {
    const [first, second] = await Promise.all([mcp.call(), mcp.call()]);
    expect(first.isError).toBe(true);
    expect(second).toEqual(first);
    const consent = consentUrl(first);
    expect(mocks.open).toHaveBeenCalledTimes(1);
    expect(consent.searchParams.get('code_challenge_method')).toBe('S256');
    const callback = new URL(consent.searchParams.get('redirect_uri')!);
    callback.searchParams.set('code', 'provider-code');
    callback.searchParams.set('state', 'wrong');
    expect((await fetch(callback)).status).toBe(400);
    callback.searchParams.set('state', consent.searchParams.get('state')!);
    expect((await fetch(callback)).status).toBe(200);
    await expect.poll(mcp.call).toMatchObject({ structuredContent: { config: { spreadsheetId: 'sheet-id' } } });
    expect(mocks.save).toHaveBeenCalledOnce();

    const manual = await mcp.call('login');
    expect(manual.isError).toBeUndefined();
    expect(consentUrl(manual).href).not.toBe(consent.href);
    expect(await mcp.call()).toMatchObject({ isError: true, structuredContent: { url: consentUrl(manual).href } });
  } finally {
    await mcp.close();
  }
});

it.each(['revoked', 'limited'])('starts sign-in for a %s refresh token', async (refreshToken) => {
  stored = refreshToken;
  const mcp = await connect();
  try {
    const result = await mcp.call();
    expect(result.isError).toBe(true);
    const redirect = consentUrl(result).searchParams.get('redirect_uri')!;
    await mcp.close();
    await expect.poll(async () => fetch(redirect).then(() => true, () => false)).toBe(false);
  } finally {
    await mcp.close();
  }
});
