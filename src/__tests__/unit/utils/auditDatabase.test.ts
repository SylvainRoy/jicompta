/**
 * Tests for the database audit
 */

import { describe, it, expect } from 'vitest';
import {
  auditDatabase,
  auditDatabaseReport,
  generateAuditHTML,
  type AuditData,
  type AuditOptions,
} from '@/utils/auditDatabase';
import type { Prestation, Paiement, Depense } from '@/types';

function baseData(): AuditData {
  const prestation: Prestation = {
    date: '2026-01-10',
    nom_client: 'Alice',
    type_prestation: 'Cours',
    montant: 50,
    paiement_id: '2601100001',
  };
  const paiement: Paiement = {
    reference: '2601100001',
    client: 'Alice',
    total: 50,
    date_encaissement: '2026-01-15',
    mode_encaissement: 'virement',
  };
  return {
    clients: [{ nom: 'Alice', email: 'alice@example.com' }],
    typesPrestations: [{ nom: 'Cours', montant_suggere: 50 }],
    prestations: [prestation],
    paiements: [paiement],
    depenses: [],
  };
}

function messages(data: AuditData): string[] {
  return auditDatabase(data).map((i) => i.message);
}

function rawAuditSnapshot(): NonNullable<AuditOptions['raw']> {
  const sheet = (headers: string[], rows: unknown[][]) => ({
    headers,
    columns: Object.fromEntries(
      headers.map((header, index) => [header.trim().toLowerCase(), index])
    ),
    rows,
  });
  const journalHeaders = [
    'timestamp', 'action', 'entite', 'identifiant', 'description', 'avant', 'apres',
  ];
  return {
    sheets: {
      Clients: sheet(
        ['nom', 'email', 'telephone', 'adresse', 'numero_siret', 'id'],
        [['Alice', 'alice@example.com', '', '', '', 'client-a']]
      ),
      TypeDePrestation: sheet(
        ['nom', 'montant_suggere', 'id'],
        [['Cours', 50, 'type-a']]
      ),
      Prestation: sheet(
        ['date', 'nom_client', 'type_prestation', 'montant', 'paiement_id', 'associatif', 'notes', 'id'],
        [['2026-01-10', 'Alice', 'Cours', 50, '2601100001', false, '', 'prestation-a']]
      ),
      Paiement: sheet(
        ['reference', 'client', 'total', 'date_encaissement', 'mode_encaissement', 'facture', 'recu', 'notes', 'id'],
        [['2601100001', 'Alice', 50, '2026-01-15', 'virement', '', '', '', 'payment-a']]
      ),
      Depense: sheet(
        ['date', 'compte', 'montant', 'description', 'id'],
        []
      ),
    },
    meta: { schemaVersion: 6, lastPaiementReference: '2601100001' },
    metaSheet: sheet(
      ['key', 'value'],
      [['schema_version', '6'], ['revision', '0'], ['last_paiement_reference', '2601100001']]
    ),
    journal: sheet(journalHeaders, []),
    latestSchemaVersion: 6,
  };
}

function setPrimaryPaymentReference(
  data: AuditData,
  raw: NonNullable<AuditOptions['raw']>,
  reference: string
): void {
  data.paiements[0].reference = reference;
  data.prestations[0].paiement_id = reference;
  raw.sheets.Paiement.rows[0][0] = reference;
  raw.sheets.Prestation.rows[0][4] = reference;
}

function setPaymentReferenceCounter(
  raw: NonNullable<AuditOptions['raw']>,
  reference: string
): void {
  raw.meta.lastPaiementReference = reference;
  raw.metaSheet.rows[2][1] = reference;
}

function getCheckIssues(
  data: AuditData,
  raw: NonNullable<AuditOptions['raw']>,
  checkId: string
) {
  return auditDatabaseReport(data, { raw }).categories
    .flatMap((category) => category.checks)
    .find((check) => check.id === checkId)?.issues ?? [];
}

