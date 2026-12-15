/**
 * Google Sheets Integration Service
 * Handles reading and writing data to Google Sheets
 *
 * Uses header-based column resolution: reads column names from the header row
 * to map data by name instead of position, ensuring forward/backward compatibility.
 */

import { getAccessToken } from './googleAuth';
import { getConfigValue, loadConfig, LATEST_SCHEMA_VERSION, verifyEnvironmentAccess } from './googleSetup';
import { API_LIMITS, REQUIRED_COLUMNS, SHEET_TABS } from '@/constants';
import type {
  Client,
  TypePrestation,
  Prestation,
  Paiement,
  Depense,
  JournalLogEntry,
  GoogleSheetsResponse,
} from '@/types';
import { auditDatabaseReport } from '@/utils/auditDatabase';
import type { AuditIssue, AuditReport } from '@/utils/auditDatabase';
import { checkFileLinks, listRepositoryFiles } from './googleDocs';
import type { FileLinkToCheck } from './googleDocs';
import { createJournalAction, journalValues, type JournalActionContext } from './journal';

const BASE_URL = 'https://sheets.googleapis.com/v4/spreadsheets';

// ==================== COLUMN MAP INFRASTRUCTURE ====================

export type ColumnMap = Record<string, number>;
export type DataSheetTab =
  | typeof SHEET_TABS.CLIENTS
  | typeof SHEET_TABS.TYPE_PRESTATION
  | typeof SHEET_TABS.PRESTATION
  | typeof SHEET_TABS.PAIEMENT
  | typeof SHEET_TABS.DEPENSE;

export interface SnapshotSheet {
  columns: ColumnMap;
  rows: unknown[][];
  headers?: string[];
}

export interface DataSnapshot {
  clients: Client[];
  typesPrestations: TypePrestation[];
  prestations: Prestation[];
  paiements: Paiement[];
  depenses: Depense[];
  sheets: Record<DataSheetTab, SnapshotSheet>;
}

export interface WriteSnapshot extends DataSnapshot {
  sheetIds: Record<string, number>;
  dimensions: Record<string, { rowCount: number; columnCount: number }>;
  metaSheet: SnapshotSheet;
  meta: {
    schemaVersion: number;
    revision: number;
    lastPaiementReference: string;
    rowIndexByKey: Record<string, number>;
  };
  journal: SnapshotSheet;
}

/** Cache of column maps per sheet tab, populated on first read */
const columnMapCache: Record<string, ColumnMap> = {};

/**
 * Convert a 0-based column index to a letter (0=A, 1=B, ..., 25=Z)
 */
export function columnLetter(index: number): string {
  let remainder = index + 1;
  let result = '';
  while (remainder > 0) {
    const digit = (remainder - 1) % 26;
    result = String.fromCharCode(65 + digit) + result;
    remainder = Math.floor((remainder - 1) / 26);
  }
  return result;
}

/**
 * Read a sheet including its header row, build a column map, and return data rows.
 * The column map is cached for subsequent write operations.
 */
async function readSheetWithHeaders(sheetTab: string): Promise<{
  columns: ColumnMap;
  rows: unknown[][];
}> {
  const allRows = await readRange(sheetTab);

  if (allRows.length === 0) {
    return { columns: {}, rows: [] };
  }

  const headers = allRows[0].map(h => String(h).trim().toLowerCase());
  const columns: ColumnMap = {};
  headers.forEach((h, i) => {
    if (h) columns[h] = i;
  });

  columnMapCache[sheetTab] = columns;

  return {
    columns,
    rows: allRows.slice(1),
  };
}

/**
 * Clear the column map cache (e.g., after migrations modify sheet structure)
 */
export function clearColumnMapCache(): void {
  for (const key of Object.keys(columnMapCache)) {
    delete columnMapCache[key];
  }
}

// ---- Cell accessors ----

function getCellString(row: unknown[], columns: ColumnMap, colName: string, fallback = ''): string {
  const idx = columns[colName];
  if (idx === undefined) return fallback;
  const val = row[idx];
  return val !== undefined && val !== null && val !== '' ? String(val) : fallback;
}

