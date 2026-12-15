import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { REQUIRED_COLUMNS } from '@/constants';
import { SheetsEmulator } from '@/__tests__/mocks/sheetsEmulator';
import { LATEST_SCHEMA_VERSION } from '@/services/googleSetup';
import { JOURNAL_COLUMNS } from '@/services/journal';
import { setServiceRuntime } from '@/services/runtime';
import { configureRepository } from '../repository';
import { createMcpServer } from '../server';
import { handlers, session } from './google-fixtures';

const drive = 'https://www.googleapis.com/drive/v3/files';
const sheets = 'https://sheets.googleapis.com/v4/spreadsheets';
const backup = { id: 'backup-id', name: 'compta_backup_test', mimeType: 'application/vnd.google-apps.spreadsheet', parents: ['folder-id'] };
const payment = { id: 'paiement-1', kind: 'facture' };
const url = (n: number) => `https://drive.google.com/file/d/test-pdf-id-${n}/view`;
const network = setupServer(...handlers);
let emulator: SheetsEmulator;
let server: McpServer;
let client: Client;

beforeAll(() => network.listen({ onUnhandledRequest: 'error' }));
afterAll(() => network.close());
beforeEach(async () => {
  const config = await configureRepository('folder-id', session);
  emulator = new SheetsEmulator();
  for (const [tab, columns] of Object.entries(REQUIRED_COLUMNS)) emulator.setSheet(tab, [...columns, 'id']);
  emulator.setSheet('Clients', [...REQUIRED_COLUMNS.Clients, 'id'], [
    ['Alice', 'alice@example.test', '', '', '', 'client-1'],
    ['Bob', '', '', '', '', 'client-2'],
  ]);
  emulator.setSheet('Paiement', [...REQUIRED_COLUMNS.Paiement, 'id'], [
    ['2505020001', 'Alice', 20, '', '', '', '', '', payment.id],
  ]);
  emulator.setSheet('Journal', [...JOURNAL_COLUMNS]);
  emulator.setSheet('_Meta', ['key', 'value'], [
    ['schema_version', LATEST_SCHEMA_VERSION], ['environment', 'production'],
    ['revision', 0], ['last_paiement_reference', '2505020001'], ['safe_mode', 'FALSE'],
  ]);
  network.use(...emulator.handlers());
  server = createMcpServer(config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '1.0.0' });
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

function installBackup() {
  const source = Object.fromEntries([...Object.keys(REQUIRED_COLUMNS), 'Journal', '_Meta'].map((tab) => [tab, emulator.raw(tab)]));
  source.Clients = [
    ['email', 'nom', ...source.Clients[0].slice(2), 'custom'],
    [source.Clients[2][1], source.Clients[2][0], ...source.Clients[2].slice(2)],
    ['old@example.test', 'Alice', '', '', '', 'client-1'],
    ['', 'No ID'],
  ];
  source._Meta = [source._Meta[0], ...source._Meta.slice(1).map((row) => row[0] === 'schema_version' ? [row[0], 6] : row)];
  let copies = 0;
  network.use(
    http.get(`${drive}/:id`, ({ params }) => HttpResponse.json(params.id === backup.id ? backup : { ...backup, parents: ['outside'] })),
    http.get(`${sheets}/${backup.id}`, () => HttpResponse.json({ sheets: Object.keys(source).map((title) => ({ properties: { title } })) })),
    http.get(`${sheets}/${backup.id}/values\\:batchGet`, ({ request }) => HttpResponse.json({
      valueRanges: new URL(request.url).searchParams.getAll('ranges').map((range) => ({ values: source[range] })),
    })),
    http.post(`${drive}/sheet-id/copy`, async ({ request }) => {
      expect(await request.json()).toMatchObject({ parents: ['folder-id'], name: expect.stringMatching(/^compta_backup_/) });
      return HttpResponse.json({ id: `copy-${++copies}` });
    }),
  );
}

it('creates, paginates, reads, updates only metadata, and deletes repository backups', async () => {
  installBackup();
  const edits: unknown[] = [];
  const deleted: string[] = [];
  network.use(
    http.get(drive, ({ request }) => {
      const params = new URL(request.url).searchParams;
      expect(params.get('q')).toContain("'folder-id' in parents");
      expect(params.get('pageSize')).toBe('1');
      return HttpResponse.json(params.get('pageToken') ? { files: [] } : { files: [backup], nextPageToken: 'next' });
    }),
    http.patch(`${drive}/${backup.id}`, async ({ request }) => {
      const edit = await request.json() as object;
      edits.push(edit);
      return HttpResponse.json({ ...backup, ...edit });
    }),
    http.delete(`${drive}/:id`, ({ params }) => {
      deleted.push(String(params.id));
      return new HttpResponse(null, { status: 204 });
    }),
  );
  expect(await call('backup_create')).toMatchObject({ structuredContent: { backup: { id: 'copy-1' } } });
  expect(await call('backup_list', { limit: 1 })).toMatchObject({ structuredContent: { backups: [backup], nextPageToken: 'next' } });
  expect(await call('backup_list', { limit: 1, pageToken: 'next' })).toMatchObject({ structuredContent: { backups: [], nextPageToken: null } });
  expect(await call('backup_read', { id: backup.id })).toMatchObject({
    structuredContent: { backup, sheets: { Paiement: [expect.any(Array), expect.arrayContaining([20, payment.id])] } },
  });
  expect(await call('backup_update', { id: backup.id, name: 'invalid' })).toMatchObject({ isError: true });
  const edit = { name: 'compta_backup_updated', description: 'Before year-end' };
  expect(await call('backup_update', { id: backup.id, ...edit })).toMatchObject({ structuredContent: { backup: edit } });
  expect(edits).toEqual([edit]);
  expect(await call('backup_delete', { id: 'outside' })).toMatchObject({ isError: true });
  expect(await call('backup_delete', { id: backup.id })).toMatchObject({ structuredContent: { deleted: true } });
  expect(deleted).toEqual([backup.id]);
  expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
});

it('compares live data by ID independent of row order, reports headers and metadata, and bounds details', async () => {
  installBackup();
  const args = { a: backup.id, b: 'live' };
  expect(await call('backup_compare', { ...args, limit: 1 })).toMatchObject({
    structuredContent: {
      sheets: { Clients: { added: 0, removed: 0, changed: 1, fieldsChanged: 1, headersRemoved: 1, headersReordered: true, missingIdsA: 1 }, _Meta: { changed: 1 } },
      detailCount: 5, details: [{ sheet: 'Clients', kind: 'headers_reordered' }], truncated: true,
    },
  });
  expect(await call('backup_compare', args)).toMatchObject({
    structuredContent: { truncated: false, details: expect.arrayContaining([
      { sheet: 'Clients', kind: 'field_changed', id: 'client-1', field: 'email', occurrence: 1, a: 'old@example.test', b: 'alice@example.test' },
      { sheet: 'Clients', kind: 'missing_id', side: 'a', rowNumber: 4 },
      { sheet: '_Meta', kind: 'field_changed', id: 'schema_version', field: 'value', occurrence: 1, a: 6, b: LATEST_SCHEMA_VERSION },
    ]) },
  });
});

it('restores the spreadsheet, takes a safety copy, and migrates back to the latest schema', async () => {
  installBackup();
  expect(await call('backup_restore', { id: backup.id })).toMatchObject({
    structuredContent: { restored: true, migrationsCompleted: true, safetyBackup: { id: 'copy-1' } },
  });
  expect(emulator.raw('Clients')[2]).toContain('old@example.test');
  expect(emulator.raw('_Meta')).toContainEqual(['schema_version', String(LATEST_SCHEMA_VERSION)]);
  expect(emulator.raw('Journal').flat()).toContain('Mettre à jour le schéma');
});

function installPdf({ failPermission = false, failTrash = false } = {}) {
  const events: string[] = [];
  const files = new Set<string>();
  let uploads = 0;
  network.use(
    http.get(drive, ({ request }) => {
      const q = new URL(request.url).searchParams.get('q');
      const year = { id: 'invoice-year', name: '2025', mimeType: 'application/vnd.google-apps.folder' };
      return HttpResponse.json({ files: q?.includes("'invoices' in parents") ? [year] : q?.includes("'invoice-year' in parents")
        ? [...files].map((id) => ({ id, name: 'facture.pdf', mimeType: 'application/pdf' })) : [] });
    }),
    http.post(`${drive}/invoice-template/copy`, () => HttpResponse.json({ id: 'temp-doc' })),
    http.post('https://docs.googleapis.com/v1/documents/temp-doc:batchUpdate', () => HttpResponse.json({})),
    http.get(`${drive}/temp-doc/export`, () => new HttpResponse('pdf')),
    http.post('https://www.googleapis.com/upload/drive/v3/files', () => {
      const id = `test-pdf-id-${++uploads}`;
      files.add(id);
      return HttpResponse.json({ id });
    }),
    http.post(`${drive}/:id/permissions`, async ({ request, params }) => {
      expect(await request.json()).toEqual({ type: 'anyone', role: 'reader' });
      events.push(`share:${params.id}`);
      return HttpResponse.json({}, { status: failPermission ? 403 : 200 });
    }),
    http.delete(`${drive}/temp-doc`, () => {
      events.push('delete:temp-doc');
      return new HttpResponse(null, { status: 204 });
    }),
    http.patch(`${drive}/:id`, async ({ request, params }) => {
      expect(await request.json()).toEqual({ trashed: true });
      events.push(`trash:${params.id}`);
      if (failTrash) return new HttpResponse(null, { status: 403 });
      files.delete(String(params.id));
      return HttpResponse.json({});
    }),
  );
  return { events, files };
}

it('generates and shares a PDF, gets it, regenerates it, then unlinks and trashes it', async () => {
  const { events, files } = installPdf();
  expect(await call('document_generate', { ...payment, kind: 'recu' })).toMatchObject({ isError: true });
  expect(events).toEqual([]);
  expect(await call('document_generate', payment)).toMatchObject({ structuredContent: { status: 'committed', url: url(1) } });
  expect(await call('document_get', payment)).toMatchObject({ structuredContent: { url: url(1) } });
  expect(await call('document_generate', payment)).toMatchObject({ structuredContent: { status: 'existing', url: url(1) } });
  expect(await call('document_regenerate', payment)).toMatchObject({ structuredContent: { status: 'committed', url: url(2) } });
  expect(await call('document_get', payment)).toMatchObject({ structuredContent: { url: url(2) } });
  expect(await call('document_delete', payment)).toMatchObject({ structuredContent: { status: 'committed', url: null } });
  expect(await call('document_get', payment)).toMatchObject({ structuredContent: { url: null } });
  expect(events).toEqual(['share:test-pdf-id-1', 'delete:temp-doc', 'share:test-pdf-id-2', 'delete:temp-doc', 'trash:test-pdf-id-1', 'trash:test-pdf-id-2']);
  expect(files.size).toBe(0);
  expect(emulator.raw('Journal').flat()).toEqual(expect.arrayContaining(['Générer une facture', 'Régénérer une facture', 'Supprimer une facture']));
});

it('cleans up the PDF and temporary document when sharing fails', async () => {
  const { events, files } = installPdf({ failPermission: true });
  expect(await call('document_generate', payment)).toMatchObject({ isError: true });
  expect(events).toEqual(['share:test-pdf-id-1', 'trash:test-pdf-id-1', 'delete:temp-doc']);
  expect(files.size).toBe(0);
  expect(emulator.raw('Journal').flat()).toContain('ÉCHEC');
});

it('trashes an orphan when Sheets rejects the write, but retains the PDF when the write cannot be confirmed', async () => {
  const { files } = installPdf();
  emulator.failNextBatchUpdate(400);
  expect(await call('document_generate', payment)).toMatchObject({ isError: true });
  expect(files.size).toBe(0);
  emulator.failNextBatchUpdate(500);
  expect(await call('document_generate', payment)).toMatchObject({ isError: true, structuredContent: { committed: null, error: expect.stringContaining(url(2)) } });
  expect(files).toEqual(new Set(['test-pdf-id-2']));
  expect(emulator.raw('Journal').flat()).toContain('ÉCHEC');
});

it('keeps a committed PDF if refreshing Sheets fails and reports a later trash failure without undoing the unlink', async () => {
  const { files } = installPdf({ failTrash: true });
  emulator.beforeRequest((request) => {
    if (request.method !== 'POST' || !request.url.endsWith(':batchUpdate')) return;
    emulator.failNext('values:batchGet', 400);
    emulator.beforeRequest(() => {});
  });
  expect(await call('document_generate', payment)).toMatchObject({
    structuredContent: { status: 'committed', url: url(1), warning: expect.any(String) },
  });
  expect(await call('document_delete', payment)).toMatchObject({
    structuredContent: { status: 'committed', url: null, cleanupWarning: expect.any(String) },
  });
  expect(await call('document_get', payment)).toMatchObject({ structuredContent: { url: null } });
  expect(files).toEqual(new Set(['test-pdf-id-1']));
  expect(emulator.raw('Journal').flat()).toContain('ÉCHEC');
});
