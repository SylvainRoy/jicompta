import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Journal from '@/pages/Journal'
import { MemoryRouter } from 'react-router-dom'
import type { JournalLogEntry } from '@/types'

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockGetJournal = vi.hoisted(() => vi.fn())
const mockNotification = vi.hoisted(() => ({ error: vi.fn() }))

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true }),
}))

vi.mock('@/contexts/ConfigContext', () => ({
  useConfig: () => ({ isConfigured: true }),
}))

vi.mock('@/contexts/NotificationContext', () => ({
  useNotification: () => mockNotification,
}))

vi.mock('@/services/googleSheets', () => ({
  getJournal: mockGetJournal,
}))

const entries: JournalLogEntry[] = [
  {
    timestamp: '2026-03-10T10:00:00.000Z',
    action: 'MODIFICATION',
    entite: 'Client',
    identifiant: 'Céline Kessler',
    description: 'Modification du client "Céline Kessler"',
    avant: null,
    apres: null,
  },
  {
    timestamp: '2026-03-09T09:00:00.000Z',
    action: 'AJOUT',
    entite: 'Client',
    identifiant: 'Dupont SARL',
    description: 'Ajout du client "Dupont SARL"',
    avant: null,
    apres: null,
  },
]

describe('Journal page', () => {
  beforeEach(() => {
    mockGetJournal.mockResolvedValue({ data: entries })
  })

  it('finds the "Céline Kessler" entry when typing "Celine"', async () => {
    const user = userEvent.setup()
    render(<Journal />)

    await waitFor(() =>
      expect(screen.getByText(/Céline Kessler/)).toBeInTheDocument()
    )
    expect(screen.getAllByText('Ancien format', { selector: 'span' })).toHaveLength(2)

    const searchInput = screen.getByPlaceholderText('Rechercher dans le journal...')
    await user.type(searchInput, 'Celine')

    expect(screen.getAllByText(/Céline Kessler/).length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText(/Dupont SARL/)).not.toBeInTheDocument()
  })

  it('groups details under the action and filters by status and origin', async () => {
    const user = userEvent.setup()
    const header: JournalLogEntry = {
      ...entries[0], entite: 'Paiement', identifiant: '2606100001', avant: null, apres: null,
      description: 'Paiement créé', action_id: 'payment', niveau: 'ACTION', operation: 'Créer un paiement',
      origine: 'Paiement', statut: 'OK', utilisateur: 'test@example.com', appareil: 'Chrome / Android',
    }
    mockGetJournal.mockResolvedValue({ data: [
      { ...header, niveau: 'DETAIL', entite: 'Prestation', description: 'Rattachement du conseil' },
      header,
      { ...header, action_id: 'failure', statut: 'ÉCHEC', origine: 'Paramètres', description: 'Restauration refusée' },
    ] })
    render(<MemoryRouter><Journal /></MemoryRouter>)
    expect(await screen.findByText('Paiement créé')).toBeInTheDocument()
    expect(screen.queryByText(/Rattachement du conseil/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Voir les détails' }))
    expect(screen.getByText(/Rattachement du conseil/)).toBeInTheDocument()
    expect(screen.getAllByText(/Chrome \/ Android/)).toHaveLength(2)
    await user.selectOptions(screen.getByLabelText('Origine'), 'Paiement')
    expect(screen.queryByText('Restauration refusée')).not.toBeInTheDocument()
    await user.selectOptions(screen.getByLabelText('Origine'), '')
    await user.selectOptions(screen.getByLabelText('Statut'), 'ÉCHEC')
    expect(screen.getByText('Restauration refusée')).toBeInTheDocument()
    expect(screen.queryByText('Paiement créé')).not.toBeInTheDocument()
  })
})
