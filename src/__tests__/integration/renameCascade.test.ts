import { beforeEach, describe, expect, it } from 'vitest';
import { server } from '../mocks/server';
import { SheetsEmulator } from '../mocks/sheetsEmulator';
import { mockConfig } from '../mocks/data';
import { STORAGE_KEYS } from '@/constants';
import { updateTypePrestation } from '@/services/mutations';
import { clearColumnMapCache, loadSnapshot } from '@/services/googleSheets';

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

function seedAuthAndConfig(): void {
  localStorage.setItem(
    STORAGE_KEYS.AUTH_USER,
    JSON.stringify({ email: 'test@example.com', name: 'Test', accessToken: 'tok-123' })
  );
  localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, 'tok-123');
  localStorage.setItem('jicompta_token_expires_at', String(Date.now() + 3_600_000));
  localStorage.setItem('jicompta_config', JSON.stringify(mockConfig));
}

describe('transaction-backed rename cascades', () => {
  beforeEach(() => {
    clearColumnMapCache();
    seedAuthAndConfig();
    const emulator = new SheetsEmulator();
    emulator.setSheet('Clients', CLIENTS, [['Client A', '', '', '', '', 'client-a']]);
    emulator.setSheet('TypeDePrestation', TYPES, [['Conseil', 100, 'type-a']]);
    emulator.setSheet('Prestation', PRESTATIONS, [
      ['2026-04-08', 'Client A', 'Conseil', 100, '', false, '', 'prestation-a'],
      ['2026-04-09', 'Client A', ' conseil ', 50, '', false, '', 'prestation-b'],
    ]);
    emulator.setSheet('Paiement', PAIEMENTS, []);
    emulator.setSheet('Depense', ['date', 'compte', 'montant', 'description', 'id'], []);
    emulator.setSheet('Journal', [
      'timestamp',
      'action',
      'entite',
      'identifiant',
      'description',
      'avant',
      'apres',
    ], []);
    emulator.setSheet('_Meta', ['key', 'value'], [
      ['schema_version', '7'],
      ['revision', '0'],
      ['last_paiement_reference', ''],
    ]);
    server.use(...emulator.handlers());
  });

  it('renames a type and cascades to normalized prestation references in one batch', async () => {
    const snapshot = await loadSnapshot({ forWrite: true });
    const outcome = await updateTypePrestation(
      snapshot.typesPrestations[0],
      { ...snapshot.typesPrestations[0], nom: '  Formation  ' },
      false
    );

    expect(outcome.result).toEqual({ prestations: 2 });
    expect(outcome.snapshot.typesPrestations[0].nom).toBe('Formation');
    expect(outcome.snapshot.prestations.map((prestation) => prestation.type_prestation)).toEqual([
      'Formation',
      'Formation',
    ]);
  });
});
