import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '../mocks/server';
import { SheetsEmulator } from '../mocks/sheetsEmulator';
import { mockConfig } from '../mocks/data';
import { API_LIMITS, STORAGE_KEYS } from '@/constants';
import {
  addClient,
  addDepense,
  addPaiement,
  addPrestation,
  addTypePrestation,
  deleteClient,
  deleteDepense,
  deletePaiement,
  deletePrestation,
  deleteTypePrestation,
  DocumentAlreadyExistsError,
  setPaiementDocument,
  updatePaiement,
  updateClient,
  updatePrestation,
  updateTypePrestation,
} from '@/services/mutations';
import {
  CommittedRefreshError,
  runTransaction,
  StaleDataError,
  TransactionRejectedError,
} from '@/services/transaction';
import { clearColumnMapCache, loadSnapshot, setRetryBaseDelay } from '@/services/googleSheets';
import { JOURNAL_COLUMNS } from '@/services/journal';

const CLIENT_HEADERS = ['nom', 'email', 'telephone', 'adresse', 'numero_siret', 'id'];
const TYPE_HEADERS = ['nom', 'montant_suggere', 'id'];
const PRESTATION_HEADERS = [
  'date',
  'nom_client',
  'type_prestation',
  'montant',
  'paiement_id',
  'associatif',
  'notes',
  'id',
];
const PAIEMENT_HEADERS = [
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
const DEPENSE_HEADERS = ['date', 'compte', 'montant', 'description', 'id'];
const JOURNAL_HEADERS = [...JOURNAL_COLUMNS];

type Cell = string | number | boolean;
type Row = Cell[];
type SeedOptions = {
  prestations?: Row[];
  paiements?: Row[];
  lastReference?: string;
  prestationHeaders?: string[];
  paiementHeaders?: string[];
};

function seedAuthAndConfig(): void {
  localStorage.setItem(
    STORAGE_KEYS.AUTH_USER,
    JSON.stringify({ email: 'test@example.com', name: 'Test', accessToken: 'tok-123' })
  );
  localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, 'tok-123');
  localStorage.setItem('jicompta_token_expires_at', String(Date.now() + 3_600_000));
  localStorage.setItem('jicompta_config', JSON.stringify(mockConfig));
}

function paymentRow(
  reference: string,
  client: string,
  total: number,
  date: string,
  id: string,
  notes = ''
): Row {
  return [reference, client, total, date, date ? 'virement' : '', '', '', notes, id];
}

function seedSheets(
  emulator: SheetsEmulator,
  options: SeedOptions = {}
): void {
  emulator.setSheet('Clients', CLIENT_HEADERS, [
    ['Client A', 'client@example.fr', '', '', '', 'client-a'],
  ]);
  emulator.setSheet('TypeDePrestation', TYPE_HEADERS, [['Conseil', 100, 'type-a']]);
  emulator.setSheet(
    'Prestation',
    options.prestationHeaders || PRESTATION_HEADERS,
    options.prestations || [
      ['2026-04-08', 'Client A', 'Conseil', 100, '', false, '', 'prestation-a'],
    ]
  );
  emulator.setSheet(
    'Paiement',
    options.paiementHeaders || PAIEMENT_HEADERS,
    options.paiements || []
  );
  emulator.setSheet('Depense', DEPENSE_HEADERS, []);
  emulator.setSheet('Journal', JOURNAL_HEADERS, []);
  emulator.setSheet('_Meta', ['key', 'value'], [
    ['schema_version', '7'],
    ['revision', '0'],
    ['last_paiement_reference', options.lastReference || ''],
  ]);
}

function resetSheets(options: SeedOptions = {}): void {
  clearColumnMapCache();
  emulator = new SheetsEmulator();
  seedSheets(emulator, options);
  server.use(...emulator.handlers());
}

let emulator: SheetsEmulator;

beforeEach(() => {
  localStorage.clear();
  clearColumnMapCache();
  setRetryBaseDelay(0);
  seedAuthAndConfig();
  emulator = new SheetsEmulator();
  seedSheets(emulator);
  server.use(...emulator.handlers());
});

afterEach(() => {
  setRetryBaseDelay(API_LIMITS.RETRY_DELAY);
  vi.useRealTimers();
});

