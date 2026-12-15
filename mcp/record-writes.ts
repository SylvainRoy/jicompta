import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MODES_ENCAISSEMENT } from '@/constants';
import { getSafeMode } from '@/services/googleSetup';
import { loadSnapshot, logAudit, runDatabaseAudit, type DataSnapshot } from '@/services/googleSheets';
import * as mutations from '@/services/mutations';
import { CommittedRefreshError, StaleDataError, TransactionRejectedError } from '@/services/transaction';
import { jsonResult } from './tool-result';

const idSchema = z.string().trim().min(1);
const text = z.string();
const optionalText = text.optional();
const expectedSchema = z.record(z.string(), z.union([text, z.number(), z.boolean(), z.null()])).optional()
  .describe('Optional exact comparison against persisted fields; null matches an absent optional field.');

const client = z.strictObject({
  nom: text, email: optionalText, telephone: optionalText, adresse: optionalText, numero_siret: optionalText,
});
const typePrestation = z.strictObject({ nom: text, montant_suggere: z.number() });
const prestation = z.strictObject({
  date: text, nom_client: text, type_prestation: text, montant: z.number(), associatif: z.boolean().optional(), notes: optionalText,
});
const depense = z.strictObject({ date: text, compte: text, montant: z.number(), description: text });
const paiement = z.strictObject({
  date_encaissement: optionalText,
  mode_encaissement: z.union([
    z.enum(MODES_ENCAISSEMENT.map(({ value }) => value)),
    z.literal('').transform(() => undefined),
  ]).optional(),
  notes: optionalText,
});

type Expected = z.output<typeof expectedSchema>;
type Entity = { id?: string; _rowNumber?: number };
type RunMutation = (safeMode: boolean) => Promise<mutations.MutationOutcome<unknown>>;

function findRecord<T extends Entity>(rows: T[], kind: string, id: string, expected?: Expected): T {
  const matches = rows.filter((record) => record.id === id);
  if (matches.length > 1) throw new TransactionRejectedError(`Duplicate ${kind} ID in repository.`);
  if (!matches.length) throw new TransactionRejectedError(`No ${kind} with that ID.`);
  const [original] = matches;
  for (const [key, value] of Object.entries(expected ?? {})) {
    if (key === '_rowNumber' || !Object.hasOwn(original, key)) {
      throw new TransactionRejectedError(`Unknown expected field: ${key}.`);
    }
    if ((Reflect.get(original, key) ?? null) !== value) {
      throw new TransactionRejectedError(`Stale ${kind}: expected field "${key}" no longer matches.`);
    }
  }
  return original;
}

async function mutationResult(spreadsheetId: string, run: RunMutation, id?: string) {
  const safeMode = await getSafeMode(spreadsheetId);
  let response: Record<string, unknown>;
  let failed = false;
  try {
    const { result, snapshot, insertedIds } = await run(safeMode);
    response = { committed: true, id: id ?? insertedIds?.[0], result: result ?? null, revision: snapshot.meta.revision };
  } catch (error) {
    if (error instanceof CommittedRefreshError) {
      response = { committed: true, id: id ?? error.insertedIds[0], result: error.result ?? null, warning: error.message };
    } else {
      failed = true;
      const rejected = error instanceof TransactionRejectedError || error instanceof StaleDataError;
      response = { committed: rejected ? false : null, error: error instanceof Error ? error.message : 'JiCompta could not confirm the mutation.' };
    }
  }
  if (safeMode) {
    try {
      const report = await runDatabaseAudit();
      if (report.errorCount > 0) await logAudit(report, undefined, { automatique: true, spreadsheetId });
      response.audit = { errorCount: report.errorCount, warningCount: report.warningCount, issues: report.issues };
    } catch (error) {
      response.audit = { error: error instanceof Error ? error.message : 'JiCompta could not complete the audit.' };
    }
  }
  return jsonResult({ ...response, safeMode, audit: response.audit ?? null }, failed);
}

