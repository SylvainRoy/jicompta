/**
 * Google Docs Service
 * Handles PDF generation for factures and reçus
 */

import { getServiceAccessToken } from './runtime';
import { getConfigValue } from './googleSetup';
import type { Paiement, Client, Prestation, Depense } from '@/types';
import { TEMPLATE_PLACEHOLDERS, MON_COMPTE } from '@/constants';
import { formatDateForDisplay, getTodayISO, getYearFromISO, isValidISODate } from '@/utils/dateFormatter';
import { formatCurrency } from '@/utils/currencyFormatter';
import { compareNames } from '@/utils/search';
import { sumAmounts, toCents } from '@/utils/money';
import { extractDriveFileId } from '@/utils/drive';
import { isLegacyPaiementID, isValidPaiementID } from '@/utils/validators';

const DOCS_API_BASE = 'https://docs.googleapis.com/v1';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';

interface GoogleDriveFile {
  id: string;
}

interface GoogleDriveResponse {
  id?: string;
  files?: GoogleDriveFile[];
}

export function paiementYear(paiement: Paiement): number {
  if (paiement.date_encaissement && isValidISODate(paiement.date_encaissement)) {
    const year = getYearFromISO(paiement.date_encaissement);
    if (year !== null) return year;
  }

  if (isValidPaiementID(paiement.reference) || isLegacyPaiementID(paiement.reference)) {
    return 2000 + parseInt(paiement.reference.slice(0, 2), 10);
  }

  return new Date().getFullYear();
}

/**
 * Make a request to Google Docs API
 */
async function docsRequest(endpoint: string, method: string = 'GET', body?: unknown): Promise<unknown> {
  const token = await getServiceAccessToken();
  if (!token) throw new Error('Not authenticated');

  const url = `${DOCS_API_BASE}${endpoint}`;
  const options: RequestInit = {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  };

  if (body) {
    options.body = JSON.stringify(body);
  }

  const response = await fetch(url, options);

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Docs API error: ${response.status} - ${error}`);
  }

  return response.json();
}

/**
 * Make a request to Google Drive API
 */
async function driveRequest(endpoint: string, method: string = 'GET', body?: unknown): Promise<GoogleDriveResponse | null> {
  const token = await getServiceAccessToken();
  if (!token) throw new Error('Not authenticated');

  const url = `${DRIVE_API_BASE}${endpoint}`;
  const options: RequestInit = {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  };

  if (body) {
    options.body = JSON.stringify(body);
  }

  const response = await fetch(url, options);

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Drive API error: ${response.status} - ${error}`);
  }

  // Handle empty responses (like 204 No Content for DELETE)
  if (response.status === 204 || response.headers.get('content-length') === '0') {
    return null;
  }

  const text = await response.text();
  if (!text) {
    return null;
  }

  return JSON.parse(text) as GoogleDriveResponse;
}

/**
 * Find or create a folder by name in a parent folder
 */
async function findOrCreateFolder(folderName: string, parentFolderId: string): Promise<string> {
  // Search for existing folder
  const query = `name='${folderName}' and '${parentFolderId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const response = (await driveRequest(`/files?q=${encodeURIComponent(query)}&fields=files(id,name)`))!;

  if (response.files && response.files.length > 0) {
    // Folder exists, return its ID
    return response.files[0].id;
  }

  // Folder doesn't exist, create it
  const createResponse = (await driveRequest(`/files`, 'POST', {
    name: folderName,
    mimeType: 'application/vnd.google-apps.folder',
    parents: [parentFolderId],
  }))!;

  return createResponse.id!;
}

/**
 * Copy a Google Doc template
 */
async function copyDocument(templateId: string, name: string, folderId: string): Promise<string> {
  const response = (await driveRequest(`/files/${templateId}/copy`, 'POST', {
    name,
    parents: [folderId],
  }))!;

  return response.id!;
}

/**
 * Replace placeholders in a Google Doc
 */
async function replaceTextInDocument(documentId: string, replacements: Record<string, string>): Promise<void> {
  const requests = Object.entries(replacements).map(([placeholder, value]) => ({
    replaceAllText: {
      containsText: {
        text: placeholder,
        matchCase: true,
      },
      replaceText: value || '',
    },
  }));

  await docsRequest(`/documents/${documentId}:batchUpdate`, 'POST', {
    requests,
  });
}

/**
 * Export a Google Doc as PDF, save it to Drive, and return viewable URL
 */
async function exportAsPdf(documentId: string, pdfName: string, folderId: string): Promise<string> {
  const token = await getServiceAccessToken();
  if (!token) throw new Error('Not authenticated');

  // Step 1: Export the Google Doc as PDF binary
  const exportUrl = `https://www.googleapis.com/drive/v3/files/${documentId}/export?mimeType=application/pdf`;
  const exportResponse = await fetch(exportUrl, {
    headers: {
      'Authorization': `Bearer ${token}`,
    },
  });

  if (!exportResponse.ok) {
    throw new Error(`Failed to export PDF: ${exportResponse.status}`);
  }

  const pdfBlob = await exportResponse.blob();

  // Step 2: Upload the PDF to Drive
  const metadata = {
    name: pdfName,
    parents: [folderId],
    mimeType: 'application/pdf',
  };

  const formData = new FormData();
  formData.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  formData.append('file', pdfBlob);

  const uploadResponse = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
    },
    body: formData,
  });

  if (!uploadResponse.ok) {
    throw new Error(`Failed to upload PDF: ${uploadResponse.status}`);
  }

  const uploadResult = await uploadResponse.json();
  const pdfId = uploadResult.id;

  try {
    await driveRequest(`/files/${pdfId}/permissions`, 'POST', { role: 'reader', type: 'anyone' });
  } catch (error) {
    try {
      await trashDriveFile(pdfId);
    } catch {
      throw cleanupError(error, [pdfId]);
    }
    throw error;
  }

  return `https://drive.google.com/file/d/${pdfId}/view`;
}

