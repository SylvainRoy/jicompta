import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { REQUIRED_COLUMNS, SHEET_TABS } from '@/constants';
import { SheetsEmulator } from '@/__tests__/mocks/sheetsEmulator';
import { LATEST_SCHEMA_VERSION } from '@/services/googleSetup';
import { JOURNAL_COLUMNS } from '@/services/journal';
import { setServiceRuntime } from '@/services/runtime';
import { configureRepository } from '../repository';
import { createMcpServer } from '../server';
import { handlers, session } from './google-fixtures';

const network = setupServer(...handlers);
let emulator: SheetsEmulator;
let server: McpServer;
let client: Client;

beforeAll(() => network.listen({ onUnhandledRequest: 'error' }));
afterAll(() => network.close());
beforeEach(async () => {
  emulator = new SheetsEmulator();
  emulator.setSheet(SHEET_TABS.CLIENTS, [...REQUIRED_COLUMNS.Clients, 'id'], [
    ['Alice', 'alice@example.test', '', '', '', 'client-1'],
  ]);
  emulator.setSheet(SHEET_TABS.TYPE_PRESTATION, [...REQUIRED_COLUMNS.TypeDePrestation, 'id'], [
    ['Conseil', 20, 'type-1'],
  ]);
  emulator.setSheet(SHEET_TABS.PRESTATION, [...REQUIRED_COLUMNS.Prestation, 'id'], [
    ['2025-05-02', 'Alice', 'Conseil', 20, '', false, '', 'prestation-1'],
  ]);
  emulator.setSheet(SHEET_TABS.PAIEMENT, [...REQUIRED_COLUMNS.Paiement, 'id']);
  emulator.setSheet(SHEET_TABS.DEPENSE, [...REQUIRED_COLUMNS.Depense, 'id']);
  emulator.setSheet(SHEET_TABS.JOURNAL, [...JOURNAL_COLUMNS]);
  emulator.setSheet('_Meta', ['key', 'value'], [
    ['schema_version', LATEST_SCHEMA_VERSION], ['environment', 'production'],
    ['revision', 0], ['last_paiement_reference', ''], ['safe_mode', 'TRUE'],
  ]);
  network.use(...emulator.handlers());

  const config = await configureRepository('folder-id', session);
  server = createMcpServer(config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await server.close();
  setServiceRuntime(undefined);
  network.resetHandlers();
});

function call(name: string, args: Record<string, unknown> = {}) {
  return client.callTool({ name, arguments: args });
}

async function create(kind: string, record: Record<string, unknown>) {
  const response = await call(`create_${kind}`, { record });
  expect(response).toMatchObject({ structuredContent: { committed: true, id: expect.any(String) } });
  const { structuredContent } = response;
  if (!structuredContent || typeof structuredContent !== 'object' || !('id' in structuredContent) || typeof structuredContent.id !== 'string') {
    throw new Error('Create response did not contain an ID.');
  }
  return structuredContent.id;
}

it('creates, patches, reads and deletes each non-payment record by stable ID', async () => {
  const clientId = await create('client', { nom: 'Bob', email: 'bob@example.test' });
  const typeId = await create('type_prestation', { nom: 'Support', montant_suggere: 30 });
  const prestationId = await create('prestation', {
    date: '2025-05-02', nom_client: 'Bob', type_prestation: 'Support', montant: 30,
  });
  const depenseId = await create('depense', { date: '2025-05-02', compte: 'Bob', montant: 5, description: 'Frais' });

  const updatedClient = await call('update_client', {
    id: clientId, changes: { nom: 'Robert' }, expected: { nom: 'Bob', telephone: null },
  });
  expect(updatedClient).toMatchObject({
    structuredContent: { committed: true, result: { prestations: 1, paiements: 0, depenses: 1 }, audit: { errorCount: 0 } },
  });
  expect(await call('get_client', { id: clientId })).toMatchObject({
    structuredContent: { record: { id: clientId, nom: 'Robert', email: 'bob@example.test' } },
  });
  expect(await call('update_type_prestation', { id: typeId, changes: { nom: 'Assistance' } })).toMatchObject({
    structuredContent: { committed: true, result: { prestations: 1 } },
  });
  expect(await call('update_prestation', {
    id: prestationId, changes: { notes: 'Note' }, expected: { nom_client: 'Robert', type_prestation: 'Assistance' },
  })).toMatchObject({ structuredContent: { committed: true } });
  expect(await call('update_depense', { id: depenseId, changes: { montant: 6 }, expected: { compte: 'Robert' } })).toMatchObject({
    structuredContent: { committed: true },
  });

  const batches = emulator.businessBatchUpdateCalls.length;
  expect(await call('delete_depense', { id: depenseId, expected: { montant: 5 } })).toMatchObject({
    isError: true, structuredContent: { committed: false, error: expect.stringContaining('Stale depense') },
  });
  expect(await call('update_client', { id: clientId, changes: { notes: 'not a client field' } })).toMatchObject({ isError: true });
  expect(await call('delete_client', { id: clientId })).toMatchObject({ isError: true, structuredContent: { committed: false } });
  expect(emulator.businessBatchUpdateCalls).toHaveLength(batches);

  for (const [kind, id] of [
    ['depense', depenseId], ['prestation', prestationId], ['type_prestation', typeId], ['client', clientId],
  ]) {
    expect(await call(`delete_${kind}`, { id })).toMatchObject({ structuredContent: { committed: true, id } });
    expect(await call(`get_${kind}`, { id })).toMatchObject({ isError: true });
  }
});

it('allocates a payment reference, links on creation and detaches on valid deletion', async () => {
  const record = { client: 'Alice', prestation_ids: ['prestation-1'] };
  const id = await create('paiement', record);
  expect(await call('get_paiement', { id })).toMatchObject({
    structuredContent: { record: { id, total: 20, reference: expect.stringMatching(/^\d{10}$/) } },
  });
  expect(await call('get_prestation', { id: 'prestation-1' })).toMatchObject({
    structuredContent: { record: { paiement_id: expect.stringMatching(/^\d{10}$/) } },
  });
  expect(await call('create_paiement', { record })).toMatchObject({ isError: true });
  expect(await call('update_paiement', {
    id, changes: { date_encaissement: '2025-05-03', mode_encaissement: 'virement', notes: 'Reçu' },
  })).toMatchObject({ structuredContent: { committed: true } });
  expect(await call('delete_paiement', { id })).toMatchObject({
    isError: true, structuredContent: { error: expect.stringContaining('encaissé') },
  });
  expect(await call('update_paiement', {
    id, changes: { date_encaissement: '', mode_encaissement: '' }, expected: { notes: 'Reçu' },
  })).toMatchObject({ structuredContent: { committed: true } });
  expect(await call('get_paiement', { id })).toMatchObject({
    structuredContent: { record: { notes: 'Reçu' } },
  });
  expect(await call('delete_paiement', { id })).toMatchObject({ structuredContent: { committed: true } });
  const prestation = await call('get_prestation', { id: 'prestation-1' });
  expect(prestation.structuredContent).not.toHaveProperty('record.paiement_id', expect.any(String));
});

it('uses the current safe mode setting to gate writes and report audit issues', async () => {
  const record = {
    nom_client: 'Alice', type_prestation: 'Conseil', date: '2025-05-02', montant: 20,
  };
  expect(await call('create_prestation', { record })).toMatchObject({
    isError: true, structuredContent: {
      committed: false, safeMode: true, error: expect.stringContaining('incohérences'), audit: { errorCount: 0 },
    },
  });
  expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  const [, ...meta] = emulator.raw('_Meta');
  emulator.setSheet('_Meta', ['key', 'value'], meta.map((row) => row[0] === 'safe_mode' ? [row[0], 'FALSE'] : row));
  expect(await call('create_prestation', { record })).toMatchObject({
    structuredContent: { committed: true, safeMode: false, audit: null },
  });
  expect(await call('run_audit')).toMatchObject({ structuredContent: { report: { errorCount: 1 } } });

  const [, ...currentMeta] = emulator.raw('_Meta');
  emulator.setSheet('_Meta', ['key', 'value'], currentMeta.map((row) => row[0] === 'safe_mode' ? [row[0], 'TRUE'] : row));
  expect(await call('create_client', { record: { nom: 'Another' } })).toMatchObject({
    structuredContent: { committed: true, safeMode: true, audit: { errorCount: 1, issues: expect.any(Array) } },
  });
  expect(await call('read_journal', { filter: { action: 'AUDIT', niveau: 'ACTION' } })).toMatchObject({
    structuredContent: { total: 1, entries: [{ appareil: 'MCP', utilisateur: session.email }] },
  });
});

it('can audit Drive links and paginate the newest matching journal entries', async () => {
  await create('client', { nom: 'Bob' });
  await create('client', { nom: 'Carol' });
  const result = await call('run_audit', { check_pdfs: true });
  expect(JSON.stringify(result.structuredContent)).toContain('fichiers_liens');
  expect(await call('read_journal', { filter: { action: 'AJOUT', entite: 'Client', niveau: 'DETAIL' }, limit: 1 })).toMatchObject({
    structuredContent: { total: 2, nextOffset: 1, entries: [{ identifiant: 'Carol', appareil: 'MCP' }] },
  });
  expect(await call('read_journal', { filter: { action: 'AJOUT', entite: 'Client', niveau: 'DETAIL' }, limit: 1, offset: 1 })).toMatchObject({
    structuredContent: { total: 2, nextOffset: null, entries: [{ identifiant: 'Bob' }] },
  });
});

it('still returns the created ID when post-commit refresh and audit both fail', async () => {
  let injected = false;
  emulator.beforeRequest((request) => {
    if (!injected && request.url.includes(':batchUpdate')) {
      injected = true;
      emulator.failNext('values:batchGet', 400, 2);
    }
  });
  expect(await call('create_client', { record: { nom: 'Committed' } })).toMatchObject({
    structuredContent: {
      committed: true, id: expect.any(String), warning: expect.any(String), audit: { error: expect.any(String) },
    },
  });
  expect(emulator.businessBatchUpdateCalls).toHaveLength(1);
  expect(await call('list_clients', { nom: 'Committed' })).toMatchObject({ structuredContent: { total: 1 } });
});
