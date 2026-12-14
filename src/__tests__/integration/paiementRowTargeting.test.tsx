/**
 * Regression test for the prestation-row corruption bug.
 *
 * Former bug: PaiementForm passed ARRAY indices into a context array that
 * Prestations.tsx had sorted in place (and that ignores blank rows left by
 * deletions), and addPaiement wrote them to sheet row `index + 2` — stamping
 * the new paiement_id over the OLDEST prestations and leaving the selected
 * ones unpaid.
 *
 * Now: selection passes stable prestation entities and addPaiement resolves
 * their IDs against a fresh write snapshot. These tests drive the real
 * providers against a stateful Sheets emulator.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render, waitFor, act, screen } from '@testing-library/react'
import React from 'react'
import { MemoryRouter } from 'react-router-dom'
import { server } from '../mocks/server'
import { SheetsEmulator } from '../mocks/sheetsEmulator'
import { STORAGE_KEYS } from '@/constants'
import { mockConfig } from '../mocks/data'

import { AuthProvider } from '@/contexts/AuthContext'
import { NotificationProvider } from '@/contexts/NotificationContext'
import { ConfigProvider } from '@/contexts/ConfigContext'
import { DataProvider, useData } from '@/contexts/DataContext'
import Prestations from '@/pages/Prestations'
import type { Prestation } from '@/types'

const PRESTATION_HEADERS = [
  'date',
  'nom_client',
  'type_prestation',
  'montant',
  'paiement_id',
  'associatif',
  'notes',
  'id',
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
  'id',
]
const CLIENTS_HEADERS = ['nom', 'email', 'telephone', 'adresse', 'numero_siret', 'id']
const TYPE_HEADERS = ['nom', 'montant_suggere', 'id']
const DEPENSE_HEADERS = ['date', 'compte', 'montant', 'description', 'id']
const JOURNAL_HEADERS = [
  'timestamp',
  'action',
  'entite',
  'identifiant',
  'description',
  'avant',
  'apres',
]

const OLD_ROWS: (string | number)[][] = [
  ['2025-09-19', 'Elisa VIENOT', 'Conseil', 120, '250926004', 'FALSE', '', 'old-1'],
  ['2025-09-19', 'Dongyun LEE', 'Conseil', 90, '250926006', 'FALSE', '', 'old-2'],
  ['2025-09-25', 'OKTOGONE Groupe', 'Atelier', 80, '250924007', 'FALSE', '', 'old-3'],
  ['2026-01-12', 'Elisa VIENOT', 'Conseil', 120, '260115001', 'FALSE', '', 'old-4'],
  ['2026-02-03', 'Dongyun LEE', 'Formation', 200, '260210002', 'FALSE', '', 'old-5'],
  ['2026-03-18', 'OKTOGONE Groupe', 'Atelier', 80, '260320003', 'FALSE', '', 'old-6'],
  ['2026-05-07', 'Elisa VIENOT', 'Conseil', 120, '260510001', 'FALSE', '', 'old-7'],
]

const UNPAID_ROWS: (string | number)[][] = [
  ['2026-07-02', 'OKTOGONE Groupe', 'Atelier', 60, '', 'FALSE', '', 'new-1'],
  ['2026-07-16', 'OKTOGONE Groupe', 'Atelier', 60, '', 'FALSE', '', 'new-2'],
  ['2026-07-23', 'OKTOGONE Groupe', 'Atelier', 80, '', 'FALSE', '', 'new-3'],
  ['2026-07-30', 'OKTOGONE Groupe', 'Atelier', 60, '', 'FALSE', '', 'new-4'],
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

function seedSheets(emu: SheetsEmulator, prestationRows: (string | number)[][]) {
  emu.setSheet('Clients', CLIENTS_HEADERS, [
    ['Elisa VIENOT', 'elisa@example.com', '', '', '', 'client-1'],
    ['Dongyun LEE', 'dongyun@example.com', '', '', '', 'client-2'],
    ['OKTOGONE Groupe', 'contact@oktogone.example', '', '', '', 'client-3'],
  ])
  emu.setSheet('TypeDePrestation', TYPE_HEADERS, [
    ['Conseil', 120, 'type-1'],
    ['Atelier', 80, 'type-2'],
    ['Formation', 200, 'type-3'],
  ])
  emu.setSheet('Prestation', PRESTATION_HEADERS, prestationRows)
  emu.setSheet('Paiement', PAIEMENT_HEADERS, [
    ['250924007', 'OKTOGONE Groupe', 80, '2025-09-24', 'virement', '', '', '', 'pay-1'],
    ['250926004', 'Elisa VIENOT', 120, '2025-09-26', 'virement', '', '', '', 'pay-2'],
    ['250926006', 'Dongyun LEE', 90, '2025-09-26', 'cheque', '', '', '', 'pay-3'],
    ['260115001', 'Elisa VIENOT', 120, '2026-01-15', 'virement', '', '', '', 'pay-4'],
    ['260210002', 'Dongyun LEE', 200, '2026-02-10', 'virement', '', '', '', 'pay-5'],
    ['260320003', 'OKTOGONE Groupe', 80, '2026-03-20', 'virement', '', '', '', 'pay-6'],
    ['260510001', 'Elisa VIENOT', 120, '2026-05-10', 'virement', '', '', '', 'pay-7'],
  ])
  emu.setSheet('Depense', DEPENSE_HEADERS, [])
  emu.setSheet('Journal', JOURNAL_HEADERS, [])
  emu.setSheet('_Meta', ['key', 'value'], [
    ['schema_version', '6'],
    ['revision', '0'],
    ['last_paiement_reference', ''],
  ])
}

type DataCtx = ReturnType<typeof useData>
let ctx: DataCtx | null = null
function CtxCapture() {
  ctx = useData()
  return null
}

function renderApp() {
  return render(
    <MemoryRouter>
      <AuthProvider>
        <NotificationProvider>
          <ConfigProvider>
            <DataProvider>
              <Prestations />
              <CtxCapture />
            </DataProvider>
          </ConfigProvider>
        </NotificationProvider>
      </AuthProvider>
    </MemoryRouter>
  )
}

function unpaidPrestations(client: string): Prestation[] {
  return ctx!.prestations
    .filter((p) => !p.paiement_id && !p.associatif && p.nom_client === client)
}

async function createPaiement(prestations: Prestation[]) {
  const paiement = {
    client: 'OKTOGONE Groupe',
    notes: '',
  }
  await act(async () => {
    await ctx!.addPaiement(paiement, prestations)
  })
}

let emu: SheetsEmulator

beforeEach(() => {
  localStorage.clear()
  ctx = null
  seedAuthAndConfig()
})

describe('paiement creation targets the correct sheet rows', () => {
  it('writes the new paiement_id on the selected rows even though <Prestations/> sorted the list', async () => {
    emu = new SheetsEmulator()
    seedSheets(emu, [...OLD_ROWS, ...UNPAID_ROWS])
    server.use(...emu.handlers())

    renderApp()
    await waitFor(() => expect(ctx!.prestations).toHaveLength(11))
    await screen.findAllByText('OKTOGONE Groupe')

    const selected = unpaidPrestations('OKTOGONE Groupe')
    expect(selected).toHaveLength(4)

    const before = emu.raw('Prestation').map((r) => [...r])
    await createPaiement(selected)
    const grid = emu.raw('Prestation')
    const newRef = String(emu.raw('Paiement').at(-1)![0])

    grid.forEach((row, gridIdx) => {
      const isTarget = selected.some((prestation) => prestation.id === before[gridIdx][7])
      if (isTarget) {
        const expected = [...before[gridIdx]]
        expected[4] = newRef
        expect(row).toEqual(expected)
      } else {
        expect(row).toEqual(before[gridIdx])
      }
    })
  })

  it('targets the right rows when blank (deleted) rows exist among older prestations', async () => {
    emu = new SheetsEmulator()
    const rows: (string | number)[][] = [
      OLD_ROWS[0],
      OLD_ROWS[1],
      ['', '', '', '', '', '', ''],
      OLD_ROWS[2],
      OLD_ROWS[3],
      ['', '', '', '', '', '', ''],
      OLD_ROWS[4],
      OLD_ROWS[5],
      OLD_ROWS[6],
      ...UNPAID_ROWS,
    ]
    seedSheets(emu, rows)
    server.use(...emu.handlers())

    renderApp()
    await waitFor(() => expect(ctx!.prestations).toHaveLength(11))
    await screen.findAllByText('OKTOGONE Groupe')

    const selected = unpaidPrestations('OKTOGONE Groupe')
    expect(selected).toHaveLength(4)

    const before = emu.raw('Prestation').map((r) => [...r])
    await createPaiement(selected)
    const grid = emu.raw('Prestation')
    const newRef = String(emu.raw('Paiement').at(-1)![0])

    grid.forEach((row, gridIdx) => {
      const isTarget = selected.some((prestation) => prestation.id === before[gridIdx][7])
      if (isTarget) {
        const expected = [...before[gridIdx]]
        expected[4] = newRef
        expect(row).toEqual(expected)
      } else {
        expect(row).toEqual(before[gridIdx])
      }
    })
  })
})