function cleanupError(error: unknown, files: string[]): Error {
  const message = error instanceof Error ? error.message : 'Échec de la génération du document.';
  return new Error(`${message} Nettoyage impossible pour : ${files.join(', ')}.`);
}

async function generatePdfFromTemplate(
  templateId: string, name: string, folderId: string, replacements: Record<string, string>,
): Promise<string> {
  const id = await copyDocument(templateId, name, folderId);
  let url: string | undefined;
  try {
    await replaceTextInDocument(id, replacements);
    url = await exportAsPdf(id, `${name}.pdf`, folderId);
    await deleteDocument(id);
    return url;
  } catch (error) {
    const files = url ? [id, url] : [id];
    const results = await Promise.allSettled([deleteDocument(id), ...(url ? [trashDriveFile(url)] : [])]);
    const failed = files.filter((_, index) => results[index].status === 'rejected');
    throw failed.length ? cleanupError(error, failed) : error;
  }
}

/**
 * Delete a document
 */
async function deleteDocument(documentId: string): Promise<void> {
  await driveRequest(`/files/${documentId}`, 'DELETE');
}

export async function trashDriveFile(urlOrId: string): Promise<void> {
  const value = urlOrId.trim();
  const fileId = extractDriveFileId(value) || value;
  if (!fileId || fileId.includes('://')) throw new Error('Lien Google Drive invalide.');
  await driveRequest(`/files/${encodeURIComponent(fileId)}`, 'PATCH', { trashed: true });
}

/**
 * Format prestations list as text table
 */
function formatPrestationsList(prestations: Prestation[]): string {
  if (prestations.length === 0) return 'Aucune prestation';

  let table = '';

  prestations.forEach((p) => {
    const date = formatDateForDisplay(p.date);
    const type = p.type_prestation;
    const montant = formatCurrency(p.montant);
    table += `${date}\t${type}\t${montant}\n`;
  });

  return table;
}

/**
 * Generate facture PDF for a paiement
 */
export async function generateFacture(
  paiement: Paiement,
  client: Client,
  prestations: Prestation[]
): Promise<string> {
  const templateId = getConfigValue('templateFactureId');
  const folderId = getConfigValue('folderFacturesId');

  try {
    // Get or create year subfolder
    const year = paiementYear(paiement);
    const yearFolderId = await findOrCreateFolder(year.toString(), folderId);

    // Create document name
    const documentName = `Facture_${paiement.reference}_${client.nom}`;

    // Prepare replacements - All variables available for factures
    const replacements: Record<string, string> = {
      [TEMPLATE_PLACEHOLDERS.FACTURE.REFERENCE_PAIEMENT]: paiement.reference,
      [TEMPLATE_PLACEHOLDERS.FACTURE.DATE_FACTURE]: formatDateForDisplay(getTodayISO()),
      [TEMPLATE_PLACEHOLDERS.FACTURE.NOM_CLIENT]: client.nom,
      [TEMPLATE_PLACEHOLDERS.FACTURE.EMAIL_CLIENT]: client.email,
      [TEMPLATE_PLACEHOLDERS.FACTURE.TELEPHONE_CLIENT]: client.telephone || 'Non renseigné',
      [TEMPLATE_PLACEHOLDERS.FACTURE.ADRESSE_CLIENT]: client.adresse || 'Non renseignée',
      [TEMPLATE_PLACEHOLDERS.FACTURE.SIRET_CLIENT]: client.numero_siret || 'Non renseigné',
      [TEMPLATE_PLACEHOLDERS.FACTURE.LISTE_PRESTATIONS]: formatPrestationsList(prestations),
      [TEMPLATE_PLACEHOLDERS.FACTURE.TOTAL]: formatCurrency(paiement.total),
      [TEMPLATE_PLACEHOLDERS.FACTURE.DATE_ENCAISSEMENT]: paiement.date_encaissement
        ? formatDateForDisplay(paiement.date_encaissement)
        : 'Non encaissé',
      [TEMPLATE_PLACEHOLDERS.FACTURE.MODE_ENCAISSEMENT]: paiement.mode_encaissement
        ? paiement.mode_encaissement.charAt(0).toUpperCase() + paiement.mode_encaissement.slice(1)
        : 'Non spécifié',
    };

    return await generatePdfFromTemplate(templateId, documentName, yearFolderId, replacements);
  } catch (error) {
    console.error('Error generating facture:', error);
    throw error;
  }
}

