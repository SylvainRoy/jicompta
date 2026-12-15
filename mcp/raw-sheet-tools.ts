import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createBackup, type SetupConfig } from '@/services/googleSetup';
import { clearColumnMapCache, runDatabaseAudit, sheetsRequest, toCellData } from '@/services/googleSheets';
import { createJournalAction, journalValues } from '@/services/journal';
import { withWriteLock } from '@/services/writeLock';
import { fileId, GoogleRequestError, googleRequest, resourceHeaders, scopedDrive, sheetMime } from './drive-scope';
import { jsonResult } from './tool-result';

const sheetsBase = 'https://sheets.googleapis.com/v4/spreadsheets';
const valuesSchema = z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))).min(1);
const rangeSchema = z.string().min(1).refine((value) => !/^\.{1,2}$/.test(value), 'Use an A1 range or named range.');
const inputSchema = { id: fileId, range: rangeSchema };
const writeSchema = { ...inputSchema, values: valuesSchema, valueInputOption: z.enum(['USER_ENTERED', 'RAW']).default('RAW') };
const metaRange = `/values/${encodeURIComponent('_Meta!A1:B')}?valueRenderOption=UNFORMATTED_VALUE`;
type Metadata = { sheets?: { properties: { sheetId: number; title: string } }[] };
type Values = { values?: unknown[][] };

function valuesRequest(id: string, range: string, query: Record<string, string>, init: RequestInit = {}, append = false) {
  return googleRequest('Sheets', `${sheetsBase}/${id}/values/${encodeURIComponent(range)}${append ? ':append' : ''}?${new URLSearchParams(query)}`, init);
}

function revision(values: unknown[][] = []) {
  let row: number | undefined;
  let value = 0;
  values.forEach(([key, raw], index) => {
    if (String(key ?? '').trim().toLowerCase() !== 'revision') return;
    row = index;
    const number = Number.parseInt(String(raw ?? ''), 10);
    value = Number.isSafeInteger(number) && number > 0 ? number : 0;
  });
  return { row, value };
}

