import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Clients from '@/pages/Clients'
import { mockClients } from '../mocks/data'

// ---------------------------------------------------------------------------
// Mock DataContext
// ---------------------------------------------------------------------------

const mockUseData = vi.hoisted(() => vi.fn())
vi.mock('@/contexts/DataContext', () => ({
  useData: mockUseData,
}))

const mockNotification = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))
vi.mock('@/contexts/NotificationContext', () => ({
  useNotification: () => mockNotification,
}))

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Default mock return value with data loaded */
function withClients(overrides: Record<string, unknown> = {}) {
  mockUseData.mockReturnValue({
    clients: mockClients,
    prestations: [],
    paiements: [],
    depenses: [],
    isLoading: false,
    addClient: vi.fn().mockResolvedValue(undefined),
    updateClient: vi.fn().mockResolvedValue(undefined),
    deleteClient: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  })
}

/** Mock return value for loading state */
function withLoading() {
  mockUseData.mockReturnValue({
    clients: [],
    isLoading: true,
    addClient: vi.fn(),
    updateClient: vi.fn(),
    deleteClient: vi.fn(),
  })
}

/** Mock return value with no clients */
function withEmpty() {
  mockUseData.mockReturnValue({
    clients: [],
    isLoading: false,
    addClient: vi.fn().mockResolvedValue(undefined),
    updateClient: vi.fn().mockResolvedValue(undefined),
    deleteClient: vi.fn().mockResolvedValue(undefined),
  })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Clients page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // 1. Loading state
  it('shows Loading spinner when isLoading is true', () => {
    withLoading()
    render(<Clients />)

    expect(screen.getByRole('status', { name: 'Chargement' })).toBeInTheDocument()
  })

  // 2. Empty state (no data)
  it('shows empty state with title and CTA when there are no clients', () => {
    withEmpty()
    render(<Clients />)

    expect(screen.getByText('Aucun client')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Ajouter un client' })).toBeInTheDocument()
  })

  // 3. Data display
  it('displays client data in the table', () => {
    withClients()
    render(<Clients />)

    // Client names appear (twice each: mobile card + desktop table row)
    for (const client of mockClients) {
      expect(screen.getAllByText(client.nom).length).toBeGreaterThanOrEqual(1)
      expect(screen.getAllByText(client.email).length).toBeGreaterThanOrEqual(1)
    }

    // Telephone appears for those that have one
    expect(screen.getAllByText('0612345678').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('0698765432').length).toBeGreaterThanOrEqual(1)

    // SIRET appears for the one client that has it
    expect(screen.getAllByText('12345678901234').length).toBeGreaterThanOrEqual(1)
  })

  // 4. Results count
  it('shows correct results count in footer', () => {
    withClients()
    render(<Clients />)

    // Both mobile and desktop footers show "3 clients"
    const counts = screen.getAllByText('3 clients')
    expect(counts.length).toBeGreaterThanOrEqual(1)
  })

  // 5. Search filtering
  it('filters clients when typing in search bar', async () => {
    withClients()
    const user = userEvent.setup()
    render(<Clients />)

    const searchInput = screen.getByPlaceholderText(
      'Rechercher par nom, email, téléphone ou SIRET...',
    )
    await user.type(searchInput, 'Dupont')

    // Dupont should still be visible
    expect(screen.getAllByText('Dupont SARL').length).toBeGreaterThanOrEqual(1)

    // Martin & Co should be filtered out
    expect(screen.queryByText('Martin & Co')).not.toBeInTheDocument()

    // Count should update
    expect(screen.getAllByText(/1 client/).length).toBeGreaterThanOrEqual(1)
  })

  // 6. Search no results
  it('shows "Aucun client trouvé" when search matches nothing', async () => {
    withClients()
    const user = userEvent.setup()
    render(<Clients />)

    const searchInput = screen.getByPlaceholderText(
      'Rechercher par nom, email, téléphone ou SIRET...',
    )
    await user.type(searchInput, 'zzzznonexistent')

    expect(screen.getByText('Aucun client trouvé')).toBeInTheDocument()
  })

  // 7. Open add modal
  it('opens add modal with correct title when clicking add button', async () => {
    withClients()
    const user = userEvent.setup()
    render(<Clients />)

    await user.click(screen.getByRole('button', { name: '+ Ajouter un client' }))

    // Modal title rendered as h3
    expect(screen.getByText('Ajouter un client')).toBeInTheDocument()
  })

  // 8. Open delete modal
  it('opens delete confirmation modal when clicking Supprimer', async () => {
    withClients()
    const user = userEvent.setup()
    render(<Clients />)

    // Both mobile and desktop render Supprimer buttons; click the first one
    const deleteButtons = screen.getAllByText('Supprimer')
    await user.click(deleteButtons[0])

    expect(screen.getByText('Supprimer le client')).toBeInTheDocument()
    // The list is sorted alphabetically, so the first Supprimer button
    // corresponds to Association Locale (index 2 in the original array)
    expect(
      screen.getByText(/Êtes-vous sûr de vouloir supprimer le client/),
    ).toBeInTheDocument()
  })

  // 9. Confirm delete calls deleteClient
  it('calls deleteClient when confirming deletion', async () => {
    const deleteClient = vi.fn().mockResolvedValue(undefined)
    withClients({ deleteClient })
    const user = userEvent.setup()
    render(<Clients />)

    // Click the first Supprimer button to open the confirm modal
    const deleteButtons = screen.getAllByText('Supprimer')
    await user.click(deleteButtons[0])

    // The confirm modal now has its own "Supprimer" confirm button
    // Find the confirm modal and click its Supprimer button
    const modal = screen.getByText('Supprimer le client').closest('.fixed')!
    const confirmButton = within(modal as HTMLElement).getAllByText('Supprimer')
    // The last one is the confirm button in the footer
    await user.click(confirmButton[confirmButton.length - 1])

    expect(deleteClient).toHaveBeenCalledTimes(1)
  })

  // 10. Cancel button in delete modal
  it('closes delete modal when clicking Annuler', async () => {
    withClients()
    const user = userEvent.setup()
    render(<Clients />)

    // Open delete modal
    const deleteButtons = screen.getAllByText('Supprimer')
    await user.click(deleteButtons[0])

    // Confirm modal is visible
    expect(screen.getByText('Supprimer le client')).toBeInTheDocument()

    // Click Annuler
    await user.click(screen.getByRole('button', { name: 'Annuler' }))

    // Modal title should no longer be visible
    expect(screen.queryByText('Supprimer le client')).not.toBeInTheDocument()
  })
})

