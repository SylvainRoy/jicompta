import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import TypesPrestations from '@/pages/TypesPrestations'
import { mockTypesPrestations } from '../mocks/data'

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
function withTypes(overrides: Record<string, unknown> = {}) {
  mockUseData.mockReturnValue({
    typesPrestations: mockTypesPrestations,
    prestations: [],
    isLoading: false,
    addTypePrestation: vi.fn().mockResolvedValue(undefined),
    updateTypePrestation: vi.fn().mockResolvedValue(undefined),
    deleteTypePrestation: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  })
}

/** Mock return value for loading state */
function withLoading() {
  mockUseData.mockReturnValue({
    typesPrestations: [],
    isLoading: true,
    addTypePrestation: vi.fn(),
    updateTypePrestation: vi.fn(),
    deleteTypePrestation: vi.fn(),
  })
}

/** Mock return value with no types */
function withEmpty() {
  mockUseData.mockReturnValue({
    typesPrestations: [],
    isLoading: false,
    addTypePrestation: vi.fn().mockResolvedValue(undefined),
    updateTypePrestation: vi.fn().mockResolvedValue(undefined),
    deleteTypePrestation: vi.fn().mockResolvedValue(undefined),
  })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('TypesPrestations page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // 1. Loading state
  it('shows Loading spinner when isLoading is true', () => {
    withLoading()
    render(<TypesPrestations />)

    expect(screen.getByRole('status', { name: 'Chargement' })).toBeInTheDocument()
  })

  // 2. Empty state (no data)
  it('shows empty state with title and CTA when there are no types', () => {
    withEmpty()
    render(<TypesPrestations />)

    expect(screen.getByText('Aucun type de prestation')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Ajouter un type' })).toBeInTheDocument()
  })

  // 3. Data display
  it('displays type data in the table including formatted currency', () => {
    withTypes()
    render(<TypesPrestations />)

    // Type names appear (twice each: mobile card + desktop table row)
    for (const type of mockTypesPrestations) {
      expect(screen.getAllByText(type.nom).length).toBeGreaterThanOrEqual(1)
    }

    // Formatted currency amounts (French locale: "500,00 €", "1 200,00 €", "800,00 €")
    // The non-breaking space before the euro sign and as thousands separator
    // means we use a regex to be resilient to whitespace variations.
    expect(screen.getAllByText(/500,00/).length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText(/1.*200,00/).length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText(/800,00/).length).toBeGreaterThanOrEqual(1)
  })

  // 4. Results count
  it('shows correct results count in footer', () => {
    withTypes()
    render(<TypesPrestations />)

    // Both mobile and desktop footers show "3 types"
    const counts = screen.getAllByText('3 types')
    expect(counts.length).toBeGreaterThanOrEqual(1)
  })

  // 5. Search filtering
  it('filters types when typing in search bar', async () => {
    withTypes()
    const user = userEvent.setup()
    render(<TypesPrestations />)

    const searchInput = screen.getByPlaceholderText('Rechercher un type de prestation...')
    await user.type(searchInput, 'Conseil')

    // Conseil should still be visible
    expect(screen.getAllByText('Conseil').length).toBeGreaterThanOrEqual(1)

    // Formation should be filtered out
    expect(screen.queryByText('Formation')).not.toBeInTheDocument()

    // Count should update
    expect(screen.getAllByText(/1 type(?!s)/).length).toBeGreaterThanOrEqual(1)
  })

  // 6. Search no results
  it('shows "Aucun type trouvé" when search matches nothing', async () => {
    withTypes()
    const user = userEvent.setup()
    render(<TypesPrestations />)

    const searchInput = screen.getByPlaceholderText('Rechercher un type de prestation...')
    await user.type(searchInput, 'zzzznonexistent')

    expect(screen.getByText('Aucun type trouvé')).toBeInTheDocument()
  })

  // 7. Open add modal
  it('opens add modal with correct title when clicking add button', async () => {
    withTypes()
    const user = userEvent.setup()
    render(<TypesPrestations />)

    await user.click(screen.getByRole('button', { name: '+ Ajouter un type' }))

    // Modal title rendered as h3
    expect(screen.getByText('Ajouter un type de prestation')).toBeInTheDocument()
  })

  // 8. Open delete modal
  it('opens delete confirmation modal when clicking Supprimer', async () => {
    withTypes()
    const user = userEvent.setup()
    render(<TypesPrestations />)

    // Both mobile and desktop render Supprimer buttons; click the first one
    const deleteButtons = screen.getAllByText('Supprimer')
    await user.click(deleteButtons[0])

    expect(screen.getByText('Supprimer le type de prestation')).toBeInTheDocument()
    expect(
      screen.getByText(/Êtes-vous sûr de vouloir supprimer le type/),
    ).toBeInTheDocument()
  })

  // 9. Confirm delete calls deleteTypePrestation
  it('calls deleteTypePrestation when confirming deletion', async () => {
    const deleteTypePrestation = vi.fn().mockResolvedValue(undefined)
    withTypes({ deleteTypePrestation })
    const user = userEvent.setup()
    render(<TypesPrestations />)

    // Click the first Supprimer button to open the confirm modal
    const deleteButtons = screen.getAllByText('Supprimer')
    await user.click(deleteButtons[0])

    // The confirm modal now has its own "Supprimer" confirm button
    // Find the confirm modal and click its Supprimer button
    const modal = screen.getByText('Supprimer le type de prestation').closest('.fixed')!
    const confirmButton = within(modal as HTMLElement).getAllByText('Supprimer')
    // The last one is the confirm button in the footer
    await user.click(confirmButton[confirmButton.length - 1])

    expect(deleteTypePrestation).toHaveBeenCalledTimes(1)
  })

  // 10. Cancel button in delete modal
  it('closes delete modal when clicking Annuler', async () => {
    withTypes()
    const user = userEvent.setup()
    render(<TypesPrestations />)

    // Open delete modal
    const deleteButtons = screen.getAllByText('Supprimer')
    await user.click(deleteButtons[0])

    // Confirm modal is visible
    expect(screen.getByText('Supprimer le type de prestation')).toBeInTheDocument()

    // Click Annuler
    await user.click(screen.getByRole('button', { name: 'Annuler' }))

    // Modal title should no longer be visible
    expect(screen.queryByText('Supprimer le type de prestation')).not.toBeInTheDocument()
  })
})

describe('accent-insensitive search', () => {
  it('finds "Médiation" when typing "mediation"', async () => {
    const user = userEvent.setup()
    withTypes({
      typesPrestations: [
        { nom: 'Médiation', montant_suggere: 100, _rowNumber: 0 },
        { nom: 'Conseil', montant_suggere: 500, _rowNumber: 1 },
      ],
    })
    render(<TypesPrestations />)

    const searchInput = screen.getByPlaceholderText('Rechercher un type de prestation...')
    await user.type(searchInput, 'mediation')

    expect(screen.getAllByText('Médiation').length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText('Conseil')).not.toBeInTheDocument()
  })
})
describe('alphabetical sorting', () => {
  it('renders types alphabetically by nom (French collation), without mutating the context array', () => {
    const typesPrestations = [
      { nom: 'Médiation', montant_suggere: 100, _rowNumber: 0 },
      { nom: 'Atelier', montant_suggere: 80, _rowNumber: 1 },
      { nom: 'Évaluation', montant_suggere: 150, _rowNumber: 2 },
    ]
    const originalOrder = typesPrestations.map((t) => t.nom)
    withTypes({ typesPrestations })
    render(<TypesPrestations />)

    const rows = screen.getAllByRole('row').slice(1) // skip header
    const renderedNames = rows.map((r) => r.cells[0].textContent)
    expect(renderedNames).toEqual(['Atelier', 'Évaluation', 'Médiation'])

    expect(typesPrestations.map((t) => t.nom)).toEqual(originalOrder)
  })
})

describe('rename confirmation', () => {
  const renamePrestations = [
    { date: '2026-03-01', nom_client: 'Dupont SARL', type_prestation: 'Conseil', montant: 500, paiement_id: '', associatif: false, _rowNumber: 0 },
    { date: '2026-03-02', nom_client: 'Martin & Co', type_prestation: 'Conseil', montant: 300, paiement_id: '', associatif: false, _rowNumber: 1 },
    { date: '2026-03-03', nom_client: 'Martin & Co', type_prestation: 'Formation', montant: 100, paiement_id: '', associatif: false, _rowNumber: 2 },
  ]

  async function renameFirstType(user: ReturnType<typeof userEvent.setup>, updateTypePrestation: ReturnType<typeof vi.fn>) {
    withTypes({ updateTypePrestation, prestations: renamePrestations })
    render(<TypesPrestations />)

    // Alphabetical order: 'Conseil' (index 0) is first
    const modifierButtons = screen.getAllByText('Modifier')
    await user.click(modifierButtons[0])

    const nomInput = screen.getByPlaceholderText("Ex: Cours individuel à l'unité")
    await user.clear(nomInput)
    await user.type(nomInput, 'Consultation')

    // The form's submit button is the last "Modifier" button in the DOM
    await user.click(screen.getAllByRole('button', { name: 'Modifier' }).at(-1)!)
  }

  it('shows a confirmation with the prestation count before saving a rename', async () => {
    const updateTypePrestation = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    await renameFirstType(user, updateTypePrestation)

    expect(screen.getByText('Renommer le type de prestation')).toBeInTheDocument()
    expect(screen.getByText(/mettra à jour 2 prestation\(s\)/)).toBeInTheDocument()
    expect(screen.getByText(/conserveront l'ancien nom/)).toBeInTheDocument()
    expect(updateTypePrestation).not.toHaveBeenCalled()
  })

  it('does not save when the rename confirmation is cancelled', async () => {
    const updateTypePrestation = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    await renameFirstType(user, updateTypePrestation)

    const modal = screen.getByText('Renommer le type de prestation').closest('.fixed')!
    await user.click(within(modal as HTMLElement).getByRole('button', { name: 'Annuler' }))

    expect(updateTypePrestation).not.toHaveBeenCalled()
    expect(screen.queryByText('Renommer le type de prestation')).not.toBeInTheDocument()
    // Edit modal stays open
    expect(screen.getByText('Modifier le type de prestation')).toBeInTheDocument()
  })

  it('calls updateTypePrestation with the original entity on confirm', async () => {
    const updateTypePrestation = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    await renameFirstType(user, updateTypePrestation)

    await user.click(screen.getByRole('button', { name: 'Renommer' }))

    expect(updateTypePrestation).toHaveBeenCalledTimes(1)
    expect(updateTypePrestation).toHaveBeenCalledWith(
      mockTypesPrestations[0],
      expect.objectContaining({ nom: 'Consultation' })
    )
    expect(screen.queryByText('Modifier le type de prestation')).not.toBeInTheDocument()
  })

  it('saves directly without confirmation when the name is unchanged', async () => {
    const updateTypePrestation = vi.fn().mockResolvedValue(undefined)
    withTypes({ updateTypePrestation })
    const user = userEvent.setup()
    render(<TypesPrestations />)

    const modifierButtons = screen.getAllByText('Modifier')
    await user.click(modifierButtons[0])

    const montantInput = screen.getByRole('spinbutton')
    await user.clear(montantInput)
    await user.type(montantInput, '600')

    await user.click(screen.getAllByRole('button', { name: 'Modifier' }).at(-1)!)

    expect(updateTypePrestation).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Renommer le type de prestation')).not.toBeInTheDocument()
  })
})