describe('auditDatabase', () => {
  it('returns no issue for a consistent database', () => {
    expect(auditDatabase(baseData())).toEqual([]);
  });

  describe('références croisées', () => {
    it('detects a prestation referencing an unknown client', () => {
      const data = baseData();
      data.prestations[0].nom_client = 'Inconnu';
      expect(messages(data).join('\n')).toContain('le client "Inconnu" n\'existe pas');
    });

    it('detects a prestation referencing an unknown type', () => {
      const data = baseData();
      data.prestations[0].type_prestation = 'Massage';
      expect(messages(data).join('\n')).toContain('le type de prestation "Massage" n\'existe pas');
    });

    it('detects a prestation referencing an unknown payment', () => {
      const data = baseData();
      data.prestations[0].paiement_id = '9901010001';
      const msgs = messages(data).join('\n');
      expect(msgs).toContain('le paiement "9901010001" n\'existe pas');
      // The real payment is now orphaned too
      expect(msgs).toContain('aucune prestation ne lui est liée');
    });

    it('detects a payment referencing an unknown client', () => {
      const data = baseData();
      data.paiements[0].client = 'Inconnu';
      data.prestations[0].nom_client = 'Inconnu';
      expect(messages(data).join('\n')).toContain('Paiement 2601100001: le client "Inconnu" n\'existe pas');
    });

    it('detects an expense on an unknown account', () => {
      const data = baseData();
      const depense: Depense = { date: '2026-02-01', compte: 'Inconnu', montant: 10, description: 'Achat' };
      data.depenses.push(depense);
      expect(messages(data).join('\n')).toContain('le compte "Inconnu" n\'existe pas');
    });

    it('accepts an expense on "Mon compte"', () => {
      const data = baseData();
      data.depenses.push({ date: '2026-02-01', compte: 'Mon compte', montant: 10, description: 'Achat' });
      expect(auditDatabase(data)).toEqual([]);
    });

    it('detects a payment with no linked prestation', () => {
      const data = baseData();
      data.paiements.push({ reference: '2602010001', client: 'Alice', total: 30 });
      expect(messages(data).join('\n')).toContain('Paiement 2602010001');
      expect(messages(data).join('\n')).toContain('aucune prestation ne lui est liée');
    });
  });

  describe('doublons', () => {
    it('detects duplicate clients', () => {
      const data = baseData();
      data.clients.push({ nom: 'Alice', email: 'alice2@example.com' });
      expect(messages(data).join('\n')).toContain('Client "Alice" présent 2 fois');
    });

    it('detects duplicate types de prestation', () => {
      const data = baseData();
      data.typesPrestations.push({ nom: 'Cours', montant_suggere: 60 });
      expect(messages(data).join('\n')).toContain('Type de prestation "Cours" présent 2 fois');
    });

    it('detects duplicate payment references', () => {
      const data = baseData();
      data.paiements.push({ ...data.paiements[0] });
      expect(messages(data).join('\n')).toContain('Référence de paiement "2601100001" présente 2 fois');
    });

    it('detects the same prestation given twice on the same day', () => {
      const data = baseData();
      data.prestations.push({ ...data.prestations[0], paiement_id: undefined });
      const issues = auditDatabase(data);
      const dup = issues.find((i) => i.message.includes('présente 2 fois le 10/01/2026'));
      expect(dup).toBeDefined();
      expect(dup!.severity).toBe('erreur');
    });

    it('allows the same prestation type on the same day if notes differ', () => {
      const data = baseData();
      data.prestations[0].notes = 'Note A';
      data.prestations.push({ ...data.prestations[0], notes: 'Note B', paiement_id: undefined });
      expect(auditDatabase(data)).toEqual([]);
    });

    it('detects duplicate prestations if notes are identical or empty/undefined', () => {
      const data = baseData();
      data.prestations[0].notes = 'Note commune';
      data.prestations.push({ ...data.prestations[0], notes: 'Note commune ', paiement_id: undefined }); // space will be trimmed
      const issues = auditDatabase(data);
      const dup = issues.find((i) => i.message.includes('présente 2 fois le 10/01/2026'));
      expect(dup).toBeDefined();
      expect(dup!.severity).toBe('erreur');
    });

    it('allows the same prestation type on different days', () => {
      const data = baseData();
      data.prestations.push({ ...data.prestations[0], date: '2026-01-11', paiement_id: undefined });
      // Only the payment total mismatch should NOT appear (second prestation is unlinked)
      expect(auditDatabase(data)).toEqual([]);
    });

    it('flags duplicate expenses as a warning', () => {
      const data = baseData();
      const depense: Depense = { date: '2026-02-01', compte: 'Mon compte', montant: 10, description: 'Achat' };
      data.depenses.push(depense, { ...depense });
      const issues = auditDatabase(data);
      const dup = issues.find((i) => i.message.includes('Dépense "Achat"'));
      expect(dup).toBeDefined();
      expect(dup!.severity).toBe('avertissement');
    });
  });

  describe('cohérence des paiements', () => {
    it('detects a payment total not matching the sum of linked prestations', () => {
      const data = baseData();
      data.paiements[0].total = 60;
      expect(messages(data).join('\n')).toContain('total 60,00 € différent de la somme des prestations liées 50,00 €');
    });

    it('compares payment totals exactly in cents', () => {
      const data = baseData();
      data.prestations[0].montant = 0.1;
      data.prestations.push({ ...data.prestations[0], date: '2026-01-11', montant: 0.2 });
      data.paiements[0].total = 0.3;
      expect(auditDatabase(data)).toEqual([]);
    });

    it('detects a linked prestation belonging to another client', () => {
      const data = baseData();
      data.clients.push({ nom: 'Bob', email: 'bob@example.com' });
      data.prestations[0].nom_client = 'Bob';
      expect(messages(data).join('\n')).toContain('appartient à un autre client');
    });

    it('detects an associative prestation linked to a payment', () => {
      const data = baseData();
      data.prestations[0].associatif = true;
      expect(messages(data).join('\n')).toContain('ne peut pas être liée à un paiement');
    });

    it('warns when an encaissed payment has no mode', () => {
      const data = baseData();
      data.paiements[0].mode_encaissement = undefined;
      const issues = auditDatabase(data);
      expect(issues).toHaveLength(1);
      expect(issues[0].severity).toBe('avertissement');
      expect(issues[0].message).toContain('sans mode d\'encaissement');
    });
  });

  describe('formats et champs obligatoires', () => {
    it('detects an invalid prestation date', () => {
      const data = baseData();
      data.prestations[0].date = '10/01/2026';
      expect(messages(data).join('\n')).toContain('date invalide "10/01/2026"');
    });

    it('accepts a prestation date in the future without issue', () => {
      const data = baseData();
      data.prestations[0].date = '2099-01-10';
      expect(auditDatabase(data)).toEqual([]);
    });

    it('still warns about an expense date in the future', () => {
      const data = baseData();
      data.depenses.push({
        date: '2099-01-10',
        compte: 'Mon compte',
        montant: 10,
        description: 'Achat',
      });
      const future = auditDatabase(data).find((i) => i.message.includes('date dans le futur'));
      expect(future).toBeDefined();
      expect(future!.severity).toBe('avertissement');
    });

    it('detects a non-positive prestation amount', () => {
      const data = baseData();
      data.prestations[0].montant = 0;
      const msgs = messages(data).join('\n');
      expect(msgs).toContain('montant invalide (0)');
    });

    it('detects a missing client name', () => {
      const data = baseData();
      data.clients.push({ nom: '   ', email: '' });
      expect(messages(data).join('\n')).toContain('nom manquant');
    });

    it('warns about an invalid client email', () => {
      const data = baseData();
      data.clients[0].email = 'pas-un-email';
      const issues = auditDatabase(data);
      expect(issues).toHaveLength(1);
      expect(issues[0].severity).toBe('avertissement');
      expect(issues[0].message).toContain('email invalide');
    });

    it('detects an invalid expense amount', () => {
      const data = baseData();
      data.depenses.push({ date: '2026-02-01', compte: 'Mon compte', montant: -5, description: 'Achat' });
      expect(messages(data).join('\n')).toContain('Dépense "Achat": montant invalide (-5)');
    });

    it('reports non-finite amounts as unreadable', () => {
      const data = baseData();
      data.typesPrestations[0].montant_suggere = Number.NaN;
      data.prestations[0].montant = Number.NaN;
      data.paiements[0].total = Number.NaN;
      data.depenses.push({
        date: '2026-02-01',
        compte: 'Mon compte',
        montant: Number.NaN,
        description: 'Achat',
      });
      const unreadable = messages(data).filter((message) => message.includes('montant illisible'));
      expect(unreadable).toHaveLength(4);
    });
  });

  describe('comptes', () => {
    it('warns when an associative account has a negative balance', () => {
      const data = baseData();
      data.prestations.push({
        date: '2026-03-01',
        nom_client: 'Alice',
        type_prestation: 'Cours',
        montant: 20,
        associatif: true,
      });
      data.depenses.push({ date: '2026-03-02', compte: 'Alice', montant: 30, description: 'Achat matériel' });
      const issues = auditDatabase(data);
      const negative = issues.find((i) => i.message.includes('solde négatif'));
      expect(negative).toBeDefined();
      expect(negative!.severity).toBe('avertissement');
      expect(negative!.message).toContain('Compte "Alice"');
    });

    it('does not warn when the associative account balance is positive', () => {
      const data = baseData();
      data.prestations.push({
        date: '2026-03-01',
        nom_client: 'Alice',
        type_prestation: 'Cours',
        montant: 50,
        associatif: true,
      });
      data.depenses.push({ date: '2026-03-02', compte: 'Alice', montant: 30, description: 'Achat matériel' });
      expect(auditDatabase(data)).toEqual([]);
    });
  });

  describe('auditDatabaseReport', () => {
    it('returns full report with detailed checks listing when database is consistent', () => {
      const report = auditDatabaseReport(baseData());
      expect(report.issues).toEqual([]);
      expect(report.totalChecks).toBeGreaterThan(0);
      expect(report.passedChecks).toBe(report.totalChecks);
      expect(report.errorCount).toBe(0);
      expect(report.warningCount).toBe(0);

      // Verify all categories and checks are present with 'succes' status
      expect(report.categories.length).toBe(5);
      report.categories.forEach((cat) => {
        expect(cat.status).toBe('succes');
        expect(cat.checks.length).toBeGreaterThan(0);
        cat.checks.forEach((chk) => {
          expect(chk.status).toBe('succes');
          expect(chk.issues).toEqual([]);
          expect(chk.title).toBeTruthy();
        });
      });
    });

    it('provides non-empty descriptions and unique ids when all check groups are enabled', () => {
      const report = auditDatabaseReport(baseData(), {
        raw: rawAuditSnapshot(),
        fichiers: [],
        inventaire: { files: [], missingFolders: [], folders: {} },
      });
      const checks = report.categories.flatMap((category) => category.checks);
      const ids = checks.map((check) => check.id);

      expect(checks).toHaveLength(35);
      expect(new Set(ids).size).toBe(ids.length);
      checks.forEach((check) => expect(check.description.trim()).not.toBe(''));
    });

    it('identifies failing checks and categorizes them correctly in the report', () => {
      const data = baseData();
      // Introduce an invalid client reference and a duplicate client name
      data.prestations[0].nom_client = 'Inconnu';
      data.clients.push({ nom: 'Alice', email: 'alice2@example.com' });

      const report = auditDatabaseReport(data);
      expect(report.passedChecks).toBeLessThan(report.totalChecks);
      expect(report.errorCount).toBeGreaterThan(0);

      const refCat = report.categories.find((c) => c.categorie === 'Références croisées');
      expect(refCat?.status).toBe('erreur');

      const clientRefCheck = refCat?.checks.find((c) => c.id === 'ref_client');
      expect(clientRefCheck?.status).toBe('erreur');
      expect(clientRefCheck?.issues[0].message).toContain('le client "Inconnu" n\'existe pas');
    });

    it('has no Fichiers category and unchanged totals without the option', () => {
      const report = auditDatabaseReport(baseData());
      expect(report.categories.find((c) => c.categorie === 'Fichiers')).toBeUndefined();
      expect(report.totalChecks).toBe(20);
      expect(report.categories.length).toBe(5);
    });

    it('adds a Fichiers category with one erreur per non-ok result', () => {
      const fichiers = [
        { reference: '2601100001', client: 'Alice', kind: 'facture' as const, url: 'https://drive.google.com/file/d/aaaaaaaaaa/view', status: 'ok' as const },
        { reference: '2601100001', client: 'Alice', kind: 'recu' as const, url: 'https://drive.google.com/file/d/bbbbbbbbbb/view', status: 'introuvable' as const },
        { reference: '2601100002', client: 'Bob', kind: 'facture' as const, url: 'https://drive.google.com/file/d/cccccccccc/view', status: 'corbeille' as const },
        { reference: '2601100003', client: 'Bob', kind: 'facture' as const, url: 'https://drive.google.com/file/d/dddddddddd/view', status: 'inaccessible' as const },
        { reference: '2601100004', client: 'Bob', kind: 'facture' as const, url: 'https://example.com/x', status: 'lien_invalide' as const },
      ];

      const report = auditDatabaseReport(baseData(), { fichiers });

      const fichiersCat = report.categories.find((c) => c.categorie === 'Fichiers');
      expect(fichiersCat).toBeDefined();
      expect(fichiersCat?.status).toBe('erreur');
      const check = fichiersCat?.checks.find((c) => c.id === 'fichiers_liens');
      expect(check?.status).toBe('erreur');
      expect(check?.issues).toHaveLength(4);
      expect(check?.issues.map((i) => i.message)).toEqual([
        'Paiement 2601100001 (Alice): le reçu est introuvable (fichier supprimé)',
        'Paiement 2601100002 (Bob): la facture est dans la corbeille',
        'Paiement 2601100003 (Bob): la facture est inaccessible (droits insuffisants)',
        'Paiement 2601100004 (Bob): la facture a un lien non reconnu : https://example.com/x',
      ]);
      expect(report.errorCount).toBe(4);
      expect(report.totalChecks).toBe(22);
    });

    it('marks the Fichiers check as succes when all links are ok', () => {
      const report = auditDatabaseReport(baseData(), {
        fichiers: [
          { reference: '2601100001', client: 'Alice', kind: 'facture' as const, url: 'u', status: 'ok' as const },
        ],
      });
      const check = report.categories
        .find((c) => c.categorie === 'Fichiers')
        ?.checks.find((c) => c.id === 'fichiers_liens');
      expect(check?.status).toBe('succes');
      expect(report.errorCount).toBe(0);
    });

    it('checks file names against the paiement reference (fichiers_noms)', () => {
      const result = (
        kind: 'facture' | 'recu',
        name: string,
        reference = '2601100001'
      ) => ({
        reference,
        client: 'Alice',
        kind,
        url: 'https://drive.google.com/file/d/aaaaaaaaaa/view',
        status: 'ok' as const,
        name,
      });

      const namesOf = (fichiers: ReturnType<typeof result>[]) =>
        auditDatabaseReport(baseData(), { fichiers }).categories
          .find((c) => c.categorie === 'Fichiers')!
          .checks.find((c) => c.id === 'fichiers_noms')!;

      // Matching name → check succes
      expect(namesOf([result('facture', 'Facture_2601100001_Alice.pdf')]).status).toBe('succes');
      // Case-insensitive prefix
      expect(namesOf([result('facture', 'facture_2601100001_X.pdf')]).status).toBe('succes');
      // Client name with underscores is not checked
      expect(namesOf([result('facture', 'Facture_2601100001_Dupont_SARL.pdf')]).status).toBe('succes');
      // Old 9-digit references
      expect(
        namesOf([result('facture', 'Facture_250924007_X.pdf', '250924007')]).status
      ).toBe('succes');

      // Wrong reference → erreur
      const wrongRef = namesOf([result('facture', 'Facture_9999999999_Alice.pdf')]);
      expect(wrongRef.status).toBe('erreur');
      expect(wrongRef.issues.map((i) => i.message)).toEqual([
        'Paiement 2601100001 (Alice): la facture « Facture_9999999999_Alice.pdf » porte la référence 9999999999',
      ]);

      // Recu file in the facture column → erreur
      const wrongKind = namesOf([result('facture', 'Recu_2601100001_Alice.pdf')]);
      expect(wrongKind.issues.map((i) => i.message)).toEqual([
        "Paiement 2601100001 (Alice): la colonne facture pointe vers « Recu_2601100001_Alice.pdf », qui n'est pas une facture",
      ]);

      // Both wrong → 2 erreurs
      const both = namesOf([result('recu', 'Facture_9999999999_Alice.pdf')]);
      expect(both.issues.map((i) => i.message)).toEqual([
        "Paiement 2601100001 (Alice): la colonne reçu pointe vers « Facture_9999999999_Alice.pdf », qui n'est pas un reçu",
        'Paiement 2601100001 (Alice): le reçu « Facture_9999999999_Alice.pdf » porte la référence 9999999999',
      ]);

      // Unexpected name format → avertissement
      const weird = namesOf([result('facture', 'Copie de facture.pdf')]);
      expect(weird.status).toBe('avertissement');
      expect(weird.issues.map((i) => i.message)).toEqual([
        "Paiement 2601100001 (Alice): le nom de la facture « Copie de facture.pdf » n'est pas au format attendu (Facture_2601100001_…)",
      ]);

      // Results without a name are skipped
      const skipped = namesOf([
        { reference: '2601100001', client: 'Alice', kind: 'facture' as const, url: 'u', status: 'introuvable' as const },
      ]);
      expect(skipped.status).toBe('succes');
    });

    it('warns about repository files not linked from any paiement (fichiers_orphelins)', () => {
      const file = (name: string, mimeType = 'application/pdf', id = name) => ({
        id, name, mimeType, kind: 'facture' as const, folderPath: 'Factures/2026', parentId: 'folder-2026',
      });
      const orphelins = (
        inventaire: {
          files: ReturnType<typeof file>[];
          missingFolders: ('facture' | 'recu')[];
          folders?: Record<string, { path: string; kind: 'facture' | 'recu' }>;
        },
        data = baseData()
      ) =>
        auditDatabaseReport(data, { fichiers: [], inventaire: { folders: {}, ...inventaire } }).categories
          .find((c) => c.categorie === 'Fichiers')!
          .checks.find((c) => c.id === 'fichiers_orphelins')!;

      // a) leftover temp Google Doc
      const doc = orphelins({
        files: [file('Modèle de Facture (copie)', 'application/vnd.google-apps.document')],
        missingFolders: [],
      });
      expect(doc.issues.map((i) => i.message)).toEqual([
        'Document temporaire restant dans Factures/2026 : « Modèle de Facture (copie) » (génération interrompue ?)',
      ]);
      expect(doc.issues[0].severity).toBe('avertissement');

      // b) unrecognized name
      const weird = orphelins({ files: [file('brouillon.pdf')], missingFolders: [] });
      expect(weird.issues.map((i) => i.message)).toEqual([
        'Fichier « brouillon.pdf » dans Factures/2026 : nom non reconnu, aucun paiement ne le référence',
      ]);

      // c) reference matches a paiement, column empty → no link message
      const noLink = orphelins({ files: [file('Facture_2601100001_Alice.pdf')], missingFolders: [] });
      expect(noLink.issues.map((i) => i.message)).toEqual([
        "Facture « Facture_2601100001_Alice.pdf » (Factures/2026) non rattachée : le paiement 2601100001 n'a pas de lien vers la facture",
      ]);

      // c-bis) column points at ANOTHER file
      const dataOther = baseData();
      dataOther.paiements[0].facture = 'https://drive.google.com/file/d/other-file-id/view';
      const other = orphelins(
        { files: [file('Facture_2601100001_Alice.pdf', 'application/pdf', 'file-orphan-001')], missingFolders: [] },
        dataOther
      );
      expect(other.issues.map((i) => i.message)).toEqual([
        'Facture « Facture_2601100001_Alice.pdf » (Factures/2026) non rattachée : le paiement 2601100001 pointe vers un autre fichier',
      ]);

      // d) reference matches no paiement (Facture vs Reçu wording)
      const gone = orphelins({ files: [file('Facture_9999999999_Alice.pdf')], missingFolders: [] });
      expect(gone.issues.map((i) => i.message)).toEqual([
        "Facture « Facture_9999999999_Alice.pdf » (Factures/2026) : le paiement 9999999999 n'existe plus dans la base (paiement supprimé après émission de la facture ?)",
      ]);
      const goneRecu = orphelins({
        files: [{ ...file('Recu_9999999999_Alice.pdf'), kind: 'recu' as const, folderPath: 'Recus/2026' }],
        missingFolders: [],
      });
      expect(goneRecu.issues.map((i) => i.message)).toEqual([
        "Reçu « Recu_9999999999_Alice.pdf » (Recus/2026) : le paiement 9999999999 n'existe plus dans la base",
      ]);

      // missingFolders message
      const missing = orphelins({ files: [], missingFolders: ['recu'] });
      expect(missing.issues.map((i) => i.message)).toEqual([
        'Dossier des reçus absent de la configuration : inventaire impossible',
      ]);

      // A file linked via a hand-made open?id= URL is NOT reported
      const dataLinked = baseData();
      dataLinked.paiements[0].facture = 'https://drive.google.com/open?id=file-linked-01';
      const linked = orphelins(
        { files: [file('Facture_2601100001_Alice.pdf', 'application/pdf', 'file-linked-01')], missingFolders: [] },
        dataLinked
      );
      expect(linked.status).toBe('succes');
      expect(linked.issues).toEqual([]);

      // totalChecks: 20 + liens + noms + orphelins + emplacement (fichiers + inventaire)
      const report = auditDatabaseReport(baseData(), {
        fichiers: [],
        inventaire: { files: [], missingFolders: [], folders: {} },
      });
      expect(report.totalChecks).toBe(24);
    });

    it('checks that factures and reçus sit in the right year folder (fichiers_emplacement)', () => {
      const folders = {
        'factures-root': { path: 'Factures', kind: 'facture' as const },
        'factures-2025': { path: 'Factures/2025', kind: 'facture' as const },
        'factures-2026': { path: 'Factures/2026', kind: 'facture' as const },
        'recus-root': { path: 'Recus', kind: 'recu' as const },
        'recus-2026': { path: 'Recus/2026', kind: 'recu' as const },
      };
      const invFile = (
        name: string,
        parentId: string,
        kind: 'facture' | 'recu' = 'facture',
        createdTime = '2026-06-15T10:00:00Z'
      ) => ({
        id: `inv-${name}`,
        name,
        mimeType: 'application/pdf',
        kind,
        folderPath: folders[parentId as keyof typeof folders]?.path || '',
        parentId,
        createdTime,
      });
      const link = (
        id: string,
        kind: 'facture' | 'recu' = 'facture',
        extra: Record<string, unknown> = {}
      ) => ({
        reference: '2601100001',
        client: 'Alice',
        kind,
        url: `https://drive.google.com/file/d/${id}/view`,
        status: 'ok' as const,
        name: `${kind === 'facture' ? 'Facture' : 'Recu'}_2601100001_Alice.pdf`,
        ...extra,
      });
      const emplacement = (
        fichiers: ReturnType<typeof link>[],
        files: ReturnType<typeof invFile>[] = [],
        data = baseData()
      ) =>
        auditDatabaseReport(data, {
          fichiers,
          inventaire: { files, missingFolders: [], folders },
        }).categories
          .find((c) => c.categorie === 'Fichiers')!
          .checks.find((c) => c.id === 'fichiers_emplacement')!;

      // Linked facture in Factures/2026 created in 2026 → OK
      expect(
        emplacement([link('file-ok-00000001', 'facture', { parents: ['factures-2026'], createdTime: '2026-06-15T10:00:00Z' })]).status
      ).toBe('succes');

      // Wrong year folder
      expect(
        emplacement([link('file-2025-000001', 'facture', { parents: ['factures-2025'], createdTime: '2026-06-15T10:00:00Z' })])
          .issues.map((i) => i.message)
      ).toEqual([
        'Paiement 2601100001 (Alice): La facture « Facture_2601100001_Alice.pdf » est rangée dans Factures/2025 (attendu : Factures/2026)',
      ]);

      // Facture inside Recus/2026
      expect(
        emplacement([link('file-wrongroot1', 'facture', { parents: ['recus-2026'], createdTime: '2026-06-15T10:00:00Z' })])
          .issues.map((i) => i.message)
      ).toEqual([
        'Paiement 2601100001 (Alice): La facture « Facture_2601100001_Alice.pdf » est rangée dans Recus/2026 (attendu : Factures/2026)',
      ]);

      // Reçu directly in the Recus root
      expect(
        emplacement([
          link('file-recu-00001', 'recu', {
            name: 'Recu_2601100001_Alice.pdf',
            parents: ['recus-root'],
            createdTime: '2026-06-15T10:00:00Z',
          }),
        ]).issues.map((i) => i.message)
      ).toEqual([
        'Paiement 2601100001 (Alice): Le reçu « Recu_2601100001_Alice.pdf » est rangé dans Recus (attendu : Recus/2026)',
      ]);

      // Linked file outside the repository (parent not in folders)
      expect(
        emplacement([link('file-out-000001', 'facture', { parents: ['some-other-folder'], createdTime: '2026-06-15T10:00:00Z' })])
          .issues.map((i) => i.message)
      ).toEqual([
        'Paiement 2601100001 (Alice): La facture « Facture_2601100001_Alice.pdf » est hors des dossiers Factures et Recus du dépôt (attendu : Factures/2026)',
      ]);

      // Two parents, one correct → OK
      expect(
        emplacement([link('file-multi-0001', 'facture', { parents: ['some-other', 'factures-2026'], createdTime: '2026-06-15T10:00:00Z' })]).status
      ).toBe('succes');

      // Same id linked from two paiements → one warning only
      const dup = [
        link('file-dup-000001', 'facture', { parents: ['factures-2025'], createdTime: '2026-06-15T10:00:00Z' }),
        { ...link('file-dup-000001', 'facture', { parents: ['factures-2025'], createdTime: '2026-06-15T10:00:00Z' }), reference: '2601100002' },
      ];
      expect(emplacement(dup).issues).toHaveLength(1);

      // Unlinked inventory file in the wrong year → warning without paiement prefix
      expect(
        emplacement([], [invFile('Facture_9999999999_Alice.pdf', 'factures-2025')])
          .issues.map((i) => i.message)
      ).toEqual([
        'La facture « Facture_9999999999_Alice.pdf » est rangée dans Factures/2025 (attendu : Factures/2026)',
      ]);

      // Temp Google Doc, missing createdTime and non-ok links are skipped
      const skipped = emplacement(
        [
          link('file-skip-00001', 'facture', { status: 'introuvable' }),
          link('file-skip-00002', 'facture', { parents: ['factures-2025'] }), // no createdTime
        ],
        [
          {
            ...invFile('Modèle (copie)', 'factures-2025'),
            mimeType: 'application/vnd.google-apps.document',
          },
        ]
      );
      expect(skipped.status).toBe('succes');

      // Without fichiers or inventaire → no check at all
      expect(
        auditDatabaseReport(baseData()).categories.find((c) => c.categorie === 'Fichiers')
      ).toBeUndefined();
      expect(
        auditDatabaseReport(baseData(), {
          inventaire: { files: [], missingFolders: [], folders },
        }).categories
          .find((c) => c.categorie === 'Fichiers')!
          .checks.find((c) => c.id === 'fichiers_emplacement')
      ).toBeUndefined();
    });
  });

  describe('raw spreadsheet checks', () => {
    it('accepts consistent raw data without new issues', () => {
      const report = auditDatabaseReport(baseData(), { raw: rawAuditSnapshot() });
      expect(report.issues).toEqual([]);
    });

    it('warns when an amount cell is stored as text', () => {
      const raw = rawAuditSnapshot();
      raw.sheets.Prestation.rows[0][3] = '50';
      expect(
        auditDatabaseReport(baseData(), { raw }).issues.some(
          (issue) => issue.message.includes('stocké comme texte')
        )
      ).toBe(true);
    });

    it('reports non-empty cells beyond a sheet header width as errors', () => {
      const raw = rawAuditSnapshot();
      raw.sheets.Prestation.rows[0].push('shifted');
      const issue = auditDatabaseReport(baseData(), { raw }).issues.find(
        (item) => item.message.includes('dernière colonne d’en-tête')
      );
      expect(issue?.severity).toBe('erreur');
    });

    it('warns when a non-empty entity has no stable ID', () => {
      const raw = rawAuditSnapshot();
      raw.sheets.Prestation.rows[0][7] = '';
      const issue = auditDatabaseReport(baseData(), { raw }).issues.find(
        (item) => item.message.includes('identifiant stable manquant')
      );
      expect(issue?.severity).toBe('avertissement');
    });

    it('reports duplicate stable IDs as errors', () => {
      const raw = rawAuditSnapshot();
      raw.sheets.TypeDePrestation.rows[0][2] = 'client-a';
      const issue = auditDatabaseReport(baseData(), { raw }).issues.find(
        (item) => item.message.includes('Identifiant "client-a" dupliqué')
      );
      expect(issue?.severity).toBe('erreur');
    });

    it('does not report an encaissement warning for a later prestation date', () => {
      const data = baseData();
      const raw = rawAuditSnapshot();
      data.prestations[0].date = '2026-01-16';
      raw.sheets.Prestation.rows[0][0] = '2026-01-16';
      const report = auditDatabaseReport(data, { raw });
      const checks = report.categories.flatMap((category) => category.checks);

      expect(report.issues.some((issue) => issue.message.includes('encaissement'))).toBe(false);
      expect(checks.some((check) => check.id === 'raw_prestation_payment_date')).toBe(false);
    });

    it('rejects payment references that fail the payment ID validator', () => {
      const data = baseData();
      data.paiements[0].reference = '2613010001';
      const issue = auditDatabaseReport(data, { raw: rawAuditSnapshot() }).issues.find(
        (item) => item.message.includes('référence invalide')
      );
      expect(issue?.severity).toBe('erreur');
    });

    it('accepts a legacy reference when its prestation is linked consistently', () => {
      const data = baseData();
      const raw = rawAuditSnapshot();
      setPrimaryPaymentReference(data, raw, '260212020');

      expect(getCheckIssues(data, raw, 'raw_payment_reference')).toEqual([]);
    });

    it.each(['26021202000', 'ABC'])('rejects invalid payment reference %s', (reference) => {
      const data = baseData();
      const raw = rawAuditSnapshot();
      setPrimaryPaymentReference(data, raw, reference);

      const issues = getCheckIssues(data, raw, 'raw_payment_reference');
      expect(issues).toHaveLength(1);
      expect(issues[0].severity).toBe('erreur');
    });

    it('ignores a legacy reference when checking the current payment counter', () => {
      const data = baseData();
      const raw = rawAuditSnapshot();
      setPrimaryPaymentReference(data, raw, '260212020');
      setPaymentReferenceCounter(raw, '2602120001');

      expect(getCheckIssues(data, raw, 'raw_payment_reference_counter')).toEqual([]);
    });

    it('still rejects a current reference beyond the payment counter', () => {
      const data = baseData();
      const raw = rawAuditSnapshot();
      setPrimaryPaymentReference(data, raw, '2602130001');
      setPaymentReferenceCounter(raw, '2602120001');

      const issues = getCheckIssues(data, raw, 'raw_payment_reference_counter');
      expect(issues).toHaveLength(1);
      expect(issues[0].severity).toBe('erreur');
    });

    it('warns on duplicate headers', () => {
      const raw = rawAuditSnapshot();
      raw.sheets.Prestation.headers?.push('MONTANT');
      const issue = auditDatabaseReport(baseData(), { raw }).issues.find(
        (item) => item.message.includes('en-tête "MONTANT" dupliqué')
      );
      expect(issue?.severity).toBe('avertissement');
    });

    it('warns on unknown headers', () => {
      const raw = rawAuditSnapshot();
      raw.sheets.Prestation.headers?.push('custom_field');
      const issue = auditDatabaseReport(baseData(), { raw }).issues.find(
        (item) => item.message.includes('en-tête inconnu "custom_field"')
      );
      expect(issue?.severity).toBe('avertissement');
    });

    it('warns when the schema version is not current', () => {
      const raw = rawAuditSnapshot();
      raw.meta.schemaVersion = 5;
      const issue = auditDatabaseReport(baseData(), { raw }).issues.find(
        (item) => item.message.includes('Version du schéma 5')
      );
      expect(issue?.severity).toBe('avertissement');
    });

    it('warns when a payment has more than one AJOUT journal entry', () => {
      const raw = rawAuditSnapshot();
      const row = ['2026-01-15T12:00:00Z', 'AJOUT', 'Paiement', '2601100001', '', '', ''];
      raw.journal.rows.push(row, [...row]);
      const issue = auditDatabaseReport(baseData(), { raw }).issues.find(
        (item) => item.message.includes('2 entrées AJOUT dans le journal')
      );
      expect(issue?.severity).toBe('avertissement');
    });

    it('rejects a payment reference beyond the stored counter', () => {
      const raw = rawAuditSnapshot();
      raw.meta.lastPaiementReference = '2601100000';
      const issue = auditDatabaseReport(baseData(), { raw }).issues.find(
        (item) => item.message.includes('supérieure au compteur')
      );
      expect(issue?.severity).toBe('erreur');
    });
  });
});