/**
 * Generate reçu PDF for a paiement
 */
export async function generateRecu(
  paiement: Paiement,
  client: Client,
  prestations: Prestation[]
): Promise<string> {
  if (!paiement.date_encaissement) {
    throw new Error('Cannot generate reçu: payment not yet encaissé');
  }

  const templateId = getConfigValue('templateRecuId');
  const folderId = getConfigValue('folderRecusId');

  try {
    // Get or create year subfolder
    const year = paiementYear(paiement);
    const yearFolderId = await findOrCreateFolder(year.toString(), folderId);

    // Create document name
    const documentName = `Recu_${paiement.reference}_${client.nom}`;

    // Prepare replacements - All variables available for reçus
    const replacements: Record<string, string> = {
      [TEMPLATE_PLACEHOLDERS.RECU.REFERENCE_PAIEMENT]: paiement.reference,
      [TEMPLATE_PLACEHOLDERS.RECU.DATE_FACTURE]: formatDateForDisplay(getTodayISO()),
      [TEMPLATE_PLACEHOLDERS.RECU.DATE_ENCAISSEMENT]: formatDateForDisplay(paiement.date_encaissement),
      [TEMPLATE_PLACEHOLDERS.RECU.NOM_CLIENT]: client.nom,
      [TEMPLATE_PLACEHOLDERS.RECU.EMAIL_CLIENT]: client.email,
      [TEMPLATE_PLACEHOLDERS.RECU.TELEPHONE_CLIENT]: client.telephone || 'Non renseigné',
      [TEMPLATE_PLACEHOLDERS.RECU.ADRESSE_CLIENT]: client.adresse || 'Non renseignée',
      [TEMPLATE_PLACEHOLDERS.RECU.SIRET_CLIENT]: client.numero_siret || 'Non renseigné',
      [TEMPLATE_PLACEHOLDERS.RECU.MODE_ENCAISSEMENT]: paiement.mode_encaissement
        ? paiement.mode_encaissement.charAt(0).toUpperCase() + paiement.mode_encaissement.slice(1)
        : 'Non spécifié',
      [TEMPLATE_PLACEHOLDERS.RECU.TOTAL]: formatCurrency(paiement.total),
      [TEMPLATE_PLACEHOLDERS.RECU.LISTE_PRESTATIONS]: formatPrestationsList(prestations),
    };

    return await generatePdfFromTemplate(templateId, documentName, yearFolderId, replacements);
  } catch (error) {
    console.error('Error generating reçu:', error);
    throw error;
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Generate annual tax report and open in a new browser tab
 */
// ==================== Tax report ====================

export interface TaxReportAccountMovement {
  date: string;
  nature: 'Paiement encaissé' | 'Prestation associative' | 'Dépense';
  libelle: string;
  credit: number;
  debit: number;
}

export interface TaxReportAccount {
  nom: string;
  opening: number;
  closing: number;
  movements: TaxReportAccountMovement[];
}

export interface TaxReportData {
  year: number;
  generatedOn: string; // ISO today
  summary: {
    chiffreAffaires: number;
    clientsAyantPaye: number;
    prestationsEncaissees: number;
    prestationsRealisees: number;
    paiementsEncaisses: number;
  };
  months: { label: string; encaissements: number; depenses: number }[];
  quarters: { label: string; encaissements: number; depenses: number }[];
  byClient: { label: string; montant: number }[];
  byType: { label: string; montant: number }[];
  byMethod: { label: string; montant: number }[];
  prestations: {
    datePrestation: string;
    client: string;
    type: string;
    montant: number;
    dateEncaissement: string;
  }[];
  paiements: {
    dateEncaissement: string;
    client: string;
    reference: string;
    montant: number;
    mode: string;
  }[];
  accounts: TaxReportAccount[];
  notes: string[];
}

/**
 * Compute every figure of the annual tax report.
 * Pure function (no window/fetch) so it can be unit-tested.
 */
export function computeTaxReport(
  year: number,
  prestations: Prestation[],
  paiements: Paiement[],
  clients: Client[],
  typesPrestations: { nom: string; montant_suggere: number }[],
  depenses: Depense[]
): TaxReportData {

  // Filter data for the year (exclude associative prestations from revenue calculations)
  const yearPrestations = prestations.filter((p) => {
    if (!p.date) return false;
    if (p.associatif) return false;
    const prestationYear = parseInt(p.date.split('-')[0], 10);
    return prestationYear === year;
  });

  const yearPaiements = paiements.filter((p) => {
    if (!p.date_encaissement) return false;
    const paiementYear = parseInt(p.date_encaissement.split('-')[0], 10);
    return paiementYear === year;
  });

  // Calculate statistics
  const totalRevenue = sumAmounts(yearPaiements.map((p) => p.total));

  // Revenue by month
  const revenueByMonth: Record<string, number> = {};
  for (let month = 1; month <= 12; month++) {
    const monthKey = String(month).padStart(2, '0');
    revenueByMonth[monthKey] = 0;
  }
  yearPaiements.forEach((p) => {
    if (p.date_encaissement) {
      const month = p.date_encaissement.split('-')[1];
      revenueByMonth[month] = sumAmounts([revenueByMonth[month] ?? 0, p.total]);
    }
  });

  // Revenue by client
  const revenueByClient: Record<string, number> = {};
  yearPaiements.forEach((p) => {
    revenueByClient[p.client] = sumAmounts([revenueByClient[p.client] ?? 0, p.total]);
  });
  const allClients = Object.entries(revenueByClient)
    .sort(([, a], [, b]) => toCents(b) - toCents(a));

  // Revenue by service type
  const revenueByType: Record<string, number> = {};
  yearPaiements.forEach((pmt) => {
    const linkedPrestations = prestations.filter((p) => p.paiement_id === pmt.reference);
    linkedPrestations.forEach((p) => {
      revenueByType[p.type_prestation] = sumAmounts([revenueByType[p.type_prestation] ?? 0, p.montant]);
    });
  });

  // Revenue by payment method
  const revenueByMethod: Record<string, number> = {};
  yearPaiements.forEach((p) => {
    const method = p.mode_encaissement || 'Non spécifié';
    revenueByMethod[method] = sumAmounts([revenueByMethod[method] ?? 0, p.total]);
  });

  // Expenses by month
  const expensesByMonth: Record<string, number> = {};
  for (let month = 1; month <= 12; month++) {
    const monthKey = String(month).padStart(2, '0');
    expensesByMonth[monthKey] = 0;
  }
  depenses.forEach((d) => {
    if (d.compte !== MON_COMPTE || !d.date) return;
    const [depenseYear, depenseMonth] = d.date.split('-');
    if (parseInt(depenseYear, 10) !== year) return;
    expensesByMonth[depenseMonth] = sumAmounts([expensesByMonth[depenseMonth] ?? 0, d.montant]);
  });

  // Prestations encaissées (rattachées à l'année d'encaissement, pas de réalisation)
  const encaissedPrestations: Array<Prestation & { date_encaissement: string }> = [];
  yearPaiements.forEach((pmt) => {
    const linkedPrestations = prestations.filter((p) => p.paiement_id === pmt.reference);
    linkedPrestations.forEach((p) => {
      encaissedPrestations.push({
        ...p,
        date_encaissement: pmt.date_encaissement || '',
      });
    });
  });

  // Accounts state — opening balance, year movements, closing balance.
  // Rows with a missing/non-ISO date are ignored (flagged by the audit).
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  const isISODate = (d: string | undefined | null): d is string =>
    !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);

  const buildAccount = (
    nom: string,
    creditNature: TaxReportAccountMovement['nature'],
    credits: { date: string; label: string; montant: number }[],
    debits: { date: string; label: string; montant: number }[]
  ): TaxReportAccount => {
    const movements: TaxReportAccountMovement[] = [
      ...credits.map((m) => ({ date: m.date, nature: creditNature, libelle: m.label, credit: m.montant, debit: 0 })),
      ...debits.map((m) => ({ date: m.date, nature: 'Dépense' as const, libelle: m.label, credit: 0, debit: m.montant })),
    ];
    const sum = (list: { montant: number }[]) => sumAmounts(list.map((m) => m.montant));

    const opening = sumAmounts([
      sum(credits.filter((m) => m.date < yearStart)),
      -sum(debits.filter((m) => m.date < yearStart)),
    ]);
    const yearMovements = movements
      .filter((m) => m.date >= yearStart && m.date <= yearEnd)
      .sort((a, b) => a.date.localeCompare(b.date));
    const closing = sumAmounts([
      opening,
      sum(yearMovements.map((m) => ({ montant: m.credit }))),
      -sum(yearMovements.map((m) => ({ montant: m.debit }))),
    ]);

    return { nom, opening, closing, movements: yearMovements };
  };

  const accounts: TaxReportAccount[] = [];

  // Mon compte (always shown)
  accounts.push(
    buildAccount(
      MON_COMPTE,
      'Paiement encaissé',
      paiements
        .filter((p) => isISODate(p.date_encaissement))
        .map((p) => ({ date: p.date_encaissement!, label: p.reference, montant: p.total })),
      depenses
        .filter((d) => d.compte === MON_COMPTE && isISODate(d.date))
        .map((d) => ({ date: d.date, label: d.description, montant: d.montant }))
    )
  );

  // Client accounts (alphabetical, shown only with opening or year movements)
  [...clients].sort((a, b) => compareNames(a.nom, b.nom)).forEach((client) => {
    const account = buildAccount(
      client.nom,
      'Prestation associative',
      prestations
        .filter((p) => p.nom_client === client.nom && p.associatif && isISODate(p.date))
        .map((p) => ({ date: p.date, label: p.type_prestation, montant: p.montant })),
      depenses
        .filter((d) => d.compte === client.nom && isISODate(d.date))
        .map((d) => ({ date: d.date, label: d.description, montant: d.montant }))
    );
    if (account.opening !== 0 || account.movements.length > 0) {
      accounts.push(account);
    }
  });

  const monthNames = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin',
                      'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
  const quarterNames = ['T1 (Janvier - Mars)', 'T2 (Avril - Juin)', 'T3 (Juillet - Septembre)', 'T4 (Octobre - Décembre)'];

  const generatedOn = getTodayISO();

  return {
    year,
    generatedOn,
    summary: {
      chiffreAffaires: totalRevenue,
      clientsAyantPaye: new Set(yearPaiements.map((p) => p.client)).size,
      prestationsEncaissees: encaissedPrestations.length,
      prestationsRealisees: yearPrestations.length,
      paiementsEncaisses: yearPaiements.length,
    },
    months: monthNames.map((label, i) => {
      const monthKey = String(i + 1).padStart(2, '0');
      return { label, encaissements: revenueByMonth[monthKey] ?? 0, depenses: expensesByMonth[monthKey] ?? 0 };
    }),
    quarters: quarterNames.map((label, q) => {
      const encaissementsParMois: number[] = [];
      const depensesParMois: number[] = [];
      for (let m = 1; m <= 3; m++) {
        const monthKey = String(q * 3 + m).padStart(2, '0');
        encaissementsParMois.push(revenueByMonth[monthKey] ?? 0);
        depensesParMois.push(expensesByMonth[monthKey] ?? 0);
      }
      return {
        label,
        encaissements: sumAmounts(encaissementsParMois),
        depenses: sumAmounts(depensesParMois),
      };
    }),
    byClient: allClients.map(([label, montant]) => ({ label, montant })),
    byType: Object.entries(revenueByType)
      .sort(([, a], [, b]) => toCents(b) - toCents(a))
      .map(([label, montant]) => ({ label, montant })),
    byMethod: Object.entries(revenueByMethod)
      .sort(([, a], [, b]) => toCents(b) - toCents(a))
      .map(([method, montant]) => ({
        label: method.charAt(0).toUpperCase() + method.slice(1),
        montant,
      })),
    prestations: encaissedPrestations
      .sort((a, b) => a.date_encaissement.localeCompare(b.date_encaissement))
      .map((p) => ({
        datePrestation: p.date,
        client: p.nom_client,
        type: p.type_prestation,
        montant: p.montant,
        dateEncaissement: p.date_encaissement,
      })),
    paiements: yearPaiements
      .sort((a, b) => (a.date_encaissement || '').localeCompare(b.date_encaissement || ''))
      .map((p) => ({
        dateEncaissement: p.date_encaissement || '',
        client: p.client,
        reference: p.reference,
        montant: p.total,
        mode: p.mode_encaissement || 'Non spécifié',
      })),
    accounts,
    notes: [
      `Ce rapport couvre la période du 01/01/${year} au 31/12/${year}`,
      `Seuls les paiements effectivement encaissés sont comptabilisés dans le chiffre d'affaires`,
      `Les prestations associatives ne génèrent pas de revenu et ne sont pas incluses dans le chiffre d'affaires`,
      `Les prestations associatives créditent le compte du client associé`,
      `L'état des comptes présente pour chaque compte le solde au 01/01/${year}, les mouvements de l'année et le solde au 31/12/${year} ; les opérations postérieures au 31/12/${year} sont exclues`,
      `Les dépenses et le bénéfice par mois et par trimestre ne comptabilisent que les dépenses du compte personnel (${MON_COMPTE})`,
      `Tous les totaux (par mois, par client, par type, par mode, prestations, paiements) correspondent au chiffre d'affaires encaissé`,
      `Montants en EUR`,
      `Rapport généré le ${formatDateForDisplay(generatedOn)}`,
    ],
  };
}

/**
 * Render the annual tax report as a standalone printable HTML document.
 */
export function renderTaxReportHtml(data: TaxReportData): string {
  const { year } = data;
  const money = (n: number) => formatCurrency(n);
  const date = (iso: string) => formatDateForDisplay(iso);
  const esc = escapeHtml;

  const numCell = (value: string, extra = '') =>
    `<td class="num"${extra}>${value}</td>`;

  const mathTable = (rows: { label: string; encaissements: number; depenses: number }[], labelHeader: string) => `
    <table>
      <thead><tr><th>${esc(labelHeader)}</th><th class="num">Encaissements</th><th class="num">Dépenses</th><th class="num">Bénéfice</th></tr></thead>
      <tbody>
        ${rows.map((r) => {
          const net = sumAmounts([r.encaissements, -r.depenses]);
          return `<tr><td>${esc(r.label)}</td>${numCell(money(r.encaissements))}${numCell(money(r.depenses))}<td class="num${net < 0 ? ' negative' : ''}">${money(net)}</td></tr>`;
        }).join('')}
      </tbody>
      <tfoot><tr><td>TOTAL</td>${numCell(money(sumAmounts(rows.map((r) => r.encaissements))))}${numCell(money(sumAmounts(rows.map((r) => r.depenses))))}${numCell(money(sumAmounts(rows.map((r) => sumAmounts([r.encaissements, -r.depenses])))))}</tr></tfoot>
    </table>`;

  const labelAmountTable = (rows: { label: string; montant: number }[], labelHeader: string) => `
    <table>
      <thead><tr><th>${esc(labelHeader)}</th><th class="num">Encaissements</th></tr></thead>
      <tbody>
        ${rows.map((r) => `<tr><td>${esc(r.label)}</td>${numCell(money(r.montant))}</tr>`).join('')}
      </tbody>
      <tfoot><tr><td>TOTAL</td>${numCell(money(sumAmounts(rows.map((r) => r.montant))))}</tr></tfoot>
    </table>`;

  const balanceCell = (amount: number, bold: boolean) =>
    `<td colspan="2" class="num${bold ? ' total-row' : ''}">${money(amount)}</td>`;

  const accountTable = (account: TaxReportAccount) => {
    const creditTotal = sumAmounts(account.movements.map((m) => m.credit));
    const debitTotal = sumAmounts(account.movements.map((m) => m.debit));
    return `
    <h3>${esc(account.nom)}</h3>
    <table>
      <thead><tr><th>Date</th><th>Nature</th><th>Libellé</th><th class="num">Crédit</th><th class="num">Débit</th></tr></thead>
      <tbody>
        <tr class="total-row"><td class="num">${`01/01/${year}`}</td><td colspan="2">Solde au 01/01/${year}</td>${balanceCell(account.opening, true)}</tr>
        ${account.movements.length === 0
          ? `<tr><td class="num"></td><td colspan="2">Aucun mouvement en ${year}</td><td colspan="2" class="num"></td></tr>`
          : account.movements.map((m) => `<tr><td class="num">${date(m.date)}</td><td>${esc(m.nature)}</td><td class="preline">${esc(m.libelle)}</td><td class="num">${m.credit ? money(m.credit) : ''}</td><td class="num">${m.debit ? money(m.debit) : ''}</td></tr>`).join('')}
        <tr class="total-row"><td class="num"></td><td colspan="2">Total des mouvements</td><td class="num">${money(creditTotal)}</td><td class="num">${money(debitTotal)}</td></tr>
        <tr class="total-row"><td class="num">${`31/12/${year}`}</td><td colspan="2">Solde au 31/12/${year}</td>${balanceCell(account.closing, true)}</tr>
      </tbody>
    </table>`;
  };

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <title>Rapport Fiscal ${year} - JiCompta</title>
  <style>
    @page { size: A4; margin: 15mm; }
    * { box-sizing: border-box; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      font-size: 13px;
      line-height: 1.5;
      color: #111827;
      background-color: #f3f4f6;
      margin: 0;
      padding: 20px;
    }
    .container {
      max-width: 960px;
      margin: 0 auto;
      background: #ffffff;
      padding: 30px 40px;
      border-radius: 8px;
      box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);
      border: 1px solid #e5e7eb;
    }
    h1 { font-size: 22px; margin: 0 0 4px; }
    .subtitle { color: #6b7280; margin: 0 0 24px; }
    h2 { font-size: 16px; margin: 28px 0 8px; border-bottom: 1px solid #e5e7eb; padding-bottom: 4px; }
    h3 { font-size: 14px; margin: 20px 0 6px; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 8px; }
    th, td { border: 1px solid #e5e7eb; padding: 5px 8px; text-align: left; vertical-align: top; }
    th { background: #f9fafb; font-weight: 600; }
    tbody tr:nth-child(even) { background: #fafafa; }
    tfoot td { font-weight: 700; background: #f3f4f6; }
    .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
    td.preline { white-space: pre-line; }
    .negative { color: #dc2626; }
    .total-row td { font-weight: 700; }
    .note { color: #6b7280; font-size: 12px; }
    @media print {
      body { background: #fff; padding: 0; font-size: 11px; }
      .container { border: none; box-shadow: none; padding: 0; max-width: 100%; }
      thead { display: table-header-group; }
      tfoot { display: table-row-group; }
      tr { break-inside: avoid; }
      h2, h3 { break-after: avoid; }
      * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>Rapport fiscal ${year}</h1>
    <p class="subtitle">Période du 01/01/${year} au 31/12/${year} — généré le ${date(data.generatedOn)}</p>

    <section>
      <h2>Résumé de l'année ${year}</h2>
      <table>
        <tbody>
          <tr><td>Chiffre d'affaires encaissé</td>${numCell(money(data.summary.chiffreAffaires))}</tr>
          <tr><td>Nombre de clients ayant payé en ${year}</td>${numCell(String(data.summary.clientsAyantPaye))}</tr>
          <tr><td>Nombre de prestations encaissées</td>${numCell(String(data.summary.prestationsEncaissees))}</tr>
          <tr><td>Nombre de prestations réalisées en ${year}</td>${numCell(String(data.summary.prestationsRealisees))}</tr>
          <tr><td>Nombre de paiements encaissés</td>${numCell(String(data.summary.paiementsEncaisses))}</tr>
        </tbody>
      </table>
    </section>

    <section>
      <h2>Encaissements, dépenses et bénéfice par mois</h2>
      ${mathTable(data.months, 'Mois')}
    </section>

    <section>
      <h2>Encaissements, dépenses et bénéfice par trimestre</h2>
      ${mathTable(data.quarters, 'Trimestre')}
    </section>

    <section>
      <h2>Encaissements par client</h2>
      ${labelAmountTable(data.byClient, 'Client')}
    </section>

    <section>
      <h2>Encaissements par type de prestation</h2>
      ${labelAmountTable(data.byType, 'Type de prestation')}
    </section>

    <section>
      <h2>Encaissements par mode de paiement</h2>
      ${labelAmountTable(data.byMethod, 'Mode de paiement')}
    </section>

    <section>
      <h2>Détail des prestations encaissées</h2>
      <p class="note">Les prestations sont rattachées à l'année de leur encaissement ; certaines peuvent dater de l'année précédente.</p>
      <table>
        <thead><tr><th>Date de prestation</th><th>Client</th><th>Type de prestation</th><th class="num">Montant</th><th>Encaissé le</th></tr></thead>
        <tbody>
          ${data.prestations.map((p) => `<tr><td class="num">${date(p.datePrestation)}</td><td class="preline">${esc(p.client)}</td><td class="preline">${esc(p.type)}</td>${numCell(money(p.montant))}<td class="num">${date(p.dateEncaissement)}</td></tr>`).join('')}
        </tbody>
        <tfoot><tr><td colspan="3">TOTAL</td>${numCell(money(sumAmounts(data.prestations.map((p) => p.montant))))}<td></td></tr></tfoot>
      </table>
    </section>

    <section>
      <h2>Détail des paiements encaissés</h2>
      <table>
        <thead><tr><th>Date d'encaissement</th><th>Client</th><th>Référence</th><th class="num">Montant</th><th>Mode</th></tr></thead>
        <tbody>
          ${data.paiements.map((p) => `<tr><td class="num">${date(p.dateEncaissement)}</td><td class="preline">${esc(p.client)}</td><td>${esc(p.reference)}</td>${numCell(money(p.montant))}<td class="preline">${esc(p.mode)}</td></tr>`).join('')}
        </tbody>
        <tfoot><tr><td colspan="3">TOTAL</td>${numCell(money(sumAmounts(data.paiements.map((p) => p.montant))))}<td></td></tr></tfoot>
      </table>
    </section>

    <section>
      <h2>État des comptes au 31/12/${year}</h2>
      ${data.accounts.map(accountTable).join('')}
    </section>

    <section>
      <h2>Notes importantes</h2>
      <ul>
        ${data.notes.map((n) => `<li>${esc(n)}</li>`).join('')}
      </ul>
    </section>
  </div>
</body>
</html>`;
}

export async function generateTaxReport(
  year: number,
  prestations: Prestation[],
  paiements: Paiement[],
  clients: Client[],
  typesPrestations: { nom: string; montant_suggere: number }[],
  depenses: Depense[]
): Promise<string> {
  console.log(`Generating tax report for year ${year}`);
  const data = computeTaxReport(year, prestations, paiements, clients, typesPrestations, depenses);
  const htmlContent = renderTaxReportHtml(data);

  // Open in a new browser tab via Blob URL
  if (typeof window !== 'undefined' && typeof window.URL !== 'undefined') {
    const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
    const url = window.URL.createObjectURL(blob);
    if (window.open) {
      window.open(url, '_blank');
    }
  }

  return `Rapport_Fiscal_${year}.html`;
}

// ==================== Drive file link verification ====================

export type FileLinkStatus = 'ok' | 'introuvable' | 'corbeille' | 'inaccessible' | 'lien_invalide';

export interface FileLinkToCheck {
  reference: string;
  client: string;
  kind: 'facture' | 'recu';
  url: string;
}

export interface FileLinkResult extends FileLinkToCheck {
  status: FileLinkStatus;
  name?: string;
  parents?: string[];
  createdTime?: string;
}

const FILE_CHECK_CONCURRENCY = 5;

export { extractDriveFileId } from '@/utils/drive';

/**
 * GET a Drive URL with the shared error policy: one retry after 1 s on 429/5xx,
 * a session-expired error on 401, and thrown errors (never statuses) for
 * API/network failures. Callers map the remaining status codes themselves.
 */
async function driveGet(url: string, errorPrefix: string): Promise<Response> {
  const token = await getServiceAccessToken();
  if (!token) throw new Error('Not authenticated');

  const doFetch = () =>
    fetch(url, { headers: { Authorization: `Bearer ${token}` } });

  let response: Response;
  try {
    response = await doFetch();
  } catch {
    throw new Error(`${errorPrefix} (erreur Drive réseau)`);
  }

  if (response.status === 429 || response.status >= 500) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      response = await doFetch();
    } catch {
      throw new Error(`${errorPrefix} (erreur Drive réseau)`);
    }
  }

  if (response.status === 401) {
    throw new Error("Session expirée : reconnectez-vous puis relancez l'audit.");
  }
  if (response.status === 429 || response.status >= 500) {
    throw new Error(`${errorPrefix} (erreur Drive ${response.status})`);
  }

  return response;
}

/** Check one Drive file id via files.get (raw fetch — we need the status code). */
async function checkOneFileId(
  id: string
): Promise<Pick<FileLinkResult, 'status' | 'name' | 'parents' | 'createdTime'>> {
  const response = await driveGet(
    `${DRIVE_API_BASE}/files/${id}?fields=id,trashed,name,parents,createdTime&supportsAllDrives=true`,
    'Vérification des fichiers impossible'
  );

  if (response.status === 404) return { status: 'introuvable' };
  if (response.status === 403) return { status: 'inaccessible' };
  if (!response.ok) {
    throw new Error(`Vérification des fichiers impossible (erreur Drive ${response.status})`);
  }

  const data = await response.json().catch(() => ({}));
  return {
    status: data.trashed ? 'corbeille' : 'ok',
    name: data.name,
    parents: data.parents,
    createdTime: data.createdTime,
  };
}

/**
 * Verify that every linked file still exists in Drive.
 * Dedupes by file id (one request per distinct id), max 5 concurrent requests.
 * API/network failures throw — they are never reported as missing files.
 */
export async function checkFileLinks(
  links: FileLinkToCheck[],
  onProgress?: (done: number, total: number) => void
): Promise<FileLinkResult[]> {
  const results = new Array<FileLinkResult>(links.length);
  const linkIndexesById = new Map<string, number[]>();

  links.forEach((link, i) => {
    const id = extractDriveFileId(link.url);
    if (!id) {
      results[i] = { ...link, status: 'lien_invalide' };
      return;
    }
    const list = linkIndexesById.get(id);
    if (list) list.push(i);
    else linkIndexesById.set(id, [i]);
  });

  const uniqueIds = [...linkIndexesById.keys()];
  const total = uniqueIds.length;
  let done = 0;

  const worker = async () => {
    let id: string | undefined;
    while ((id = uniqueIds.shift()) !== undefined) {
      const { status, name, parents, createdTime } = await checkOneFileId(id);
      for (const i of linkIndexesById.get(id)!) {
        results[i] = { ...links[i], status, name, parents, createdTime };
      }
      done++;
      onProgress?.(done, total);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(FILE_CHECK_CONCURRENCY, total) }, () => worker())
  );

  return results;
}

// ==================== Repository file inventory ====================

export interface RepositoryFile {
  id: string;
  name: string;
  mimeType: string;
  kind: 'facture' | 'recu';
  folderPath: string;
  parentId: string;
  createdTime?: string;
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';

/**
 * List every file inside the Factures/ and Recus/ Drive folders (recursively,
 * including year subfolders). Folder ids come from the app config; a missing
 * id is reported in missingFolders instead of throwing.
 */
export async function listRepositoryFiles(): Promise<{
  files: RepositoryFile[];
  missingFolders: ('facture' | 'recu')[];
  folders: Record<string, { path: string; kind: 'facture' | 'recu' }>;
}> {
  const roots: { kind: 'facture' | 'recu'; path: string; id: string | null }[] = [
    { kind: 'facture', path: 'Factures', id: null },
    { kind: 'recu', path: 'Recus', id: null },
  ];

  const files: RepositoryFile[] = [];
  const missingFolders: ('facture' | 'recu')[] = [];
  const folders: Record<string, { path: string; kind: 'facture' | 'recu' }> = {};
  const visited = new Set<string>();

  for (const root of roots) {
    try {
      root.id = getConfigValue(root.kind === 'facture' ? 'folderFacturesId' : 'folderRecusId');
    } catch {
      missingFolders.push(root.kind);
    }
  }

  const listFolder = async (folderId: string, kind: 'facture' | 'recu', folderPath: string) => {
    if (visited.has(folderId)) return; // guard against Drive loops
    visited.add(folderId);
    folders[folderId] = { path: folderPath, kind };

    let pageToken: string | undefined;
    do {
      const q = `'${folderId}' in parents and trashed=false`;
      let url = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,mimeType,parents,createdTime)&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true`;
      if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;

      const response = await driveGet(url, 'Inventaire des fichiers impossible');
      if (!response.ok) {
        throw new Error(`Inventaire des fichiers impossible (erreur Drive ${response.status})`);
      }
      const data = await response.json();

      for (const f of data.files || []) {
        if (f.mimeType === FOLDER_MIME) {
          await listFolder(f.id, kind, `${folderPath}/${f.name}`);
        } else {
          files.push({ id: f.id, name: f.name, mimeType: f.mimeType, kind, folderPath, parentId: folderId, createdTime: f.createdTime });
        }
      }
      pageToken = data.nextPageToken;
    } while (pageToken);
  };

  for (const root of roots) {
    if (root.id) await listFolder(root.id, root.kind, root.path);
  }

  return { files, missingFolders, folders };
}
