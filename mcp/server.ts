import { Console } from 'node:console';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  getClients, getDepenses, getPaiements, getPrestations, getTypesPrestations, sheetsRequest,
} from '@/services/googleSheets';
import type { SetupConfig } from '@/services/googleSetup';
import type { GoogleSheetsResponse } from '@/types';
import { registerAuditTools } from './audit-tools';
import { registerBackupTools } from './backup-tools';
import { registerDocumentTools } from './document-tools';
import { registerDriveTools } from './drive-tools';
import { registerRawSheetTools } from './raw-sheet-tools';
import { registerRecordWrites } from './record-writes';
import { createSignIn } from './sign-in';
import { jsonResult } from './tool-result';

type RecordIdentity = { id?: string; _rowNumber?: number };

function publicRecord<T extends RecordIdentity>(record: T) {
  const copy = { ...record };
  delete copy._rowNumber;
  return copy;
}

function registerRecords<T extends RecordIdentity>(
  server: McpServer, kind: string, collection: string, read: () => Promise<GoogleSheetsResponse<T>>,
  filters: Record<string, (record: T, value: string) => boolean>,
) {
  const { keys, shape } = Object.keys(filters).reduce(
    (result, key) => {
      result.keys.push(key);
      result.shape[key] = z.string().trim().min(1).optional();
      return result;
    }, { keys: [] as string[], shape: {} as Record<string, z.ZodOptional<z.ZodString>> },
  );
  async function records() {
    const { data, error } = await read();
    if (error) throw new Error(error);
    return data;
  }
  server.registerTool(`list_${collection}`, {
    description: `List JiCompta records from ${collection}.`,
    inputSchema: {
      ...shape,
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).default(50),
    },
    annotations: { readOnlyHint: true },
  }, async (input) => {
    const rows = (await records()).filter((record) => keys.every((key) => {
      const value = (input as Record<string, unknown>)[key];
      return typeof value !== 'string' || filters[key](record, value);
    }));
    const end = input.offset + input.limit;
    return jsonResult({
      records: rows.slice(input.offset, end).map(publicRecord),
      total: rows.length,
      nextOffset: end < rows.length ? end : null,
    });
  });
  server.registerTool(`get_${kind}`, {
    description: `Get a JiCompta ${kind} by stable record ID.`,
    inputSchema: { id: z.string().trim().min(1) },
    annotations: { readOnlyHint: true },
  }, async ({ id }) => {
    const matched = (await records()).filter((record) => record.id === id);
    if (matched.length > 1) throw new Error(`Duplicate ${kind} ID in repository.`);
    if (!matched.length) throw new Error(`No ${kind} with that ID.`);
    return jsonResult({ record: publicRecord(matched[0]) });
  });
}

class JiComptaServer extends McpServer {
  constructor(private readonly signIn?: ReturnType<typeof createSignIn>) {
    super({ name: 'jicompta', version: '0.1.0' });
    if (signIn) {
      this.server.onclose = signIn.close;
      super.registerTool('login', {
        description: 'Start Google sign-in again or switch Google accounts.',
        inputSchema: {},
      }, (_input, { signal }) => signIn.login(signal));
    }
  }

  override registerTool: McpServer['registerTool'] = (name, options, callback) => {
    const tool = super.registerTool(name, options, callback);
    const runTool = this.signIn?.runTool;
    if (runTool) {
      const handler = callback;
      tool.handler = (...args: unknown[]) => {
        const { signal } = args.at(-1) as { signal: AbortSignal };
        return runTool(async () => Reflect.apply(handler, undefined, args) as CallToolResult, signal);
      };
    }
    return tool;
  };
}

export function createMcpServer(config: SetupConfig, signIn?: ReturnType<typeof createSignIn>): McpServer {
  const server = new JiComptaServer(signIn);
  server.registerTool('get_repository', {
    description: 'Get the configured Drive repository, schema version, revision and environment.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const { values = [] } = await sheetsRequest<{ values?: unknown[][] }>(
      `/values/${encodeURIComponent('_Meta!A1:B')}?valueRenderOption=UNFORMATTED_VALUE`,
    );
    const metadata = new Map(values.map(([key, value]) => [String(key ?? '').trim().toLowerCase(), String(value ?? '').trim()]));
    return jsonResult({
      config,
      schemaVersion: Number.parseInt(metadata.get('schema_version') ?? '', 10) || 0,
      revision: Number.parseInt(metadata.get('revision') ?? '', 10) || 0,
      environment: metadata.get('environment') || 'production',
    });
  });
  registerRecords(server, 'client', 'clients', getClients, { nom: (record, value) => record.nom === value });
  registerRecords(server, 'type_prestation', 'types_prestation', getTypesPrestations, {
    nom: (record, value) => record.nom === value,
  });
  registerRecords(server, 'prestation', 'prestations', getPrestations, {
    nom_client: (record, value) => record.nom_client === value,
    type_prestation: (record, value) => record.type_prestation === value,
    paiement_id: (record, value) => record.paiement_id === value,
  });
  registerRecords(server, 'paiement', 'paiements', getPaiements, {
    client: (record, value) => record.client === value,
    reference: (record, value) => record.reference === value,
  });
  registerRecords(server, 'depense', 'depenses', getDepenses, { compte: (record, value) => record.compte === value });
  registerRecordWrites(server, config);
  registerAuditTools(server);
  registerBackupTools(server, config);
  registerDocumentTools(server, config);
  registerDriveTools(server, config);
  registerRawSheetTools(server, config);
  return server;
}

export function routeDiagnosticsToStderr(): void {
  globalThis.console = new Console(process.stderr);
}

export function createSignInMcpServer(repository: string): McpServer {
  const config = {} as SetupConfig;
  return createMcpServer(config, createSignIn(repository, config));
}

export async function serve(repository: string): Promise<void> {
  const server = createSignInMcpServer(repository);
  await server.connect(new StdioServerTransport());
  process.stdin.once('end', () => { void server.close(); });
}
