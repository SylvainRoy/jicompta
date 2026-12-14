/**
 * Database audit
 * Checks the consistency of all data loaded from the Google Sheets database.
 * Pure functions — no API calls, easily testable.
 */

import type { Client, TypePrestation, Prestation, Paiement, Depense } from '@/types';
import type { FileLinkResult, RepositoryFile } from '@/services/googleDocs';
import { extractDriveFileId } from '@/utils/drive';
import { MON_COMPTE, MODES_ENCAISSEMENT, REQUIRED_COLUMNS, SHEET_TABS } from '@/constants';
import { isValidISODate, getTodayISO, formatDateForDisplay } from '@/utils/dateFormatter';
import { isValidEmail, isValidPaiementID, isValidSIRET } from '@/utils/validators';
import { formatCurrency } from '@/utils/currencyFormatter';
import { amountsEqual, sumAmounts, toCents } from '@/utils/money';

export type AuditSeverity = 'erreur' | 'avertissement';

export interface AuditIssue {
  severity: AuditSeverity;
  categorie: string;
  message: string;
}

export interface AuditData {
  clients: Client[];
  typesPrestations: TypePrestation[];
  prestations: Prestation[];
  paiements: Paiement[];
  depenses: Depense[];
}

export interface AuditCheckResult {
  id: string;
  categorie: string;
  title: string;
  status: 'succes' | 'avertissement' | 'erreur';
  issues: AuditIssue[];
}

export interface AuditCategoryReport {
  categorie: string;
  status: 'succes' | 'avertissement' | 'erreur';
  checks: AuditCheckResult[];
}

export interface AuditReport {
  issues: AuditIssue[];
  categories: AuditCategoryReport[];
  totalChecks: number;
  passedChecks: number;
  errorCount: number;
  warningCount: number;
}

const CATEGORIES = {
  REFERENCES: 'Références croisées',
  DOUBLONS: 'Doublons',
  COHERENCE: 'Cohérence des paiements',
  FORMATS: 'Formats et champs obligatoires',
  COMPTES: 'Comptes',
  FICHIERS: 'Fichiers',
} as const;

/** Strict YYYY-MM-DD check — isValidISODate accepts anything new Date() can parse */
function isStrictISODate(date: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && isValidISODate(date);
}

function erreur(categorie: string, message: string): AuditIssue {
  return { severity: 'erreur', categorie, message };
}

function avertissement(categorie: string, message: string): AuditIssue {
  return { severity: 'avertissement', categorie, message };
}

function prestationLabel(p: Prestation): string {
  return `Prestation du ${formatDateForDisplay(p.date)} (${p.nom_client} - ${p.type_prestation})`;
}

/** Find values appearing more than once, with their count */
function findDuplicates(values: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  values.forEach((v) => counts.set(v, (counts.get(v) || 0) + 1));
  return new Map([...counts].filter(([, count]) => count > 1));
}

interface CheckBucket {
  id: string;
  categorie: string;
  title: string;
  issues: AuditIssue[];
}

function createCheck(id: string, categorie: string, title: string): CheckBucket {
  return { id, categorie, title, issues: [] };
}

/**
 * Run all consistency checks on the database and generate a full audit report detailing each check.
 */
export interface AuditOptions {
  fichiers?: FileLinkResult[];
  inventaire?: {
    files: RepositoryFile[];
    missingFolders: ('facture' | 'recu')[];
    folders: Record<string, { path: string; kind: 'facture' | 'recu' }>;
  };
  raw?: {
    sheets: Record<string, AuditRawSheet>;
    meta: { schemaVersion: number; lastPaiementReference: string };
    metaSheet: AuditRawSheet;
    journal: AuditRawSheet;
    latestSchemaVersion: number;
  };
}

export interface AuditRawSheet {
  headers?: string[];
  columns: Record<string, number>;
  rows: unknown[][];
}

