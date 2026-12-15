import type { Client, Depense, Paiement, Prestation, TypePrestation } from '@/types';
import { toCents } from '@/utils/money';
import { auditDatabaseReport } from '@/utils/auditDatabase';
import { getConfigValue, LATEST_SCHEMA_VERSION } from './googleSetup';
import {
  loadSnapshot,
  logErrorEntry,
  parseSheetNumber,
  sheetsRequest,
  toCellData,
  type ColumnMap,
  type WriteSnapshot,
} from './googleSheets';
import { withWriteLock } from './writeLock';
import { createJournalAction, journalValues, type JournalActionContext } from './journal';
import { formatCurrency } from '@/utils/currencyFormatter';
import { formatDateForDisplay } from '@/utils/dateFormatter';
export { withWriteLock } from './writeLock';

export type DataSheet =
  | 'Clients'
  | 'TypeDePrestation'
  | 'Prestation'
  | 'Paiement'
  | 'Depense';

export interface JournalMeta {
  action: 'AJOUT' | 'MODIFICATION' | 'SUPPRESSION';
  entite: string;
  identifiant: string;
  description: string;
}

export type Op =
  | { kind: 'insert'; sheet: DataSheet; values: Record<string, unknown>; journal?: JournalMeta }
  | {
      kind: 'update';
      sheet: DataSheet;
      rowIndex: number;
      values: Record<string, unknown>;
      journal?: JournalMeta;
    }
  | { kind: 'clear'; sheet: DataSheet; rowIndex: number; journal?: JournalMeta };

export interface TxPlan<T> {
  ops: Op[];
  meta?: Record<string, string>;
  result: T;
}

export class StaleDataError extends Error {
  constructor() {
    super('Cet élément a été modifié ou supprimé entre-temps. Les données ont été rafraîchies, veuillez recommencer.');
    this.name = 'StaleDataError';
  }
}

export class TransactionRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransactionRejectedError';
  }
}

export class CommittedRefreshError<T = unknown> extends Error {
  constructor(readonly result: T, readonly insertedIds: string[] = []) {
    super('La modification a été enregistrée, mais les données n’ont pas pu être actualisées.');
    this.name = 'CommittedRefreshError';
  }
}

export class UnconfirmedWriteError extends Error {
  constructor(readonly cause: unknown, message = 'Écriture non confirmée. Vérifiez les données et le journal avant de réessayer.') {
    super(message);
    this.name = 'UnconfirmedWriteError';
  }
}
const ENTITY_FIELDS: Record<DataSheet, string[]> = {
  Clients: ['nom', 'email', 'telephone', 'adresse', 'numero_siret', 'id'],
  TypeDePrestation: ['nom', 'montant_suggere', 'id'],
  Prestation: [
    'date',
    'nom_client',
    'type_prestation',
    'montant',
    'paiement_id',
    'associatif',
    'notes',
    'id',
  ],
  Paiement: [
    'reference',
    'client',
    'total',
    'date_encaissement',
    'mode_encaissement',
    'facture',
    'recu',
    'notes',
    'id',
  ],
  Depense: ['date', 'compte', 'montant', 'description', 'id'],
};

const ENTITY_KEYS: Record<DataSheet, keyof WriteSnapshot> = {
  Clients: 'clients',
  TypeDePrestation: 'typesPrestations',
  Prestation: 'prestations',
  Paiement: 'paiements',
  Depense: 'depenses',
};

const AMOUNT_FIELDS = new Set(['montant', 'montant_suggere', 'total']);
const BOOLEAN_FIELDS = new Set(['associatif']);
const DATA_SHEETS: DataSheet[] = [
  'Clients',
  'TypeDePrestation',
  'Prestation',
  'Paiement',
  'Depense',
];

type Entity = Client | TypePrestation | Prestation | Paiement | Depense;

function entitiesFor(snapshot: WriteSnapshot, sheet: DataSheet): Entity[] {
  return snapshot[ENTITY_KEYS[sheet]] as Entity[];
}

