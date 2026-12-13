/**
 * Google Docs Service
 * Handles PDF generation for factures and reçus
 */

import { loadAuthData } from './googleAuth';
import { getConfigValue } from './googleSetup';
import type { Paiement, Client, Prestation, Depense } from '@/types';
import { TEMPLATE_PLACEHOLDERS, MON_COMPTE } from '@/constants';
import { formatDateForDisplay } from '@/utils/dateFormatter';
import { formatCurrency } from '@/utils/currencyFormatter';
import { compareNames } from '@/utils/search';

const DOCS_API_BASE = 'https://docs.googleapis.com/v1';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';

interface DocumentRequest {
  method: string;
  body?: unknown;
}

/**
 * Make a request to Google Docs API
 */
async function docsRequest(endpoint: string, method: string = 'GET', body?: unknown): Promise<any> {
  const user = loadAuthData();
  if (!user) throw new Error('Not authenticated');

  const url = `${DOCS_API_BASE}${endpoint}`;
  const options: RequestInit = {
    method,
    headers: {
      'Authorization': `Bearer ${user.accessToken}`,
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
async function driveRequest(endpoint: string, method: string = 'GET', body?: unknown): Promise<any> {
  const user = loadAuthData();
  if (!user) throw new Error('Not authenticated');

  const url = `${DRIVE_API_BASE}${endpoint}`;
  const options: RequestInit = {
    method,
    headers: {
      'Authorization': `Bearer ${user.accessToken}`,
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

  return JSON.parse(text);
}

/**
 * Find or create a folder by name in a parent folder
 */
async function findOrCreateFolder(folderName: string, parentFolderId: string): Promise<string> {
  // Search for existing folder
  const query = `name='${folderName}' and '${parentFolderId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const response = await driveRequest(`/files?q=${encodeURIComponent(query)}&fields=files(id,name)`);

  if (response.files && response.files.length > 0) {
    // Folder exists, return its ID
    return response.files[0].id;
  }

  // Folder doesn't exist, create it
  const createResponse = await driveRequest(`/files`, 'POST', {
    name: folderName,
    mimeType: 'application/vnd.google-apps.folder',
    parents: [parentFolderId],
  });

  return createResponse.id;
}

/**
 * Copy a Google Doc template
 */
async function copyDocument(templateId: string, name: string, folderId: string): Promise<string> {
  const response = await driveRequest(`/files/${templateId}/copy`, 'POST', {
    name,
    parents: [folderId],
  });

  return response.id;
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
  const user = loadAuthData();
  if (!user) throw new Error('Not authenticated');

  // Step 1: Export the Google Doc as PDF binary
  const exportUrl = `https://www.googleapis.com/drive/v3/files/${documentId}/export?mimeType=application/pdf`;
  const exportResponse = await fetch(exportUrl, {
    headers: {
      'Authorization': `Bearer ${user.accessToken}`,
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
      'Authorization': `Bearer ${user.accessToken}`,
    },
    body: formData,
  });

  if (!uploadResponse.ok) {
    throw new Error(`Failed to upload PDF: ${uploadResponse.status}`);
  }

  const uploadResult = await uploadResponse.json();
  const pdfId = uploadResult.id;

  // Step 3: Make the PDF shareable
  await driveRequest(`/files/${pdfId}/permissions`, 'POST', {
    role: 'reader',
    type: 'anyone',
  });

  // Step 4: Delete the temporary Google Doc
  await deleteDocument(documentId);

  // Step 5: Return the PDF view URL
  return `https://drive.google.com/file/d/${pdfId}/view`;
}

/**
 * Delete a document
 */
async function deleteDocument(documentId: string): Promise<void> {
  await driveRequest(`/files/${documentId}`, 'DELETE');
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
    const year = new Date().getFullYear();
    const yearFolderId = await findOrCreateFolder(year.toString(), folderId);

    // Create document name
    const documentName = `Facture_${paiement.reference}_${client.nom}`;

    // Copy template to year folder
    const documentId = await copyDocument(templateId, documentName, yearFolderId);

    // Prepare replacements - All variables available for factures
    const replacements: Record<string, string> = {
      [TEMPLATE_PLACEHOLDERS.FACTURE.REFERENCE_PAIEMENT]: paiement.reference,
      [TEMPLATE_PLACEHOLDERS.FACTURE.DATE_FACTURE]: formatDateForDisplay(new Date().toISOString().split('T')[0]),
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

    // Replace text
    await replaceTextInDocument(documentId, replacements);

    // Export as PDF, save to Drive, and get URL (will delete the temporary Doc)
    const pdfName = `${documentName}.pdf`;
    const pdfUrl = await exportAsPdf(documentId, pdfName, yearFolderId);

    return pdfUrl;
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
    const year = new Date().getFullYear();
    const yearFolderId = await findOrCreateFolder(year.toString(), folderId);

    // Create document name
    const documentName = `Recu_${paiement.reference}_${client.nom}`;

    // Copy template to year folder
    const documentId = await copyDocument(templateId, documentName, yearFolderId);

    // Prepare replacements - All variables available for reçus
    const replacements: Record<string, string> = {
      [TEMPLATE_PLACEHOLDERS.RECU.REFERENCE_PAIEMENT]: paiement.reference,
      [TEMPLATE_PLACEHOLDERS.RECU.DATE_FACTURE]: formatDateForDisplay(new Date().toISOString().split('T')[0]),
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

    // Replace text
    await replaceTextInDocument(documentId, replacements);

    // Export as PDF, save to Drive, and get URL (will delete the temporary Doc)
    const pdfName = `${documentName}.pdf`;
    const pdfUrl = await exportAsPdf(documentId, pdfName, yearFolderId);

    return pdfUrl;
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
/**
 * Build the plain-text content of the annual tax report.
 * Pure function (no window/fetch) so it can be unit-tested.
 */
export function buildTaxReportText(
  year: number,
  prestations: Prestation[],
  paiements: Paiement[],
  clients: Client[],
  typesPrestations: { nom: string; montant_suggere: number }[],
  depenses: Depense[]
): string {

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
  const totalRevenue = yearPaiements.reduce((sum, p) => sum + (Number(p.total) || 0), 0);

  // Revenue by month
  const revenueByMonth: Record<string, number> = {};
  for (let month = 1; month <= 12; month++) {
    const monthKey = String(month).padStart(2, '0');
    revenueByMonth[monthKey] = 0;
  }
  yearPaiements.forEach((p) => {
    if (p.date_encaissement) {
      const month = p.date_encaissement.split('-')[1];
      revenueByMonth[month] = (revenueByMonth[month] || 0) + (Number(p.total) || 0);
    }
  });

  // Revenue by client
  const revenueByClient: Record<string, number> = {};
  yearPaiements.forEach((p) => {
    revenueByClient[p.client] = (revenueByClient[p.client] || 0) + (Number(p.total) || 0);
  });
  const allClients = Object.entries(revenueByClient)
    .sort(([, a], [, b]) => b - a);

  // Revenue by service type
  const revenueByType: Record<string, number> = {};
  yearPaiements.forEach((pmt) => {
    const linkedPrestations = prestations.filter((p) => p.paiement_id === pmt.reference);
    linkedPrestations.forEach((p) => {
      revenueByType[p.type_prestation] = (revenueByType[p.type_prestation] || 0) + (Number(p.montant) || 0);
    });
  });

  // Revenue by payment method
  const revenueByMethod: Record<string, number> = {};
  yearPaiements.forEach((p) => {
    const method = p.mode_encaissement || 'Non spécifié';
    revenueByMethod[method] = (revenueByMethod[method] || 0) + (Number(p.total) || 0);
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
    expensesByMonth[depenseMonth] = (expensesByMonth[depenseMonth] || 0) + (Number(d.montant) || 0);
  });

  const formatMathLine = (label: string, encaisse: number, expense: number): string => {
    const labelCol = label.padEnd(26);
    const encaisseCol = formatCurrency(encaisse).padStart(16);
    const expenseCol = formatCurrency(expense).padStart(16);
    const netCol = formatCurrency(encaisse - expense).padStart(16);
    return `${labelCol}${encaisseCol}${expenseCol}${netCol}\n`;
  };

  const mathHeaderLine = (labelHeader: string): string => {
    const labelCol = labelHeader.padEnd(26);
    const encaisseCol = 'Encaissements'.padStart(16);
    const expenseCol = 'Dépenses'.padStart(16);
    const netCol = 'Bénéfice'.padStart(16);
    const separator = '-'.repeat(74);
    return `${labelCol}${encaisseCol}${expenseCol}${netCol}\n${separator}\n`;
  };

  const formatKeyValueLine = (label: string, amount: number, labelWidth = 65): string => {
    const labelCol = label.padEnd(labelWidth);
    const amountCol = formatCurrency(amount).padStart(16);
    return `${labelCol}${amountCol}\n`;
  };

  const keyValueHeaderLine = (labelHeader: string, labelWidth = 65): string => {
    const labelCol = labelHeader.padEnd(labelWidth);
    const amountCol = 'Encaissements'.padStart(16);
    const separator = '-'.repeat(labelWidth + 16);
    return `${labelCol}${amountCol}\n${separator}\n`;
  };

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

  const documentTitle = `Rapport Fiscal ${year} - JiCompta`;
  let reportText = `${documentTitle}\n\n`;

  // Summary
  reportText += `RÉSUMÉ DE L'ANNÉE ${year}\n\n` +
    `Chiffre d'affaires encaissé: ${formatCurrency(totalRevenue)}\n` +
    `Nombre de clients ayant payé en ${year}: ${new Set(yearPaiements.map((p) => p.client)).size}\n` +
    `Nombre de prestations encaissées: ${encaissedPrestations.length}\n` +
    `Nombre de prestations réalisées en ${year}: ${yearPrestations.length}\n` +
    `Nombre de paiements encaissés: ${yearPaiements.length}\n\n\n`;

  // Monthly breakdown
  const monthNames = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin',
                      'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
  reportText += 'ENCAISSEMENTS, DÉPENSES ET BÉNÉFICE PAR MOIS\n\n';
  reportText += mathHeaderLine('Mois');
  let totalByMonth = 0;
  let totalExpenses = 0;
  for (let month = 1; month <= 12; month++) {
    const monthKey = String(month).padStart(2, '0');
    const revenue = revenueByMonth[monthKey] || 0;
    const expense = expensesByMonth[monthKey] || 0;
    reportText += formatMathLine(monthNames[month - 1], revenue, expense);
    totalByMonth += revenue;
    totalExpenses += expense;
  }
  reportText += `${'-'.repeat(74)}\n`;
  reportText += formatMathLine('TOTAL', totalByMonth, totalExpenses);
  reportText += '\n\n\n';

  // Quarterly breakdown
  const quarterNames = ['T1 (Janvier - Mars)', 'T2 (Avril - Juin)', 'T3 (Juillet - Septembre)', 'T4 (Octobre - Décembre)'];
  reportText += 'ENCAISSEMENTS, DÉPENSES ET BÉNÉFICE PAR TRIMESTRE\n\n';
  reportText += mathHeaderLine('Trimestre');
  let totalByQuarter = 0;
  let totalExpensesByQuarter = 0;
  for (let q = 0; q < 4; q++) {
    let quarterRevenue = 0;
    let quarterExpenses = 0;
    for (let m = 1; m <= 3; m++) {
      const monthKey = String(q * 3 + m).padStart(2, '0');
      quarterRevenue += revenueByMonth[monthKey] || 0;
      quarterExpenses += expensesByMonth[monthKey] || 0;
    }
    reportText += formatMathLine(quarterNames[q], quarterRevenue, quarterExpenses);
    totalByQuarter += quarterRevenue;
    totalExpensesByQuarter += quarterExpenses;
  }
  reportText += `${'-'.repeat(74)}\n`;
  reportText += formatMathLine('TOTAL', totalByQuarter, totalExpensesByQuarter);
  reportText += '\n\n\n';

  // Clients breakdown
  reportText += 'ENCAISSEMENTS PAR CLIENT\n\n';
  reportText += keyValueHeaderLine('Client', 65);
  allClients.forEach(([client, revenue]) => {
    reportText += formatKeyValueLine(client, revenue, 65);
  });
  const totalByClient = allClients.reduce((sum, [, revenue]) => sum + revenue, 0);
  reportText += `${'-'.repeat(81)}\n`;
  reportText += formatKeyValueLine('TOTAL', totalByClient, 65);
  reportText += '\n\n\n';

  // Service type breakdown
  reportText += 'ENCAISSEMENTS PAR TYPE DE PRESTATION\n\n';
  reportText += keyValueHeaderLine('Type de prestation', 65);
  Object.entries(revenueByType)
    .sort(([, a], [, b]) => b - a)
    .forEach(([type, revenue]) => {
      reportText += formatKeyValueLine(type, revenue, 65);
    });
  const totalByType = Object.values(revenueByType).reduce((sum, revenue) => sum + revenue, 0);
  reportText += `${'-'.repeat(81)}\n`;
  reportText += formatKeyValueLine('TOTAL', totalByType, 65);
  reportText += '\n\n\n';

  // Payment method breakdown
  reportText += 'ENCAISSEMENTS PAR MODE DE PAIEMENT\n\n';
  reportText += keyValueHeaderLine('Mode de paiement', 65);
  Object.entries(revenueByMethod)
    .sort(([, a], [, b]) => b - a)
    .forEach(([method, revenue]) => {
      const methodName = method.charAt(0).toUpperCase() + method.slice(1);
      reportText += formatKeyValueLine(methodName, revenue, 65);
    });
  const totalByMethod = Object.values(revenueByMethod).reduce((sum, revenue) => sum + revenue, 0);
  reportText += `${'-'.repeat(81)}\n`;
  reportText += formatKeyValueLine('TOTAL', totalByMethod, 65);
  reportText += '\n\n\n';

  reportText += 'DÉTAIL DES PRESTATIONS ENCAISSÉES\n' +
    "Les prestations sont rattachées à l'année de leur encaissement ; certaines peuvent dater de l'année précédente.\n\n";
  encaissedPrestations
    .sort((a, b) => a.date_encaissement.localeCompare(b.date_encaissement))
    .forEach((p) => {
      const datePrestation = formatDateForDisplay(p.date);
      const dateEncaissement = formatDateForDisplay(p.date_encaissement);
      reportText += `${datePrestation} - ${p.nom_client} - ${p.type_prestation} - ${formatCurrency(p.montant)} - Encaissé le ${dateEncaissement}\n`;
    });
  const totalPrestations = encaissedPrestations.reduce((sum, p) => sum + (Number(p.montant) || 0), 0);
  reportText += `\n${formatKeyValueLine('TOTAL', totalPrestations, 10)}\n\n\n`;

  // Detailed payments list
  reportText += 'DÉTAIL DES PAIEMENTS ENCAISSÉS\n\n';
  yearPaiements
    .sort((a, b) => (a.date_encaissement || '').localeCompare(b.date_encaissement || ''))
    .forEach((p) => {
      const date = p.date_encaissement ? formatDateForDisplay(p.date_encaissement) : 'Non renseigné';
      reportText += `${date} - ${p.client} - ${p.reference} - ${formatCurrency(p.total)} - ${p.mode_encaissement || 'Non spécifié'}\n`;
    });
  const totalPaiements = yearPaiements.reduce((sum, p) => sum + (Number(p.total) || 0), 0);
  reportText += `\n${formatKeyValueLine('TOTAL', totalPaiements, 10)}\n\n\n`;

  // Accounts state — opening balance, year movements, closing balance.
  // Rows with a missing/non-ISO date are ignored (flagged by the audit).
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  const isISODate = (d: string | undefined | null): d is string =>
    !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);

  interface AccountMovement {
    date: string;
    label: string;
    montant: number;
  }

  const accountSection = (
    title: string,
    creditTitle: string,
    credits: AccountMovement[],
    debits: AccountMovement[]
  ): { text: string; hasContent: boolean } => {
    const before = (m: AccountMovement) => m.date < yearStart;
    const during = (m: AccountMovement) => m.date >= yearStart && m.date <= yearEnd;
    const sum = (list: AccountMovement[]) => list.reduce((acc, m) => acc + m.montant, 0);

    const opening = sum(credits.filter(before)) - sum(debits.filter(before));
    const yearCredits = credits.filter(during).sort((a, b) => a.date.localeCompare(b.date));
    const yearDebits = debits.filter(during).sort((a, b) => a.date.localeCompare(b.date));
    const closing = opening + sum(yearCredits) - sum(yearDebits);

    let text = `${title}:\n`;
    text += `  Solde au 01/01/${year}: ${formatCurrency(opening)}\n`;
    if (yearCredits.length === 0 && yearDebits.length === 0) {
      text += `  Aucun mouvement en ${year}\n`;
    } else {
      if (yearCredits.length > 0) {
        text += `  ${creditTitle} en ${year} (${yearCredits.length}): +${formatCurrency(sum(yearCredits))}\n`;
        yearCredits.forEach((m) => {
          text += `    ${formatDateForDisplay(m.date)} - ${m.label} - ${formatCurrency(m.montant)}\n`;
        });
      }
      if (yearDebits.length > 0) {
        text += `  Dépenses en ${year} (${yearDebits.length}): -${formatCurrency(sum(yearDebits))}\n`;
        yearDebits.forEach((m) => {
          text += `    ${formatDateForDisplay(m.date)} - ${m.label} - ${formatCurrency(m.montant)}\n`;
        });
      }
    }
    text += `  Solde au 31/12/${year}: ${formatCurrency(closing)}\n`;

    const hasContent = opening !== 0 || yearCredits.length > 0 || yearDebits.length > 0;
    return { text, hasContent };
  };

  reportText += `ÉTAT DES COMPTES AU 31/12/${year}\n\n`;

  // Mon compte (always shown)
  const monCompteCredits: AccountMovement[] = paiements
    .filter((p) => isISODate(p.date_encaissement))
    .map((p) => ({ date: p.date_encaissement!, label: p.reference, montant: Number(p.total) || 0 }));
  const monCompteDebits: AccountMovement[] = depenses
    .filter((d) => d.compte === MON_COMPTE && isISODate(d.date))
    .map((d) => ({ date: d.date, label: d.description, montant: Number(d.montant) || 0 }));
  reportText += accountSection(MON_COMPTE, 'Paiements encaissés', monCompteCredits, monCompteDebits).text;

  // Client accounts (alphabetical, shown only with opening or year movements)
  [...clients].sort((a, b) => compareNames(a.nom, b.nom)).forEach((client) => {
    const clientCredits: AccountMovement[] = prestations
      .filter((p) => p.nom_client === client.nom && p.associatif && isISODate(p.date))
      .map((p) => ({ date: p.date, label: p.type_prestation, montant: Number(p.montant) || 0 }));
    const clientDebits: AccountMovement[] = depenses
      .filter((d) => d.compte === client.nom && isISODate(d.date))
      .map((d) => ({ date: d.date, label: d.description, montant: Number(d.montant) || 0 }));

    const section = accountSection(client.nom, 'Prestations associatives', clientCredits, clientDebits);
    if (section.hasContent) {
      reportText += '\n' + section.text;
    }
  });
  reportText += '\n\n';

  // Notes
  reportText += 'NOTES IMPORTANTES\n\n' +
    `- Ce rapport couvre la période du 01/01/${year} au 31/12/${year}\n` +
    `- Seuls les paiements effectivement encaissés sont comptabilisés dans le chiffre d'affaires\n` +
    `- Les prestations associatives ne génèrent pas de revenu et ne sont pas incluses dans le chiffre d'affaires\n` +
    `- Les prestations associatives créditent le compte du client associé\n` +
    `- L'état des comptes présente pour chaque compte le solde au 01/01/${year}, les mouvements de l'année et le solde au 31/12/${year} ; les opérations postérieures au 31/12/${year} sont exclues\n` +
    `- Les dépenses et le bénéfice par mois et par trimestre ne comptabilisent que les dépenses du compte personnel (${MON_COMPTE})\n` +
    `- Tous les totaux (par mois, par client, par type, par mode, prestations, paiements) correspondent au chiffre d'affaires encaissé\n` +
    `- Montants en EUR\n` +
    `- Rapport généré le ${formatDateForDisplay(new Date().toISOString().split('T')[0])}\n`;

  return reportText;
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
  const reportText = buildTaxReportText(year, prestations, paiements, clients, typesPrestations, depenses);

  // Build HTML string with monospace styling for perfect column alignment
  const htmlContent = `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <title>Rapport Fiscal ${year} - JiCompta</title>
  <style>
    @media print {
      .no-print { display: none !important; }
      body { background: #fff; padding: 0; }
      .container { border: none; box-shadow: none; padding: 0; max-width: 100%; }
    }
    body {
      font-family: 'Courier New', Courier, monospace;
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
    .header-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 24px;
      padding-bottom: 16px;
      border-bottom: 2px solid #e5e7eb;
    }
    .btn {
      background-color: #2563eb;
      color: #ffffff;
      border: none;
      padding: 8px 16px;
      border-radius: 6px;
      font-family: system-ui, -apple-system, sans-serif;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    .btn:hover {
      background-color: #1d4ed8;
    }
    pre {
      font-family: 'Courier New', Courier, monospace;
      font-size: 13px;
      white-space: pre;
      margin: 0;
      overflow-x: auto;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header-bar no-print">
      <strong style="font-family: system-ui, sans-serif; font-size: 16px;">JiCompta — Rapport Fiscal ${year}</strong>
      <button class="btn" onclick="window.print()">🖨️ Imprimer / Sauvegarder en PDF</button>
    </div>
    <pre>${escapeHtml(reportText)}</pre>
  </div>
</body>
</html>`;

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
}

const FILE_CHECK_CONCURRENCY = 5;

export { extractDriveFileId } from '@/utils/drive';
import { extractDriveFileId } from '@/utils/drive';

/**
 * GET a Drive URL with the shared error policy: one retry after 1 s on 429/5xx,
 * a session-expired error on 401, and thrown errors (never statuses) for
 * API/network failures. Callers map the remaining status codes themselves.
 */
async function driveGet(url: string, errorPrefix: string): Promise<Response> {
  const user = loadAuthData();
  if (!user) throw new Error('Not authenticated');

  const doFetch = () =>
    fetch(url, { headers: { Authorization: `Bearer ${user.accessToken}` } });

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
async function checkOneFileId(id: string): Promise<Pick<FileLinkResult, 'status' | 'name'>> {
  const response = await driveGet(
    `${DRIVE_API_BASE}/files/${id}?fields=id,trashed,name&supportsAllDrives=true`,
    'Vérification des fichiers impossible'
  );

  if (response.status === 404) return { status: 'introuvable' };
  if (response.status === 403) return { status: 'inaccessible' };
  if (!response.ok) {
    throw new Error(`Vérification des fichiers impossible (erreur Drive ${response.status})`);
  }

  const data = await response.json().catch(() => ({}));
  return { status: data.trashed ? 'corbeille' : 'ok', name: data.name };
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
      const { status, name } = await checkOneFileId(id);
      for (const i of linkIndexesById.get(id)!) {
        results[i] = { ...links[i], status, name };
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
}> {
  const roots: { kind: 'facture' | 'recu'; path: string; id: string | null }[] = [
    { kind: 'facture', path: 'Factures', id: null },
    { kind: 'recu', path: 'Recus', id: null },
  ];

  const files: RepositoryFile[] = [];
  const missingFolders: ('facture' | 'recu')[] = [];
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

    let pageToken: string | undefined;
    do {
      const q = `'${folderId}' in parents and trashed=false`;
      let url = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,mimeType)&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true`;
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
          files.push({ id: f.id, name: f.name, mimeType: f.mimeType, kind, folderPath });
        }
      }
      pageToken = data.nextPageToken;
    } while (pageToken);
  };

  for (const root of roots) {
    if (root.id) await listFolder(root.id, root.kind, root.path);
  }

  return { files, missingFolders };
}