describe('accent-insensitive search', () => {
  it('finds "Céline Kessler" when typing "Celine"', async () => {
    const user = userEvent.setup()
    withClients({
      clients: [
        { nom: 'Céline Kessler', email: 'celine@example.fr', telephone: '', adresse: '', numero_siret: '', _rowNumber: 0 },
        { nom: 'Dupont SARL', email: 'dupont@example.fr', telephone: '', adresse: '', numero_siret: '', _rowNumber: 1 },
      ],
    })
    render(<Clients />)

    const searchInput = screen.getByPlaceholderText(
      'Rechercher par nom, email, téléphone ou SIRET...',
    )
    await user.type(searchInput, 'Celine')

    expect(screen.getAllByText('Céline Kessler').length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText('Dupont SARL')).not.toBeInTheDocument()
  })
})
describe('alphabetical sorting', () => {
  it('renders clients alphabetically by nom (French collation), without mutating the context array', () => {
    const clients = [
      { nom: 'Martin & Co', email: 'martin@example.fr', telephone: '', adresse: '', numero_siret: '', _rowNumber: 0 },
      { nom: 'Élodie Petit', email: 'elodie@example.fr', telephone: '', adresse: '', numero_siret: '', _rowNumber: 1 },
      { nom: 'Bernard SAS', email: 'bernard@example.fr', telephone: '', adresse: '', numero_siret: '', _rowNumber: 2 },
    ]
    const originalOrder = clients.map((c) => c.nom)
    withClients({ clients })
    render(<Clients />)

    // Desktop table rows are in document order
    const rows = screen.getAllByRole('row').slice(1) // skip header
    const renderedNames = rows.map((r) => r.cells[0].textContent)
    expect(renderedNames).toEqual(['Bernard SAS', 'Élodie Petit', 'Martin & Co'])

    // The context array was not sorted in place
    expect(clients.map((c) => c.nom)).toEqual(originalOrder)
  })
})