function samePersistedValue(field: string, left: unknown, right: unknown): boolean {
  if (AMOUNT_FIELDS.has(field)) {
    const toAmountCents = (value: unknown) => {
      if (value === '' || value === null || value === undefined) return 0;
      const amount = typeof value === 'number' ? value : Number(value);
      return Number.isFinite(amount) ? toCents(amount) : Number.NaN;
    };
    const leftCents = toAmountCents(left);
    const rightCents = toAmountCents(right);
    if (!Number.isFinite(leftCents) && !Number.isFinite(rightCents)) {
      return String(left ?? '').trim() === String(right ?? '').trim();
    }
    return Number.isFinite(leftCents) && leftCents === rightCents;
  }
  if (BOOLEAN_FIELDS.has(field)) {
    const asBoolean = (value: unknown) =>
      value === true || String(value ?? '').trim().toUpperCase() === 'TRUE' || String(value) === '1';
    return asBoolean(left) === asBoolean(right);
  }
  return String(left ?? '').trim() === String(right ?? '').trim();
}

export function locateRowIndex(
  snapshot: WriteSnapshot,
  sheet: DataSheet,
  original: Entity
): number {
  const entities = entitiesFor(snapshot, sheet);
  let current: Entity | undefined;

  if (original.id) {
    const matches = entities.filter((entity) => entity.id === original.id);
    if (matches.length !== 1) throw new StaleDataError();
    current = matches[0];
  } else {
    if (original._rowNumber === undefined) throw new StaleDataError();
    current = entities.find((entity) => entity._rowNumber === original._rowNumber);
  }

  if (!current) throw new StaleDataError();
  for (const field of ENTITY_FIELDS[sheet]) {
    if (field === 'id' && !original.id) continue;
    if (!samePersistedValue(field, original[field as keyof Entity], current[field as keyof Entity])) {
      throw new StaleDataError();
    }
  }
  if (current._rowNumber === undefined) throw new StaleDataError();
  return current._rowNumber;
}

function cellValue(value: unknown): unknown {
  if (value === undefined || value === null) return '';
  return value;
}

function headerWidth(columns: ColumnMap): number {
  return Math.max(...Object.values(columns), -1) + 1;
}

function dataRowObject(row: unknown[] | undefined, columns: ColumnMap): Record<string, unknown> {
  const object: Record<string, unknown> = {};
  for (const [key, index] of Object.entries(columns)) object[key] = row?.[index] ?? '';
  return object;
}

function updateCellsRequest(
  sheetId: number,
  rowIndex: number,
  startColumnIndex: number,
  values: unknown[]
): Record<string, unknown> {
  return {
    updateCells: {
      range: {
        sheetId,
        startRowIndex: rowIndex,
        endRowIndex: rowIndex + 1,
        startColumnIndex,
        endColumnIndex: startColumnIndex + values.length,
      },
      rows: [{ values: values.map(toCellData) }],
      fields: 'userEnteredValue',
    },
  };
}

function contiguousSegments(
  values: Record<string, unknown>,
  columns: ColumnMap,
  sheet: DataSheet
): { start: number; values: unknown[] }[] {
  const sorted = Object.entries(values)
    .map(([key, value]) => {
      const column = columns[key];
      if (column === undefined) {
        throw new TransactionRejectedError(`Colonne "${key}" manquante dans la feuille "${sheet}".`);
      }
      return { column, value: cellValue(value) };
    })
    .sort((left, right) => left.column - right.column);
  const segments: { start: number; values: unknown[] }[] = [];
  for (const item of sorted) {
    const last = segments[segments.length - 1];
    if (!last || item.column !== last.start + last.values.length) {
      segments.push({ start: item.column, values: [item.value] });
    } else {
      last.values.push(item.value);
    }
  }
  return segments;
}

function nonEmptyRow(row: unknown[]): boolean {
  return row.some((value) => value !== undefined && value !== null && String(value).trim() !== '');
}