interface Target<T extends Entity> {
  kind: string;
  rows: (snapshot: DataSnapshot) => T[];
  changes: z.ZodType<Partial<T>>;
  update: (original: T, updated: T, safeMode: boolean) => ReturnType<RunMutation>;
  remove: (original: T, safeMode: boolean) => ReturnType<RunMutation>;
}

function registerTarget<T extends Entity>(server: McpServer, spreadsheetId: string, target: Target<T>) {
  const { kind, rows, changes, update, remove } = target;
  server.registerTool(`update_${kind}`, {
    description: `Update only the supplied fields of a JiCompta ${kind} by stable ID.`,
    inputSchema: { id: idSchema, changes: changes.refine((value) => Object.keys(value).length > 0, 'Provide at least one changed field.'), expected: expectedSchema },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, ({ id, changes, expected }) => mutationResult(spreadsheetId, async (safeMode) => {
    const original = findRecord(rows(await loadSnapshot()), kind, id, expected);
    return update(original, { ...original, ...changes }, safeMode);
  }, id));
  server.registerTool(`delete_${kind}`, {
    description: `Delete a JiCompta ${kind} by stable ID, subject to existing business rules.`,
    inputSchema: { id: idSchema, expected: expectedSchema },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, ({ id, expected }) => mutationResult(spreadsheetId, async (safeMode) => {
    const original = findRecord(rows(await loadSnapshot()), kind, id, expected);
    return remove(original, safeMode);
  }, id));
}

function registerCreate<T>(
  server: McpServer, spreadsheetId: string, kind: string, schema: z.ZodType<T>,
  add: (value: T, safeMode: boolean) => ReturnType<RunMutation>,
) {
  server.registerTool(`create_${kind}`, {
    description: `Create a JiCompta ${kind}.`,
    inputSchema: { record: schema },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }, ({ record }) => mutationResult(spreadsheetId, (safeMode) => add(record, safeMode)));
}

export function registerRecordWrites(server: McpServer, spreadsheetId: string) {
  registerCreate(server, spreadsheetId, 'client', client.extend({ email: text.default('') }), mutations.addClient);
  registerCreate(server, spreadsheetId, 'type_prestation', typePrestation, mutations.addTypePrestation);
  registerCreate(server, spreadsheetId, 'prestation', prestation, mutations.addPrestation);
  registerCreate(server, spreadsheetId, 'depense', depense, mutations.addDepense);
  registerCreate(server, spreadsheetId, 'paiement', paiement.extend({
    client: text, prestation_ids: z.array(idSchema).min(1),
  }), async ({ prestation_ids, ...fields }, safeMode) => {
    const { prestations } = await loadSnapshot();
    const selected = prestation_ids.map((id) => findRecord(prestations, 'prestation', id));
    return mutations.addPaiement(fields, selected, safeMode);
  });
  registerTarget(server, spreadsheetId, {
    kind: 'client', rows: (snapshot) => snapshot.clients, changes: client.partial(),
    update: mutations.updateClient, remove: mutations.deleteClient,
  });
  registerTarget(server, spreadsheetId, {
    kind: 'type_prestation', rows: (snapshot) => snapshot.typesPrestations, changes: typePrestation.partial(),
    update: mutations.updateTypePrestation, remove: mutations.deleteTypePrestation,
  });
  registerTarget(server, spreadsheetId, {
    kind: 'prestation', rows: (snapshot) => snapshot.prestations, changes: prestation.partial(),
    update: mutations.updatePrestation, remove: mutations.deletePrestation,
  });
  registerTarget(server, spreadsheetId, {
    kind: 'depense', rows: (snapshot) => snapshot.depenses, changes: depense.partial(),
    update: mutations.updateDepense, remove: mutations.deleteDepense,
  });
  registerTarget(server, spreadsheetId, {
    kind: 'paiement', rows: (snapshot) => snapshot.paiements, changes: paiement,
    update: mutations.updatePaiement, remove: mutations.deletePaiement,
  });
}