describe('rename confirmation', () => {
  const renamePrestations = [
    { date: '2026-03-01', nom_client: 'Association Locale', type_prestation: 'Conseil', montant: 100, paiement_id: '', associatif: false, _rowNumber: 0 },
    { date: '2026-03-02', nom_client: 'Dupont SARL', type_prestation: 'Conseil', montant: 100, paiement_id: '', associatif: false, _rowNumber: 1 },
  ]
  const renamePaiements = [
    { reference: '2603010001', client: 'Association Locale', total: 100, _rowNumber: 0 },
  ]
  const renameDepenses = [
    { date: '2026-03-03', compte: 'Association Locale', montant: 20, description: 'Frais', _rowNumber: 0 },
  ]

  async function renameFirstClient(user: ReturnType<typeof userEvent.setup>, updateClient: ReturnType<typeof vi.fn>) {
    withClients({
      updateClient,
      prestations: renamePrestations,
      paiements: renamePaiements,
      depenses: renameDepenses,
    })
    render(<Clients />)

    // Alphabetical order: 'Association Locale' (index 2) is first
    const modifierButtons = screen.getAllByText('Modifier')
    await user.click(modifierButtons[0])

    const nomInput = screen.getByPlaceholderText('Nom du client')
    await user.clear(nomInput)
    await user.type(nomInput, 'Nouvelle Association')

    // The form's submit button is the last "Modifier" button in the DOM
    await user.click(screen.getAllByRole('button', { name: 'Modifier' }).at(-1)!)
  }

  it('shows a confirmation with reference counts before saving a rename', async () => {
    const updateClient = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    await renameFirstClient(user, updateClient)

    expect(screen.getByText('Renommer le client')).toBeInTheDocument()
    expect(
      screen.getByText(/mettra à jour 1 prestation\(s\), 1 paiement\(s\) et 1 dépense\(s\)/)
    ).toBeInTheDocument()
    expect(screen.getByText(/conserveront l'ancien nom/)).toBeInTheDocument()
    expect(updateClient).not.toHaveBeenCalled()
  })

  it('does not save when the rename confirmation is cancelled', async () => {
    const updateClient = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    await renameFirstClient(user, updateClient)

    const modal = screen.getByText('Renommer le client').closest('.fixed')!
    await user.click(within(modal as HTMLElement).getByRole('button', { name: 'Annuler' }))

    expect(updateClient).not.toHaveBeenCalled()
    expect(screen.queryByText('Renommer le client')).not.toBeInTheDocument()
    // Edit modal stays open
    expect(screen.getByText('Modifier le client')).toBeInTheDocument()
  })

  it('calls updateClient with the freshly resolved index on confirm', async () => {
    const updateClient = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    await renameFirstClient(user, updateClient)

    await user.click(screen.getByRole('button', { name: 'Renommer' }))

    expect(updateClient).toHaveBeenCalledTimes(1)
    expect(updateClient).toHaveBeenCalledWith(
      2, // Association Locale's index in the original array
      expect.objectContaining({ nom: 'Nouvelle Association' })
    )
    expect(screen.queryByText('Modifier le client')).not.toBeInTheDocument()
  })

  it('saves directly without confirmation when the name is unchanged', async () => {
    const updateClient = vi.fn().mockResolvedValue(undefined)
    withClients({ updateClient })
    const user = userEvent.setup()
    render(<Clients />)

    const modifierButtons = screen.getAllByText('Modifier')
    await user.click(modifierButtons[0])

    const emailInput = screen.getByPlaceholderText('email@exemple.com')
    await user.clear(emailInput)
    await user.type(emailInput, 'nouveau@asso.fr')

    await user.click(screen.getAllByRole('button', { name: 'Modifier' }).at(-1)!)

    expect(updateClient).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Renommer le client')).not.toBeInTheDocument()
  })
})
