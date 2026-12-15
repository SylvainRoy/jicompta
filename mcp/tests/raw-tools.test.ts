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
const upload = 'https://www.googleapis.com/upload/drive/v3/files';
const sheets = 'https://sheets.googleapis.com/v4/spreadsheets';
const rootId = 'folder-id';
const native = 'application/vnd.google-apps.';
const folder = native + 'folder';
const spreadsheet = native + 'spreadsheet';
const shortcut = native + 'shortcut';

function entry(id: string, parent: string, mimeType = 'text/plain', targetId?: string) {
  return { id, name: id, parents: [parent], mimeType, ...(targetId ? { shortcutDetails: { targetId } } : {}) };
}

const files = [
  entry(rootId, 'root', folder),
  entry('sub', rootId, folder),
  entry('text', 'sub'),
  entry('binary', 'sub', 'application/octet-stream'),
  entry('doc', 'sub', native + 'document'),
  entry('sheet-id', rootId, spreadsheet),
  entry('other-sheet', 'sub', spreadsheet),
  entry('text-shortcut', rootId, shortcut, 'text'),
  entry('compta-shortcut', rootId, shortcut, 'sheet-id'),
  entry('loop', rootId, shortcut, rootId),
  entry('cycle', rootId, shortcut, 'cycle'),
  entry('outside', 'root', folder),
  entry('external-sheet', 'outside', spreadsheet),
  entry('external-shortcut', rootId, shortcut, 'external-sheet'),
  entry('outside-shortcut', 'outside', shortcut, 'text'),
];
const network = setupServer(...handlers);
let emulator: SheetsEmulator;
let server: McpServer;
let client: Client;