export function auditDatabaseReport(data: AuditData, options?: AuditOptions): AuditReport {
  const { clients, typesPrestations, prestations, paiements, depenses } = data;
  const flatIssues: AuditIssue[] = [];

  const clientNames = new Set(clients.map((c) => c.nom));
  const typeNames = new Set(typesPrestations.map((t) => t.nom));
  const paiementRefs = new Set(paiements.map((p) => p.reference));
  const today = getTodayISO();

  const addIssue = (check: CheckBucket, issue: AuditIssue) => {
    check.issues.push(issue);
    flatIssues.push(issue);
  };

  // ============================================
  // Références croisées
  // ============================================
  const chkRefClient = createCheck('ref_client', CATEGORIES.REFERENCES, 'Existence des clients (prestations, paiements, dépenses)');
  const chkRefType = createCheck('ref_type', CATEGORIES.REFERENCES, 'Existence des types de prestations');
  const chkRefPaiement = createCheck('ref_paiement', CATEGORIES.REFERENCES, 'Existence des paiements rattachés aux prestations');
  const chkRefCompte = createCheck('ref_compte', CATEGORIES.REFERENCES, 'Existence des comptes de dépenses');
  const chkRefOrphelin = createCheck('ref_orphelin', CATEGORIES.REFERENCES, 'Rattachement des paiements à au moins une prestation');

  prestations.forEach((p) => {
    if (p.nom_client && !clientNames.has(p.nom_client)) {
      addIssue(chkRefClient, erreur(CATEGORIES.REFERENCES, `${prestationLabel(p)}: le client "${p.nom_client}" n'existe pas`));
    }
    if (p.type_prestation && !typeNames.has(p.type_prestation)) {
      addIssue(chkRefType, erreur(CATEGORIES.REFERENCES, `${prestationLabel(p)}: le type de prestation "${p.type_prestation}" n'existe pas`));
    }
    if (p.paiement_id && !paiementRefs.has(p.paiement_id)) {
      addIssue(chkRefPaiement, erreur(CATEGORIES.REFERENCES, `${prestationLabel(p)}: le paiement "${p.paiement_id}" n'existe pas`));
    }
  });

  paiements.forEach((p) => {
    if (p.client && !clientNames.has(p.client)) {
      addIssue(chkRefClient, erreur(CATEGORIES.REFERENCES, `Paiement ${p.reference}: le client "${p.client}" n'existe pas`));
    }
  });

  depenses.forEach((d) => {
    if (d.compte && d.compte !== MON_COMPTE && !clientNames.has(d.compte)) {
      addIssue(chkRefCompte, erreur(CATEGORIES.REFERENCES, `Dépense du ${formatDateForDisplay(d.date)} (${d.description}): le compte "${d.compte}" n'existe pas`));
    }
  });

  const referencedPaiements = new Set(
    prestations.filter((p) => p.paiement_id).map((p) => p.paiement_id)
  );
  paiements.forEach((p) => {
    if (!referencedPaiements.has(p.reference)) {
      addIssue(chkRefOrphelin, erreur(CATEGORIES.REFERENCES, `Paiement ${p.reference} (${p.client}, ${formatCurrency(p.total)}): aucune prestation ne lui est liée`));
    }
  });

  // ============================================
  // Doublons
  // ============================================
  const chkDupClient = createCheck('dup_client', CATEGORIES.DOUBLONS, 'Unicité des fiches clients');
  const chkDupType = createCheck('dup_type', CATEGORIES.DOUBLONS, 'Unicité des types de prestations');
  const chkDupPaiement = createCheck('dup_paiement', CATEGORIES.DOUBLONS, 'Unicité des références de paiements');
  const chkDupPrestation = createCheck('dup_prestation', CATEGORIES.DOUBLONS, 'Absence de prestations en double');
  const chkDupDepense = createCheck('dup_depense', CATEGORIES.DOUBLONS, 'Absence de dépenses en double');

  findDuplicates(clients.map((c) => c.nom.trim()).filter(Boolean)).forEach((count, nom) => {
    addIssue(chkDupClient, erreur(CATEGORIES.DOUBLONS, `Client "${nom}" présent ${count} fois`));
  });

  findDuplicates(typesPrestations.map((t) => t.nom.trim()).filter(Boolean)).forEach((count, nom) => {
    addIssue(chkDupType, erreur(CATEGORIES.DOUBLONS, `Type de prestation "${nom}" présent ${count} fois`));
  });

  findDuplicates(paiements.map((p) => p.reference.trim()).filter(Boolean)).forEach((count, ref) => {
    addIssue(chkDupPaiement, erreur(CATEGORIES.DOUBLONS, `Référence de paiement "${ref}" présente ${count} fois`));
  });

  findDuplicates(
    prestations
      .filter((p) => p.date && p.nom_client && p.type_prestation)
      .map((p) => `${p.date}|${p.nom_client}|${p.type_prestation}|${(p.notes || '').trim()}`)
  ).forEach((count, key) => {
    const parts = key.split('|');
    const date = parts[0];
    const nomClient = parts[1];
    const type = parts[2];
    addIssue(chkDupPrestation, erreur(CATEGORIES.DOUBLONS, `Prestation "${type}" pour ${nomClient} présente ${count} fois le ${formatDateForDisplay(date)}`));
  });

  findDuplicates(
    depenses.map((d) => `${d.date}|${d.compte}|${d.montant}|${d.description}`)
  ).forEach((count, key) => {
    const [date, compte, montant, description] = key.split('|');
    addIssue(chkDupDepense, avertissement(CATEGORIES.DOUBLONS, `Dépense "${description}" (${compte}, ${formatCurrency(Number(montant))}) présente ${count} fois le ${formatDateForDisplay(date)}`));
  });

  // ============================================
  // Cohérence des paiements
  // ============================================
  const chkCohMontant = createCheck('coh_montant', CATEGORIES.COHERENCE, 'Concordance du total des paiements avec la somme des prestations');
  const chkCohClient = createCheck('coh_client', CATEGORIES.COHERENCE, 'Concordance du client des prestations liées au paiement');
  const chkCohMode = createCheck('coh_mode', CATEGORIES.COHERENCE, 'Présence et validité du mode d\'encaissement');
  const chkCohAssociatif = createCheck('coh_associatif', CATEGORIES.COHERENCE, 'Non-rattachement des prestations associatives à un paiement');

  paiements.forEach((pmt) => {
    const linked = prestations.filter((p) => p.paiement_id === pmt.reference);

    if (linked.length > 0) {
      const sum = sumAmounts(linked.map((p) => p.montant));
      if (!amountsEqual(sum, pmt.total)) {
        addIssue(chkCohMontant, erreur(CATEGORIES.COHERENCE, `Paiement ${pmt.reference}: total ${formatCurrency(pmt.total)} différent de la somme des prestations liées ${formatCurrency(sum)}`));
      }
    }

    linked.forEach((p) => {
      if (p.nom_client !== pmt.client) {
        addIssue(chkCohClient, erreur(CATEGORIES.COHERENCE, `Paiement ${pmt.reference} (client "${pmt.client}"): la ${prestationLabel(p).toLowerCase()} appartient à un autre client`));
      }
    });

    if (pmt.date_encaissement && !pmt.mode_encaissement) {
      addIssue(chkCohMode, avertissement(CATEGORIES.COHERENCE, `Paiement ${pmt.reference}: encaissé le ${formatDateForDisplay(pmt.date_encaissement)} sans mode d'encaissement`));
    }

    if (pmt.mode_encaissement && !MODES_ENCAISSEMENT.some((m) => m.value === pmt.mode_encaissement)) {
      addIssue(chkCohMode, avertissement(CATEGORIES.COHERENCE, `Paiement ${pmt.reference}: mode d'encaissement inconnu "${pmt.mode_encaissement}"`));
    }
  });

  prestations.forEach((p) => {
    if (p.associatif && p.paiement_id) {
      addIssue(chkCohAssociatif, erreur(CATEGORIES.COHERENCE, `${prestationLabel(p)}: une prestation associative ne peut pas être liée à un paiement (${p.paiement_id})`));
    }
  });

  // ============================================
  // Formats et champs obligatoires
  // ============================================
  const chkFmtClient = createCheck('fmt_client', CATEGORIES.FORMATS, 'Validité des fiches clients (noms, emails, SIRET)');
  const chkFmtType = createCheck('fmt_type', CATEGORIES.FORMATS, 'Validité des types de prestations (noms, montants suggérés)');
  const chkFmtPrestation = createCheck('fmt_prestation', CATEGORIES.FORMATS, 'Validité des prestations (dates ISO, champs obligatoires, montants)');
  const chkFmtPaiement = createCheck('fmt_paiement', CATEGORIES.FORMATS, 'Validité des paiements (références, clients, montants, dates)');
  const chkFmtDepense = createCheck('fmt_depense', CATEGORIES.FORMATS, 'Validité des dépenses (dates ISO, comptes, descriptions, montants)');

  clients.forEach((c, i) => {
    if (!c.nom || !c.nom.trim()) {
      addIssue(chkFmtClient, erreur(CATEGORIES.FORMATS, `Client n°${i + 1}: nom manquant`));
    }
    if (c.email && !isValidEmail(c.email)) {
      addIssue(chkFmtClient, avertissement(CATEGORIES.FORMATS, `Client "${c.nom}": email invalide "${c.email}"`));
    }
    if (c.numero_siret && !isValidSIRET(c.numero_siret)) {
      addIssue(chkFmtClient, avertissement(CATEGORIES.FORMATS, `Client "${c.nom}": SIRET invalide "${c.numero_siret}"`));
    }
  });

  typesPrestations.forEach((t, i) => {
    if (!t.nom || !t.nom.trim()) {
      addIssue(chkFmtType, erreur(CATEGORIES.FORMATS, `Type de prestation n°${i + 1}: nom manquant`));
    }
    if (!Number.isFinite(t.montant_suggere)) {
      addIssue(chkFmtType, erreur(CATEGORIES.FORMATS, `Type de prestation "${t.nom}": montant illisible (${t.montant_suggere})`));
    } else if (toCents(t.montant_suggere) < 0) {
      addIssue(chkFmtType, avertissement(CATEGORIES.FORMATS, `Type de prestation "${t.nom}": montant suggéré invalide (${t.montant_suggere})`));
    }
  });

  prestations.forEach((p, i) => {
    const label = p.date && p.nom_client ? prestationLabel(p) : `Prestation n°${i + 1}`;
    if (!p.date || !isStrictISODate(p.date)) {
      addIssue(chkFmtPrestation, erreur(CATEGORIES.FORMATS, `${label}: date invalide "${p.date}"`));
    } else if (p.date > today) {
      addIssue(chkFmtPrestation, avertissement(CATEGORIES.FORMATS, `${label}: date dans le futur`));
    }
    if (!p.nom_client || !p.nom_client.trim()) {
      addIssue(chkFmtPrestation, erreur(CATEGORIES.FORMATS, `${label}: client manquant`));
    }
    if (!p.type_prestation || !p.type_prestation.trim()) {
      addIssue(chkFmtPrestation, erreur(CATEGORIES.FORMATS, `${label}: type de prestation manquant`));
    }
    if (!Number.isFinite(p.montant)) {
      addIssue(chkFmtPrestation, erreur(CATEGORIES.FORMATS, `${label}: montant illisible (${p.montant})`));
    } else if (toCents(p.montant) <= 0) {
      addIssue(chkFmtPrestation, erreur(CATEGORIES.FORMATS, `${label}: montant invalide (${p.montant})`));
    }
  });

  paiements.forEach((p, i) => {
    const label = p.reference ? `Paiement ${p.reference}` : `Paiement n°${i + 1}`;
    if (!p.reference || !p.reference.trim()) {
      addIssue(chkFmtPaiement, erreur(CATEGORIES.FORMATS, `${label}: référence manquante`));
    }
    if (!p.client || !p.client.trim()) {
      addIssue(chkFmtPaiement, erreur(CATEGORIES.FORMATS, `${label}: client manquant`));
    }
    if (!Number.isFinite(p.total)) {
      addIssue(chkFmtPaiement, erreur(CATEGORIES.FORMATS, `${label}: montant illisible (${p.total})`));
    } else if (toCents(p.total) <= 0) {
      addIssue(chkFmtPaiement, erreur(CATEGORIES.FORMATS, `${label}: total invalide (${p.total})`));
    }
    if (p.date_encaissement) {
      if (!isStrictISODate(p.date_encaissement)) {
        addIssue(chkFmtPaiement, erreur(CATEGORIES.FORMATS, `${label}: date d'encaissement invalide "${p.date_encaissement}"`));
      } else if (p.date_encaissement > today) {
        addIssue(chkFmtPaiement, avertissement(CATEGORIES.FORMATS, `${label}: date d'encaissement dans le futur`));
      }
    }
  });

  depenses.forEach((d, i) => {
    const label = d.description ? `Dépense "${d.description}"` : `Dépense n°${i + 1}`;
    if (!d.date || !isStrictISODate(d.date)) {
      addIssue(chkFmtDepense, erreur(CATEGORIES.FORMATS, `${label}: date invalide "${d.date}"`));
    } else if (d.date > today) {
      addIssue(chkFmtDepense, avertissement(CATEGORIES.FORMATS, `${label}: date dans le futur`));
    }
    if (!d.compte || !d.compte.trim()) {
      addIssue(chkFmtDepense, erreur(CATEGORIES.FORMATS, `${label}: compte manquant`));
    }
    if (!d.description || !d.description.trim()) {
      addIssue(chkFmtDepense, erreur(CATEGORIES.FORMATS, `Dépense du ${formatDateForDisplay(d.date)}: description manquante`));
    }
    if (!Number.isFinite(d.montant)) {
      addIssue(chkFmtDepense, erreur(CATEGORIES.FORMATS, `${label}: montant illisible (${d.montant})`));
    } else if (toCents(d.montant) <= 0) {
      addIssue(chkFmtDepense, erreur(CATEGORIES.FORMATS, `${label}: montant invalide (${d.montant})`));
    }
  });

  // ============================================
  // Comptes
  // ============================================
  const chkCompteSolde = createCheck('compte_solde', CATEGORIES.COMPTES, 'Solde des comptes clients associatifs');

  clients.forEach((client) => {
    const credits = sumAmounts(
      prestations.filter((p) => p.nom_client === client.nom && p.associatif).map((p) => p.montant)
    );
    const debits = sumAmounts(depenses.filter((d) => d.compte === client.nom).map((d) => d.montant));
    if (toCents(credits) > 0 || toCents(debits) > 0) {
      const balance = sumAmounts([credits, -debits]);
      if (toCents(balance) < 0) {
        addIssue(chkCompteSolde, avertissement(CATEGORIES.COMPTES, `Compte "${client.nom}": solde négatif (${formatCurrency(balance)})`));
      }
    }
  });

  const allBuckets: CheckBucket[] = [
    chkRefClient, chkRefType, chkRefPaiement, chkRefCompte, chkRefOrphelin,
    chkDupClient, chkDupType, chkDupPaiement, chkDupPrestation, chkDupDepense,
    chkCohMontant, chkCohClient, chkCohMode, chkCohAssociatif,
    chkFmtClient, chkFmtType, chkFmtPrestation, chkFmtPaiement, chkFmtDepense,
    chkCompteSolde,
  ];

  const categoryOrder: string[] = [
    CATEGORIES.REFERENCES,
    CATEGORIES.DOUBLONS,
    CATEGORIES.COHERENCE,
    CATEGORIES.FORMATS,
    CATEGORIES.COMPTES,
  ];

  if (options?.raw) {
    const raw = options.raw;
    const rawSheets: Record<string, AuditRawSheet> = {
      ...raw.sheets,
      [SHEET_TABS.JOURNAL]: raw.journal,
      _Meta: raw.metaSheet,
    };
    const amountColumns: Record<string, string[]> = {
      [SHEET_TABS.TYPE_PRESTATION]: ['montant_suggere'],
      [SHEET_TABS.PRESTATION]: ['montant'],
      [SHEET_TABS.PAIEMENT]: ['total'],
      [SHEET_TABS.DEPENSE]: ['montant'],
    };
    const knownHeaders: Record<string, Set<string>> = Object.fromEntries(
      Object.entries(REQUIRED_COLUMNS).map(([sheet, columns]) => [
        sheet,
        new Set([...columns, 'id']),
      ])
    );
    knownHeaders[SHEET_TABS.JOURNAL] = new Set([
      'timestamp',
      'action',
      'entite',
      'identifiant',
      'description',
      'avant',
      'apres',
    ]);
    knownHeaders._Meta = new Set(['key', 'value']);

    const chkRawAmountText = createCheck(
      'raw_amount_text',
      CATEGORIES.FORMATS,
      'Les montants sont stockés comme nombres'
    );
    const chkRawShifted = createCheck(
      'raw_shifted_cells',
      CATEGORIES.FORMATS,
      'Aucune donnée ne dépasse la largeur des en-têtes'
    );
    const chkRawMissingId = createCheck(
      'raw_missing_id',
      CATEGORIES.FORMATS,
      'Chaque entité possède un identifiant stable'
    );
    const chkRawDuplicateId = createCheck(
      'raw_duplicate_id',
      CATEGORIES.DOUBLONS,
      'Les identifiants stables sont uniques'
    );
    const chkRawDateOrder = createCheck(
      'raw_prestation_payment_date',
      CATEGORIES.COHERENCE,
      'Les prestations précèdent leur date d’encaissement'
    );
    const chkRawPaymentReference = createCheck(
      'raw_payment_reference',
      CATEGORIES.FORMATS,
      'Les références de paiement respectent leur format'
    );
    const chkRawDuplicateHeaders = createCheck(
      'raw_duplicate_headers',
      CATEGORIES.FORMATS,
      'Les en-têtes sont uniques'
    );
    const chkRawUnknownHeaders = createCheck(
      'raw_unknown_headers',
      CATEGORIES.FORMATS,
      'Les en-têtes sont reconnus'
    );
    const chkRawMissingHeaders = createCheck(
      'raw_missing_headers',
      CATEGORIES.FORMATS,
      'Les en-têtes requis sont présents'
    );
    const chkRawSchemaVersion = createCheck(
      'raw_schema_version',
      CATEGORIES.FORMATS,
      'La version du schéma est à jour'
    );
    const chkRawJournalAdds = createCheck(
      'raw_duplicate_payment_journal_adds',
      CATEGORIES.DOUBLONS,
      'Chaque paiement est créé une seule fois dans le journal'
    );
    const chkRawPaymentCounter = createCheck(
      'raw_payment_reference_counter',
      CATEGORIES.FORMATS,
      'Le compteur de références couvre les paiements existants'
    );

    const isNonEmpty = (value: unknown) =>
      value !== undefined && value !== null && String(value).trim() !== '';
    const idLocations = new Map<string, string[]>();
    for (const [sheetName, sheet] of Object.entries(rawSheets)) {
      const headers = sheet.headers || [];
      const headerWidth = headers.length;
      for (const [rowIndex, row] of sheet.rows.entries()) {
        const overflowIndex = row.findIndex(
          (value, index) => index >= headerWidth && isNonEmpty(value)
        );
        if (overflowIndex >= 0) {
          addIssue(
            chkRawShifted,
            erreur(
              CATEGORIES.FORMATS,
              `${sheetName}, ligne ${rowIndex + 2}: donnée présente après la dernière colonne d’en-tête`
            )
          );
        }
      }

      const allowedHeaders = knownHeaders[sheetName];
      const seenHeaders = new Set<string>();
      headers.forEach((rawHeader, index) => {
        const header = rawHeader.trim().toLowerCase();
        if (!header) return;
        if (seenHeaders.has(header)) {
          addIssue(
            chkRawDuplicateHeaders,
            avertissement(
              CATEGORIES.FORMATS,
              `${sheetName}: en-tête "${rawHeader}" dupliqué (colonne ${index + 1})`
            )
          );
        }
        seenHeaders.add(header);
        if (allowedHeaders && !allowedHeaders.has(header)) {
          addIssue(
            chkRawUnknownHeaders,
            avertissement(CATEGORIES.FORMATS, `${sheetName}: en-tête inconnu "${rawHeader}"`)
          );
        }
      });
      if (sheetName in raw.sheets) {
        const requiredHeaders = [
          ...(REQUIRED_COLUMNS[sheetName as keyof typeof REQUIRED_COLUMNS] || []),
          'id',
        ];
        requiredHeaders.forEach((header) => {
          if (!seenHeaders.has(header)) {
            addIssue(
              chkRawMissingHeaders,
              avertissement(
                CATEGORIES.FORMATS,
                `${sheetName}: en-tête requis "${header}" manquant`
              )
            );
          }
        });
      }

      for (const field of amountColumns[sheetName] || []) {
        const column = sheet.columns[field];
        if (column === undefined) continue;
        sheet.rows.forEach((row, rowIndex) => {
          const value = row[column];
          if (typeof value === 'string' && value.trim()) {
            addIssue(
              chkRawAmountText,
              avertissement(
                CATEGORIES.FORMATS,
                `${sheetName}, ligne ${rowIndex + 2}: le montant de "${field}" est stocké comme texte`
              )
            );
          }
        });
      }

      if (!(sheetName in amountColumns) && !(sheetName in raw.sheets)) continue;
      const idColumn = sheet.columns.id;
      sheet.rows.forEach((row, rowIndex) => {
        if (!row.some(isNonEmpty)) return;
        const id = idColumn === undefined ? '' : String(row[idColumn] ?? '').trim();
        const location = `${sheetName}, ligne ${rowIndex + 2}`;
        if (!id) {
          addIssue(
            chkRawMissingId,
            avertissement(CATEGORIES.FORMATS, `${location}: identifiant stable manquant`)
          );
          return;
        }
        idLocations.set(id, [...(idLocations.get(id) || []), location]);
      });
    }
    idLocations.forEach((locations, id) => {
      if (locations.length > 1) {
        addIssue(
          chkRawDuplicateId,
          erreur(CATEGORIES.DOUBLONS, `Identifiant "${id}" dupliqué dans ${locations.join(' et ')}`)
        );
      }
    });

    data.paiements.forEach((payment) => {
      if (!isValidPaiementID(payment.reference)) {
        addIssue(
          chkRawPaymentReference,
          erreur(CATEGORIES.FORMATS, `Paiement: référence invalide "${payment.reference}"`)
        );
      }
    });
    const paymentByReference = new Map(data.paiements.map((payment) => [payment.reference, payment]));
    data.prestations.forEach((prestation) => {
      const payment = paymentByReference.get(prestation.paiement_id || '');
      if (
        payment?.date_encaissement &&
        isStrictISODate(prestation.date) &&
        isStrictISODate(payment.date_encaissement) &&
        prestation.date > payment.date_encaissement
      ) {
        addIssue(
          chkRawDateOrder,
          avertissement(
            CATEGORIES.COHERENCE,
            `${prestationLabel(prestation)}: date postérieure à l’encaissement du paiement ${payment.reference}`
          )
        );
      }
    });
    if (raw.meta.schemaVersion !== raw.latestSchemaVersion) {
      addIssue(
        chkRawSchemaVersion,
        avertissement(
          CATEGORIES.FORMATS,
          `Version du schéma ${raw.meta.schemaVersion}, version attendue ${raw.latestSchemaVersion}`
        )
      );
    }

    const journalActionColumn = raw.journal.columns.action;
    const journalEntityColumn = raw.journal.columns.entite;
    const journalIdColumn = raw.journal.columns.identifiant;
    const paymentAddCounts = new Map<string, number>();
    raw.journal.rows.forEach((row) => {
      const action = String(row[journalActionColumn] ?? '').trim().toLowerCase();
      const entity = String(row[journalEntityColumn] ?? '').trim().toLowerCase();
      const reference = String(row[journalIdColumn] ?? '').trim();
      if (action === 'ajout' && entity === 'paiement' && reference) {
        paymentAddCounts.set(reference, (paymentAddCounts.get(reference) || 0) + 1);
      }
    });
    paymentAddCounts.forEach((count, reference) => {
      if (count > 1) {
        addIssue(
          chkRawJournalAdds,
          avertissement(
            CATEGORIES.DOUBLONS,
            `Paiement ${reference}: ${count} entrées AJOUT dans le journal`
          )
        );
      }
    });
    data.paiements.forEach((payment) => {
      if (
        isValidPaiementID(payment.reference) &&
        payment.reference > raw.meta.lastPaiementReference
      ) {
        addIssue(
          chkRawPaymentCounter,
          erreur(
            CATEGORIES.FORMATS,
            `Paiement ${payment.reference}: référence supérieure au compteur ${raw.meta.lastPaiementReference || '(vide)'}`
          )
        );
      }
    });

    allBuckets.push(
      chkRawAmountText,
      chkRawShifted,
      chkRawMissingId,
      chkRawDuplicateId,
      chkRawDateOrder,
      chkRawPaymentReference,
      chkRawDuplicateHeaders,
      chkRawUnknownHeaders,
      chkRawMissingHeaders,
      chkRawSchemaVersion,
      chkRawJournalAdds,
      chkRawPaymentCounter
    );
  }

  // ============================================
  // Fichiers Drive (factures / reçus) — only when checked
  // ============================================
  if (options?.fichiers || options?.inventaire) {
    const chkFichiers = createCheck(
      'fichiers_liens',
      CATEGORIES.FICHIERS,
      'Existence des factures et reçus (fichiers Drive)'
    );

    const statusLabels: Record<FileLinkResult['status'], string> = {
      ok: '',
      introuvable: 'est introuvable (fichier supprimé)',
      corbeille: 'est dans la corbeille',
      inaccessible: 'est inaccessible (droits insuffisants)',
      lien_invalide: '',
    };

    const chkFichiersNoms = createCheck(
      'fichiers_noms',
      CATEGORIES.FICHIERS,
      'Cohérence des noms de fichiers (référence du paiement)'
    );

    (options.fichiers || []).forEach((result) => {
      if (result.status === 'ok') return;
      const doc = result.kind === 'facture' ? 'la facture' : 'le reçu';
      const label =
        result.status === 'lien_invalide'
          ? `a un lien non reconnu : ${result.url}`
          : statusLabels[result.status];
      addIssue(
        chkFichiers,
        erreur(CATEGORIES.FICHIERS, `Paiement ${result.reference} (${result.client}): ${doc} ${label}`)
      );
    });

    (options.fichiers || []).forEach((result) => {
      if (!result.name) return; // non-ok statuses are handled by fichiers_liens
      const expectedPrefix = result.kind === 'facture' ? 'Facture' : 'Recu';
      const article = result.kind === 'facture' ? 'de la facture' : 'du reçu';
      const match = result.name.match(/^(Facture|Recu)_([^_]+)_/i);

      if (!match) {
        addIssue(
          chkFichiersNoms,
          avertissement(
            CATEGORIES.FICHIERS,
            `Paiement ${result.reference} (${result.client}): le nom ${article} « ${result.name} » n'est pas au format attendu (${expectedPrefix}_${result.reference}_…)`
          )
        );
        return;
      }

      if (match[1].toLowerCase() !== expectedPrefix.toLowerCase()) {
        addIssue(
          chkFichiersNoms,
          erreur(
            CATEGORIES.FICHIERS,
            `Paiement ${result.reference} (${result.client}): ${result.kind === 'facture' ? 'la colonne facture' : 'la colonne reçu'} pointe vers « ${result.name} », qui n'est pas ${result.kind === 'facture' ? 'une facture' : 'un reçu'}`
          )
        );
      }

      const refInName = match[2];
      if (refInName !== result.reference.trim()) {
        addIssue(
          chkFichiersNoms,
          erreur(
            CATEGORIES.FICHIERS,
            `Paiement ${result.reference} (${result.client}): ${result.kind === 'facture' ? 'la facture' : 'le reçu'} « ${result.name} » porte la référence ${refInName}`
          )
        );
      }
    });

    let orphelinsBucket: CheckBucket | undefined;
    if (options?.inventaire) {
      const chkOrphelins = createCheck(
        'fichiers_orphelins',
        CATEGORIES.FICHIERS,
        'Factures et reçus non rattachés à un paiement'
      );

      // Match by Drive file id — names/URLs can be edited by hand
      const linkedIds = new Set<string>();
      paiements.forEach((p) => {
        [p.facture, p.recu].forEach((url) => {
          if (url?.trim()) {
            const id = extractDriveFileId(url);
            if (id) linkedIds.add(id);
          }
        });
      });
      const paiementByRef = new Map(paiements.map((p) => [p.reference, p]));

      options.inventaire.missingFolders.forEach((kind) => {
        addIssue(
          chkOrphelins,
          avertissement(
            CATEGORIES.FICHIERS,
            `Dossier ${kind === 'facture' ? 'des factures' : 'des reçus'} absent de la configuration : inventaire impossible`
          )
        );
      });

      options.inventaire.files.forEach((f) => {
        if (linkedIds.has(f.id)) return;
        const loc = f.folderPath;

        if (f.mimeType === 'application/vnd.google-apps.document') {
          addIssue(
            chkOrphelins,
            avertissement(
              CATEGORIES.FICHIERS,
              `Document temporaire restant dans ${loc} : « ${f.name} » (génération interrompue ?)`
            )
          );
          return;
        }

        const match = f.name.match(/^(Facture|Recu)_([^_]+)_/i);
        if (!match) {
          addIssue(
            chkOrphelins,
            avertissement(
              CATEGORIES.FICHIERS,
              `Fichier « ${f.name} » dans ${loc} : nom non reconnu, aucun paiement ne le référence`
            )
          );
          return;
        }

        const refInName = match[2];
        const isFacture = match[1].toLowerCase() === 'facture';
        const label = isFacture ? 'Facture' : 'Reçu';
        const rattache = isFacture ? 'non rattachée' : 'non rattaché';
        const paiement = paiementByRef.get(refInName);

        if (paiement) {
          const linkedUrl = isFacture ? paiement.facture : paiement.recu;
          if (!linkedUrl?.trim()) {
            addIssue(
              chkOrphelins,
              avertissement(
                CATEGORIES.FICHIERS,
                `${label} « ${f.name} » (${loc}) ${rattache} : le paiement ${refInName} n'a pas de lien vers ${isFacture ? 'la facture' : 'le reçu'}`
              )
            );
          } else {
            addIssue(
              chkOrphelins,
              avertissement(
                CATEGORIES.FICHIERS,
                `${label} « ${f.name} » (${loc}) ${rattache} : le paiement ${refInName} pointe vers un autre fichier`
              )
            );
          }
        } else {
          addIssue(
            chkOrphelins,
            avertissement(
              CATEGORIES.FICHIERS,
              isFacture
                ? `Facture « ${f.name} » (${loc}) : le paiement ${refInName} n'existe plus dans la base (paiement supprimé après émission de la facture ?)`
                : `Reçu « ${f.name} » (${loc}) : le paiement ${refInName} n'existe plus dans la base`
            )
          );
        }
      });

      orphelinsBucket = chkOrphelins;
    }

    let emplacementBucket: CheckBucket | undefined;
    if (options?.fichiers && options?.inventaire) {
      const chkEmplacement = createCheck(
        'fichiers_emplacement',
        CATEGORIES.FICHIERS,
        'Emplacement des factures et reçus (Factures/année, Recus/année)'
      );

      const folders = options.inventaire.folders;
      const linkedIds = new Set<string>();
      paiements.forEach((p) => {
        [p.facture, p.recu].forEach((url) => {
          const id = url?.trim() ? extractDriveFileId(url) : null;
          if (id) linkedIds.add(id);
        });
      });

      // One candidate per distinct file id: linked ok results first, then
      // unlinked inventory files (temp docs excluded — already reported).
      interface Candidate {
        kind: 'facture' | 'recu';
        name: string;
        createdTime?: string;
        parentIds: string[];
        link?: FileLinkResult;
      }
      const candidates = new Map<string, Candidate>();

      (options.fichiers || []).forEach((result) => {
        if (result.status !== 'ok' || !result.parents) return;
        const id = extractDriveFileId(result.url);
        if (!id || candidates.has(id)) return;
        candidates.set(id, {
          kind: result.kind,
          name: result.name || result.url,
          createdTime: result.createdTime,
          parentIds: result.parents,
          link: result,
        });
      });

      (options.inventaire.files || []).forEach((f) => {
        if (linkedIds.has(f.id) || f.mimeType === 'application/vnd.google-apps.document') return;
        if (candidates.has(f.id)) return;
        const match = f.name.match(/^(Facture|Recu)_/i);
        const kind = match ? (match[1].toLowerCase() === 'facture' ? 'facture' : 'recu') : f.kind;
        candidates.set(f.id, {
          kind,
          name: f.name,
          createdTime: f.createdTime,
          parentIds: [f.parentId],
        });
      });

      candidates.forEach((c) => {
        if (!c.createdTime) return;
        const root = c.kind === 'facture' ? 'Factures' : 'Recus';
        const expectedPath = `${root}/${new Date(c.createdTime).getFullYear()}`;
        const parentPaths = c.parentIds
          .map((pid) => folders[pid]?.path)
          .filter((p): p is string => !!p);
        if (parentPaths.includes(expectedPath)) return;

        const label = `${c.kind === 'facture' ? 'La facture' : 'Le reçu'} « ${c.name} »`;
        const prefix = c.link ? `Paiement ${c.link.reference} (${c.link.client}): ` : '';
        const message =
          parentPaths.length === 0
            ? `${label} est hors des dossiers Factures et Recus du dépôt (attendu : ${expectedPath})`
            : `${label} est rangé${c.kind === 'facture' ? 'e' : ''} dans ${parentPaths[0]} (attendu : ${expectedPath})`;
        addIssue(chkEmplacement, avertissement(CATEGORIES.FICHIERS, `${prefix}${message}`));
      });

      emplacementBucket = chkEmplacement;
    }

    allBuckets.push(chkFichiers, chkFichiersNoms);
    if (orphelinsBucket) allBuckets.push(orphelinsBucket);
    if (emplacementBucket) allBuckets.push(emplacementBucket);
    categoryOrder.push(CATEGORIES.FICHIERS);
  }

  let passedChecks = 0;
  let errorCount = 0;
  let warningCount = 0;

  const checkResults: AuditCheckResult[] = allBuckets.map((bucket) => {
    const hasError = bucket.issues.some((i) => i.severity === 'erreur');
    const hasWarning = bucket.issues.some((i) => i.severity === 'avertissement');
    let status: 'succes' | 'avertissement' | 'erreur' = 'succes';

    if (hasError) {
      status = 'erreur';
    } else if (hasWarning) {
      status = 'avertissement';
    } else {
      passedChecks++;
    }

    bucket.issues.forEach((i) => {
      if (i.severity === 'erreur') errorCount++;
      else warningCount++;
    });

    return {
      id: bucket.id,
      categorie: bucket.categorie,
      title: bucket.title,
      status,
      issues: bucket.issues,
    };
  });

  const categories: AuditCategoryReport[] = categoryOrder.map((catName) => {
    const catChecks = checkResults.filter((c) => c.categorie === catName);
    const hasError = catChecks.some((c) => c.status === 'erreur');
    const hasWarning = catChecks.some((c) => c.status === 'avertissement');
    const status = hasError ? 'erreur' : hasWarning ? 'avertissement' : 'succes';

    return {
      categorie: catName,
      status,
      checks: catChecks,
    };
  });

  return {
    issues: flatIssues,
    categories,
    totalChecks: allBuckets.length,
    passedChecks,
    errorCount,
    warningCount,
  };
}

