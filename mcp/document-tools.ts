import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { listRepositoryFiles, trashDriveFile } from '@/services/googleDocs';
import { getSafeMode, type SetupConfig } from '@/services/googleSetup';
import { loadSnapshot } from '@/services/googleSheets';
import { deletePaiementDocument, generatePaiementDocument, type DocumentKind } from '@/services/paiementDocuments';
import { UnconfirmedWriteError } from '@/services/transaction';
import { extractDriveFileId } from '@/utils/drive';
import { jsonResult } from './tool-result';

const inputSchema = { id: z.string().trim().min(1), kind: z.enum(['facture', 'recu']) };

async function loadPayment(id: string) {
  const snapshot = await loadSnapshot();
  const rows = snapshot.paiements.filter((paiement) => paiement.id === id);
  if (rows.length > 1) throw new Error('Duplicate paiement ID in repository.');
  if (!rows.length) throw new Error('No paiement with that ID.');
  return { ...snapshot, paiement: rows[0] };
}

async function trashPrevious(url: string, kind: DocumentKind) {
  const link = URL.parse(url);
  const fileId = extractDriveFileId(url);
  if (!fileId || link?.protocol !== 'https:' || !['drive.google.com', 'docs.google.com'].includes(link.hostname)) {
    throw new Error('The previous link is not a recognized Google Drive URL; the file was not trashed.');
  }
  const [{ paiements }, { files }] = await Promise.all([loadSnapshot(), listRepositoryFiles()]);
  if (paiements.some(({ facture, recu }) =>
    [facture, recu].some((value) => value && extractDriveFileId(value) === fileId)
  )) {
    throw new Error('The previous PDF is still linked to a payment; the file was not trashed.');
  }
  if (!files.some((file) => file.id === fileId && file.kind === kind && file.mimeType === 'application/pdf')) {
    throw new Error('The previous PDF was not found in its repository folder; the file was not trashed.');
  }
  await trashDriveFile(fileId);
}

export function registerDocumentTools(server: McpServer, config: SetupConfig) {
  server.registerTool('document_get', {
    description: 'Get the linked facture or reçu PDF URL for a paiement by stable ID.',
    inputSchema, annotations: { readOnlyHint: true },
  }, async ({ id, kind }) => {
    const { paiement } = await loadPayment(id);
    return jsonResult({ id, kind, url: paiement[kind] ?? null });
  });

  for (const action of ['generate', 'regenerate', 'delete'] as const) {
    server.registerTool(`document_${action}`, {
      description: {
        generate: 'Generate and link a facture or reçu PDF, or return the existing link.',
        regenerate: 'Generate a new facture or reçu PDF, swap the link, and trash the previous PDF.',
        delete: 'Unlink a facture or reçu and trash its PDF.',
      }[action],
      inputSchema, annotations: { destructiveHint: action !== 'generate' },
    }, async ({ id, kind }) => {
      const { paiement, clients, prestations } = await loadPayment(id);
      const { spreadsheetId } = config;
      const safeMode = await getSafeMode(spreadsheetId);
      const options = { paiement, kind, spreadsheetId, getSafeMode: () => safeMode, trashPrevious, waitForJournal: true };
      try {
        const { status, url, warning, cleanupWarning } = action === 'delete'
          ? await deletePaiementDocument(options)
          : await generatePaiementDocument({
            ...options, clients, prestations, replace: action === 'regenerate', keepPdfOnUncertainWrite: true,
          });
        return jsonResult({ id, kind, status, url, ...(warning ? { warning } : {}), ...(cleanupWarning ? { cleanupWarning } : {}) });
      } catch (error) {
        if (!(error instanceof UnconfirmedWriteError)) throw error;
        return jsonResult({ id, kind, committed: null, error: error.message }, true);
      }
    });
  }
}
