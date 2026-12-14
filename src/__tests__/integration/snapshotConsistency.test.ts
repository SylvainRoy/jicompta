import { beforeEach, describe, expect, it, afterEach } from 'vitest'
import { server } from '../mocks/server'
import { SheetsEmulator } from '../mocks/sheetsEmulator'
import { API_LIMITS, STORAGE_KEYS } from '@/constants'
import { mockConfig } from '../mocks/data'
import { clearColumnMapCache, loadSnapshot, setRetryBaseDelay } from '@/services/googleSheets'

const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets'

function seedAuthAndConfig() {
  localStorage.setItem(
    STORAGE_KEYS.AUTH_USER,
    JSON.stringify({ email: 'test@example.com', name: 'Test', accessToken: 'tok-123' })
  )
  localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, 'tok-123')
  localStorage.setItem('jicompta_token_expires_at', String(Date.now() + 3_600_000))
  localStorage.setItem('jicompta_config', JSON.stringify(mockConfig))
}

let emulator: SheetsEmulator

beforeEach(() => {
  clearColumnMapCache()
  setRetryBaseDelay(0)
  seedAuthAndConfig()
  emulator = new SheetsEmulator()
  emulator.setSheet('Clients', ['nom', 'email', 'telephone', 'adresse', 'numero_siret'], [
    ['Client', 'client@example.fr', '', '', ''],
  ])
  emulator.setSheet('TypeDePrestation', ['nom', 'montant_suggere'], [['Conseil', 45.5]])
  emulator.setSheet('Prestation', [
    'date',
    'nom_client',
    'type_prestation',
    'montant',
    'paiement_id',
    'associatif',
    'notes',
  ], [['2026-03-01', 'Client', 'Conseil', 45.5, '', 'FALSE', '']])
  emulator.setSheet('Paiement', [
    'reference',
    'client',
    'total',
    'date_encaissement',
    'mode_encaissement',
    'facture',
    'recu',
    'notes',
  ], [])
  emulator.setSheet('Depense', ['date', 'compte', 'montant', 'description'], [])
  server.use(...emulator.handlers())
})

afterEach(() => {
  setRetryBaseDelay(API_LIMITS.RETRY_DELAY)
})

describe('consistent spreadsheet snapshots', () => {
  it('loads decimal values from a single batch response', async () => {
    const snapshot = await loadSnapshot()

    expect(snapshot.typesPrestations[0].montant_suggere).toBe(45.5)
    expect(snapshot.prestations[0].montant).toBe(45.5)
  })

  it('retries a transient batch read failure', async () => {
    emulator.failNext('values:batchGet', 503)

    const snapshot = await loadSnapshot()

    expect(snapshot.clients[0].nom).toBe('Client')
  })

  it('retries a transient network failure', async () => {
    emulator.failNext('values:batchGet', 'network')

    const snapshot = await loadSnapshot()

    expect(snapshot.clients[0].nom).toBe('Client')
  })

  it('delays the next matching request', async () => {
    emulator.delayNext('values:batchGet', 30)
    const startedAt = Date.now()

    await loadSnapshot()

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(25)
  })

  it('renders French-formatted numbers when a read omits render options', async () => {
    const response = await fetch(`${SHEETS_BASE}/mock-spreadsheet-id/values/TypeDePrestation`)
    const body = await response.json() as { values: unknown[][] }

    expect(body.values[1][1]).toBe('45,5')
  })
})