beforeAll(() => network.listen({ onUnhandledRequest: 'error' }));
afterAll(() => network.close());
beforeEach(async () => {
  const config = await configureRepository(rootId, session);
  emulator = new SheetsEmulator();
  for (const [tab, columns] of Object.entries(REQUIRED_COLUMNS)) emulator.setSheet(tab, [...columns, 'id']);
  emulator.setSheet('Clients', [...REQUIRED_COLUMNS.Clients, 'id'], [['Alice', '', '', '', '', 'client-1']]);
  emulator.setSheet('Journal', [...JOURNAL_COLUMNS]);
  emulator.setSheet('_Meta', ['key', 'value'], [
    ['schema_version', LATEST_SCHEMA_VERSION], ['revision', 4], ['environment', 'production'], ['safe_mode', 'TRUE'],
  ]);
  network.use(...emulator.handlers());
  network.use(
    http.get(`${drive}/:id`, ({ request, params }) => {
      expect(request.headers.get('Authorization')).toBe('Bearer test-access-token');
      const item = files.find(({ id }) => id === params.id);
      return item ? HttpResponse.json(item) : new HttpResponse(null, { status: 404 });
    }),
  );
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

it('paginates the scoped tree, omitting external and cyclic shortcuts', async () => {
  network.use(http.get(drive, ({ request }) => {
    const query = new URL(request.url).searchParams;
    const parent = query.get('q')?.match(/^'([\w-]+)' in parents/)?.[1];
    const children = files.filter(({ parents }) => parents[0] === parent);
    const start = Number(query.get('pageToken') ?? 0);
    const end = start + Number(query.get('pageSize'));
    return HttpResponse.json({ files: children.slice(start, end), ...(end < children.length ? { nextPageToken: String(end) } : {}) });
  }));
  const received: string[] = [];
  let pageToken: string | null = null;
  for (let i = 0; i < 15; i++) {
    const res = await call('drive_list', { recursive: true, limit: 2, ...(pageToken ? { pageToken } : {}) });
    expect(res.isError).toBeUndefined();
    const page = res.structuredContent as { files: { entry: { id: string }; targetId: string }[]; nextPageToken: string | null };
    expect(page.files.length).toBeLessThanOrEqual(2);
    received.push(...page.files.map(({ entry: { id }, targetId }) => `${id}:${targetId}`));
    pageToken = page.nextPageToken;
    if (!pageToken) break;
  }
  expect(pageToken).toBeNull();
  expect(received).toEqual(['sub:sub', 'sheet-id:sheet-id', 'text-shortcut:text', 'compta-shortcut:sheet-id', 'loop:folder-id', 'text:text', 'binary:binary', 'doc:doc', 'other-sheet:other-sheet']);
  expect(await call('drive_list', { folderId: 'outside' })).toMatchObject({ isError: true });
  expect(await call('drive_get_metadata', { id: 'text-shortcut' })).toMatchObject({ structuredContent: { file: { id: 'text' } } });
  expect(await call('drive_get_metadata', { id: 'outside-shortcut' })).toMatchObject({ isError: true });
});

it('downloads bytes through a scoped shortcut and caps streamed bytes; exports Docs and Sheets', async () => {
  let downloads = 0;
  const binary = new Uint8Array([0, 255, 128]);
  network.use(
    http.get(`${drive}/text`, ({ request }) => {
      if (new URL(request.url).searchParams.get('alt') !== 'media') return undefined;
      downloads++;
      return new HttpResponse(new ReadableStream({
        start(controller) {
          controller.enqueue(binary);
          controller.close();
        },
      }));
    }),
    http.get(`${drive}/:id/export`, ({ request, params }) => {
      const mime = new URL(request.url).searchParams.get('mimeType');
      expect(mime).toBe(params.id === 'doc' ? 'text/plain' : 'text/csv');
      return new HttpResponse('hello');
    }),
  );
  expect(await call('drive_read', { id: 'text-shortcut' })).toMatchObject({
    structuredContent: { id: 'text', base64: 'AP+A', size: 3 },
  });
  expect(await call('drive_read', { id: 'text', maxBytes: 2 })).toMatchObject({ isError: true });
  expect(await call('drive_read', { id: 'external-shortcut' })).toMatchObject({ isError: true });
  expect(downloads).toBe(2);
  expect(await call('drive_read', { id: 'doc', format: 'text' })).toMatchObject({
    structuredContent: { mimeType: 'text/plain', base64: 'aGVsbG8=' },
  });
  expect(await call('drive_read', { id: 'sheet-id', format: 'csv' })).toMatchObject({
    structuredContent: { mimeType: 'text/csv', base64: 'aGVsbG8=' },
  });
});

it('uploads, updates content and moves, and trashes only scoped targets', async () => {
  const requests: string[] = [];
  network.use(
    http.post(upload, async ({ request }) => {
      expect(request.headers.get('Content-Type')).toMatch(/^multipart\/related;/);
      expect(await request.text()).toContain('"parents":["sub"]');
      requests.push('upload');
      return HttpResponse.json({ id: 'new-file' });
    }),
    http.patch(`${upload}/text`, async ({ request }) => {
      const query = new URL(request.url).searchParams;
      expect(query.get('addParents')).toBe(rootId);
      expect(query.get('removeParents')).toBe('sub');
      expect(await request.text()).toContain('hello');
      requests.push('update');
      return HttpResponse.json({ id: 'text', parents: [rootId] });
    }),
    http.patch(`${drive}/text`, async ({ request }) => {
      const data = await request.json();
      requests.push('trash');
      return HttpResponse.json({ id: 'text', ...(data as object) });
    }),
  );
  const data = { name: 'hello.txt', mimeType: 'text/plain', base64: 'aGVsbG8=' };
  expect(await call('drive_upload', { folderId: 'outside', ...data })).toMatchObject({ isError: true });
  expect(await call('drive_upload', { folderId: 'sub', ...data })).toMatchObject({ structuredContent: { file: { id: 'new-file' } } });
  expect(await call('drive_update', { id: 'text', folderId: 'outside', ...data })).toMatchObject({ isError: true });
  expect(await call('drive_update', { id: 'sheet-id', base64: data.base64 })).toMatchObject({ isError: true });
  expect(await call('drive_update', { id: 'text-shortcut', folderId: rootId, ...data })).toMatchObject({ structuredContent: { file: { parents: [rootId] } } });
  expect(await call('drive_trash', { id: 'external-shortcut' })).toMatchObject({ isError: true });
  expect(await call('drive_trash', { id: 'loop' })).toMatchObject({ isError: true });
  expect(await call('drive_trash', { id: 'text-shortcut' })).toMatchObject({ structuredContent: { file: { id: 'text', trashed: true } } });
  expect(requests).toEqual(['upload', 'update', 'trash']);
});

it('passes the formatted option and confines reads and non-Compta writes to the resolved spreadsheet', async () => {
  const requests: string[] = [];
  network.use(
    http.get(`${sheets}/other-sheet/values/:range`, ({ request, params }) => {
      expect(params.range).toBe("'My Tab'!D2");
      const option = new URL(request.url).searchParams.get('valueRenderOption');
      requests.push(String(option));
      return HttpResponse.json({ values: [[option === 'FORMATTED_VALUE' ? '1,25 €' : 1.25]] });
    }),
    http.put(`${sheets}/other-sheet/values/:range`, async ({ request }) => {
      requests.push(String(new URL(request.url).searchParams.get('valueInputOption')));
      expect(await request.json()).toEqual({ majorDimension: 'ROWS', values: [['=1+2', null, 2, true]] });
      return HttpResponse.json({ updatedCells: 3 });
    }),
  );
  const where = { id: 'other-sheet', range: "'My Tab'!D2" };
  expect(await call('sheet_read_range', where)).toMatchObject({ structuredContent: { values: [[1.25]] } });
  expect(await call('sheet_read_range', { ...where, formatted: true })).toMatchObject({ structuredContent: { values: [['1,25 €']] } });
  expect(await call('sheet_read_range', { ...where, id: 'external-shortcut' })).toMatchObject({ isError: true });
  expect(await call('sheet_write_range', { ...where, values: [['=1+2', null, 2, true]], valueInputOption: 'USER_ENTERED' })).toMatchObject({
    structuredContent: { id: 'other-sheet', updated: { updatedCells: 3 } },
  });
  expect(requests).toEqual(['UNFORMATTED_VALUE', 'FORMATTED_VALUE', 'USER_ENTERED']);
});

it('backs up before each write to Compta, bumps revision, journals the repair and returns a fresh audit', async () => {
  const events: string[] = [];
  let copies = 0;
  network.use(http.post(`${drive}/sheet-id/copy`, () => {
    events.push('backup');
    return HttpResponse.json({ id: `backup-${++copies}` });
  }));
  emulator.beforeRequest((request) => {
    if (request.method === 'PUT' || request.url.includes(':append')) {
      events.push(request.method === 'PUT' ? 'write' : 'append');
      expect(new URL(request.url).searchParams.get('valueInputOption')).toBe('RAW');
    }
  });
  expect(await call('sheet_write_range', { id: 'compta-shortcut', range: 'Clients!A2', values: [['Alicia']] })).toMatchObject({
    structuredContent: { backupId: 'backup-1', committed: true, bookkeeping: { revision: 5 }, audit: { errorCount: 0 } },
  });
  expect(await call('sheet_append', { id: 'sheet-id', range: 'Clients!A:F', values: [['Alicia', '', '', '', '', 'client-2']] })).toMatchObject({
    structuredContent: { backupId: 'backup-2', committed: true, bookkeeping: { revision: 6 }, audit: { errorCount: expect.any(Number), issues: expect.arrayContaining([expect.anything()]) } },
  });
  expect(events).toEqual(['backup', 'write', 'backup', 'append']);
  expect(emulator.raw('_Meta')).toContainEqual(['revision', 6]);
  expect(emulator.raw('Clients').slice(1).map((row) => row[0])).toEqual(['Alicia', 'Alicia']);
  expect(emulator.raw('Journal').flat()).toEqual(expect.arrayContaining(['Écriture brute Sheets', 'Ajout brut Sheets']));
  expect(emulator.raw('Journal').flat()).toContain(JSON.stringify({ backupId: 'backup-1', committed: true }));
});

it('does not write if backup fails and reports a committed write whose bookkeeping failed', async () => {
  let failBackup = true;
  network.use(http.post(`${drive}/sheet-id/copy`, () => failBackup
    ? HttpResponse.json({}, { status: 403 })
    : HttpResponse.json({ id: 'backup-1' })));
  const args = { id: 'sheet-id', range: 'Clients!A2', values: [['Alicia']] };
  expect(await call('sheet_write_range', args)).toMatchObject({ isError: true });
  expect(emulator.raw('Clients')[1][0]).toBe('Alice');
  failBackup = false;
  emulator.failNextBatchUpdate(400);
  expect(await call('sheet_write_range', args)).toMatchObject({
    structuredContent: { backupId: 'backup-1', committed: true, bookkeeping: { error: expect.any(String) }, audit: expect.any(Object) },
  });
  expect(emulator.raw('Clients')[1][0]).toBe('Alicia');
  expect(emulator.raw('_Meta')).toContainEqual(['revision', 4]);
});