/**
 * Run all consistency checks on the database.
 * Returns the list of issues found (empty = database is consistent).
 */
export function auditDatabase(data: AuditData, options?: { fichiers?: FileLinkResult[] }): AuditIssue[] {
  return auditDatabaseReport(data, options).issues;
}

/**
 * Generate a standalone HTML document for the audit report.
 */
/** Escape text inserted into the audit HTML (messages contain client names, file names, URLs). */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function generateAuditHTML(report: AuditReport, repoName: string = 'Dépôt'): string {
  const nowStr = new Date().toLocaleString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

  const isPerfect = report.issues.length === 0;

  const categoriesHTML = report.categories.map((cat) => {
    const passedCount = cat.checks.filter((c) => c.status === 'succes').length;
    const catBadgeClass = cat.status === 'succes'
      ? 'badge-success'
      : cat.status === 'erreur'
      ? 'badge-danger'
      : 'badge-warning';
    const catBadgeLabel = cat.status === 'succes'
      ? 'Conforme'
      : cat.status === 'erreur'
      ? 'Erreur'
      : 'Avertissement';

    const checksHTML = cat.checks.map((check) => {
      const icon = check.status === 'succes' ? '✓' : check.status === 'erreur' ? '✕' : '⚠️';
      const iconClass = check.status === 'succes' ? 'icon-success' : check.status === 'erreur' ? 'icon-danger' : 'icon-warning';

      const issuesListHTML = check.issues.length > 0
        ? `<ul class="issue-list">
            ${check.issues.map((i) => `
              <li class="issue-item ${i.severity === 'erreur' ? 'issue-danger' : 'issue-warning'}">
                <span class="issue-bullet"></span>
                <span>${escapeHtml(i.message)}</span>
              </li>
            `).join('')}
          </ul>`
        : '';

      return `
        <div class="check-card">
          <div class="check-header">
            <span class="check-icon ${iconClass}">${icon}</span>
            <span class="check-title">${escapeHtml(check.title)}</span>
            ${check.status === 'succes' ? '<span class="status-ok">OK</span>' : ''}
          </div>
          ${issuesListHTML}
        </div>
      `;
    }).join('');

    return `
      <div class="category-block">
        <div class="category-header">
          <div>
            <h3 class="category-title">${escapeHtml(cat.categorie)}</h3>
            <span class="category-subtitle">(${passedCount}/${cat.checks.length} vérifications validées)</span>
          </div>
          <span class="badge ${catBadgeClass}">${catBadgeLabel}</span>
        </div>
        <div class="category-body">
          ${checksHTML}
        </div>
      </div>
    `;
  }).join('');

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <title>Rapport d'Audit JiCompta - ${repoName}</title>
  <style>
    :root {
      --primary: #2563eb;
      --success: #16a34a;
      --warning: #d97706;
      --danger: #dc2626;
      --bg: #f8fafc;
      --card-bg: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --text-muted: #64748b;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      padding: 32px 16px;
    }
    .container {
      max-width: 900px;
      margin: 0 auto;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 24px;
      padding-bottom: 16px;
      border-bottom: 2px solid var(--border);
    }
    .header-title h1 {
      font-size: 24px;
      font-weight: 700;
      color: var(--text);
    }
    .header-title p {
      font-size: 14px;
      color: var(--text-muted);
    }
    .banner {
      padding: 16px 20px;
      border-radius: 8px;
      margin-bottom: 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .banner-success { background: #f0fdf4; border: 1px solid #bbf7d0; color: #166534; }
    .banner-warning { background: #fffbeb; border: 1px solid #fef08a; color: #92400e; }
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 16px;
      margin-bottom: 24px;
    }
    .stat-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 16px;
      text-align: center;
    }
    .stat-val { font-size: 24px; font-weight: 700; }
    .stat-lbl { font-size: 13px; color: var(--text-muted); }
    .category-block {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      margin-bottom: 20px;
      overflow: hidden;
    }
    .category-header {
      background: #f1f5f9;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .category-title { font-size: 16px; font-weight: 600; }
    .category-subtitle { font-size: 12px; color: var(--text-muted); margin-left: 6px; }
    .badge {
      font-size: 12px;
      font-weight: 600;
      padding: 2px 10px;
      border-radius: 12px;
    }
    .badge-success { background: #dcfce7; color: #15803d; }
    .badge-warning { background: #fef3c7; color: #b45309; }
    .badge-danger { background: #fee2e2; color: #b91c1c; }
    .category-body { padding: 12px 16px; }
    .check-card { padding: 8px 0; border-bottom: 1px solid #f1f5f9; }
    .check-card:last-child { border-bottom: none; }
    .check-header { display: flex; align-items: center; gap: 8px; font-size: 14px; }
    .icon-success { color: var(--success); font-weight: bold; }
    .icon-danger { color: var(--danger); font-weight: bold; }
    .icon-warning { color: var(--warning); font-weight: bold; }
    .check-title { font-weight: 500; }
    .status-ok { font-size: 11px; background: #f0fdf4; color: #166534; padding: 2px 6px; border-radius: 4px; font-weight: 600; margin-left: auto; }
    .issue-list { margin-top: 6px; margin-left: 24px; list-style: none; }
    .issue-item { font-size: 13px; display: flex; align-items: flex-start; gap: 8px; margin-bottom: 4px; }
    .issue-danger { color: #991b1b; }
    .issue-warning { color: #92400e; }
    .issue-bullet { width: 6px; height: 6px; border-radius: 50%; margin-top: 6px; flex-shrink: 0; }
    .issue-danger .issue-bullet { background: var(--danger); }
    .issue-warning .issue-bullet { background: var(--warning); }
    .footer { text-align: center; font-size: 12px; color: var(--text-muted); margin-top: 32px; }
    @media print {
      body { padding: 0; background: #fff; }
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="header-title">
        <h1>Rapport d'Audit JiCompta</h1>
        <p>Dépôt : <strong>${escapeHtml(repoName)}</strong> &bull; Généré le ${nowStr}</p>
      </div>
    </div>

    <div class="banner ${isPerfect ? 'banner-success' : 'banner-warning'}">
      <div>
        <h2 style="font-size: 16px; font-weight: 700;">
          ${isPerfect ? '✓ Base de données 100% conforme' : '⚠️ Incohérences détectées dans la base de données'}
        </h2>
        <p style="font-size: 13px; margin-top: 2px;">
          ${report.passedChecks} sur ${report.totalChecks} contrôles de cohérence validés avec succès.
        </p>
      </div>
      <span class="badge ${isPerfect ? 'badge-success' : 'badge-warning'}">
        ${report.passedChecks}/${report.totalChecks} OK
      </span>
    </div>

    <div class="stats-grid">
      <div class="stat-card">
        <div class="stat-val" style="color: var(--primary);">${report.totalChecks}</div>
        <div class="stat-lbl">Contrôles effectués</div>
      </div>
      <div class="stat-card">
        <div class="stat-val" style="color: var(--success);">${report.passedChecks}</div>
        <div class="stat-lbl">Vérifications valides</div>
      </div>
      <div class="stat-card">
        <div class="stat-val" style="color: var(--danger);">${report.errorCount}</div>
        <div class="stat-lbl">Erreur(s)</div>
      </div>
      <div class="stat-card">
        <div class="stat-val" style="color: var(--warning);">${report.warningCount}</div>
        <div class="stat-lbl">Avertissement(s)</div>
      </div>
    </div>

    <div class="categories">
      ${categoriesHTML}
    </div>

    <div class="footer">
      JiCompta &bull; Rapport d'Audit &bull; ${nowStr}
    </div>
  </div>
</body>
</html>`;
}

/**
 * Open the generated audit report HTML in a new browser tab/window.
 */
export function openAuditReportInNewTab(report: AuditReport, repoName: string = 'Dépôt'): void {
  const html = generateAuditHTML(report, repoName);
  const win = window.open('', '_blank');
  if (win) {
    win.document.write(html);
    win.document.close();
  }
}
