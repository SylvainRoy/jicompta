import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS } from '@/constants';
import { createJournalAction } from '@/services/journal';
import { setServiceRuntime } from '@/services/runtime';
import { verifyEnvironmentAccess } from '@/services/googleSetup';
import { configureRepository } from '../repository';
import { createMcpServer } from '../server';
import { handlers, session } from './google-fixtures';

const network = setupServer(...handlers);
beforeAll(() => network.listen({ onUnhandledRequest: 'error' }));
afterEach(() => {
  setServiceRuntime(undefined);
  vi.unstubAllGlobals();
});
afterAll(() => network.close());

const tsx = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url));
const tsconfig = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
const clientInfo = { name: 'jicompta-test', version: '0.0.0' };

describe('repository runtime', () => {
  it('resolves a folder by escaped name and allows production with an MCP journal actor', async () => {
    const config = await configureRepository("L'archive", session);
    expect(config).toMatchObject({ folderComptabiliteId: 'folder-id', spreadsheetId: 'sheet-id' });
    await expect(verifyEnvironmentAccess(config.spreadsheetId, 'localhost')).resolves.toBeUndefined();
    expect(createJournalAction('Audit', 'Test')).toMatchObject({
      utilisateur: 'developer@example.test',
      appareil: 'MCP',
    });
    setServiceRuntime(undefined);
    const browserStorage = new Map([
      [STORAGE_KEYS.AUTH_USER, JSON.stringify({ email: 'developer@example.test' })],
      [STORAGE_KEYS.AUTH_TOKEN, await session.getAccessToken()],
      ['jicompta_token_expires_at', String(Date.now() + 60_000)],
    ]);
    vi.stubGlobal('localStorage', { getItem: (key: string) => browserStorage.get(key) ?? null });
    await expect(verifyEnvironmentAccess('sheet-id', 'localhost')).rejects.toThrow('Accès réservé');
  });

  it('requires a folder ID if the exact name is ambiguous across pages', async () => {
    await expect(configureRepository('Duplicate', session)).rejects.toThrow('Use the folder ID instead.');
  });
});

describe('read tools', () => {
  it('exposes repository metadata and stable-ID reads for all five tables', async () => {
    const config = await configureRepository('folder-id', session);
    const server = createMcpServer(config);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(clientInfo);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(48);
      expect(tools.filter(({ annotations }) => annotations?.readOnlyHint)).toHaveLength(21);
      expect(await client.callTool({ name: 'get_repository', arguments: {} })).toMatchObject({
        structuredContent: { schemaVersion: 7, revision: 13, environment: 'production', config: { spreadsheetId: 'sheet-id' } },
      });
      for (const [kind, collection, id, fields] of [
        ['client', 'clients', 'client-1', { nom: 'Alice' }],
        ['type_prestation', 'types_prestation', 'type-1', { montant_suggere: 12.5 }],
        ['prestation', 'prestations', 'prestation-1', { montant: 12.5, associatif: false }],
        ['paiement', 'paiements', 'paiement-1', { reference: '2505020001', total: 12.5 }],
        ['depense', 'depenses', 'depense-1', { description: 'Frais' }],
      ] as const) {
        const get = await client.callTool({ name: `get_${kind}`, arguments: { id } });
        expect(get).toMatchObject({ structuredContent: { record: { id, ...fields } } });
        expect(get.structuredContent).not.toHaveProperty('record._rowNumber');
        const list = await client.callTool({ name: `list_${collection}`, arguments: {} });
        expect(list).toMatchObject({ structuredContent: { records: [expect.objectContaining({ id }), ...(kind === 'client' ? [expect.any(Object)] : [])] } });
      }
      expect(await client.callTool({ name: 'list_clients', arguments: { nom: 'Bob', limit: 1 } })).toMatchObject({
        structuredContent: { total: 1, nextOffset: null, records: [{ id: 'client-2' }] },
      });
      expect(await client.callTool({ name: 'list_clients', arguments: { limit: 1 } })).toMatchObject({
        structuredContent: { total: 2, nextOffset: 1, records: [{ id: 'client-1' }] },
      });
      expect(await client.callTool({ name: 'get_client', arguments: { id: 'missing' } })).toMatchObject({ isError: true });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('stdio', () => {
  it.skipIf(process.platform === 'win32')('launches by folder ID or login through a symlink from another directory', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jicompta launcher '));
    const launcher = join(home, 'launcher');
    const target = fileURLToPath(new URL('../bin/jicompta-mcp', import.meta.url));
    try {
      symlinkSync(target, launcher);
      const env = { HOME: home, JICOMPTA_NODE: process.execPath, PATH: process.env.PATH ?? '' };
      const transport = new StdioClientTransport({ command: launcher, args: ['folder-id'], cwd: home, env, stderr: 'pipe' });
      const client = new Client(clientInfo);
      try {
        await client.connect(transport, { timeout: 8_000 });
        expect((await client.listTools()).tools.map(({ name }) => name)).toContain('login');
      } finally {
        await client.close();
      }

      const loginStart = spawnSync(launcher, ['login'], {
        cwd: home, encoding: 'utf8', timeout: 8_000,
        env,
      });
      expect(loginStart.status, loginStart.stderr).toBe(1);
      expect(loginStart.stderr).toContain('Provide a Google Desktop OAuth client');
      expect(loginStart.stdout).toBe('');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 12_000);

  it('completes a spawned SDK handshake without mixing diagnostics into stdout', async () => {
    const entry = fileURLToPath(new URL('./stdio-fixture.ts', import.meta.url));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsx, '--tsconfig', tsconfig, entry],
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (chunk) => { stderr += chunk; });
    const client = new Client(clientInfo);
    const protocolErrors: Error[] = [];
    client.onerror = (error) => protocolErrors.push(error);
    try {
      await client.connect(transport, { timeout: 8_000 });
      expect(client.getServerVersion()?.name).toBe('jicompta');
      expect((await client.listTools()).tools).toHaveLength(48);
      expect(await client.callTool({ name: 'get_client', arguments: { id: 'client-1' } })).toMatchObject({
        structuredContent: { record: { id: 'client-1' } },
      });
      expect(stderr).toContain('stdio diagnostics');
      expect(protocolErrors).toEqual([]);
    } finally {
      await client.close();
    }
  }, 12_000);

  it('rejects extra server parameters before attempting OAuth', () => {
    const entry = fileURLToPath(new URL('../main.ts', import.meta.url));
    const result = spawnSync(process.execPath, [tsx, '--tsconfig', tsconfig, entry, 'folder-id', '--read-only'], {
      encoding: 'utf8',
      timeout: 8_000,
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('Usage: jicompta-mcp');
    expect(result.stdout).toBe('');
  }, 10_000);
});