function addMissingIds(snapshot: WriteSnapshot, operations: Op[]): Op[] {
  const clears = new Set(
    operations.filter((op) => op.kind === 'clear').map((op) => `${op.sheet}:${op.rowIndex}`)
  );
  const selfHealing: Op[] = [];
  for (const sheet of DATA_SHEETS) {
    const columns = snapshot.sheets[sheet].columns;
    const idColumn = columns.id;
    if (idColumn === undefined) {
      throw new TransactionRejectedError(`Colonne "id" manquante dans la feuille "${sheet}".`);
    }
    snapshot.sheets[sheet].rows.forEach((row, rowIndex) => {
      if (!nonEmptyRow(row) || String(row[idColumn] ?? '').trim()) return;
      if (clears.has(`${sheet}:${rowIndex}`)) return;
      selfHealing.push({
        kind: 'update',
        sheet,
        rowIndex,
        values: { id: crypto.randomUUID() },
      });
    });
  }
  return [...selfHealing, ...operations];
}

function applyOperationsToAuditData(snapshot: WriteSnapshot, operations: Op[]): {
  clients: Client[];
  typesPrestations: TypePrestation[];
  prestations: Prestation[];
  paiements: Paiement[];
  depenses: Depense[];
} {
  const result = {
    clients: snapshot.clients.map((entity) => ({ ...entity })),
    typesPrestations: snapshot.typesPrestations.map((entity) => ({ ...entity })),
    prestations: snapshot.prestations.map((entity) => ({ ...entity })),
    paiements: snapshot.paiements.map((entity) => ({ ...entity })),
    depenses: snapshot.depenses.map((entity) => ({ ...entity })),
  };
  const target = (sheet: DataSheet) => result[ENTITY_KEYS[sheet] as keyof typeof result] as Entity[];

  for (const operation of operations) {
    const rows = target(operation.sheet);
    if (operation.kind === 'insert') {
      const rowNumber = snapshot.sheets[operation.sheet].rows.length;
      rows.push({ ...operation.values, _rowNumber: rowNumber } as Entity);
      continue;
    }
    const index = rows.findIndex((entity) => entity._rowNumber === operation.rowIndex);
    if (index < 0) continue;
    if (operation.kind === 'clear') rows.splice(index, 1);
    else rows[index] = { ...rows[index], ...operation.values } as Entity;
  }
  return result;
}

