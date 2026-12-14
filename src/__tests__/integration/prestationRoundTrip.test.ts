import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { server } from '../mocks/server';
import { SheetsEmulator } from '../mocks/sheetsEmulator';
import { mockConfig } from '../mocks/data';
import { API_LIMITS, STORAGE_KEYS } from '@/constants';
import { addPrestation, deletePrestation } from '@/services/mutations';
import { clearColumnMapCache, loadSnapshot, setRetryBaseDelay } from '@/services/googleSheets';

const CLIENTS = ['nom', 'email', 'telephone', 'adresse', 'numero_siret', 'id'];
const TYPES = ['nom', 'montant_suggere', 'id'];
const PRESTATIONS = [
  'date',
  'nom_client',
  'type_prestation',
  'montant',
  'paiement_id',
  'associatif',
  'notes',
  'id',
];
const PAIEMENTS = [
  'reference',
  'client',
  'total',
  'date_encaissement',
  'mode_encaissement',
  'facture',
  'recu',
  'notes',
  'id',
];
const JOURNAL = ['timestamp', 'action', 'entite', 'identifiant', 'description', 'avant', 'apres'];

function seedAuthAndConfig(): void {
  localStorage.setItem(
    STORAGE_KEYS.AUTH_USER,
    JSON.stringify({ email: 'test@example.com', name: 'Test', accessToken: 'tok-123' })
  );
  localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, 'tok-123');
  localStorage.setItem('jicompta_token_expires_at', String(Date.now() + 3_600_000));
  localStorage.setItem('jicompta_config', JSON.stringify(mockConfig));
}

let emulator: SheetsEmulator;

beforeEach(() => {
  clearColumnMapCache();
  setRetryBaseDelay(0);
  seedAuthAndConfig();
  emulator = new SheetsEmulator();
  emulator.setSheet('Clients', CLIENTS, [['Client A', '', '', '', '', 'client-a']]);
  emulator.setSheet('TypeDePrestation', TYPES, [['Conseil', 100, 'type-a']]);
  emulator.setSheet('Prestation', PRESTATIONS, [
    ['2026-04-08', 'Client A', 'Conseil', 100, '', false, '', 'prestation-a'],
  ]);
  emulator.setSheet('Paiement', PAIEMENTS, []);
  emulator.setSheet('Depense', ['date', 'compte', 'montant', 'description', 'id'], []);
  emulator.setSheet('Journal', JOURNAL, []);
  emulator.setSheet('_Meta', ['key', 'value'], [
    ['schema_version', '6'],
    ['revision', '0'],
    ['last_paiement_reference', ''],
  ]);
  server.use(...emulator.handlers());
});

afterEach(() => setRetryBaseDelay(API_LIMITS.RETRY_DELAY));

describe('transaction-backed prestation writes', () => {
  it('inserts a readable row starting at column A with appendCells and a generated entity ID', async () => {
    emulator.setAppendColumnShift(5);
    const initial = await loadSnapshot({ forWrite: true });
    const outcome = await addPrestation({
      date: '2026-04-10',
      nom_client: 'Client A',
      type_prestation: 'Conseil',
      montant: 125,
      associatif: false,
      notes: 'première mission',
    }, true);

    expect(emulator.batchUpdateCalls).toHaveLength(1);
    expect(emulator.raw('Prestation')[2][0]).toBe('2026-04-10');
    expect(emulator.raw('Prestation')[2].slice(0, 8)).toEqual([
      '2026-04-10',
      'Client A',
      'Conseil',
      125,
      '',
      false,
      'première mission',
      expect.any(String),
    ]);
    expect(outcome.snapshot.prestations).toHaveLength(2);
    expect(outcome.snapshot.prestations[1].id).toBeTruthy();
    expect(initial.meta.revision).toBe(0);
    expect(outcome.snapshot.meta.revision).toBe(1);
  });

  it('keeps an addition readable after a soft-deleted row', async () => {
    emulator.setSheet('Prestation', PRESTATIONS, [
      ['2026-04-08', 'Client A', 'Conseil', 100, '', false, '', 'prestation-a'],
      ['2026-04-09', 'Client A', 'Conseil', 50, '', false, '', 'prestation-b'],
    ]);
    clearColumnMapCache();
    const snapshot = await loadSnapshot({ forWrite: true });

    await deletePrestation(snapshot.prestations[0], false);
    await addPrestation({
      date: '2026-04-10',
      nom_client: 'Client A',
      type_prestation: 'Conseil',
      montant: 125,
      associatif: false,
    }, false);

    expect(emulator.raw('Prestation')[1].slice(0, 8)).toEqual(Array(8).fill(''));
    expect(emulator.raw('Prestation')[2][0]).toBe('2026-04-09');
    expect(emulator.raw('Prestation')[3][0]).toBe('2026-04-10');
    const refreshed = await loadSnapshot();
    expect(refreshed.prestations.map((prestation) => prestation.id)).toEqual([
      'prestation-b',
      expect.any(String),
    ]);
  });

  it('keeps sequential additions readable', async () => {
    await addPrestation({
      date: '2026-04-10',
      nom_client: 'Client A',
      type_prestation: 'Conseil',
      montant: 125,
      associatif: false,
    }, false);
    await addPrestation({
      date: '2026-04-11',
      nom_client: 'Client A',
      type_prestation: 'Conseil',
      montant: 150,
      associatif: false,
    }, false);

    const refreshed = await loadSnapshot();
    expect(refreshed.prestations.map((prestation) => prestation.date)).toEqual([
      '2026-04-08',
      '2026-04-10',
      '2026-04-11',
    ]);
    expect(emulator.batchUpdateCalls).toHaveLength(2);
  });

  it('clears a prestation atomically without shifting later rows', async () => {
    emulator.setSheet('Prestation', PRESTATIONS, [
      ['2026-04-08', 'Client A', 'Conseil', 100, '', false, '', 'prestation-a'],
      ['2026-04-09', 'Client A', 'Conseil', 50, '', false, '', 'prestation-b'],
    ]);
    clearColumnMapCache();
    const snapshot = await loadSnapshot({ forWrite: true });

    const outcome = await deletePrestation(snapshot.prestations[0], true);

    expect(emulator.raw('Prestation')[1].slice(0, 8)).toEqual(Array(8).fill(''));
    expect(emulator.raw('Prestation')[2][0]).toBe('2026-04-09');
    expect(outcome.snapshot.prestations).toHaveLength(1);
    expect(outcome.snapshot.prestations[0].id).toBe('prestation-b');
    expect(outcome.snapshot.meta.revision).toBe(1);
  });
});
