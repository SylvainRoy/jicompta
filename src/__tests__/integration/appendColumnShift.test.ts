import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { server } from '../mocks/server';
import { SheetsEmulator } from '../mocks/sheetsEmulator';
import { mockConfig } from '../mocks/data';
import { API_LIMITS, STORAGE_KEYS } from '@/constants';
import { addClient } from '@/services/mutations';
import { clearColumnMapCache, getClients, setRetryBaseDelay } from '@/services/googleSheets';

beforeEach(() => {
  clearColumnMapCache();
  setRetryBaseDelay(0);
  localStorage.clear();
  localStorage.setItem(
    STORAGE_KEYS.AUTH_USER,
    JSON.stringify({ email: 'test@example.com', name: 'Test', accessToken: 'tok-123' })
  );
  localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, 'tok-123');
  localStorage.setItem('jicompta_token_expires_at', String(Date.now() + 3_600_000));
  localStorage.setItem('jicompta_config', JSON.stringify(mockConfig));
});

afterEach(() => setRetryBaseDelay(API_LIMITS.RETRY_DELAY));

describe('append column-shift bug', () => {
  it('keeps new rows in column A and visible despite the legacy append shift', async () => {
    const emulator = new SheetsEmulator();
    emulator.setSheet('Clients', ['nom', 'email', 'telephone', 'adresse', 'numero_siret', 'id'], [
      ['Client A', 'a@example.fr', '', '', '', 'client-a'],
    ]);
    emulator.setSheet('TypeDePrestation', ['nom', 'montant_suggere', 'id'], [['Conseil', 100, 'type-a']]);
    emulator.setSheet('Prestation', [
      'date',
      'nom_client',
      'type_prestation',
      'montant',
      'paiement_id',
      'associatif',
      'notes',
      'id',
    ], []);
    emulator.setSheet('Paiement', [
      'reference',
      'client',
      'total',
      'date_encaissement',
      'mode_encaissement',
      'facture',
      'recu',
      'notes',
      'id',
    ], []);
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
    emulator.setAppendColumnShift(5);
    server.use(...emulator.handlers());

    await addClient({ nom: 'Client B', email: 'b@example.fr' }, true);

    expect(emulator.raw('Clients')[2][0]).toBe('Client B');
    expect((await getClients()).data.map((client) => client.nom)).toContain('Client B');
  });
});