describe('generateAuditHTML', () => {
  const report = auditDatabaseReport({
    clients: [{ nom: 'Client <img src=x onerror=alert(1)>', email: 'pas-un-email' }],
    typesPrestations: [],
    prestations: [],
    paiements: [],
    depenses: [],
  })

  it('has no print button', () => {
    const html = generateAuditHTML(report, 'Dépôt')
    expect(html).not.toContain('<button')
    expect(html).not.toContain('window.print()')
  })

  it('escapes issue messages and the repository name', () => {
    const html = generateAuditHTML(report, 'Dépôt <b>x</b>')
    expect(report.issues.some((i) => i.message.includes('<img'))).toBe(true)
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('Dépôt &lt;b&gt;x&lt;/b&gt;')
  })

  it('shows descriptions before issues only for checks that are not successful', () => {
    const data = baseData()
    data.prestations[0].type_prestation = 'Inconnu'
    const failingReport = auditDatabaseReport(data)
    const checks = failingReport.categories.flatMap((category) => category.checks)
    const failingCheck = checks.find((check) => check.id === 'ref_type')!
    const passingCheck = checks.find((check) => check.id === 'fmt_client')!
    const html = generateAuditHTML(failingReport)
    const descriptionIndex = html.indexOf(failingCheck.description.replaceAll("'", '&#039;'))
    const issueIndex = html.indexOf('Inconnu')

    expect(failingCheck.status).toBe('erreur')
    expect(descriptionIndex).toBeGreaterThanOrEqual(0)
    expect(issueIndex).toBeGreaterThan(descriptionIndex)
    expect(html).not.toContain(passingCheck.description.replaceAll("'", '&#039;'))
  })

  it('escapes check descriptions before adding them to the HTML report', () => {
    const description = '<img src=x onerror=alert(1)>'
    const categories = report.categories.map((category) => ({
      ...category,
      checks: category.checks.map((check) =>
        check.id === 'fmt_client' ? { ...check, description } : check
      ),
    }))
    const html = generateAuditHTML({ ...report, categories })

    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).not.toContain('<img src=x onerror=alert(1)>')
  })
})
