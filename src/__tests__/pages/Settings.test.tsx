import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import Settings from '@/pages/Settings'

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockUseData = vi.hoisted(() => vi.fn())
const mockUseConfig = vi.hoisted(() => vi.fn())
const mockNotification = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))

vi.mock('@/contexts/DataContext', () => ({
  useData: mockUseData,
}))

vi.mock('@/contexts/ConfigContext', () => ({
  useConfig: mockUseConfig,
}))

vi.mock('@/contexts/NotificationContext', () => ({
  useNotification: () => mockNotification,
}))

vi.mock('@/services/googleSetup', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/googleSetup')>()
  return {
    ...actual,
    loadRepositories: () => [],
    getEnvironment: () => Promise.resolve('production'),
    listBackups: () => Promise.resolve([]),
  }
})

vi.mock('@/services/googleSheets', () => ({
  runDatabaseAudit: vi.fn(),
  logAudit: vi.fn(),
}))

function renderPage() {
  return render(
    <MemoryRouter>
      <Settings />
    </MemoryRouter>,
  )
}

const mockConfig = {
  spreadsheetId: 'mock-spreadsheet-id',
  templateFactureId: 'tpl-f',
  templateRecuId: 'tpl-r',
  folderComptabiliteId: 'folder-c',
  folderFacturesId: 'folder-f',
  folderRecusId: 'folder-r',
  setupDate: '2026-01-15',
  version: '2',
  folderName: 'Comptabilite',
}

function defaultDataReturn(overrides: Record<string, unknown> = {}) {
  return {
    refreshAll: vi.fn().mockResolvedValue(undefined),
    safeMode: true,
    setSafeMode: vi.fn().mockResolvedValue(undefined),
    auditAfterChange: vi.fn(),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Settings page', () => {
  beforeEach(() => {
    mockUseData.mockReturnValue(defaultDataReturn())
    mockUseConfig.mockReturnValue({
      config: mockConfig,
      isConfigured: true,
      saveConfig: vi.fn(),
      clearConfig: vi.fn(),
    })
  })

  it('shows the safe-mode switch as on when safeMode is enabled', async () => {
    renderPage()
    const toggle = await screen.findByRole('switch', { name: 'Mode sécurisé' })
    expect(toggle).toBeChecked()
  })

  it('shows the safe-mode switch as off when safeMode is disabled', async () => {
    mockUseData.mockReturnValue(defaultDataReturn({ safeMode: false }))
    renderPage()
    const toggle = await screen.findByRole('switch', { name: 'Mode sécurisé' })
    expect(toggle).not.toBeChecked()
  })

  it('calls setSafeMode(false) when the switch is toggled off', async () => {
    const user = userEvent.setup()
    const setSafeMode = vi.fn().mockResolvedValue(undefined)
    mockUseData.mockReturnValue(defaultDataReturn({ setSafeMode }))
    renderPage()

    const toggle = await screen.findByRole('switch', { name: 'Mode sécurisé' })
    await user.click(toggle)

    expect(setSafeMode).toHaveBeenCalledWith(false)
  })
})
