/**
 * Integration tests for renameClient / renameTypePrestation against a STATEFUL
 * Sheets emulator: the rename and every cascade cell must land in ONE
 * spreadsheets.batchUpdate call, and only exact (trimmed) references update.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { server } from '../mocks/server'
import { SheetsEmulator } from '../mocks/sheetsEmulator'
import { STORAGE_KEYS } from '@/constants'
import { mockConfig } from '../mocks/data'
import {
  renameClient,
  renameTypePrestation,
  clearColumnMapCache,
} from '@/services/googleSheets'
import type { Client, TypePrestation } from '@/types'

const CLIENTS_HEADERS = ['nom', 'email', 'telephone', 'adresse', 'numero_siret']
const TYPES_HEADERS = ['nom', 'montant_suggere']
const PRESTATION_HEADERS = [
  'date',
  'nom_client',
  'type_prestation',
  'montant',
  'paiement_id',
  'associatif',
  'notes',
]
const PAIEMENT_HEADERS = [
  'reference',
  'client',
  'total',
  'date_encaissement',
  'mode_encaissement',
  'facture',
  'recu',
  'notes',
]
const DEPENSE_HEADERS = ['date', 'compte', 'montant', 'description']
const JOURNAL_HEADERS = [
  'timestamp',
  'action',
  'entite',
  'identifiant',
  'description',
  'avant',
  'apres',
]

function seedAuthAndConfig() {
  localStorage.setItem(
    STORAGE_KEYS.AUTH_USER,
    JSON.stringify({ email: 'test@example.com', name: 'Test', accessToken: 'tok-123' })
  )
  localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, 'tok-123')
  localStorage.setItem('jicompta_token_expires_at', String(Date.now() + 3_600_000))
  localStorage.setItem('jicompta_config', JSON.stringify(mockConfig))
}

function seedAll(emu: SheetsEmulator) {
  emu.setSheet('Clients', CLIENTS_HEADERS, [
    ['Céline Kessler', 'celine@example.com', '0600000000', '', ''],
    ['Céline Kessler Bis', 'bis@example.com', '', '', ''],
    ['Autre Client', 'autre@example.com', '', '', ''],
  ])
  emu.setSheet('TypeDePrestation', TYPES_HEADERS, [
    ['Médiation', 80],
    ['Atelier', 50],
  ])
  emu.setSheet('Prestation', PRESTATION_HEADERS, [
    ['2026-01-10', 'Céline Kessler', 'Médiation', 300, '', 'FALSE', ''],
    ['2026-01-11', 'Céline Kessler ', 'Médiation', 200, '', 'FALSE', ''],
    ['2026-01-12', 'Céline Kessler Bis', 'Atelier', 100, '', 'FALSE', ''],
    ['2026-01-13', 'Autre Client', 'Atelier', 150, '', 'FALSE', ''],
  ])
  emu.setSheet('Paiement', PAIEMENT_HEADERS, [
    ['2601100001', 'Céline Kessler', 300, '2026-01-15', 'virement', '', '', ''],
    ['2601110001', 'Autre Client', 150, '', '', '', '', ''],
  ])
  emu.setSheet('Depense', DEPENSE_HEADERS, [
    ['2026-01-20', 'Céline Kessler', 45, 'Frais'],
    ['2026-01-21', 'Mon compte', 30, 'Autre'],
  ])
  emu.setSheet('Journal', JOURNAL_HEADERS)
}

let emu: SheetsEmulator

beforeEach(() => {
  clearColumnMapCache()
  seedAuthAndConfig()
  emu = new SheetsEmulator()
  seedAll(emu)
  server.use(...emu.handlers())
})

describe('renameClient', () => {
  it('renames the client row and cascades to prestations, paiements and depenses', async () => {
    const client: Client = {
      nom: 'Céline Kessler-Martin',
      email: 'celine@example.com',
      telephone: '0600000000',
      adresse: '1 rue de Paris',
      numero_siret: '',
    }

    const counts = await renameClient(0, client, 'Céline Kessler')

    expect(counts).toEqual({ prestations: 2, paiements: 1, depenses: 1 })

    // Exactly ONE :batchUpdate POST carries every write (spreadsheet metadata
    // GET does not count — only spreadsheet batchUpdates are tracked).
    expect(emu.batchUpdateCalls).toHaveLength(1)
    const requests = emu.batchUpdateCalls[0].requests as unknown[]
    // 1 full client row + 2 prestation cells + 1 paiement cell + 1 depense cell
    expect(requests).toHaveLength(5)

    // Client row fully rewritten (including the new adresse field)
    expect(emu.raw('Clients')[1]).toEqual([
      'Céline Kessler-Martin',
      'celine@example.com',
      '0600000000',
      '1 rue de Paris',
      '',
    ])
    // Other clients untouched
    expect(emu.raw('Clients')[2][0]).toBe('Céline Kessler Bis')
    expect(emu.raw('Clients')[3][0]).toBe('Autre Client')

    const prestations = emu.raw('Prestation')
    expect(prestations[1][1]).toBe('Céline Kessler-Martin')
    // Trailing-space reference matched on trimmed value and was rewritten
    expect(prestations[2][1]).toBe('Céline Kessler-Martin')
    // A name that merely CONTAINS the old name must not be touched
    expect(prestations[3][1]).toBe('Céline Kessler Bis')
    expect(prestations[4][1]).toBe('Autre Client')
    // Other columns unchanged
    expect(prestations[1][3]).toBe(300)
    expect(prestations[2][2]).toBe('Médiation')

    expect(emu.raw('Paiement')[1][1]).toBe('Céline Kessler-Martin')
    expect(emu.raw('Paiement')[2][1]).toBe('Autre Client')

    expect(emu.raw('Depense')[1][1]).toBe('Céline Kessler-Martin')
    expect(emu.raw('Depense')[2][1]).toBe('Mon compte')
  })

  it('writes a Journal entry describing the rename', async () => {
    await renameClient(
      0,
      { nom: 'Céline Kessler-Martin', email: 'celine@example.com' },
      'Céline Kessler'
    )

    const journal = emu.raw('Journal')
    expect(journal).toHaveLength(2)
    const row = journal[1]
    expect(row[1]).toBe('MODIFICATION')
    expect(row[2]).toBe('Client')
    expect(row[3]).toBe('Céline Kessler-Martin')
    expect(row[4]).toBe(
      'Renommage du client « Céline Kessler » en « Céline Kessler-Martin » : 2 prestation(s), 1 paiement(s), 1 dépense(s) mis à jour'
    )
  })

  it('throws and writes nothing when the row no longer holds the old name', async () => {
    await expect(
      renameClient(0, { nom: 'Nouveau Nom', email: '' }, 'Ancien Nom')
    ).rejects.toThrow('Le client a été modifié entre-temps. Veuillez rafraîchir les données.')

    expect(emu.batchUpdateCalls).toHaveLength(0)
    expect(emu.raw('Clients')[1][0]).toBe('Céline Kessler')
    expect(emu.raw('Prestation')[1][1]).toBe('Céline Kessler')
  })
})

describe('renameTypePrestation', () => {
  it('renames the type row and cascades to prestations', async () => {
    const type: TypePrestation = { nom: 'Médiation familiale', montant_suggere: 80 }

    const counts = await renameTypePrestation(0, type, 'Médiation')

    expect(counts).toEqual({ prestations: 2 })
    expect(emu.batchUpdateCalls).toHaveLength(1)
    expect(emu.batchUpdateCalls[0].requests).toHaveLength(3)

    expect(emu.raw('TypeDePrestation')[1]).toEqual(['Médiation familiale', 80])
    expect(emu.raw('TypeDePrestation')[2]).toEqual(['Atelier', 50])

    const prestations = emu.raw('Prestation')
    expect(prestations[1][2]).toBe('Médiation familiale')
    expect(prestations[2][2]).toBe('Médiation familiale')
    expect(prestations[3][2]).toBe('Atelier')
  })

  it('writes a Journal entry describing the rename', async () => {
    await renameTypePrestation(0, { nom: 'Médiation familiale', montant_suggere: 80 }, 'Médiation')

    const row = emu.raw('Journal')[1]
    expect(row[1]).toBe('MODIFICATION')
    expect(row[2]).toBe('TypePrestation')
    expect(row[4]).toBe(
      'Renommage du type de prestation « Médiation » en « Médiation familiale » : 2 prestation(s) mise(s) à jour'
    )
  })

  it('throws and writes nothing when the row no longer holds the old name', async () => {
    await expect(
      renameTypePrestation(0, { nom: 'X', montant_suggere: 10 }, 'Ancien Type')
    ).rejects.toThrow('Le type de prestation a été modifié entre-temps. Veuillez rafraîchir les données.')

    expect(emu.batchUpdateCalls).toHaveLength(0)
    expect(emu.raw('TypeDePrestation')[1][0]).toBe('Médiation')
  })
})
