import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Journal from '@/pages/Journal'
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

    const searchInput = screen.getByPlaceholderText('Rechercher dans le journal...')
    await user.type(searchInput, 'Celine')

    expect(screen.getAllByText(/Céline Kessler/).length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText(/Dupont SARL/)).not.toBeInTheDocument()
  })
})
