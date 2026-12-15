import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '../mocks/server';
import { SheetsEmulator } from '../mocks/sheetsEmulator';
import { mockConfig } from '../mocks/data';
import { API_LIMITS, STORAGE_KEYS } from '@/constants';
import {
  clearEnvironmentCache,
  LATEST_SCHEMA_VERSION,
  previewBackup,
  restoreFromBackup,
  runMigrations,
} from '@/services/googleSetup';
import { clearColumnMapCache, setRetryBaseDelay } from '@/services/googleSheets';

const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE_BASE = 'https://www.googleapis.com/drive/v3';
const BACKUP_ID = 'backup-source';
const CLIENT_HEADERS = ['nom', 'email', 'telephone', 'adresse', 'numero_siret', 'id'];
const TYPE_HEADERS = ['nom', 'montant_suggere', 'id'];
const PRESTATION_HEADERS = [
  'date', 'nom_client', 'type_prestation', 'montant', 'paiement_id', 'associatif', 'notes', 'id',
];
const PAIEMENT_HEADERS = [
  'reference', 'client', 'total', 'date_encaissement', 'mode_encaissement', 'facture', 'recu', 'notes', 'id',
];
const DEPENSE_HEADERS = ['date', 'compte', 'montant', 'description', 'id'];
const JOURNAL_HEADERS = [
  'timestamp', 'action', 'entite', 'identifiant', 'description', 'avant', 'apres',
];

type SheetValues = Record<string, (string | number | boolean)[][]>;

function seedAuthAndConfig() {
  localStorage.setItem(STORAGE_KEYS.AUTH_USER, JSON.stringify({
    email: 'test@example.com',
    name: 'Test',
    accessToken: 'tok-123',
  }));
  localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, 'tok-123');
  localStorage.setItem('jicompta_token_expires_at', String(Date.now() + 3_600_000));
  localStorage.setItem('jicompta_config', JSON.stringify(mockConfig));
}

function currentSheets(emulator: SheetsEmulator) {
  emulator.setSheet('Clients', CLIENT_HEADERS, [
    ['Current Client', 'current@example.fr', '', '', '', 'current-client'],
  ]);
  emulator.setSheet('TypeDePrestation', TYPE_HEADERS, [['Current Type', 10, 'current-type']]);
  emulator.setSheet('Prestation', PRESTATION_HEADERS, [
    ['2026-06-01', 'Current Client', 'Current Type', 10, '', false, '', 'current-prestation'],
  ]);
  emulator.setSheet('Paiement', PAIEMENT_HEADERS, [
    ['2606020002', 'Current Client', 10, '2026-06-02', 'virement', '', '', '', 'current-payment'],
  ]);
  emulator.setSheet('Depense', DEPENSE_HEADERS, [
    ['2026-06-02', 'Mon compte', 5, 'Current expense', 'current-expense'],
  ]);
  emulator.setSheet('Journal', JOURNAL_HEADERS, [
    ['2026-06-02T12:00:00Z', 'AJOUT', 'Client', 'Current Client', 'Existing journal row', '', ''],
  ]);
  emulator.setSheet('_Meta', ['key', 'value'], [
    ['schema_version', '6'],
    ['environment', 'production'],
    ['revision', '4'],
    ['last_paiement_reference', '2606020002'],
    ['safe_mode', 'false'],
  ]);
}