describe('atomic transactions', () => {
  it('creates a payment, links every selected prestation, and advances revision in one batch', async () => {
    const snapshot = await loadSnapshot({ forWrite: true });
    const outcome = await addPaiement(
      { client: 'Client A', notes: 'Mission' },
      [snapshot.prestations[0]],
      true
    );

    expect(emulator.batchUpdateCalls).toHaveLength(1);
    const requests = emulator.batchUpdateCalls[0].requests as {
      appendCells?: { sheetId: number };
    }[];
    expect(requests.filter((request) => request.appendCells)).toHaveLength(3);
    const journal = emulator.raw('Journal').slice(1);
    expect(journal.map((row) => row[8])).toEqual(['ACTION', 'DETAIL', 'DETAIL']);
    expect(new Set(journal.map((row) => row[7]))).toEqual(new Set([journal[0][7]]));
    expect(journal[0].slice(9, 14)).toEqual(['Créer un paiement', 'Paiement', 'OK', 1, 'test@example.com']);
    expect(emulator.raw('Paiement')).toHaveLength(2);
    expect(emulator.raw('Paiement')[1][0]).toMatch(/^\d{10}$/);
    expect(emulator.raw('Prestation')[1][4]).toBe(emulator.raw('Paiement')[1][0]);
    expect(emulator.raw('_Meta')[2][1]).toBe(1);
    expect(outcome.snapshot.meta.revision).toBe(1);
    expect(outcome.result).toBe(emulator.raw('Paiement')[1][0]);
  });

  it('does not reuse a deleted payment reference when the counter is from a later day', async () => {
    vi.setSystemTime(new Date(2026, 3, 8, 12));
    resetSheets({ lastReference: '2604090009' });
    const firstSnapshot = await loadSnapshot({ forWrite: true });
    const firstPayment = await addPaiement(
      { client: 'Client A' },
      [firstSnapshot.prestations[0]],
      false
    );

    expect(firstPayment.result).toBe('2604080001');
    await deletePaiement(firstPayment.snapshot.paiements[0], false);

    const refreshed = await loadSnapshot({ forWrite: true });
    const nextPayment = await addPaiement(
      { client: 'Client A' },
      [refreshed.prestations[0]],
      false
    );

    expect(nextPayment.result).toBe('2604080002');
    expect(emulator.raw('Journal')
      .filter((row) => row[1] === 'AJOUT' && row[2] === 'Paiement' && row[8] === 'ACTION')
      .map((row) => row[3])).toEqual(['2604080001', '2604080002']);
  });

  it('rolls back a payment and all prestation links when the atomic batch is rejected', async () => {
    const snapshot = await loadSnapshot({ forWrite: true });
    let attemptedActionId: unknown;
    emulator.beforeRequest(async (request) => {
      if (!request.url.endsWith(':batchUpdate')) return;
      const { requests } = await request.clone().json() as { requests: {
        appendCells?: { rows: { values: { userEnteredValue?: { stringValue?: string } }[] }[] };
      }[] };
      attemptedActionId ??= requests.find((item) =>
        item.appendCells?.rows[0].values[8]?.userEnteredValue?.stringValue === 'ACTION'
      )?.appendCells?.rows[0].values[7].userEnteredValue?.stringValue;
    });
    emulator.failNextBatchUpdate(400);

    await expect(addPaiement(
      { client: 'Client A' },
      [snapshot.prestations[0]],
      true
    )).rejects.toThrow('Injected 400 failure');

    expect(emulator.raw('Paiement')).toHaveLength(1);
    expect(emulator.raw('Prestation')[1][4]).toBe('');
    expect(emulator.raw('_Meta')[2][1]).toBe('0');
    const failed = emulator.raw('Journal')[1];
    expect(failed[4]).toContain('Injected 400 failure');
    expect(failed[7]).toMatch(/^[a-f0-9-]{36}$/);
    expect(failed[7]).toBe(attemptedActionId);
    expect(failed.slice(8, 12)).toEqual(['ACTION', 'Créer un paiement', 'Paiement', 'ÉCHEC']);
  });

  it.each(['Mon compte', 'MON COMPTE', 'Món compte', 'MÓN COMPTE'])(
    'refuses the reserved client name %s without writing',
    async (nom) => {
      await expect(addClient({ nom, email: '' }, false)).rejects.toBeInstanceOf(
        TransactionRejectedError
      );
      expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
    }
  );

  it.each(['client a', 'CLIENT A', 'CLÍENT Á'])(
    'refuses a duplicate client name %s without writing',
    async (nom) => {
      await expect(addClient({ nom, email: '' }, false)).rejects.toBeInstanceOf(
        TransactionRejectedError
      );
      expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
    }
  );

  it.each(['mon compte', 'Món compte'])(
    'refuses renaming a client to the reserved name %s without writing',
    async (nom) => {
      const original = (await loadSnapshot({ forWrite: true })).clients[0];
      await expect(updateClient(original, { ...original, nom }, false)).rejects.toBeInstanceOf(
        TransactionRejectedError
      );
      expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
    }
  );

  it('refuses renaming a client to another client name without writing', async () => {
    const original = (await loadSnapshot({ forWrite: true })).clients[0];
    emulator.setSheet('Clients', CLIENT_HEADERS, [
      ['Client A', 'client@example.fr', '', '', '', 'client-a'],
      ['Client B', '', '', '', '', 'client-b'],
    ]);

    await expect(
      updateClient(original, { ...original, nom: 'client b' }, false)
    ).rejects.toBeInstanceOf(TransactionRejectedError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('allows a client to keep its name without cascading reference updates', async () => {
    emulator.setSheet('Paiement', PAIEMENT_HEADERS, [
      paymentRow('2604080001', 'Client A', 100, '', 'payment-a'),
    ]);
    emulator.setSheet('Depense', DEPENSE_HEADERS, [
      ['2026-04-08', 'Client A', 20, 'Frais', 'expense-a'],
    ]);
    const original = (await loadSnapshot({ forWrite: true })).clients[0];

    const outcome = await updateClient(
      original,
      { ...original, telephone: '0600000000' },
      false
    );

    expect(outcome.result).toEqual({ prestations: 0, paiements: 0, depenses: 0 });
    expect(emulator.raw('Prestation')[1][1]).toBe('Client A');
    expect(emulator.raw('Paiement')[1][1]).toBe('Client A');
    expect(emulator.raw('Depense')[1][1]).toBe('Client A');
    const requests = emulator.batchUpdateCalls[0].requests as {
      updateCells?: unknown;
      appendCells?: unknown;
    }[];
    expect(requests.filter((request) => request.updateCells)).toHaveLength(2);
    expect(requests.filter((request) => request.appendCells)).toHaveLength(2);
  });

  it.each(['conseil', 'CONSEIL', 'Cónseil'])(
    'refuses a duplicate type name %s without writing',
    async (nom) => {
      await expect(
        addTypePrestation({ nom, montant_suggere: 100 }, false)
      ).rejects.toBeInstanceOf(TransactionRejectedError);
      expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
    }
  );

  it('refuses deleting a type used by a prestation without writing', async () => {
    const type = (await loadSnapshot({ forWrite: true })).typesPrestations[0];
    await expect(deleteTypePrestation(type, false)).rejects.toBeInstanceOf(
      TransactionRejectedError
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('deletes a type with no prestation references', async () => {
    resetSheets({ prestations: [] });
    const type = (await loadSnapshot({ forWrite: true })).typesPrestations[0];

    await deleteTypePrestation(type, false);

    expect(emulator.raw('TypeDePrestation')[1].slice(0, 3)).toEqual(['', '', '']);
    expect(emulator.raw('Journal')).toHaveLength(3);
    expect(emulator.batchUpdateCalls).toHaveLength(1);
  });

  it('refuses renaming a type to another type name without writing', async () => {
    emulator.setSheet('TypeDePrestation', TYPE_HEADERS, [
      ['Conseil', 100, 'type-a'],
      ['Atelier', 50, 'type-b'],
    ]);
    const original = (await loadSnapshot({ forWrite: true })).typesPrestations[0];

    await expect(
      updateTypePrestation(original, { ...original, nom: 'atelier' }, false)
    ).rejects.toBeInstanceOf(TransactionRejectedError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it.each([
    {
      field: 'client',
      prestation: {
        date: '2026-04-09',
        nom_client: 'Unknown client',
        type_prestation: 'Conseil',
        montant: 100,
        associatif: false,
      },
    },
    {
      field: 'type',
      prestation: {
        date: '2026-04-09',
        nom_client: 'Client A',
        type_prestation: 'Unknown type',
        montant: 100,
        associatif: false,
      },
    },
    {
      field: 'date',
      prestation: {
        date: 'not-a-date',
        nom_client: 'Client A',
        type_prestation: 'Conseil',
        montant: 100,
        associatif: false,
      },
    },
    {
      field: 'amount',
      prestation: {
        date: '2026-04-09',
        nom_client: 'Client A',
        type_prestation: 'Conseil',
        montant: 0,
        associatif: false,
      },
    },
  ])('refuses a prestation with an invalid $field without writing', async ({ prestation }) => {
    await expect(addPrestation(prestation, false)).rejects.toBeInstanceOf(
      TransactionRejectedError
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses adding a type with a non-positive suggested amount without writing', async () => {
    await expect(
      addTypePrestation({ nom: 'New type', montant_suggere: 0 }, false)
    ).rejects.toBeInstanceOf(TransactionRejectedError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses updating a prestation to a non-positive amount without writing', async () => {
    const original = (await loadSnapshot({ forWrite: true })).prestations[0];
    await expect(
      updatePrestation(original, { ...original, montant: 0 }, false)
    ).rejects.toBeInstanceOf(TransactionRejectedError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses updating a prestation linked in the fresh snapshot without writing', async () => {
    emulator.setSheet('Prestation', PRESTATION_HEADERS, [[
      '2026-04-08', 'Client A', 'Conseil', 100, '2604080001', false, '', 'prestation-a',
    ]]);
    const original = (await loadSnapshot({ forWrite: true })).prestations[0];

    await expect(
      updatePrestation(original, { ...original, montant: 150 }, false)
    ).rejects.toBeInstanceOf(TransactionRejectedError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses deleting a prestation linked in the fresh snapshot without writing', async () => {
    emulator.setSheet('Prestation', PRESTATION_HEADERS, [[
      '2026-04-08', 'Client A', 'Conseil', 100, '2604080001', false, '', 'prestation-a',
    ]]);
    const original = (await loadSnapshot({ forWrite: true })).prestations[0];

    await expect(deletePrestation(original, false)).rejects.toBeInstanceOf(
      TransactionRejectedError
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses a payment containing an associatif prestation without writing', async () => {
    resetSheets({
      prestations: [
        ['2026-04-08', 'Client A', 'Conseil', 100, '', true, '', 'prestation-a'],
      ],
    });
    const prestation = (await loadSnapshot({ forWrite: true })).prestations[0];

    await expect(
      addPaiement({ client: 'Client A' }, [prestation], false)
    ).rejects.toBeInstanceOf(TransactionRejectedError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses a payment whose prestation belongs to another client without writing', async () => {
    emulator.setSheet('Clients', CLIENT_HEADERS, [
      ['Client A', 'client@example.fr', '', '', '', 'client-a'],
      ['Client B', 'client-b@example.fr', '', '', '', 'client-b'],
    ]);
    emulator.setSheet('Prestation', PRESTATION_HEADERS, [[
      '2026-04-08', 'Client B', 'Conseil', 100, '', false, '', 'prestation-a',
    ]]);
    const original = (await loadSnapshot({ forWrite: true })).prestations[0];

    await expect(
      addPaiement({ client: 'Client A' }, [original], false)
    ).rejects.toBeInstanceOf(TransactionRejectedError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses selecting the same prestation twice without writing', async () => {
    const prestation = (await loadSnapshot({ forWrite: true })).prestations[0];

    await expect(
      addPaiement({ client: 'Client A' }, [prestation, prestation], false)
    ).rejects.toBeInstanceOf(TransactionRejectedError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses a payment for an unknown client without writing', async () => {
    const prestation = (await loadSnapshot({ forWrite: true })).prestations[0];
    await expect(
      addPaiement({ client: 'Unknown client' }, [prestation], false)
    ).rejects.toBeInstanceOf(TransactionRejectedError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses a payment with no selected prestations without writing', async () => {
    await expect(
      addPaiement({ client: 'Client A' }, [], false)
    ).rejects.toBeInstanceOf(TransactionRejectedError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses deleting a client referenced only by a payment without writing', async () => {
    resetSheets({
      prestations: [],
      paiements: [paymentRow('2604080001', 'Client A', 100, '', 'payment-a')],
    });
    const client = (await loadSnapshot({ forWrite: true })).clients[0];

    await expect(deleteClient(client, false)).rejects.toBeInstanceOf(
      TransactionRejectedError
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses deleting a client referenced only by an expense without writing', async () => {
    resetSheets({ prestations: [] });
    emulator.setSheet('Depense', DEPENSE_HEADERS, [
      ['2026-04-08', 'Client A', 20, 'Frais', 'expense-a'],
    ]);
    const client = (await loadSnapshot({ forWrite: true })).clients[0];

    await expect(deleteClient(client, false)).rejects.toBeInstanceOf(
      TransactionRejectedError
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('preserves custom columns beyond Z when updating prestations and payments', async () => {
    const prestationHeaders = [...PRESTATION_HEADERS, ...Array(19).fill('')];
    prestationHeaders[27] = 'custom_ab';
    const paiementHeaders = [...PAIEMENT_HEADERS, ...Array(19).fill('')];
    paiementHeaders[27] = 'custom_ab';
    const prestationRow = [
      '2026-04-08', 'Client A', 'Conseil', 100, '', false, '', 'prestation-a',
      ...Array(19).fill(''),
    ];
    prestationRow[27] = 'keep prestation';
    const paiement = paymentRow('2604080001', 'Client A', 100, '', 'payment-a');
    const paiementRowExtended = [...paiement, ...Array(19).fill('')];
    paiementRowExtended[27] = 'keep payment';
    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator, {
      prestationHeaders,
      paiementHeaders,
      prestations: [prestationRow],
      paiements: [paiementRowExtended],
    });
    server.use(...emulator.handlers());

    const snapshot = await loadSnapshot({ forWrite: true });
    await updatePrestation(
      snapshot.prestations[0],
      { ...snapshot.prestations[0], montant: 125 },
      true
    );
    const afterPrestation = await loadSnapshot({ forWrite: true });
    await updatePaiement(
      afterPrestation.paiements[0],
      { ...afterPrestation.paiements[0], notes: 'Updated' },
      true
    );

    expect(emulator.raw('Prestation')[1][27]).toBe('keep prestation');
    expect(emulator.raw('Paiement')[1][27]).toBe('keep payment');
  });

  it('forces an empty payment reference on added prestations and preserves it on updates', async () => {
    const prestation = {
      date: '2026-04-09',
      nom_client: 'Client A',
      type_prestation: 'Conseil',
      montant: 200,
      paiement_id: 'should not persist',
      associatif: false,
      notes: '',
    };
    await addPrestation(prestation, false);
    expect(emulator.raw('Prestation')[2][4]).toBe('');

    const snapshot = await loadSnapshot({ forWrite: true });
    const original = snapshot.prestations[0];
    await updatePrestation(original, {
      ...original,
      paiement_id: 'should not persist',
      montant: 125,
    }, false);
    expect(emulator.raw('Prestation')[1][4]).toBe('');

    emulator.setSheet('Prestation', PRESTATION_HEADERS, [[
      '2026-04-08', 'Client A', 'Conseil', 100, '2604080001', false, '', 'prestation-a',
    ], emulator.raw('Prestation')[2]]);
    const linked = (await loadSnapshot({ forWrite: true })).prestations[0];
    await expect(updatePrestation(linked, { ...linked, montant: 150 }, false)).rejects.toThrow(
      'rattachée à un paiement'
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(2);
  });

  it('repairs a prestation when its unreadable amount is unchanged in the fresh snapshot', async () => {
    resetSheets({
      prestations: [
        ['2026-04-08', 'Client A', 'Conseil', 'NaN', '', false, '', 'prestation-a'],
      ],
    });
    const original = (await loadSnapshot({ forWrite: true })).prestations[0];

    await updatePrestation(original, { ...original, montant: 125 }, false);

    expect(emulator.raw('Prestation')[1][3]).toBe(125);
    expect(emulator.batchUpdateCalls).toHaveLength(1);
  });

  it('self-heals a missing ID while safely targeting the legacy row by its original row number', async () => {
    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator);
    emulator.setSheet('Clients', CLIENT_HEADERS, [
      ['Client A', 'client@example.fr', '', '', '', ''],
    ]);
    server.use(...emulator.handlers());
    const original = (await loadSnapshot({ forWrite: true })).clients[0];

    expect(original.id).toBeUndefined();
    const outcome = await updateClient(
      original,
      { ...original, telephone: '0600000000' },
      false
    );

    expect(emulator.raw('Clients')[1][2]).toBe('0600000000');
    expect(emulator.raw('Clients')[1][5]).toBeTruthy();
    expect(outcome.snapshot.clients[0].id).toBeTruthy();
  });

  it('allows a legacy entity to use row fallback after another writer assigned its ID', async () => {
    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator);
    emulator.setSheet('Clients', CLIENT_HEADERS, [
      ['Client A', 'client@example.fr', '', '', '', ''],
    ]);
    server.use(...emulator.handlers());
    const original = (await loadSnapshot({ forWrite: true })).clients[0];
    emulator.setSheet('Clients', CLIENT_HEADERS, [
      ['Client A', 'client@example.fr', '', '', '', 'assigned-elsewhere'],
    ]);

    await updateClient(original, { ...original, telephone: '0600000000' }, false);

    expect(emulator.raw('Clients')[1][2]).toBe('0600000000');
    expect(emulator.raw('Clients')[1][5]).toBe('assigned-elsewhere');
  });

  it('refuses to delete a client with references added after the client was loaded', async () => {
    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator, { prestations: [] });
    server.use(...emulator.handlers());
    const client = (await loadSnapshot({ forWrite: true })).clients[0];
    emulator.setSheet('Prestation', PRESTATION_HEADERS, [
      ['2026-04-08', 'Client A', 'Conseil', 100, '', false, '', 'new-prestation'],
    ]);

    await expect(deleteClient(client, false)).rejects.toThrow(
      'Ce client est référencé par des prestations, paiements ou dépenses.'
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('changes only allowed payment fields and refuses clearing encaissement when a receipt exists', async () => {
    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator, {
      paiements: [[
        '2604080001',
        'Client A',
        100,
        '2026-04-08',
        'virement',
        'https://drive.google.com/file/facture-a',
        'https://drive.google.com/file/recu-a',
        'Old notes',
        'payment-a',
      ]],
    });
    server.use(...emulator.handlers());
    const original = (await loadSnapshot({ forWrite: true })).paiements[0];

    await expect(updatePaiement(original, {
      ...original,
      reference: 'changed',
      client: 'Changed client',
      total: 999,
      facture: 'changed facture',
      recu: 'changed recu',
      date_encaissement: '',
      notes: 'New notes',
    }, false)).rejects.toThrow('https://drive.google.com/file/recu-a');
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);

    await updatePaiement(original, {
      ...original,
      reference: 'changed',
      client: 'Changed client',
      total: 999,
      facture: 'changed facture',
      recu: 'changed recu',
      date_encaissement: '2026-04-09',
      mode_encaissement: 'cheque',
      notes: 'New notes',
    }, false);
    expect(emulator.raw('Paiement')[1].slice(0, 9)).toEqual([
      '2604080001',
      'Client A',
      100,
      '2026-04-09',
      'cheque',
      'https://drive.google.com/file/facture-a',
      'https://drive.google.com/file/recu-a',
      'New notes',
      'payment-a',
    ]);
  });

  it('refuses to overwrite an existing payment document and exposes its URL', async () => {
    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator, {
      paiements: [[
        '2604080001', 'Client A', 100, '', '', 'https://drive.google.com/file/existing', '', '', 'payment-a',
      ]],
    });
    server.use(...emulator.handlers());
    const original = (await loadSnapshot({ forWrite: true })).paiements[0];

    let error: unknown;
    try {
      await setPaiementDocument(
        original,
        'facture',
        'https://drive.google.com/file/new',
        false
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DocumentAlreadyExistsError);
    expect(error).toHaveProperty(
      'message',
      'Un document facture existe déjà : https://drive.google.com/file/existing'
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses to set a receipt for a payment that is not encaissé', async () => {
    resetSheets({
      paiements: [paymentRow('2604080001', 'Client A', 100, '', 'payment-a')],
    });
    const original = (await loadSnapshot({ forWrite: true })).paiements[0];

    await expect(
      setPaiementDocument(
        original,
        'recu',
        'https://drive.google.com/file/new-recu',
        false
      )
    ).rejects.toThrow('Un reçu ne peut être généré que pour un paiement encaissé.');

    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('rejects a payment when a selected prestation amount is not finite and names it', async () => {
    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator, {
      prestations: [
        ['2026-04-08', 'Client A', 'Conseil illisible', 'NaN', '', false, '', 'prestation-a'],
      ],
    });
    server.use(...emulator.handlers());
    const snapshot = await loadSnapshot({ forWrite: true });

    let error: unknown;
    try {
      await addPaiement({ client: 'Client A' }, [snapshot.prestations[0]], true);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TransactionRejectedError);
    expect(error).toHaveProperty(
      'message',
      'Le montant de la prestation « Conseil illisible » est illisible.'
    );
    expect(emulator.raw('Paiement')).toHaveLength(1);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('rejects a prestation that became linked after selection', async () => {
    const snapshot = await loadSnapshot({ forWrite: true });
    emulator.setSheet('Prestation', PRESTATION_HEADERS, [[
      '2026-04-08', 'Client A', 'Conseil', 100, '2604080001', false, '', 'prestation-a',
    ]]);

    await expect(
      addPaiement({ client: 'Client A' }, [snapshot.prestations[0]], false)
    ).rejects.toBeInstanceOf(StaleDataError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
    expect(emulator.raw('Paiement')).toHaveLength(1);
    expect(emulator.raw('_Meta')[2][1]).toBe('0');
  });

  it('reads metadata before data so a payment linking a selected prestation is refused', async () => {
    const original = (await loadSnapshot()).prestations[0];
    let metaReadStarted = false;
    let concurrentPaymentAdded = false;
    emulator.beforeRequest((request) => {
      const pathname = decodeURIComponent(new URL(request.url).pathname);
      if (pathname.endsWith('/values/_Meta!A1:B')) {
        metaReadStarted = true;
        return;
      }
      if (
        !concurrentPaymentAdded &&
        metaReadStarted &&
        request.url.includes('values:batchGet')
      ) {
        concurrentPaymentAdded = true;
        emulator.setSheet('Prestation', PRESTATION_HEADERS, [[
          '2026-04-08', 'Client A', 'Conseil', 100, '2604080001', false, '', 'prestation-a',
        ]]);
        emulator.setSheet('Paiement', PAIEMENT_HEADERS, [
          paymentRow('2604080001', 'Client A', 100, '', 'payment-concurrent'),
        ]);
        const meta = emulator.raw('_Meta');
        meta[2][1] = 1;
        emulator.setSheet('_Meta', ['key', 'value'], meta.slice(1));
      }
    });

    await expect(
      addPaiement({ client: 'Client A' }, [original], false)
    ).rejects.toBeInstanceOf(StaleDataError);

    expect(metaReadStarted).toBe(true);
    expect(concurrentPaymentAdded).toBe(true);
    expect(emulator.raw('Paiement')).toHaveLength(2);
    expect(emulator.raw('Prestation')[1][4]).toBe('2604080001');
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('refuses expenses for unknown accounts before appending', async () => {
    await expect(addDepense({
      date: '2026-04-08',
      compte: 'Unknown account',
      montant: 20,
      description: 'Frais',
    }, false)).rejects.toThrow("n'existe pas");
    expect(emulator.raw('Depense')).toHaveLength(1);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('does not reuse a payment reference after deletion', async () => {
    const prefix = `${String(new Date().getFullYear()).slice(-2)}${String(
      new Date().getMonth() + 1
    ).padStart(2, '0')}${String(new Date().getDate()).padStart(2, '0')}`;
    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator, { lastReference: `${prefix}0007` });
    server.use(...emulator.handlers());
    const firstSnapshot = await loadSnapshot({ forWrite: true });
    const first = await addPaiement(
      { client: 'Client A' },
      [firstSnapshot.prestations[0]],
      true
    );
    const firstPayment = first.snapshot.paiements.find((payment) => payment.reference === `${prefix}0008`)!;
    const afterDelete = await deletePaiement(firstPayment, true);
    const second = await addPaiement(
      { client: 'Client A' },
      [afterDelete.snapshot.prestations[0]],
      true
    );

    expect(firstPayment.reference).toBe(`${prefix}0008`);
    expect(second.snapshot.paiements.map((payment) => payment.reference)).toContain(`${prefix}0009`);
  });

  it('does not move the reference counter behind a later valid reference', async () => {
    const now = new Date();
    const futurePrefix = `${String((now.getFullYear() + 1) % 100).padStart(2, '0')}${String(
      now.getMonth() + 1
    ).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator, { lastReference: `${futurePrefix}0001` });
    server.use(...emulator.handlers());

    const snapshot = await loadSnapshot({ forWrite: true });
    const result = await addPaiement(
      { client: 'Client A' },
      [snapshot.prestations[0]],
      false
    );

    expect(result.result).toMatch(/^\d{10}$/);
    expect(emulator.raw('_Meta')[3][1]).toBe(`${futurePrefix}0001`);
  });

  it('unlinks prestations that became linked after the original snapshot', async () => {
    const payment = paymentRow('2604080001', 'Client A', 100, '', 'payment-a');
    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator, { paiements: [payment] });
    server.use(...emulator.handlers());
    const initial = await loadSnapshot({ forWrite: true });
    const freshPrestation = ['2026-04-08', 'Client A', 'Conseil', 100, '2604080001', false, '', 'prestation-a'];
    emulator.setSheet('Prestation', PRESTATION_HEADERS, [freshPrestation]);

    const outcome = await deletePaiement(initial.paiements[0], true);

    expect(emulator.raw('Prestation')[1][4]).toBe('');
    expect(emulator.raw('Paiement')[1].every((value) => value === '')).toBe(true);
    expect(outcome.snapshot.paiements).toHaveLength(0);
  });

  it('serializes concurrent prestation additions and assigns unique IDs', async () => {
    await Promise.all([
      addPrestation({
        date: '2026-04-09',
        nom_client: 'Client A',
        type_prestation: 'Conseil',
        montant: 100,
        associatif: false,
      }, true),
      addPrestation({
        date: '2026-04-10',
        nom_client: 'Client A',
        type_prestation: 'Conseil',
        montant: 200,
        associatif: false,
      }, true),
    ]);

    const rows = emulator.raw('Prestation').slice(2);
    expect(rows).toHaveLength(2);
    expect(rows[0][7]).toBeTruthy();
    expect(rows[1][7]).toBeTruthy();
    expect(rows[0][7]).not.toBe(rows[1][7]);
    expect(emulator.raw('_Meta')[2][1]).toBe(2);
  });

  it('cascades a normalized client rename across all reference sheets', async () => {
    clearColumnMapCache();
    emulator = new SheetsEmulator();
    const prestation = [
      '2026-04-08', ' celine ', 'Conseil', 100, '2604080001', false, '', 'prestation-a',
    ];
    const payment = paymentRow('2604080001', ' CÉLINE ', 100, '', 'payment-a');
    const expense = ['2026-04-08', 'celine', 20, 'Frais', 'expense-a'];
    seedSheets(emulator, {
      prestations: [prestation],
      paiements: [payment],
    });
    emulator.setSheet('Clients', CLIENT_HEADERS, [
      ['Céline', 'celine@example.fr', '', '', '', 'client-a'],
    ]);
    emulator.setSheet('Depense', DEPENSE_HEADERS, [expense]);
    server.use(...emulator.handlers());
    const original = (await loadSnapshot({ forWrite: true })).clients[0];

    const outcome = await updateClient(
      original,
      { ...original, nom: '  Nouvelle Cliente  ' },
      false
    );

    expect(outcome.result).toEqual({ prestations: 1, paiements: 1, depenses: 1 });
    expect(emulator.raw('Clients')[1][0]).toBe('Nouvelle Cliente');
    expect(emulator.raw('Prestation')[1][1]).toBe('Nouvelle Cliente');
    expect(emulator.raw('Paiement')[1][1]).toBe('Nouvelle Cliente');
    expect(emulator.raw('Depense')[1][1]).toBe('Nouvelle Cliente');
    expect(emulator.batchUpdateCalls).toHaveLength(1);
    expect(emulator.raw('Journal')).toHaveLength(6);
    const requests = emulator.batchUpdateCalls[0].requests as {
      appendCells?: { rows?: unknown[] };
    }[];
    expect(requests.filter((request) => request.appendCells)).toHaveLength(2);
    expect(
      requests.find((request) => request.appendCells)?.appendCells?.rows
    ).toHaveLength(5);
  });

  it('journals a type rename as one action with a detail per changed row in the same batch', async () => {
    resetSheets({
      prestations: [
        ['2026-04-08', 'Client A', 'Conseil', 100, '', false, '', 'prestation-a'],
        ['2026-04-09', 'Client A', ' conseil ', 50, '', false, '', 'prestation-b'],
      ],
    });
    const original = (await loadSnapshot({ forWrite: true })).typesPrestations[0];

    const outcome = await updateTypePrestation(
      original,
      { ...original, nom: 'Formation' },
      false
    );

    expect(outcome.result).toEqual({ prestations: 2 });
    expect(emulator.raw('Prestation').slice(1).map((row) => row[2])).toEqual([
      'Formation',
      'Formation',
    ]);
    const journal = emulator.raw('Journal').slice(1);
    expect(journal.map((row) => row[8])).toEqual(['ACTION', 'DETAIL', 'DETAIL', 'DETAIL']);
    expect(journal[0][4]).toContain('Formation');
    expect(journal[2][3]).toContain('Client A');
    expect(new Set(journal.map((row) => row[7])).size).toBe(1);
    expect(emulator.batchUpdateCalls).toHaveLength(1);
    const requests = emulator.batchUpdateCalls[0].requests as {
      appendCells?: { rows?: unknown[] };
    }[];
    expect(
      requests.find((request) => request.appendCells)?.appendCells?.rows
    ).toHaveLength(4);
  });

  it('formats accepted text amounts in cascade details and deleted expenses', async () => {
    resetSheets({
      prestations: [['2026-04-08', 'Client A', 'Conseil', '45,50', '', false, '', 'prestation-a']],
    });
    emulator.setSheet('Depense', DEPENSE_HEADERS, [
      ['2026-04-08', 'Mon compte', '1\u202f234,50 €', 'Transport', 'depense-a'],
    ]);
    const snapshot = await loadSnapshot({ forWrite: true });
    const original = snapshot.typesPrestations[0];
    await updateTypePrestation(original, { ...original, nom: 'Formation' }, false);
    await deleteDepense(snapshot.depenses[0], false);

    const journal = emulator.raw('Journal').filter((row) => row[8] === 'DETAIL');
    expect(journal.find((row) => row[2] === 'Prestation')?.[3]).toContain('45,50 €');
    expect(journal.find((row) => row[2] === 'Depense')?.[3]).toContain('1\u202f234,50 €');
  });

  it('refuses stale updates and protects against row replacement', async () => {
    const original = (await loadSnapshot({ forWrite: true })).clients[0];
    let changed = false;
    emulator.beforeRequest((request) => {
      if (!changed && request.url.includes('values:batchGet')) {
        changed = true;
        emulator.setSheet('Clients', CLIENT_HEADERS, [
          ['Renamed elsewhere', 'client@example.fr', '', '', '', 'client-a'],
        ]);
      }
    });

    await expect(
      updateClient(original, { ...original, telephone: '0600000000' }, false)
    ).rejects.toBeInstanceOf(StaleDataError);

    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator);
    server.use(...emulator.handlers());
    const replacementOriginal = (await loadSnapshot({ forWrite: true })).clients[0];
    emulator.setSheet('Clients', CLIENT_HEADERS, []);
    emulator.setSheet('Clients', CLIENT_HEADERS, [
      ['Client A', 'client@example.fr', '', '', '', 'replacement-id'],
    ]);
    await expect(
      updateClient(replacementOriginal, { ...replacementOriginal, telephone: '0600000000' }, false)
    ).rejects.toBeInstanceOf(StaleDataError);
  });

  it('retries a revision conflict and fails after three conflicts', async () => {
    let reads = 0;
    emulator.beforeRequest((request) => {
      if (request.url.includes('_Meta!A1%3AB')) {
        reads++;
        if (reads === 2) {
          const meta = emulator.raw('_Meta');
          meta[2][1] = 1;
          emulator.setSheet('_Meta', ['key', 'value'], meta.slice(1));
        }
      }
    });
    await addClient({ nom: 'Retry', email: '' }, false);
    expect(emulator.raw('_Meta')[2][1]).toBe(2);
    expect(emulator.batchUpdateCalls).toHaveLength(1);

    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator);
    server.use(...emulator.handlers());
    let conflictReads = 0;
    emulator.beforeRequest((request) => {
      if (request.url.includes('_Meta!A1%3AB')) {
        conflictReads++;
        if (conflictReads % 2 === 0) {
          const meta = emulator.raw('_Meta');
          const revision = Number(meta[2][1]) + 1;
          meta[2][1] = revision;
          emulator.setSheet('_Meta', ['key', 'value'], meta.slice(1));
        }
      }
    });

    await expect(addClient({ nom: 'No commit', email: '' }, false)).rejects.toThrow(
      "Conflit d'écriture avec un autre appareil. Réessayez."
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('rejects a transaction if its configured spreadsheet changes before the batch', async () => {
    let metaReads = 0;
    emulator.beforeRequest((request) => {
      const pathname = decodeURIComponent(new URL(request.url).pathname);
      if (pathname.endsWith('/values/_Meta!A1:B')) {
        metaReads++;
        if (metaReads === 2) {
          const config = JSON.parse(localStorage.getItem('jicompta_config') || '{}');
          localStorage.setItem(
            'jicompta_config',
            JSON.stringify({ ...config, spreadsheetId: 'switched-spreadsheet' })
          );
        }
      }
    });

    await expect(addClient({ nom: 'Wrong repository', email: '' }, false)).rejects.toThrow(
      'Le dépôt a changé pendant la modification. Réessayez.'
    );

    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('recovers from an apply-then-network-error without duplicating rows', async () => {
    emulator.failNextBatchUpdate('network', { applyThenFail: true });

    const result = await addClient({ nom: 'Applied', email: '' }, false);

    expect(result.snapshot.clients.filter((client) => client.nom === 'Applied')).toHaveLength(1);
    expect(emulator.raw('Clients').filter((row) => row[0] === 'Applied')).toHaveLength(1);
    expect(emulator.raw('_Meta')[2][1]).toBe(1);
  });

  it('recognizes an applied write when last_tx_id occurs more than once', async () => {
    const metaRows = emulator.raw('_Meta').slice(1);
    emulator.setSheet('_Meta', ['key', 'value'], [
      ...metaRows,
      ['last_tx_id', 'older-transaction'],
      ['last_tx_id', 'latest-transaction'],
    ]);
    emulator.failNextBatchUpdate('network', { applyThenFail: true });

    const result = await addClient({ nom: 'Applied with duplicate tx ids', email: '' }, false);
    const transactionRows = emulator.raw('_Meta').filter((row) => row[0] === 'last_tx_id');

    expect(result.snapshot.clients.some((client) => client.nom === 'Applied with duplicate tx ids')).toBe(true);
    expect(transactionRows).toHaveLength(2);
    expect(transactionRows[0][1]).toBe('older-transaction');
    expect(transactionRows[1][1]).not.toBe('latest-transaction');
  });

  it('rethrows an ambiguous failure when another writer only advances the revision', async () => {
    emulator.failNextBatchUpdate(503);
    let failedBatchSeen = false;
    let revisionBumped = false;
    emulator.beforeRequest((request) => {
      if (request.url.includes(':batchUpdate')) {
        failedBatchSeen = true;
        return;
      }
      const pathname = decodeURIComponent(new URL(request.url).pathname);
      if (
        failedBatchSeen &&
        !revisionBumped &&
        pathname.endsWith('/values/_Meta!A1:B')
      ) {
        revisionBumped = true;
        const meta = emulator.raw('_Meta');
        meta[2][1] = 1;
        emulator.setSheet('_Meta', ['key', 'value'], meta.slice(1));
      }
    });

    await expect(addClient({ nom: 'Unconfirmed', email: '' }, false)).rejects.toThrow(
      'Injected 503 failure'
    );

    const meta = emulator.raw('_Meta');
    expect(revisionBumped).toBe(true);
    expect(meta.find((row) => row[0] === 'revision')?.[1]).toBe(1);
    expect(meta.find((row) => row[0] === 'last_tx_id')).toBeUndefined();
    expect(emulator.raw('Clients').some((row) => row[0] === 'Unconfirmed')).toBe(false);
  });

  it('reports a committed result when the post-commit snapshot cannot be loaded', async () => {
    let batchStarted = false;
    let postCommitReadFailed = false;
    emulator.beforeRequest((request) => {
      if (request.url.includes(':batchUpdate')) {
        batchStarted = true;
        return;
      }
      if (batchStarted && !postCommitReadFailed && request.url.includes('values:batchGet')) {
        postCommitReadFailed = true;
        emulator.failNext('values:batchGet', 400);
      }
    });

    let caught: unknown;
    try {
      await runTransaction(() => ({
        ops: [{
          kind: 'insert',
          sheet: 'Clients',
          values: { nom: 'Committed', email: '', telephone: '', adresse: '', numero_siret: '' },
        }],
        result: 'committed-result',
      }), { safeMode: false });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CommittedRefreshError);
    expect((caught as CommittedRefreshError<string>).result).toBe('committed-result');
    expect(postCommitReadFailed).toBe(true);
    expect(emulator.raw('Clients').some((row) => row[0] === 'Committed')).toBe(true);
    expect(emulator.raw('_Meta')[2][1]).toBe(1);
  });

  it('preserves concurrent payment notes when setting a document link', async () => {
    emulator = new SheetsEmulator();
    seedSheets(emulator, {
      paiements: [paymentRow('2604080001', 'Client A', 100, '', 'payment-a', 'before')],
    });
    server.use(...emulator.handlers());
    const original = (await loadSnapshot({ forWrite: true })).paiements[0];
    let metaReads = 0;
    emulator.beforeRequest((request) => {
      if (request.url.includes('_Meta!A1%3AB')) {
        metaReads++;
        if (metaReads === 2) {
          const payment = emulator.raw('Paiement');
          payment[1][7] = 'edited concurrently';
          emulator.setSheet('Paiement', PAIEMENT_HEADERS, payment.slice(1));
          const meta = emulator.raw('_Meta');
          meta[2][1] = 1;
          emulator.setSheet('_Meta', ['key', 'value'], meta.slice(1));
        }
      }
    });

    const outcome = await setPaiementDocument(
      original,
      'facture',
      'https://drive.google.com/file/d/document-a',
      false
    );

    expect(outcome.snapshot.paiements[0].notes).toBe('edited concurrently');
    expect(outcome.snapshot.paiements[0].facture).toBe(
      'https://drive.google.com/file/d/document-a'
    );
    expect(emulator.raw('_Meta')[2][1]).toBe(2);
  });

  it('rejects unsupported schemas, duplicate names, and new audit errors before writing', async () => {
    const meta = emulator.raw('_Meta');
    meta[1][1] = 5;
    emulator.setSheet('_Meta', ['key', 'value'], meta.slice(1));
    await expect(addClient({ nom: 'Schema blocked', email: '' }, false)).rejects.toBeInstanceOf(
      TransactionRejectedError
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);

    clearColumnMapCache();
    emulator = new SheetsEmulator();
    seedSheets(emulator, {
      prestations: [
        ['2026-04-08', 'Client A', 'Conseil', 100, '2604080001', false, '', 'prestation-a'],
      ],
      paiements: [paymentRow('2604080001', 'Client A', 100, '', 'payment-a')],
    });
    server.use(...emulator.handlers());
    await expect(addClient({ nom: 'client a', email: '' }, false)).rejects.toThrow(
      'Un client portant ce nom existe déjà.'
    );
    await expect(runTransaction(() => ({
      ops: [{
        kind: 'update',
        sheet: 'Prestation',
        rowIndex: 0,
        values: { montant: 200 },
      }],
      result: undefined,
    }), { safeMode: true })).rejects.toBeInstanceOf(TransactionRejectedError);
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('detects an additional occurrence of an audit error already present in the snapshot', async () => {
    emulator.setSheet('Depense', DEPENSE_HEADERS, [
      ['2026-04-08', 'Unknown account', 20, 'Frais', 'expense-a'],
    ]);

    await expect(runTransaction(() => ({
      ops: [{
        kind: 'insert',
        sheet: 'Depense',
        values: {
          date: '2026-04-08',
          compte: 'Unknown account',
          montant: 20,
          description: 'Frais',
        },
      }],
      result: undefined,
    }), { safeMode: true })).rejects.toThrow(
      'Modification refusée, elle introduirait des incohérences'
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(0);
  });

  it('deletes by entity ID after a failed refresh and reordered rows, preserving encaissé payments', async () => {
    emulator = new SheetsEmulator();
    const paid = paymentRow('2604080001', 'Client A', 100, '2026-04-08', 'paid-id');
    const pending = paymentRow('2604080002', 'Client A', 100, '', 'pending-id');
    seedSheets(emulator, { paiements: [paid, pending] });
    server.use(...emulator.handlers());
    const oldSnapshot = await loadSnapshot({ forWrite: true });
    const selected = oldSnapshot.paiements[1];
    emulator.failNext('values:batchGet', 400);
    await expect(loadSnapshot()).rejects.toThrow();

    emulator.setSheet('Paiement', PAIEMENT_HEADERS, [pending, paid]);
    clearColumnMapCache();
    const refreshed = await loadSnapshot();
    expect(refreshed.paiements.map((payment) => payment.id)).toEqual(['pending-id', 'paid-id']);
    const outcome = await deletePaiement(selected, true);

    expect(outcome.snapshot.paiements.map((payment) => payment.id)).toContain('paid-id');
    expect(emulator.raw('Paiement')[1].every((value) => value === '')).toBe(true);
    expect(emulator.raw('Paiement')[2][8]).toBe('paid-id');
    expect(emulator.raw('Paiement')[2][0]).toBe('2604080001');
    await expect(deletePaiement(outcome.snapshot.paiements[0], true)).rejects.toThrow(
      'Un paiement encaissé ne peut pas être supprimé.'
    );
    expect(emulator.businessBatchUpdateCalls).toHaveLength(1);
    expect(emulator.raw('Paiement')[2][8]).toBe('paid-id');
  });
});