async function recordRawWrite(
  id: string, range: string, append: boolean, backupId: string, beforeRevision: number, committed: boolean | null,
) {
  const [{ sheets }, meta, journal] = await Promise.all([
    sheetsRequest<Metadata>('?fields=sheets.properties(sheetId,title)', 'GET', undefined, id),
    sheetsRequest<Values>(metaRange, 'GET', undefined, id),
    sheetsRequest<Values>('/values/Journal!1:1', 'GET', undefined, id),
  ]);
  const metaId = sheets?.find(({ properties }) => properties.title === '_Meta')?.properties.sheetId;
  const journalId = sheets?.find(({ properties }) => properties.title === 'Journal')?.properties.sheetId;
  const headers = journal.values?.[0];
  if (metaId === undefined || journalId === undefined || !headers?.length) throw new Error('Missing _Meta or Journal structure.');
  const columns = Object.fromEntries(headers.map((key, index) => [String(key ?? '').trim().toLowerCase(), index]));
  const current = revision(meta.values);
  const next = Math.max(beforeRevision, current.value) + 1;
  if (!Number.isSafeInteger(next)) throw new Error('The Compta revision cannot be incremented.');
  const context = createJournalAction(append ? 'Ajout brut Sheets' : 'Écriture brute Sheets', 'MCP');
  const values = journalValues({
    ...context,
    action: committed === true ? (append ? 'AJOUT' : 'MODIFICATION') : 'ERREUR',
    entite: 'Base de données', identifiant: range, niveau: 'ACTION',
    statut: committed === true ? 'OK' : 'ÉCHEC', revision: next,
    description: committed === true ? `Écriture brute Sheets : ${range}` : `Écriture brute Sheets non confirmée : ${range}`,
    apres: JSON.stringify({ backupId, committed }),
  }, columns);
  const requests = [
    current.row === undefined
      ? { appendCells: { sheetId: metaId, rows: [{ values: ['revision', next].map(toCellData) }], fields: 'userEnteredValue' } }
      : { updateCells: {
        range: { sheetId: metaId, startRowIndex: current.row, endRowIndex: current.row + 1, startColumnIndex: 1, endColumnIndex: 2 },
        rows: [{ values: [toCellData(next)] }], fields: 'userEnteredValue',
      } },
    { appendCells: { sheetId: journalId, rows: [{ values: values.map(toCellData) }], fields: 'userEnteredValue' } },
  ];
  await sheetsRequest(':batchUpdate', 'POST', { requests }, id);
  return next;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function registerRawSheetTools(server: McpServer, config: SetupConfig) {
  async function sheet(id: string) {
    const resolved = await scopedDrive(config.folderComptabiliteId).resolve(id);
    if (resolved.file.mimeType !== sheetMime) throw new Error('The target is not a Google spreadsheet.');
    return resolved;
  }

  server.registerTool('sheet_read_range', {
    description: 'Read a repository spreadsheet range. Unformatted values are returned by default.',
    inputSchema: { ...inputSchema, formatted: z.boolean().default(false) },
    annotations: { readOnlyHint: true },
  }, async ({ id, range, formatted }) => {
    const { file, resourceKey } = await sheet(id);
    const response = await valuesRequest(file.id, range, { valueRenderOption: formatted ? 'FORMATTED_VALUE' : 'UNFORMATTED_VALUE' }, {
      headers: resourceHeaders(file.id, resourceKey),
    });
    return jsonResult({ id: file.id, ...(await response.json()) });
  });

  for (const append of [false, true]) {
    server.registerTool(append ? 'sheet_append' : 'sheet_write_range', {
      description: append ? 'Append rows to the table matched by the range.' : 'Write cell values to a repository spreadsheet range.',
      inputSchema: writeSchema, annotations: { destructiveHint: true },
    }, ({ id, range, values, valueInputOption }) => withWriteLock(async () => {
      const { file, resourceKey } = await sheet(id);
      const target = file.id;
      const query: Record<string, string> = { valueInputOption };
      if (append) query.insertDataOption = 'INSERT_ROWS';
      const headers = new Headers(resourceHeaders(target, resourceKey));
      headers.set('Content-Type', 'application/json');
      const write = () => valuesRequest(target, range, query, {
        method: append ? 'POST' : 'PUT', headers, body: JSON.stringify({ majorDimension: 'ROWS', values }),
      }, append);

      if (target !== config.spreadsheetId) {
        return jsonResult({ id: target, updated: await (await write()).json() });
      }

      const initial = revision((await sheetsRequest<Values>(metaRange, 'GET', undefined, target)).values);
      if (initial.value === Number.MAX_SAFE_INTEGER) throw new Error('The Compta revision cannot be incremented.');
      const backup = await createBackup(target, config.folderComptabiliteId);
      let committed: boolean | null = true;
      let response: Response | undefined;
      let error: string | undefined;
      try {
        response = await write();
      } catch (cause) {
        committed = cause instanceof GoogleRequestError && cause.status < 500 && cause.status !== 408 ? false : null;
        error = errorMessage(cause);
      }
      const result = { id: target, backupId: backup.id, committed };
      if (committed === false) return jsonResult({ ...result, error }, true);

      clearColumnMapCache();
      let bookkeeping: { revision: number } | { error: string };
      try {
        bookkeeping = { revision: await recordRawWrite(target, range, append, backup.id, initial.value, committed) };
      } catch (cause) {
        bookkeeping = { error: errorMessage(cause) };
      }
      let audit: unknown;
      try {
        const { errorCount, warningCount, issues } = await runDatabaseAudit();
        audit = { errorCount, warningCount, issues };
      } catch (cause) {
        audit = { error: errorMessage(cause) };
      }
      const updated = response ? await response.json().catch(() => undefined) : undefined;
      return jsonResult({ ...result, updated, bookkeeping, audit, ...(error ? { error } : {}) }, committed === null);
    }));
  }
}
