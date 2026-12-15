import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { getJournal, runDatabaseAudit } from '@/services/googleSheets';
import { jsonResult } from './tool-result';

const filter = z.strictObject({
  action: z.enum(['AJOUT', 'MODIFICATION', 'SUPPRESSION', 'AUDIT', 'ERREUR']).optional(),
  entite: z.string().optional(),
  identifiant: z.string().optional(),
  action_id: z.string().optional(),
  niveau: z.enum(['ACTION', 'DETAIL']).optional(),
  statut: z.enum(['OK', 'ÉCHEC']).optional(),
});

export function registerAuditTools(server: McpServer) {
  server.registerTool('run_audit', {
    description: 'Read fresh JiCompta data and run a database audit, optionally checking PDF links and inventory.',
    inputSchema: { check_pdfs: z.boolean().default(false) },
    annotations: { readOnlyHint: true },
  }, async ({ check_pdfs }) => jsonResult({ report: await runDatabaseAudit({ verifierFichiers: check_pdfs }) }));

  server.registerTool('read_journal', {
    description: 'Read the JiCompta journal newest first, with optional exact-match filters.',
    inputSchema: {
      filter: filter.optional(),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).default(0),
    },
    annotations: { readOnlyHint: true },
  }, async ({ filter, limit, offset }) => {
    const { data, error } = await getJournal();
    if (error) throw new Error(error);
    const filters = Object.entries(filter ?? {});
    const matched = data.filter((entry) => filters.every(([key, value]) => Reflect.get(entry, key) === value));
    const end = offset + limit;
    return jsonResult({
      entries: matched.slice(offset, end),
      total: matched.length,
      nextOffset: end < matched.length ? end : null,
    });
  });
}