function backupSheets(legacy = false): SheetValues {
  const idHeaders = (headers: string[]) => legacy ? headers : [...headers, 'id'];
  const id = (value: string) => legacy ? [] : [value];
  const clientHeaders = idHeaders(['nom', 'email', 'telephone', 'adresse', 'numero_siret']);
  const typeHeaders = idHeaders(['nom', 'montant_suggere']);
  const prestationHeaders = idHeaders([
    'date', 'nom_client', 'type_prestation', 'montant', 'paiement_id', 'associatif', 'notes',
  ]);
  const paiementHeaders = idHeaders([
    'reference', 'client', 'total', 'date_encaissement', 'mode_encaissement', 'facture', 'recu', 'notes',
  ]);
  const depenseHeaders = idHeaders(['date', 'compte', 'montant', 'description']);
  const version = legacy ? '5' : '6';
  const journalAdds = [
    ['2026-06-10T10:00:00Z', 'AJOUT', 'Paiement', '2606010001', 'Created', '', ''],
    ['2026-06-10T10:01:00Z', 'AJOUT', 'Paiement', '2606010001', 'Created again', '', ''],
  ];
  return {
    Clients: [
      clientHeaders,
      ['Backup Client', 'backup@example.fr', '', '', '', ...id('backup-client')],
    ],
    TypeDePrestation: [
      typeHeaders,
      ['Conseil', 89.95, ...id('backup-type')],
    ],
    Prestation: [
      prestationHeaders,
      ['2026-06-01', 'Backup Client', 'Conseil', 89.95, '2606010001', false, 'decimal', ...id('backup-prestation')],
    ],
    Paiement: [
      paiementHeaders,
      ['2606010001', 'Backup Client', 89.95, '2026-06-10', 'virement', '', '', '', ...id('backup-payment')],
    ],
    Depense: [
      depenseHeaders,
      ['2026-06-03', 'Mon compte', 25.5, 'Backup expense', ...id('backup-expense')],
    ],
    Journal: [JOURNAL_HEADERS, ...journalAdds, ['2026-06-10T10:02:00Z', 'AJOUT', 'Client', 'Backup Only', 'Not restored', '', '']],
    _Meta: [
      ['key', 'value'],
      ['schema_version', version],
      ['environment', 'staging'],
      ...(legacy ? [] : [['revision', '2']]),
      ['last_paiement_reference', '2606030001'],
      ['safe_mode', 'true'],
    ],
  };
}

function installEmulator(
  emulator: SheetsEmulator,
  source: SheetValues,
  afterSafetyCopy?: () => void
) {
  let backupCopies = 0;
  server.use(...emulator.handlers());
  server.use(
    http.get(`${SHEETS_BASE}/:id`, ({ params }) => {
      if (params.id !== BACKUP_ID) return undefined;
      return HttpResponse.json({
        sheets: Object.keys(source).map((title) => ({ properties: { title } })),
      });
    }),
    http.get(/\/v4\/spreadsheets\/[^/]+\/values:batchGet$/, ({ request }) => {
      const url = new URL(request.url);
      const id = url.pathname.match(/\/spreadsheets\/([^/]+)\/values:batchGet$/)?.[1];
      if (id !== BACKUP_ID) return undefined;
      const valueRanges = url.searchParams.getAll('ranges').map((range) => ({
        range,
        values: source[range] || [],
      }));
      return HttpResponse.json({ valueRanges });
    }),
    http.post(`${DRIVE_BASE}/files/:id/copy`, async () => {
      backupCopies++;
      afterSafetyCopy?.();
      return HttpResponse.json({
        id: `safety-backup-${backupCopies}`,
        createdTime: '2026-06-11T12:00:00Z',
      });
    })
  );
  return () => backupCopies;
}