function getCellOptionalString(row: unknown[], columns: ColumnMap, colName: string): string | undefined {
  const idx = columns[colName];
  if (idx === undefined) return undefined;
  const val = row[idx];
  return val !== undefined && val !== null && val !== '' ? String(val) : undefined;
}

function getCellNumber(row: unknown[], columns: ColumnMap, colName: string, fallback = 0): number {
  const idx = columns[colName];
  if (idx === undefined) return fallback;
  return parseSheetNumber(row[idx]);
}

export function parseSheetNumber(value: unknown): number {
  if (value === undefined || value === null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value !== 'string') return Number.NaN;

  const normalized = value
    .trim()
    .replace(/€\s*$/u, '')
    .replace(/[ \u00a0\u202f]/gu, '')
    .replace(',', '.');
  if (!normalized) return 0;
  return /^-?\d+(\.\d+)?$/.test(normalized) ? Number(normalized) : Number.NaN;
}

function parseClients(columns: ColumnMap, rows: unknown[][]): Client[] {
  const clients: Client[] = [];
  rows.forEach((row, index) => {
    if (!(getCellString(row, columns, 'nom') || getCellString(row, columns, 'email'))) return;
    clients.push({
      nom: getCellString(row, columns, 'nom'),
      email: getCellString(row, columns, 'email'),
      telephone: getCellOptionalString(row, columns, 'telephone'),
      adresse: getCellOptionalString(row, columns, 'adresse'),
      numero_siret: getCellOptionalString(row, columns, 'numero_siret'),
      id: getCellOptionalString(row, columns, 'id'),
      _rowNumber: index,
    });
  });
  return clients;
}

function parseTypesPrestations(columns: ColumnMap, rows: unknown[][]): TypePrestation[] {
  const types: TypePrestation[] = [];
  rows.forEach((row, index) => {
    if (!getCellString(row, columns, 'nom')) return;
    types.push({
      nom: getCellString(row, columns, 'nom'),
      montant_suggere: getCellNumber(row, columns, 'montant_suggere'),
      id: getCellOptionalString(row, columns, 'id'),
      _rowNumber: index,
    });
  });
  return types;
}

function parsePrestations(columns: ColumnMap, rows: unknown[][]): Prestation[] {
  const prestations: Prestation[] = [];
  rows.forEach((row, index) => {
    if (!(getCellString(row, columns, 'date') || getCellString(row, columns, 'nom_client') ||
          getCellString(row, columns, 'type_prestation') || getCellString(row, columns, 'montant'))) return;
    prestations.push({
      date: getCellString(row, columns, 'date'),
      nom_client: getCellString(row, columns, 'nom_client'),
      type_prestation: getCellString(row, columns, 'type_prestation'),
      montant: getCellNumber(row, columns, 'montant'),
      paiement_id: getCellOptionalString(row, columns, 'paiement_id'),
      associatif: getCellBoolean(row, columns, 'associatif'),
      notes: getCellOptionalString(row, columns, 'notes'),
      id: getCellOptionalString(row, columns, 'id'),
      _rowNumber: index,
    });
  });
  return prestations;
}

function parsePaiements(columns: ColumnMap, rows: unknown[][]): Paiement[] {
  const paiements: Paiement[] = [];
  rows.forEach((row, index) => {
    if (!(getCellString(row, columns, 'reference') || getCellString(row, columns, 'client'))) return;
    paiements.push({
      reference: getCellString(row, columns, 'reference'),
      client: getCellString(row, columns, 'client'),
      total: getCellNumber(row, columns, 'total'),
      date_encaissement: getCellOptionalString(row, columns, 'date_encaissement'),
      mode_encaissement: getCellOptionalString(row, columns, 'mode_encaissement') as Paiement['mode_encaissement'],
      facture: getCellOptionalString(row, columns, 'facture'),
      recu: getCellOptionalString(row, columns, 'recu'),
      notes: getCellOptionalString(row, columns, 'notes'),
      id: getCellOptionalString(row, columns, 'id'),
      _rowNumber: index,
    });
  });
  return paiements;
}

