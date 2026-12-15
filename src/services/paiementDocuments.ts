import type { Client, Paiement, Prestation } from '@/types';
import { generateFacture, generateRecu, trashDriveFile } from './googleDocs';
import { logErrorEntry, type WriteSnapshot } from './googleSheets';
import { loadConfig } from './googleSetup';
import { createJournalAction, type JournalActionContext } from './journal';
import { changePaiementDocument, DocumentAlreadyExistsError, setPaiementDocument } from './mutations';
import { CommittedRefreshError, StaleDataError, UnconfirmedWriteError } from './transaction';

export type DocumentKind = 'facture' | 'recu';

interface DocumentOptions {
  paiement: Paiement;
  kind: DocumentKind;
  spreadsheetId?: string;
  getSafeMode: () => boolean;
  trashPrevious?: (url: string, kind: DocumentKind) => Promise<void>;
  waitForJournal?: boolean;
}

interface GenerateOptions extends DocumentOptions {
  clients: Client[];
  prestations: Prestation[];
  replace?: boolean;
  assertReady?: () => void;
  onStale?: () => Promise<void>;
  onCleanupWarning?: (message: string) => void;
  keepPdfOnUncertainWrite?: boolean;
}

interface DocumentResult {
  url: string | null;
  status: 'existing' | 'raced' | 'committed';
  snapshot?: WriteSnapshot;
  warning?: string;
  cleanupWarning?: string;
}

function message(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function assertRepository(spreadsheetId: string | undefined) {
  if (loadConfig()?.spreadsheetId !== spreadsheetId) {
    throw new Error('Le dépôt a changé pendant la génération du document.');
  }
}

async function recordFailure(options: DocumentOptions, context: JournalActionContext, description: string, details?: object) {
  const entry = logErrorEntry('Paiement', options.paiement.reference, description, details, context, options.spreadsheetId);
  if (options.waitForJournal) await entry;
}

async function cleanupPrevious(options: DocumentOptions, context: JournalActionContext, url: string) {
  try {
    await (options.trashPrevious ?? trashDriveFile)(url, options.kind);
  } catch (error) {
    const warning = message(error, 'Impossible de mettre l’ancien document à la corbeille.');
    await recordFailure(options, context, warning, { url, phase: 'trash_previous', linkCommitted: true });
    return warning;
  }
}

export async function generatePaiementDocument(options: GenerateOptions): Promise<DocumentResult & { url: string }> {
  const { paiement, kind, replace, spreadsheetId } = options;
  const operation = kind === 'facture'
    ? (replace ? 'Régénérer une facture' : 'Générer une facture')
    : (replace ? 'Régénérer un reçu' : 'Générer un reçu');
  const context = createJournalAction(operation, 'Paiement');
  let generatedUrl: string | undefined;
  try {
    options.assertReady?.();
    if (kind === 'recu' && !paiement.date_encaissement?.trim()) {
      throw new Error('Un reçu ne peut être généré que pour un paiement encaissé.');
    }
    const previous = paiement[kind];
    if (previous && !replace) return { status: 'existing', url: previous };
    if (replace && !previous?.trim()) throw new Error('Ce paiement ne possède pas ce document.');

    const client = options.clients.find((item) => item.nom === paiement.client);
    if (!client) throw new Error('Client introuvable pour ce paiement.');
    const prestations = options.prestations.filter((item) => item.paiement_id === paiement.reference);
    generatedUrl = await (kind === 'facture' ? generateFacture : generateRecu)(paiement, client, prestations);
    assertRepository(spreadsheetId);
    const safeMode = options.getSafeMode();
    let snapshot: WriteSnapshot | undefined;
    let warning: string | undefined;
    try {
      const outcome = replace
        ? await changePaiementDocument(paiement, kind, generatedUrl, safeMode, context)
        : options.keepPdfOnUncertainWrite
          ? await setPaiementDocument(paiement, kind, generatedUrl, safeMode, context, true)
          : await setPaiementDocument(paiement, kind, generatedUrl, safeMode, context);
      snapshot = outcome.snapshot;
    } catch (error) {
      if (!(error instanceof CommittedRefreshError)) throw error;
      warning = error.message;
    }
    const cleanupWarning = replace && previous ? await cleanupPrevious(options, context, previous) : undefined;
    return { status: 'committed', url: generatedUrl, snapshot, warning, cleanupWarning };
  } catch (error) {
    let cleanupWarning: string | undefined;
    if (generatedUrl) {
      if (error instanceof UnconfirmedWriteError) {
        const warning = `${error.message} Le PDF a été conservé : ${generatedUrl}`;
        await recordFailure(options, context, warning, { url: generatedUrl, cause: message(error.cause, error.message) });
        throw new UnconfirmedWriteError(error.cause, warning);
      }
      try {
        await trashDriveFile(generatedUrl);
      } catch {
        cleanupWarning = 'Le document généré n’a pas pu être mis à la corbeille.';
        options.onCleanupWarning?.(cleanupWarning);
        await recordFailure(options, context, cleanupWarning, { url: generatedUrl, phase: 'trash_new' });
      }
    }
    if (error instanceof DocumentAlreadyExistsError) return { status: 'raced', url: error.url, cleanupWarning };
    if (error instanceof StaleDataError) await options.onStale?.();
    await recordFailure(options, context, message(error, 'La génération du document a échoué.'));
    if (cleanupWarning && options.waitForJournal) {
      throw new Error(`${message(error, 'La génération du document a échoué.')} ${cleanupWarning} ${generatedUrl}`);
    }
    throw error;
  }
}

export async function deletePaiementDocument(options: DocumentOptions): Promise<DocumentResult> {
  const { paiement, kind } = options;
  const context = createJournalAction(kind === 'facture' ? 'Supprimer une facture' : 'Supprimer un reçu', 'Paiement');
  const previous = paiement[kind];
  if (!previous?.trim()) return { status: 'existing', url: null };
  let snapshot: WriteSnapshot | undefined;
  let warning: string | undefined;
  try {
    assertRepository(options.spreadsheetId);
    snapshot = (await changePaiementDocument(paiement, kind, null, options.getSafeMode(), context)).snapshot;
  } catch (error) {
    if (!(error instanceof CommittedRefreshError)) {
      await recordFailure(options, context, message(error, 'Le retrait du lien du document a échoué.'), {
        url: previous, phase: 'unlink',
      });
      throw error;
    }
    warning = error.message;
  }
  const cleanupWarning = await cleanupPrevious(options, context, previous);
  return { status: 'committed', url: null, snapshot, warning, cleanupWarning };
}