describe('safe backup restore', () => {
  let emulator: SheetsEmulator;
  let getBackupCopies: () => number;

  beforeEach(() => {
    seedAuthAndConfig();
    clearColumnMapCache();
    clearEnvironmentCache();
    setRetryBaseDelay(0);
    emulator = new SheetsEmulator();
    currentSheets(emulator);
    getBackupCopies = installEmulator(emulator, backupSheets());
  });

  afterEach(() => {
    server.resetHandlers();
    clearColumnMapCache();
    clearEnvironmentCache();
    setRetryBaseDelay(API_LIMITS.RETRY_DELAY);
  });

  it('previews parsed backup counts and reports duplicate payment journal additions', async () => {
    const preview = await previewBackup(BACKUP_ID);

    expect(preview.schemaVersion).toBe(6);
    expect(preview.counts).toEqual({
      clients: 1,
      typesPrestations: 1,
      prestations: 1,
      paiements: 1,
      depenses: 1,
    });
    expect(preview.report.issues.some((issue) => issue.message.includes('2 entrées AJOUT'))).toBe(true);
  });

  it('checks environment access for both the live repository and backup', async () => {
    const source = backupSheets();
    source._Meta[2][1] = 'production';
    getBackupCopies = installEmulator(emulator, source);
    server.use(
      http.get(`${SHEETS_BASE}/${BACKUP_ID}/values/:range*`, () =>
        HttpResponse.json({ values: source._Meta })
      )
    );

    await expect(previewBackup(BACKUP_ID, 'localhost')).rejects.toThrow(
      /Accès réservé exclusivement au domaine/
    );
    await expect(
      restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId, 'localhost')
    ).rejects.toThrow(/Accès réservé exclusivement au domaine/);
    expect(getBackupCopies()).toBe(0);

    const meta = emulator.raw('_Meta');
    meta.find((row) => row[0] === 'environment')![1] = 'staging';
    emulator.setSheet('_Meta', meta[0] as string[], meta.slice(1));
    clearEnvironmentCache(mockConfig.spreadsheetId);

    await expect(previewBackup(BACKUP_ID, 'localhost')).rejects.toThrow(
      /Accès réservé exclusivement au domaine/
    );
    await expect(
      restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId, 'localhost')
    ).rejects.toThrow(/Accès réservé exclusivement au domaine/);
    expect(getBackupCopies()).toBe(0);
  });

  it('rejects a future-schema backup before creating a safety copy or writing', async () => {
    const source = backupSheets();
    source._Meta[1][1] = String(LATEST_SCHEMA_VERSION + 1);
    getBackupCopies = installEmulator(emulator, source);

    await expect(
      restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId)
    ).rejects.toThrow("Cette sauvegarde utilise un schéma plus récent. Mettez l'application à jour.");

    expect(getBackupCopies()).toBe(0);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('rejects a current-schema backup missing a required column in preview and restore', async () => {
    const source = backupSheets();
    const montantIndex = source.Prestation[0].indexOf('montant');
    source.Prestation[0].splice(montantIndex, 1);
    source.Prestation[1].splice(montantIndex, 1);
    getBackupCopies = installEmulator(emulator, source);
    const error =
      'Sauvegarde corrompue : la colonne "montant" est absente de la feuille "Prestation" pour le schéma 6.';

    await expect(previewBackup(BACKUP_ID)).rejects.toThrow(error);
    await expect(
      restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId)
    ).rejects.toThrow(error);

    expect(getBackupCopies()).toBe(0);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('restores exact value types atomically, keeps current metadata, and appends only a restore journal entry', async () => {
    const safetyBackup = await restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId);

    expect(safetyBackup.id).toBe('safety-backup-1');
    expect(getBackupCopies()).toBe(1);
    expect(emulator.batchUpdateCalls).toHaveLength(1);
    expect(emulator.raw('Prestation')[1][3]).toBe(89.95);
    expect(typeof emulator.raw('Prestation')[1][3]).toBe('number');
    expect(emulator.raw('Prestation')[1][5]).toBe(false);
    expect(typeof emulator.raw('Prestation')[1][5]).toBe('boolean');
    expect(emulator.raw('Paiement')[1][2]).toBe(89.95);
    const meta = emulator.raw('_Meta');
    const valueFor = (key: string) => meta.find((row) => row[0] === key)?.[1];
    expect(valueFor('schema_version')).toBe('6');
    expect(valueFor('revision')).toBe('5');
    expect(valueFor('last_paiement_reference')).toBe('2606030001');
    expect(valueFor('environment')).toBe('production');
    expect(valueFor('safe_mode')).toBe('false');
    const journal = emulator.raw('Journal');
    expect(journal).toHaveLength(3);
    expect(journal[1][3]).toBe('Current Client');
    expect(journal[2][4]).toContain(`Restauration de la sauvegarde ${BACKUP_ID}`);
    expect(journal[2][4]).toContain('sauvegarde de sécurité');
    expect(journal.some((row) => row[3] === 'Backup Only')).toBe(false);
  });

  it('restores when live business headers are damaged', async () => {
    emulator.setSheet(
      'Prestation',
      ['date', 'nom_client', 'type_prestation', 'paiement_id', 'associatif', 'notes', 'id'],
      [['2026-06-01', 'Current Client', 'Current Type', '', false, '', 'current-prestation']]
    );

    await restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId);

    expect(emulator.raw('Prestation')[0].slice(0, PRESTATION_HEADERS.length)).toEqual(PRESTATION_HEADERS);
    expect(emulator.raw('Prestation')[1][3]).toBe(89.95);
    expect(emulator.batchUpdateCalls).toHaveLength(1);
  });

  it('leaves current data unchanged when the restore batch fails and still creates a safety backup', async () => {
    const before = emulator.raw('Clients');
    emulator.failNextBatchUpdate(503);

    await expect(restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId)).rejects.toThrow(
      /Sheets API error: 503/
    );

    expect(getBackupCopies()).toBe(1);
    expect(emulator.raw('Clients')).toEqual(before);
  });

  it('keeps the safety backup and aborts when the live revision changes before the write', async () => {
    const updateRevision = () => {
      const meta = emulator.raw('_Meta');
      meta.find((row) => row[0] === 'revision')![1] = '5';
      emulator.setSheet('_Meta', meta[0] as string[], meta.slice(1));
    };
    getBackupCopies = installEmulator(emulator, backupSheets(), updateRevision);

    await expect(
      restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId)
    ).rejects.toThrow('La base a été modifiée pendant la restauration. Réessayez.');

    expect(getBackupCopies()).toBe(1);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('clears data rows but keeps the current header for sheets missing from a backup', async () => {
    const source = backupSheets();
    delete source.Depense;
    source._Meta[1][1] = '0';
    getBackupCopies = installEmulator(emulator, source);

    await restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId);

    expect(emulator.raw('Depense')[0]).toEqual(DEPENSE_HEADERS);
    expect(emulator.raw('Depense')[1].every((value) => value === '')).toBe(true);
    expect(getBackupCopies()).toBe(1);
  });

  it('rejects a missing tab introduced by the backup schema before restore', async () => {
    const source = backupSheets();
    delete source.Depense;
    getBackupCopies = installEmulator(emulator, source);

    await expect(previewBackup(BACKUP_ID)).rejects.toThrow(/Sauvegarde corrompue.*Depense/);
    await expect(
      restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId)
    ).rejects.toThrow(/Sauvegarde corrompue.*Depense/);

    expect(getBackupCopies()).toBe(0);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('restores an older schema and migrations rebuild complete headers and IDs', async () => {
    getBackupCopies = installEmulator(emulator, backupSheets(true));
    await restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId);

    expect(emulator.raw('Clients')[0].slice(0, 5)).toEqual([
      'nom', 'email', 'telephone', 'adresse', 'numero_siret',
    ]);
    expect(emulator.raw('Clients')[0].slice(5).every((value) => value === '')).toBe(true);
    expect(emulator.raw('_Meta').find((row) => row[0] === 'schema_version')?.[1]).toBe('5');

    await runMigrations(mockConfig.spreadsheetId);

    expect(emulator.raw('Clients')[0].filter(Boolean)).toEqual(CLIENT_HEADERS);
    expect(emulator.raw('TypeDePrestation')[0].filter(Boolean)).toEqual(TYPE_HEADERS);
    expect(emulator.raw('Prestation')[0].filter(Boolean)).toEqual(PRESTATION_HEADERS);
    expect(emulator.raw('Paiement')[0].filter(Boolean)).toEqual(PAIEMENT_HEADERS);
    expect(emulator.raw('Depense')[0].filter(Boolean)).toEqual(DEPENSE_HEADERS);
    expect(emulator.raw('Clients')[1][5]).toBeTruthy();
    expect(emulator.raw('_Meta').find((row) => row[0] === 'schema_version')?.[1]).toBe(String(LATEST_SCHEMA_VERSION));
    expect(getBackupCopies()).toBe(2);
  });

  it('previews and restores pre-v3 backups with later columns before migrating them', async () => {
    const source = backupSheets(true);
    source._Meta[1][1] = '2';
    source.Prestation[0] = source.Prestation[0].filter((header) => header !== 'notes');
    source.Prestation[1] = source.Prestation[1].filter((_, index) => index !== 6);
    source.Paiement[0] = source.Paiement[0].filter((header) => header !== 'notes');
    source.Paiement[1] = source.Paiement[1].filter((_, index) => index !== 7);
    getBackupCopies = installEmulator(emulator, source);

    const preview = await previewBackup(BACKUP_ID);
    expect(preview.report.issues.some(
      (issue) => issue.message.includes('Prestation: en-tête requis "notes" manquant')
    )).toBe(true);
    expect(preview.report.issues.some(
      (issue) => issue.message.includes('Prestation: en-tête requis "id" manquant')
    )).toBe(true);

    await restoreFromBackup(BACKUP_ID, mockConfig.spreadsheetId);

    expect(emulator.raw('Prestation')[0].slice(0, source.Prestation[0].length)).toEqual(source.Prestation[0]);
    expect(emulator.raw('Prestation')[1].slice(0, source.Prestation[1].length)).toEqual(source.Prestation[1]);
    expect(emulator.raw('Paiement')[0].slice(0, source.Paiement[0].length)).toEqual(source.Paiement[0]);
    expect(emulator.raw('_Meta').find((row) => row[0] === 'schema_version')?.[1]).toBe('2');

    await runMigrations(mockConfig.spreadsheetId);

    expect(emulator.raw('Prestation')[0].filter(Boolean)).toEqual(PRESTATION_HEADERS);
    expect(emulator.raw('Paiement')[0].filter(Boolean)).toEqual(PAIEMENT_HEADERS);
    expect(emulator.raw('Prestation')[1][7]).toBeTruthy();
  });
});
