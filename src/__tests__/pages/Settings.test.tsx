import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, act, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import Settings from '@/pages/Settings'
import { LATEST_SCHEMA_VERSION } from '@/services/googleSetup'
import { runDatabaseAudit, logAudit } from '@/services/googleSheets'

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
const mockBackupService = vi.hoisted(() => ({
  listBackups: vi.fn(),
  previewBackup: vi.fn(),
  restoreFromBackup: vi.fn(),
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
    listBackups: mockBackupService.listBackups,
    previewBackup: mockBackupService.previewBackup,
    restoreFromBackup: mockBackupService.restoreFromBackup,
  }
})

vi.mock('@/services/googleSheets', () => ({
  runDatabaseAudit: vi.fn(),
  logAudit: vi.fn(),
  logErrorEntry: vi.fn(),
}))

vi.mock('@/utils/auditDatabase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/auditDatabase')>()
  return { ...actual, openAuditReportInNewTab: vi.fn() }
})

const mockRunDatabaseAudit = vi.mocked(runDatabaseAudit)
const mockLogAudit = vi.mocked(logAudit)

const cleanReport = {
  issues: [],
  categories: [],
  totalChecks: 20,
  passedChecks: 20,
  errorCount: 0,
  warningCount: 0,
}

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
    reloadAfterRestore: vi.fn().mockResolvedValue(undefined),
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
    vi.clearAllMocks()
    mockBackupService.listBackups.mockResolvedValue([])
    mockBackupService.previewBackup.mockResolvedValue(null)
    mockBackupService.restoreFromBackup.mockResolvedValue(undefined)
    mockRunDatabaseAudit.mockResolvedValue(cleanReport)
    mockLogAudit.mockResolvedValue(undefined)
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

  it('requires and displays a restore preview before confirming, then reloads after restore', async () => {
    const user = userEvent.setup()
    const backup = {
      id: 'backup-1',
      name: 'compta_backup_260101_120000',
      createdTime: '2026-01-01T12:00:00Z',
      date: '260101',
      time: '120000',
    }
    const preview = {
      report: { ...cleanReport, errorCount: 1, warningCount: 2 },
      schemaVersion: 5,
      counts: {
        clients: 2,
        typesPrestations: 3,
        prestations: 4,
        paiements: 1,
        depenses: 5,
      },
    }
    let resolvePreview: (value: typeof preview) => void = () => {};
    mockBackupService.listBackups.mockResolvedValue([backup])
    mockBackupService.previewBackup.mockReturnValue(
      new Promise((resolve) => {
        resolvePreview = resolve;
      })
    )
    const reloadAfterRestore = vi.fn().mockResolvedValue(undefined)
    mockUseData.mockReturnValue(defaultDataReturn({ reloadAfterRestore }))
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Restaurer' }))
    expect(mockBackupService.previewBackup).toHaveBeenCalledWith(backup.id)
    expect(await screen.findByText('Lecture et vérification de la sauvegarde...')).toBeInTheDocument()
    const restoreButtons = screen.getAllByRole('button', { name: 'Restaurer' })
    const confirmButton = restoreButtons[restoreButtons.length - 1]
    expect(confirmButton).toBeDisabled()

    await act(async () => {
      resolvePreview(preview)
    })
    expect(await screen.findByText('Clients : 2')).toBeInTheDocument()
    expect(screen.getByText('Erreurs d’audit : 1')).toBeInTheDocument()
    expect(screen.getByText('Avertissements d’audit : 2')).toBeInTheDocument()
    expect(confirmButton).toBeEnabled()

    await user.click(confirmButton)
    await waitFor(() => expect(mockBackupService.restoreFromBackup).toHaveBeenCalledWith(
      backup.id,
      mockConfig.spreadsheetId
    ))
    await waitFor(() => expect(reloadAfterRestore).toHaveBeenCalledOnce())
    await waitFor(() => expect(mockBackupService.listBackups).toHaveBeenCalledTimes(2))
  })

  it('shows the preview error and retries until the restore preview succeeds', async () => {
    const user = userEvent.setup()
    const backup = {
      id: 'retry-backup',
      name: 'compta_backup_260101_120000',
      createdTime: '2026-01-01T12:00:00Z',
      date: '260101',
      time: '120000',
    }
    const preview = {
      report: cleanReport,
      schemaVersion: 5,
      counts: {
        clients: 0,
        typesPrestations: 0,
        prestations: 0,
        paiements: 0,
        depenses: 0,
      },
    }
    mockBackupService.listBackups.mockResolvedValue([backup])
    mockBackupService.previewBackup
      .mockRejectedValueOnce(new Error('HTTP 429'))
      .mockResolvedValueOnce(preview)
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Restaurer' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Impossible de préparer l’aperçu de cette sauvegarde : HTTP 429'
    )
    const restoreButtons = screen.getAllByRole('button', { name: 'Restaurer' })
    const confirmButton = restoreButtons[restoreButtons.length - 1]
    expect(confirmButton).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Réessayer' }))

    expect(await screen.findByText('Clients : 0')).toBeInTheDocument()
    expect(mockBackupService.previewBackup).toHaveBeenNthCalledWith(2, backup.id)
    expect(confirmButton).toBeEnabled()
  })

  it('reloads the backup list even when a restore fails', async () => {
    const user = userEvent.setup()
    const backup = {
      id: 'failed-restore-backup',
      name: 'compta_backup_260101_120000',
      createdTime: '2026-01-01T12:00:00Z',
      date: '260101',
      time: '120000',
    }
    mockBackupService.listBackups.mockResolvedValue([backup])
    mockBackupService.previewBackup.mockResolvedValue({
      report: cleanReport,
      schemaVersion: 5,
      counts: {
        clients: 0,
        typesPrestations: 0,
        prestations: 0,
        paiements: 0,
        depenses: 0,
      },
    })
    mockBackupService.restoreFromBackup.mockRejectedValue(new Error('restore failed'))
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Restaurer' }))
    await screen.findByText('Clients : 0')
    const restoreButtons = screen.getAllByRole('button', { name: 'Restaurer' })
    await user.click(restoreButtons[restoreButtons.length - 1])

    await waitFor(() => expect(mockBackupService.restoreFromBackup).toHaveBeenCalledOnce())
    await waitFor(() => expect(mockBackupService.listBackups).toHaveBeenCalledTimes(2))
  })

  it('disables restore and shows the update message for a future-schema backup', async () => {
    const user = userEvent.setup()
    const backup = {
      id: 'future-backup',
      name: 'compta_backup_future',
      createdTime: '2026-01-01T12:00:00Z',
      date: '260101',
      time: '120000',
    }
    mockBackupService.listBackups.mockResolvedValue([backup])
    mockBackupService.previewBackup.mockResolvedValue({
      report: cleanReport,
      schemaVersion: LATEST_SCHEMA_VERSION + 1,
      counts: {
        clients: 0,
        typesPrestations: 0,
        prestations: 0,
        paiements: 0,
        depenses: 0,
      },
    })
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Restaurer' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Cette sauvegarde utilise un schéma plus récent. Mettez l'application à jour."
    )
    const restoreButtons = screen.getAllByRole('button', { name: 'Restaurer' })
    expect(restoreButtons[restoreButtons.length - 1]).toBeDisabled()
    expect(mockBackupService.restoreFromBackup).not.toHaveBeenCalled()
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

  describe('manual audit', () => {
    it('calls runDatabaseAudit with verifierFichiers when clicking "Auditer le dépôt"', async () => {
      const user = userEvent.setup()
      renderPage()

      await user.click(await screen.findByRole('button', { name: /Auditer le dépôt/ }))

      await waitFor(() =>
        expect(mockRunDatabaseAudit).toHaveBeenCalledWith({
          verifierFichiers: true,
          onProgress: expect.any(Function),
        })
      )
    })

    it('shows file-check progress while the audit is running', async () => {
      let resolveAudit: (report: typeof cleanReport) => void = () => {}
      mockRunDatabaseAudit.mockImplementation(
        (options?: { onProgress?: (done: number, total: number) => void }) => {
          options?.onProgress?.(1, 3)
          return new Promise((resolve) => {
            resolveAudit = resolve
          })
        }
      )
      const user = userEvent.setup()
      renderPage()

      await user.click(await screen.findByRole('button', { name: /Auditer le dépôt/ }))

      expect(await screen.findByText('Vérification des fichiers (1/3)...')).toBeInTheDocument()

      await act(async () => {
        resolveAudit(cleanReport)
      })
      await waitFor(() =>
        expect(screen.getByRole('button', { name: /Auditer le dépôt/ })).toBeInTheDocument()
      )
    })

    it('shows the error message when the audit fails', async () => {
      mockRunDatabaseAudit.mockRejectedValue(
        new Error("Session expirée : reconnectez-vous puis relancez l'audit.")
      )
      const user = userEvent.setup()
      renderPage()

      await user.click(await screen.findByRole('button', { name: /Auditer le dépôt/ }))

      await waitFor(() =>
        expect(mockNotification.error).toHaveBeenCalledWith(
          "Session expirée : reconnectez-vous puis relancez l'audit."
        )
      )
    })
  })