function parseDepenses(columns: ColumnMap, rows: unknown[][]): Depense[] {
  const depenses: Depense[] = [];
  rows.forEach((row, index) => {
    if (!(getCellString(row, columns, 'date') || getCellString(row, columns, 'compte') ||
          getCellString(row, columns, 'montant'))) return;
    depenses.push({
      date: getCellString(row, columns, 'date'),
      compte: getCellString(row, columns, 'compte'),
      montant: getCellNumber(row, columns, 'montant'),
      description: getCellString(row, columns, 'description'),
      id: getCellOptionalString(row, columns, 'id'),
      _rowNumber: index,
    });
  });
  return depenses;
}

function getCellBoolean(row: unknown[], columns: ColumnMap, colName: string): boolean {
  const idx = columns[colName];
  if (idx === undefined) return false;
  const val = row[idx];
  if (val === undefined || val === null || val === '') return false;
  const str = String(val).trim().toUpperCase();
  return str === 'TRUE' || str === '1' || val === true;
}

// ==================== LOW-LEVEL API ====================

/**
 * Make a request to Google Sheets API
 */
export async function sheetsRequest<T>(
  endpoint: string,
  method: string = 'GET',
  body?: unknown,
  spreadsheetId = getConfigValue('spreadsheetId'),
): Promise<T> {
  const token = getAccessToken();

  if (!token) {
    throw new Error('Not authenticated');
  }

  if (spreadsheetId && !endpoint.includes('_Meta')) {
    await verifyEnvironmentAccess(spreadsheetId);
  }

  const url = `${BASE_URL}/${spreadsheetId}${endpoint}`;
  const options: RequestInit = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  };

  if (body) {
    options.body = JSON.stringify(body);
  }

  const normalizedMethod = method.toUpperCase();
  let failures = 0;
  while (true) {
    let response: Response;
    try {
      response = await fetch(url, options);
    } catch (cause) {
      const canRetry = normalizedMethod === 'GET' && failures < API_LIMITS.MAX_RETRIES - 1;
      if (!canRetry) throw cause;
      await new Promise((resolve) => setTimeout(resolve, retryBaseDelay * 2 ** failures));
      failures++;
      continue;
    }

    if (response.ok) return response.json();

    const responseError = await response.json().catch(() => ({ error: 'Unknown error' }));
    const error = new Error(responseError.error?.message || 'API request failed') as Error & { status: number };
    error.status = response.status;
    const canRetry =
      response.status === 429 ||
      (normalizedMethod === 'GET' && response.status >= 500);
    if (!canRetry || failures >= API_LIMITS.MAX_RETRIES - 1) throw error;
    await new Promise((resolve) => setTimeout(resolve, retryBaseDelay * 2 ** failures));
    failures++;
  }
}

let retryBaseDelay: number = API_LIMITS.RETRY_DELAY;

export function setRetryBaseDelay(ms: number): void {
  retryBaseDelay = ms;
}

const DATA_SHEETS = [
  SHEET_TABS.CLIENTS,
  SHEET_TABS.TYPE_PRESTATION,
  SHEET_TABS.PRESTATION,
  SHEET_TABS.PAIEMENT,
  SHEET_TABS.DEPENSE,
] as const;

export function parseSnapshotValues(
  valuesByTab: Partial<Record<DataSheetTab, unknown[][]>>,
  options: {
    cacheColumnMaps?: boolean;
    allowMissingSheets?: boolean;
    allowMissingColumns?: boolean;
  } = {}
): DataSnapshot {
  const sheets = {} as Record<DataSheetTab, SnapshotSheet>;
  for (const tab of DATA_SHEETS) {
    const allRows = valuesByTab[tab] || [];
    const headers: string[] = allRows.length
      ? allRows[0].map((header) => String(header ?? ''))
      : options.allowMissingSheets
        ? [...REQUIRED_COLUMNS[tab]]
        : [];
    const columns: ColumnMap = {};
    headers.forEach((header, columnIndex) => {
      const normalized = header.trim().toLowerCase();
      if (normalized) columns[normalized] = columnIndex;
    });
    for (const requiredColumn of REQUIRED_COLUMNS[tab]) {
      if (!options.allowMissingColumns && columns[requiredColumn] === undefined) {
        throw new Error(`Colonne "${requiredColumn}" manquante dans la feuille "${tab}"`);
      }
    }
    if (options.cacheColumnMaps !== false) columnMapCache[tab] = columns;
    sheets[tab] = { columns, rows: allRows.slice(1), headers };
  }

  return {
    clients: parseClients(sheets[SHEET_TABS.CLIENTS].columns, sheets[SHEET_TABS.CLIENTS].rows),
    typesPrestations: parseTypesPrestations(
      sheets[SHEET_TABS.TYPE_PRESTATION].columns,
      sheets[SHEET_TABS.TYPE_PRESTATION].rows
    ),
    prestations: parsePrestations(
      sheets[SHEET_TABS.PRESTATION].columns,
      sheets[SHEET_TABS.PRESTATION].rows
    ),
    paiements: parsePaiements(sheets[SHEET_TABS.PAIEMENT].columns, sheets[SHEET_TABS.PAIEMENT].rows),
    depenses: parseDepenses(sheets[SHEET_TABS.DEPENSE].columns, sheets[SHEET_TABS.DEPENSE].rows),
    sheets,
  };
}