function auditErrors(data: ReturnType<typeof applyOperationsToAuditData>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const issue of auditDatabaseReport(data).issues) {
    if (issue.severity !== 'erreur') continue;
    const key = `${issue.categorie}\n${issue.message}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function journalRow(
  snapshot: WriteSnapshot,
  operation: Op,
  generatedId?: string
): Record<string, unknown> {
  if (!operation.journal) return {};
  const sheet = snapshot.sheets[operation.sheet];
  const before = operation.kind === 'insert'
    ? null
    : dataRowObject(sheet.rows[operation.rowIndex], sheet.columns);
  const after: Record<string, unknown> | null = operation.kind === 'clear'
    ? null
    : operation.kind === 'insert'
      ? { ...operation.values, id: generatedId }
      : { ...before, ...operation.values };
  const values = after ?? before;
  const identifiant = operation.sheet === 'Prestation' && values
    ? `${values.nom_client} · ${values.type_prestation} · ${formatDateForDisplay(String(values.date))} · ${formatCurrency(parseSheetNumber(values.montant))}`
    : operation.sheet === 'Depense' && values
      ? `${values.description} · ${values.compte} · ${formatDateForDisplay(String(values.date))} · ${formatCurrency(parseSheetNumber(values.montant))}`
    : operation.journal.identifiant;
  return {
    action: operation.journal.action,
    entite: operation.journal.entite,
    identifiant,
    description: operation.journal.description,
    avant: before ? JSON.stringify(before) : '',
    apres: after ? JSON.stringify(after) : '',
  };
}

function buildRequests(
  snapshot: WriteSnapshot,
  operations: Op[],
  meta: Record<string, string>,
  nextRevision: number,
  context: JournalActionContext
): Record<string, unknown>[] {
  const requests: Record<string, unknown>[] = [];
  const journalRows: Record<string, unknown>[] = [];
  const metadata = { ...context, statut: 'OK', revision: nextRevision };

  for (const operation of operations) {
    const columns = snapshot.sheets[operation.sheet].columns;
    const sheetId = snapshot.sheetIds[operation.sheet];
    if (operation.kind === 'insert') {
      const values = { ...operation.values, id: String(operation.values.id) };
      const row = new Array(headerWidth(columns)).fill('');
      for (const [key, value] of Object.entries(values)) {
        const column = columns[key];
        if (column === undefined) {
          throw new TransactionRejectedError(`Colonne "${key}" manquante dans la feuille "${operation.sheet}".`);
        }
        row[column] = cellValue(value);
      }
      requests.push({
        appendCells: {
          sheetId,
          rows: [{ values: row.map(toCellData) }],
          fields: 'userEnteredValue',
        },
      });
    } else if (operation.kind === 'clear') {
      const width = headerWidth(columns);
      requests.push({
        updateCells: {
          range: {
            sheetId,
            startRowIndex: operation.rowIndex + 1,
            endRowIndex: operation.rowIndex + 2,
            startColumnIndex: 0,
            endColumnIndex: width,
          },
          rows: [{ values: Array.from({ length: width }, () => ({})) }],
          fields: 'userEnteredValue',
        },
      });
    } else {
      for (const segment of contiguousSegments(operation.values, columns, operation.sheet)) {
        requests.push(
          updateCellsRequest(sheetId, operation.rowIndex + 1, segment.start, segment.values)
        );
      }
    }

    if (operation.journal) {
      const row = journalRow(
        snapshot,
        operation,
        operation.kind === 'insert' ? String(operation.values.id) : undefined
      );
      journalRows.push(row);
    }
  }

  if (journalRows.length) {
    const primary = journalRows.find((row) => row.entite === context.origine) ?? journalRows[0];
    const { action, entite, identifiant, description } = primary;
    const details = journalRows.map((row) => ({ ...metadata, ...row, niveau: 'DETAIL' }));
    const rows = snapshot.journal.columns.action_id === undefined ? details : [
      { ...metadata, niveau: 'ACTION', action, entite, identifiant, description },
      ...details,
    ];
    requests.push({
      appendCells: {
        sheetId: snapshot.sheetIds.Journal,
        rows: rows.map((row) => ({ values: journalValues(row, snapshot.journal.columns).map(toCellData) })),
        fields: 'userEnteredValue',
      },
    });
  }

  const revisionRow = snapshot.meta.rowIndexByKey.revision;
  if (revisionRow === undefined) {
    throw new TransactionRejectedError('La métadonnée "revision" est absente. Relancez les migrations.');
  }
  requests.push(updateCellsRequest(snapshot.sheetIds._Meta, revisionRow, 1, [nextRevision]));

  const missingMetaRows: unknown[][] = [];
  for (const [key, value] of Object.entries({ ...meta, last_tx_id: context.action_id })) {
    const rowIndex = snapshot.meta.rowIndexByKey[key.toLowerCase()];
    if (rowIndex === undefined) {
      missingMetaRows.push([key, value]);
    } else {
      requests.push(updateCellsRequest(snapshot.sheetIds._Meta, rowIndex, 1, [value]));
    }
  }
  if (missingMetaRows.length) {
    requests.push({
      appendCells: {
        sheetId: snapshot.sheetIds._Meta,
        rows: missingMetaRows.map((row) => ({ values: row.map(toCellData) })),
        fields: 'userEnteredValue',
      },
    });
  }

  return requests;
}

async function readCurrentMetaValue(key: string, spreadsheetId?: string): Promise<string | undefined> {
  const response = await sheetsRequest<{ values?: unknown[][] }>(
    `/values/${encodeURIComponent('_Meta!A1:B')}?valueRenderOption=UNFORMATTED_VALUE`, 'GET', undefined, spreadsheetId
  );
  let row: unknown[] | undefined;
  (response.values || []).forEach((entry) => {
    if (String(entry[0] ?? '').trim().toLowerCase() === key.toLowerCase()) {
      row = entry;
    }
  });
  return row ? String(row[1] ?? '') : undefined;
}

async function readCurrentRevision(): Promise<number> {
  const value = Number.parseInt((await readCurrentMetaValue('revision')) || '0', 10);
  return Number.isFinite(value) ? value : 0;
}

function isAmbiguousWriteFailure(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  return status === undefined || status >= 500;
}

function prepareOperations(snapshot: WriteSnapshot, operations: Op[]): Op[] {
  return addMissingIds(
    snapshot,
    operations.map((operation) =>
      operation.kind === 'insert'
        ? { ...operation, values: { ...operation.values, id: crypto.randomUUID() } }
        : operation
    )
  );
}

export async function runTransaction<T>(
  build: (snapshot: WriteSnapshot) => TxPlan<T>,
  opts: { safeMode: boolean; operation?: string; origine?: string; context?: JournalActionContext; logFailure?: boolean; reportUnconfirmedWrite?: boolean }
): Promise<{ snapshot: WriteSnapshot; result: T; insertedIds: string[] }> {
  const transactionSpreadsheetId = getConfigValue('spreadsheetId');
  const context = opts.context ?? createJournalAction(opts.operation ?? 'Modification', opts.origine ?? 'Application');
  return withWriteLock(async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (getConfigValue('spreadsheetId') !== transactionSpreadsheetId) {
        throw new TransactionRejectedError('Le dépôt a changé pendant la modification. Réessayez.');
      }
      const snapshot = await loadSnapshot({ forWrite: true });
      if (snapshot.meta.schemaVersion > LATEST_SCHEMA_VERSION) {
        throw new TransactionRejectedError(
          "Cette base utilise un schéma plus récent. Mettez l'application à jour."
        );
      }
      if (snapshot.meta.schemaVersion < LATEST_SCHEMA_VERSION) {
        throw new TransactionRejectedError(
          'Les migrations de la base ne sont pas appliquées. Actualisez les données avant de modifier.'
        );
      }

      const plan = build(snapshot);
      const operations = prepareOperations(snapshot, plan.ops);
      const insertedIds = operations.flatMap((op) => op.kind === 'insert' ? [String(op.values.id)] : []);
      if (opts.safeMode) {
        const existingErrors = auditErrors(snapshot);
        const afterErrors = auditErrors(applyOperationsToAuditData(snapshot, operations));
        const introducedErrors: string[] = [];
        for (const [issue, count] of afterErrors) {
          const addedCount = count - (existingErrors.get(issue) || 0);
          for (let index = 0; index < addedCount && introducedErrors.length < 5; index++) {
            introducedErrors.push(issue.split('\n').slice(1).join('\n'));
          }
        }
        if (introducedErrors.length) {
          throw new TransactionRejectedError(
            `Modification refusée, elle introduirait des incohérences : ${introducedErrors.join('; ')}`
          );
        }
      }

      const currentRevision = await readCurrentRevision();
      if (currentRevision !== snapshot.meta.revision) {
        if (attempt === 2) {
          throw new TransactionRejectedError("Conflit d'écriture avec un autre appareil. Réessayez.");
        }
        continue;
      }

      const nextRevision = snapshot.meta.revision + 1;
      const requests = buildRequests(snapshot, operations, plan.meta || {}, nextRevision, context);
      if (getConfigValue('spreadsheetId') !== transactionSpreadsheetId) {
        throw new TransactionRejectedError('Le dépôt a changé pendant la modification. Réessayez.');
      }
      try {
        await sheetsRequest(':batchUpdate', 'POST', { requests }, transactionSpreadsheetId);
      } catch (error) {
        if (!isAmbiguousWriteFailure(error)) throw error;
        const observedTxId = await readCurrentMetaValue('last_tx_id', transactionSpreadsheetId).catch(() => undefined);
        if (observedTxId !== context.action_id) {
          throw opts.reportUnconfirmedWrite ? new UnconfirmedWriteError(error) : error;
        }
      }

      try {
        const refreshedSnapshot = await loadSnapshot({ forWrite: true });
        return { snapshot: refreshedSnapshot, result: plan.result, insertedIds };
      } catch {
        throw new CommittedRefreshError(plan.result, insertedIds);
      }
    }

    throw new TransactionRejectedError("Conflit d'écriture avec un autre appareil. Réessayez.");
  }).catch(async (error) => {
    if (opts.logFailure !== false && !(error instanceof CommittedRefreshError)) {
      const message = error instanceof Error ? error.message : 'La modification a échoué.';
      await logErrorEntry(context.origine, '', message, undefined, context, transactionSpreadsheetId);
    }
    throw error;
  });
}