/**
 * Read values from a range
 */
async function readRange(range: string): Promise<unknown[][]> {
  try {
    const response = await sheetsRequest<{ values?: unknown[][] }>(
      `/values/${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
    );
    return response.values || [];
  } catch (error) {
    console.error('Error reading range:', error);
    throw error;
  }
}

/**
 * Load and parse all business sheets from one consistent batch read.
 */
export async function loadSnapshot(
  options: { forWrite: true; allowMissingColumns?: boolean }
): Promise<WriteSnapshot>;
export async function loadSnapshot(
  options?: { forWrite?: false; allowMissingColumns?: boolean }
): Promise<DataSnapshot>;
export async function loadSnapshot(
  options: { forWrite?: boolean; allowMissingColumns?: boolean } = {}
): Promise<DataSnapshot | WriteSnapshot> {
  const tabs = DATA_SHEETS;
  const metaRowsBeforeData = options.forWrite
    ? await readRange('_Meta!A1:B')
    : undefined;
  const ranges = tabs.map((tab) => `ranges=${encodeURIComponent(tab)}`).join('&');
  const response = await sheetsRequest<{
    valueRanges?: { values?: unknown[][] }[];
  }>(
    `/values:batchGet?${ranges}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`
  );

  const valuesByTab = Object.fromEntries(
    tabs.map((tab, index) => [tab, response.valueRanges?.[index]?.values || []])
  ) as Partial<Record<DataSheetTab, unknown[][]>>;
  const snapshot = parseSnapshotValues(valuesByTab, {
    cacheColumnMaps: !options.allowMissingColumns,
    allowMissingColumns: options.allowMissingColumns,
  });

  if (!options.forWrite) return snapshot;
  const metaRows = metaRowsBeforeData || [];

  const [spreadsheet, journalRows] = await Promise.all([
    sheetsRequest<{
      sheets?: {
        properties?: {
          sheetId?: number;
          title?: string;
          gridProperties?: { rowCount?: number; columnCount?: number };
        };
      }[];
    }>('?fields=sheets.properties(sheetId,title,gridProperties)'),
    readRange(SHEET_TABS.JOURNAL),
  ]);
  const sheetIds: Record<string, number> = {};
  const dimensions: Record<string, { rowCount: number; columnCount: number }> = {};
  const writeTabs = [...tabs, SHEET_TABS.JOURNAL, '_Meta'];
  for (const title of writeTabs) {
    const properties = spreadsheet.sheets?.find((sheet) => sheet.properties?.title === title)?.properties;
    if (!properties || properties.sheetId === undefined) {
      throw new Error(`Feuille "${title}" introuvable`);
    }
    sheetIds[title] = properties.sheetId;
    dimensions[title] = {
      rowCount: properties.gridProperties?.rowCount ?? 0,
      columnCount: properties.gridProperties?.columnCount ?? 0,
    };
  }

  const metaValues: Record<string, string> = {};
  const rowIndexByKey: Record<string, number> = {};
  (metaRowsBeforeData || []).forEach((row, rowIndex) => {
    const key = String(row[0] ?? '').trim().toLowerCase();
    if (!key) return;
    metaValues[key] = String(row[1] ?? '');
    rowIndexByKey[key] = rowIndex;
  });
  const parseInteger = (value: string | undefined) => {
    const parsed = Number.parseInt(value || '0', 10);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const journalHeaders = (journalRows[0] || []).map((header) =>
    String(header ?? '')
  );
  const journalColumns: ColumnMap = {};
  journalHeaders.forEach((header, index) => {
    const normalized = header.trim().toLowerCase();
    if (normalized) journalColumns[normalized] = index;
  });
  const metaHeaders = (metaRows[0] || []).map((header) => String(header ?? ''));
  const metaColumns: ColumnMap = {};
  metaHeaders.forEach((header, index) => {
    const normalized = header.trim().toLowerCase();
    if (normalized) metaColumns[normalized] = index;
  });

  return {
    ...snapshot,
    sheetIds,
    dimensions,
    meta: {
      schemaVersion: parseInteger(metaValues.schema_version),
      revision: parseInteger(metaValues.revision),
      lastPaiementReference: metaValues.last_paiement_reference || '',
      rowIndexByKey,
    },
    metaSheet: { columns: metaColumns, headers: metaHeaders, rows: metaRows.slice(1) },
    journal: { columns: journalColumns, headers: journalHeaders, rows: journalRows.slice(1) },
  };
}

export function toCellData(value: unknown): Record<string, unknown> {
  if (typeof value === 'number') return { userEnteredValue: { numberValue: value } };
  if (typeof value === 'boolean') return { userEnteredValue: { boolValue: value } };
  return { userEnteredValue: { stringValue: String(value ?? '') } };
}

// ==================== JOURNAL ====================

type JournalAction = 'AJOUT' | 'MODIFICATION' | 'SUPPRESSION' | 'AUDIT' | 'ERREUR';

interface JournalEntry {
  action: JournalAction;
  entite: string;
  identifiant: string;
  description: string;
  avant: Record<string, unknown> | null;
  apres: Record<string, unknown> | null;
}

/**
 * Append an entry to the Journal sheet.
 * Failures are silently swallowed so a logging error never blocks a real operation.
 */
export async function appendJournalEntry(
  entry: JournalEntry,
  context: JournalActionContext,
  statut: 'OK' | 'ÉCHEC' = 'OK',
  spreadsheetId = loadConfig()?.spreadsheetId,
): Promise<void> {
  try {
    const token = getAccessToken();
    if (!token || !spreadsheetId) return;

    const [spreadsheet, header] = await Promise.all([
      sheetsRequest<{ sheets?: { properties: { sheetId: number; title: string } }[] }>(
        '?fields=sheets.properties(sheetId,title)', 'GET', undefined, spreadsheetId
      ),
      sheetsRequest<{ values?: unknown[][] }>('/values/Journal!1:1', 'GET', undefined, spreadsheetId),
    ]);
    const sheetId = spreadsheet.sheets?.find(({ properties }) => properties.title === SHEET_TABS.JOURNAL)?.properties.sheetId;
    if (sheetId === undefined) return;
    const columns = Object.fromEntries((header.values?.[0] || []).map((name, index) => [String(name).trim().toLowerCase(), index]));
    const row = journalValues({
      ...entry, ...context, niveau: 'ACTION', statut,
      avant: entry.avant ? JSON.stringify(entry.avant) : '',
      apres: entry.apres ? JSON.stringify(entry.apres) : '',
    }, columns);
    if (!row.length) return;
    await sheetsRequest(':batchUpdate', 'POST', {
      requests: [{
        appendCells: {
          sheetId,
          rows: [{ values: row.map(toCellData) }],
          fields: 'userEnteredValue',
        },
      }],
    }, spreadsheetId);
  } catch {
    // Journal writes must never break normal operations
  }
}

/**
 * Record an error event in the journal.
 */
export async function logErrorEntry(
  entite: string,
  identifiant: string,
  description: string,
  details?: unknown,
  context = createJournalAction('Erreur', 'Application'),
  spreadsheetId?: string,
): Promise<void> {
  const apresObj: Record<string, unknown> = {};
  if (details instanceof Error) {
    apresObj.message = details.message;
  } else if (details && typeof details === 'object') {
    Object.assign(apresObj, details);
  } else if (details !== undefined) {
    apresObj.details = String(details);
  }

  await appendJournalEntry({
    action: 'ERREUR',
    entite,
    identifiant,
    description,
    avant: null,
    apres: Object.keys(apresObj).length > 0 ? apresObj : null,
  }, context, 'ÉCHEC', spreadsheetId);
}

/** Parse a JSON snapshot cell into an object, tolerating empty/invalid values */
function parseSnapshot(value: string): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Read all journal entries, most recent first.
 */
export async function getJournal(): Promise<GoogleSheetsResponse<JournalLogEntry>> {
  try {
    const { columns, rows } = await readSheetWithHeaders(SHEET_TABS.JOURNAL);

    const entries: JournalLogEntry[] = [];

    rows.forEach((row) => {
      const timestamp = getCellString(row, columns, 'timestamp');
      const action = getCellString(row, columns, 'action');
      if (!timestamp && !action) return;

      const niveau = getCellString(row, columns, 'niveau');
      const statut = getCellString(row, columns, 'statut');
      const revision = getCellString(row, columns, 'revision');
      entries.push({
        timestamp,
        action: (action || 'MODIFICATION') as JournalLogEntry['action'],
        entite: getCellString(row, columns, 'entite'),
        identifiant: getCellString(row, columns, 'identifiant'),
        description: getCellString(row, columns, 'description'),
        avant: parseSnapshot(getCellString(row, columns, 'avant')),
        apres: parseSnapshot(getCellString(row, columns, 'apres')),
        action_id: getCellString(row, columns, 'action_id') || undefined,
        niveau: niveau === 'ACTION' || niveau === 'DETAIL' ? niveau : undefined,
        operation: getCellString(row, columns, 'operation') || undefined,
        origine: getCellString(row, columns, 'origine') || undefined,
        statut: statut === 'OK' || statut === 'ÉCHEC' ? statut : undefined,
        revision: revision ? Number(revision) : undefined,
        utilisateur: getCellString(row, columns, 'utilisateur') || undefined,
        appareil: getCellString(row, columns, 'appareil') || undefined,
      });
    });

    // Sheet stores entries chronologically (appended); show newest first
    return { data: entries.reverse() };
  } catch (error) {
    return { data: [], error: String(error) };
  }
}

/**
 * Record a database audit in the journal.
 * Accepts either:
 * - AuditIssue[] or AuditReport (containing detailed error and warning messages)
 * - nbErreurs, nbAvertissements numbers (for backward compatibility)
 */
export async function logAudit(
  input: AuditIssue[] | AuditReport | number,
  nbAvertissementsParam?: number,
  options?: { automatique?: boolean; context?: JournalActionContext; spreadsheetId?: string }
): Promise<void> {
  let nbErreurs = 0;
  let nbAvertissements = 0;
  let erreursList: string[] = [];
  let avertissementsList: string[] = [];

  if (typeof input === 'number') {
    nbErreurs = input;
    nbAvertissements = nbAvertissementsParam ?? 0;
  } else {
    const issues: AuditIssue[] = Array.isArray(input) ? input : input.issues;
    const erreurs = issues.filter((i) => i.severity === 'erreur');
    const avertissements = issues.filter((i) => i.severity === 'avertissement');

    nbErreurs = erreurs.length;
    nbAvertissements = avertissements.length;
    erreursList = erreurs.map((i) => i.message);
    avertissementsList = avertissements.map((i) => i.message);
  }

  if (options?.automatique && nbErreurs === 0) return;
  const auditLabel = options?.automatique
    ? 'Audit automatique (mode sécurisé)'
    : 'Audit de la base de données';
  const description = nbErreurs === 0 && nbAvertissements === 0
    ? `${auditLabel} : aucune incohérence détectée`
    : `${auditLabel} : ${nbErreurs} erreur(s) et ${nbAvertissements} avertissement(s) détecté(s)`;

  const apresData: Record<string, unknown> = {};

  if (typeof input === 'number') {
    apresData.erreurs = nbErreurs;
    apresData.avertissements = nbAvertissements;
  } else if (nbErreurs === 0 && nbAvertissements === 0) {
    apresData.statut = "Aucune incohérence détectée (base 100% conforme)";
  } else {
    if (nbErreurs > 0) {
      apresData.erreurs = erreursList;
    }
    if (nbAvertissements > 0) {
      apresData.avertissements = avertissementsList;
    }
  }

  await appendJournalEntry({
    action: 'AUDIT',
    entite: 'Audit',
    identifiant: 'Base de données',
    description,
    avant: null,
    apres: apresData,
  }, options?.context ?? createJournalAction('Audit', options?.automatique ? 'Automatique' : 'Paramètres'), 'OK', options?.spreadsheetId);
}

/**
 * Read all sheets and run the database audit on the fresh data.
 * Throws if any sheet cannot be read (auditing partial data would be wrong).
 */
export async function runDatabaseAudit(options?: {
  verifierFichiers?: boolean;
  onProgress?: (done: number, total: number) => void;
}): Promise<AuditReport> {
  let snapshot: WriteSnapshot;
  try {
    snapshot = await loadSnapshot({ forWrite: true });
  } catch (error) {
    throw new Error(`Lecture des données impossible : ${String(error)}`);
  }

  let fichiers;
  let inventaire;
  if (options?.verifierFichiers) {
    const inventory = await listRepositoryFiles();
    inventaire = { files: inventory.files, missingFolders: inventory.missingFolders, folders: inventory.folders };
    const links: FileLinkToCheck[] = [];
    for (const p of snapshot.paiements) {
      if (p.facture?.trim()) {
        links.push({ reference: p.reference, client: p.client, kind: 'facture', url: p.facture });
      }
      if (p.recu?.trim()) {
        links.push({ reference: p.reference, client: p.client, kind: 'recu', url: p.recu });
      }
    }
    fichiers = await checkFileLinks(links, options.onProgress);
  }

  return auditDatabaseReport(
    {
      clients: snapshot.clients,
      typesPrestations: snapshot.typesPrestations,
      prestations: snapshot.prestations,
      paiements: snapshot.paiements,
      depenses: snapshot.depenses,
    },
    {
      ...(fichiers || inventaire ? { fichiers, inventaire } : {}),
      raw: {
        sheets: snapshot.sheets,
        meta: snapshot.meta,
        metaSheet: snapshot.metaSheet,
        journal: snapshot.journal,
        latestSchemaVersion: LATEST_SCHEMA_VERSION,
      },
    }
  );
}

// ==================== BUSINESS SHEET READS ====================

export async function getClients(): Promise<GoogleSheetsResponse<Client>> {
  try {
    const { columns, rows } = await readSheetWithHeaders(SHEET_TABS.CLIENTS);
    return { data: parseClients(columns, rows) };
  } catch (error) {
    return { data: [], error: String(error) };
  }
}

export async function getTypesPrestations(): Promise<GoogleSheetsResponse<TypePrestation>> {
  try {
    const { columns, rows } = await readSheetWithHeaders(SHEET_TABS.TYPE_PRESTATION);
    return { data: parseTypesPrestations(columns, rows) };
  } catch (error) {
    return { data: [], error: String(error) };
  }
}

export async function getPrestations(): Promise<GoogleSheetsResponse<Prestation>> {
  try {
    const { columns, rows } = await readSheetWithHeaders(SHEET_TABS.PRESTATION);
    return { data: parsePrestations(columns, rows) };
  } catch (error) {
    return { data: [], error: String(error) };
  }
}

export async function getPaiements(): Promise<GoogleSheetsResponse<Paiement>> {
  try {
    const { columns, rows } = await readSheetWithHeaders(SHEET_TABS.PAIEMENT);
    return { data: parsePaiements(columns, rows) };
  } catch (error) {
    return { data: [], error: String(error) };
  }
}

export async function getDepenses(): Promise<GoogleSheetsResponse<Depense>> {
  try {
    const { columns, rows } = await readSheetWithHeaders(SHEET_TABS.DEPENSE);
    return { data: parseDepenses(columns, rows) };
  } catch (error) {
    return { data: [], error: String(error) };
  }
}
