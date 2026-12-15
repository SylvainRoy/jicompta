import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act, screen } from '@testing-library/react'
import React from 'react'
import { DataProvider, useData } from '@/contexts/DataContext'
import * as sheetsService from '@/services/googleSheets'
import * as docsService from '@/services/googleDocs'
import * as setupService from '@/services/googleSetup'
import * as mutationsService from '@/services/mutations'
import { CommittedRefreshError, StaleDataError } from '@/services/transaction'
import type { WriteSnapshot } from '@/services/googleSheets'
import {
  mockClients,
  mockTypesPrestations,
  mockPrestations,
  mockPaiements,
  mockDepenses,
} from '../../mocks/data'

// ============================================
// Mock setup — all values returned by mock hooks MUST be stable references
// to avoid infinite useCallback/useEffect loops in DataContext.
// ============================================

const hoisted = vi.hoisted(() => {
  const mockNotifyError = vi.fn()
  const mockNotifySuccess = vi.fn()
  const mockWarning = vi.fn()
  const mockInfo = vi.fn()
  const mockAddNotification = vi.fn()
  const mockRemoveNotification = vi.fn()
  const mockLogout = vi.fn()
  const mockHandleGoogleSuccess = vi.fn()
  const mockSaveConfig = vi.fn()
  const mockClearConfig = vi.fn()

  const stableConfig = {
    spreadsheetId: 'mock-spreadsheet-id',
    templateFactureId: 'mock-template-facture-id',
    templateRecuId: 'mock-template-recu-id',
    folderComptabiliteId: 'mock-folder-id',
    folderFacturesId: 'mock-folder-factures-id',
    folderRecusId: 'mock-folder-recus-id',
    setupDate: '2026-01-15',
    version: '2',
    folderName: 'Comptabilite',
  }

  const stableUser = {
    email: 'test@example.com',
    name: 'Test',
    accessToken: 'token',
  }

  // Pre-built stable return values for each hook
  const authValue = {
    isAuthenticated: true,
    user: stableUser,
    isLoading: false,
    error: null,
    logout: mockLogout,
    handleGoogleSuccess: mockHandleGoogleSuccess,
  }

  const configValue = {
    isConfigured: true,
    config: stableConfig,
    saveConfig: mockSaveConfig,
    clearConfig: mockClearConfig,
    getSpreadsheetId: () => 'mock-spreadsheet-id',
    getTemplateFactureId: () => 'mock-template-facture-id',
    getTemplateRecuId: () => 'mock-template-recu-id',
    getFolderFacturesId: () => 'mock-folder-factures-id',
    getFolderRecusId: () => 'mock-folder-recus-id',
  }

  const notificationValue = {
    notifications: [] as unknown[],
    addNotification: mockAddNotification,
    removeNotification: mockRemoveNotification,
    success: mockNotifySuccess,
    error: mockNotifyError,
    warning: mockWarning,
    info: mockInfo,
  }

  return {
    mockNotifyError,
    mockNotifySuccess,
    authValue,
    configValue,
    notificationValue,
  }
})

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => hoisted.authValue,
  AuthProvider: ({ children }: { children: React.ReactNode }) => children,
}))

vi.mock('@/contexts/ConfigContext', () => ({
  useConfig: () => hoisted.configValue,
  ConfigProvider: ({ children }: { children: React.ReactNode }) => children,
}))

vi.mock('@/contexts/NotificationContext', () => ({
  useNotification: () => hoisted.notificationValue,
  NotificationProvider: ({ children }: { children: React.ReactNode }) => children,
}))

vi.mock('@/services/googleSheets')
vi.mock('@/services/googleDocs')
vi.mock('@/services/googleSetup')
vi.mock('@/services/mutations')

const mockSheets = vi.mocked(sheetsService)
const mockDocs = vi.mocked(docsService)
const mockSetup = vi.mocked(setupService)
const mockMutations = vi.mocked(mutationsService)

const { mockNotifyError, mockNotifySuccess } = hoisted

// ============================================
// Test helpers
// ============================================

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <DataProvider>{children}</DataProvider>
)

function setupDefaultMocks() {
  mockSheets.getClients.mockResolvedValue({ data: [...mockClients] })
  mockSheets.getTypesPrestations.mockResolvedValue({ data: [...mockTypesPrestations] })
  mockSheets.getPrestations.mockResolvedValue({ data: [...mockPrestations] })
  mockSheets.getPaiements.mockResolvedValue({ data: [...mockPaiements] })
  mockSheets.getDepenses.mockResolvedValue({ data: [...mockDepenses] })
  mockSheets.loadSnapshot.mockImplementation(async () => {
    const [clients, typesPrestations, prestations, paiements, depenses] = await Promise.all([
      mockSheets.getClients(),
      mockSheets.getTypesPrestations(),
      mockSheets.getPrestations(),
      mockSheets.getPaiements(),
      mockSheets.getDepenses(),
    ])
    return {
      clients: clients.data,
      typesPrestations: typesPrestations.data,
      prestations: prestations.data,
      paiements: paiements.data,
      depenses: depenses.data,
      sheets: {} as Awaited<ReturnType<typeof sheetsService.loadSnapshot>>['sheets'],
    }
  })

  mockMutations.addClient.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.updateClient.mockImplementation(async () =>
    mutationOutcome({ prestations: 2, paiements: 1, depenses: 0 })
  )
  mockMutations.deleteClient.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.addTypePrestation.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.updateTypePrestation.mockImplementation(async () => mutationOutcome({ prestations: 3 }))
  mockMutations.deleteTypePrestation.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.addPrestation.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.updatePrestation.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.deletePrestation.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.addPaiement.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.updatePaiement.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.deletePaiement.mockImplementation(async () =>
    mutationOutcome({ facture: undefined, recu: undefined })
  )
  mockMutations.setPaiementDocument.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.addDepense.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.updateDepense.mockImplementation(async () => mutationOutcome(undefined))
  mockMutations.deleteDepense.mockImplementation(async () => mutationOutcome(undefined))

  mockSetup.runMigrations.mockResolvedValue(undefined)
  mockSetup.getSchemaVersion.mockResolvedValue(7)
  mockSetup.loadConfig.mockReturnValue(hoisted.configValue.config)
  mockSetup.getSafeMode.mockResolvedValue(true)
  mockSheets.runDatabaseAudit.mockResolvedValue({
    issues: [],
    categories: [],
    totalChecks: 10,
    passedChecks: 10,
    errorCount: 0,
    warningCount: 0,
  })
  mockSheets.logAudit.mockResolvedValue(undefined)

  mockDocs.generateFacture.mockResolvedValue('https://drive.google.com/file/new-facture')
  mockDocs.generateRecu.mockResolvedValue('https://drive.google.com/file/new-recu')
  mockDocs.trashDriveFile.mockResolvedValue(undefined)
}

async function mutationOutcome<T>(result: T) {
  return {
    snapshot: await mockSheets.loadSnapshot() as unknown as WriteSnapshot,
    result,
  }
}

async function renderDataHook() {
  const hook = renderHook(() => useData(), { wrapper })
  await waitFor(() => {
    expect(hook.result.current.isLoading).toBe(false)
  })
  return hook
}

// ============================================
// Tests
// ============================================

describe('DataContext', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.authValue.user = {
      ...hoisted.authValue.user,
      email: 'test@example.com',
    }
    hoisted.configValue.config = {
      ...hoisted.configValue.config,
      spreadsheetId: 'mock-spreadsheet-id',
    }
    setupDefaultMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // ==================== Initial Load ====================

  describe('refreshAll', () => {
    it('loads all entities on mount', async () => {
      const { result } = await renderDataHook()
      expect(result.current.clients).toHaveLength(3)
      expect(result.current.typesPrestations).toHaveLength(3)
      expect(result.current.prestations).toHaveLength(3)
      expect(result.current.paiements).toHaveLength(2)
      expect(result.current.depenses).toHaveLength(2)
      expect(result.current.dataReady).toBe(true)
    })

    it('runs migrations before loading data', async () => {
      await renderDataHook()
      expect(mockSetup.runMigrations).toHaveBeenCalledWith('mock-spreadsheet-id')
    })

    it('reruns migrations and refreshes data after restore', async () => {
      const { result } = await renderDataHook()
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalledTimes(1))
      const initialSnapshotLoads = mockSheets.loadSnapshot.mock.calls.length

      await act(async () => {
        await result.current.reloadAfterRestore()
      })

      expect(mockSetup.runMigrations).toHaveBeenCalledTimes(2)
      expect(mockSheets.loadSnapshot).toHaveBeenCalledTimes(initialSnapshotLoads + 1)
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalledTimes(2))
    })

    it('loads the full database snapshot', async () => {
      await renderDataHook()
      expect(mockSheets.loadSnapshot).toHaveBeenCalledTimes(1)
    })

    it('sets error state and notifies on failure', async () => {
      mockSheets.getClients.mockRejectedValue(new Error('Network error'))
      const { result } = renderHook(() => useData(), { wrapper })
      await waitFor(() => expect(result.current.isLoading).toBe(false))
      expect(result.current.error).toBe('Network error')
      expect(result.current.dataReady).toBe(false)
      expect(mockNotifyError).toHaveBeenCalledWith('Network error')
    })

    it('keeps the last good data and blocks mutations after a persistent read failure', async () => {
      const { result } = await renderDataHook()
      const previousClients = result.current.clients
      const previousPrestations = result.current.prestations
      mockSheets.loadSnapshot.mockRejectedValueOnce(new Error('Persistent read failure'))

      await act(async () => {
        await expect(result.current.refreshAll()).rejects.toThrow('Persistent read failure')
      })

      expect(result.current.clients).toEqual(previousClients)
      expect(result.current.prestations).toEqual(previousPrestations)
      expect(result.current.error).toBe('Persistent read failure')
      expect(result.current.dataReady).toBe(false)
      await act(async () => {
        await expect(result.current.addClient({ nom: 'Blocked', email: '' })).rejects.toThrow(
          'Les données ne sont pas complètement chargées. Rafraîchissez avant de modifier.'
        )
      })
      expect(mockMutations.addClient).not.toHaveBeenCalled()
    })

    it('allows mutations during a refresh of the loaded account and spreadsheet', async () => {
      const { result } = await renderDataHook()
      let resolveBackgroundRefresh: (
        snapshot: Awaited<ReturnType<typeof sheetsService.loadSnapshot>>
      ) => void = () => {}
      mockSheets.loadSnapshot.mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveBackgroundRefresh = resolve
        })
      )

      let backgroundRefresh: Promise<void> = Promise.resolve()
      act(() => {
        backgroundRefresh = result.current.refreshAll()
      })
      await waitFor(() => expect(mockSheets.loadSnapshot).toHaveBeenCalledTimes(2))

      expect(result.current.isLoading).toBe(true)
      expect(result.current.dataReady).toBe(true)

      await act(async () => {
        await result.current.addClient({ nom: 'Added during refresh', email: '' })
      })

      expect(mockMutations.addClient).toHaveBeenCalledWith({
        nom: 'Added during refresh',
        email: '',
      }, expect.any(Boolean))

      await act(async () => {
        resolveBackgroundRefresh({
          clients: [...mockClients],
          typesPrestations: [...mockTypesPrestations],
          prestations: [...mockPrestations],
          paiements: [...mockPaiements],
          depenses: [...mockDepenses],
          sheets: {} as Awaited<ReturnType<typeof sheetsService.loadSnapshot>>['sheets'],
        })
        await backgroundRefresh
      })
    })

    it('clears data when the account and spreadsheet change before a failed load', async () => {
      const { result, rerender } = await renderDataHook()
      expect(result.current.clients).toHaveLength(3)

      mockSheets.loadSnapshot.mockRejectedValueOnce(new Error('Account B load failed'))
      hoisted.authValue.user = {
        ...hoisted.authValue.user,
        email: 'account-b@example.com',
      }
      hoisted.configValue.config = {
        ...hoisted.configValue.config,
        spreadsheetId: 'account-b-spreadsheet',
      }

      await act(async () => {
        rerender()
      })
      await waitFor(() => expect(result.current.error).toBe('Account B load failed'))

      expect(result.current.clients).toEqual([])
      expect(result.current.typesPrestations).toEqual([])
      expect(result.current.prestations).toEqual([])
      expect(result.current.paiements).toEqual([])
      expect(result.current.depenses).toEqual([])
      expect(result.current.dataReady).toBe(false)
      expect(mockNotifyError).toHaveBeenCalledWith('Account B load failed')
    })

    it('reruns migrations after a refresh fails', async () => {
      mockSheets.loadSnapshot.mockRejectedValueOnce(new Error('Missing column'))
      const { result } = await renderDataHook()
      expect(mockSetup.runMigrations).toHaveBeenCalledTimes(1)

      await act(async () => {
        await result.current.refreshAll()
      })

      expect(mockSetup.runMigrations).toHaveBeenCalledTimes(2)
      expect(result.current.dataReady).toBe(true)
    })

    it('applies only the latest-started refresh when responses arrive out of order', async () => {
      let resolveInitial: (snapshot: Awaited<ReturnType<typeof sheetsService.loadSnapshot>>) => void = () => {}
      let resolveLatest: (snapshot: Awaited<ReturnType<typeof sheetsService.loadSnapshot>>) => void = () => {}
      mockSheets.loadSnapshot
        .mockImplementationOnce(() => new Promise((resolve) => { resolveInitial = resolve }))
        .mockImplementationOnce(() => new Promise((resolve) => { resolveLatest = resolve }))
      const { result } = renderHook(() => useData(), { wrapper })
      await waitFor(() => expect(mockSheets.loadSnapshot).toHaveBeenCalledTimes(1))

      await act(async () => {
        void result.current.refreshAll()
      })
      await waitFor(() => expect(mockSheets.loadSnapshot).toHaveBeenCalledTimes(2))
      expect(result.current.dataReady).toBe(false)
      await act(async () => {
        await expect(result.current.addClient({ nom: 'Blocked', email: '' })).rejects.toThrow(
          'Les données ne sont pas complètement chargées. Rafraîchissez avant de modifier.'
        )
      })
      expect(mockMutations.addClient).not.toHaveBeenCalled()

      const latestSnapshot = {
        clients: [{ nom: 'Latest', email: '' }],
        typesPrestations: [],
        prestations: [],
        paiements: [],
        depenses: [],
        sheets: {} as Awaited<ReturnType<typeof sheetsService.loadSnapshot>>['sheets'],
      }
      await act(async () => {
        resolveLatest(latestSnapshot)
      })
      await waitFor(() => expect(result.current.clients).toEqual(latestSnapshot.clients))

      await act(async () => {
        resolveInitial({
          ...latestSnapshot,
          clients: [{ nom: 'Stale', email: '' }],
        })
      })
      expect(result.current.clients).toEqual(latestSnapshot.clients)
    })

    it('fails refresh when migrations fail without loading a snapshot', async () => {
      mockSetup.runMigrations.mockRejectedValue(new Error('migration broken'))
      const { result } = await renderDataHook()
      expect(result.current.dataReady).toBe(false)
      expect(result.current.error).toBe('Mise à jour de la base impossible : migration broken')
      expect(mockSheets.loadSnapshot).not.toHaveBeenCalled()
      await act(async () => {
        await expect(result.current.refreshAll()).rejects.toThrow(
          'Mise à jour de la base impossible : migration broken'
        )
      })
    })

    it('blocks refresh for a schema version newer than the application', async () => {
      mockSetup.getSchemaVersion.mockResolvedValueOnce(8)
      const { result } = await renderDataHook()
      expect(result.current.dataReady).toBe(false)
      expect(result.current.error).toBe(
        "La base a été mise à jour par une version plus récente de JiCompta. Rechargez la page pour mettre à jour l'application."
      )
      expect(mockSheets.loadSnapshot).not.toHaveBeenCalled()
    })
  })

  // ==================== Transaction mutations ====================

  describe('transaction mutations', () => {
    it('passes the original entity to the service and applies its returned snapshot', async () => {
      const { result } = await renderDataHook()
      const original = result.current.clients[0]
      const updated = { ...original, telephone: '0611111111' }
      const baseSnapshot = await mockSheets.loadSnapshot()
      mockMutations.updateClient.mockResolvedValueOnce({
        snapshot: { ...baseSnapshot, clients: [updated, ...baseSnapshot.clients.slice(1)] } as unknown as WriteSnapshot,
        result: { prestations: 0, paiements: 0, depenses: 0 },
      })

      await act(async () => {
        await result.current.updateClient(original, updated)
      })

      expect(mockMutations.updateClient).toHaveBeenCalledWith(original, updated, true)
      expect(result.current.clients[0].telephone).toBe('0611111111')
      expect(mockNotifySuccess).toHaveBeenCalledWith('Client modifié avec succès')
    })

    it('refreshes and rethrows a stale-entity error', async () => {
      const { result } = await renderDataHook()
      const original = result.current.clients[0]
      mockMutations.updateClient.mockRejectedValueOnce(new StaleDataError())

      await act(async () => {
        await expect(result.current.updateClient(original, original)).rejects.toBeInstanceOf(StaleDataError)
      })

      expect(mockSheets.loadSnapshot).toHaveBeenCalledTimes(2)
      expect(result.current.dataReady).toBe(true)
    })

    it('treats a committed mutation with a failed refresh as success', async () => {
      const { result } = await renderDataHook()
      mockMutations.addClient.mockRejectedValueOnce(new CommittedRefreshError(undefined))
      mockSheets.loadSnapshot.mockRejectedValueOnce(new Error('refresh unavailable'))

      await act(async () => {
        await expect(
          result.current.addClient({ ...mockClients[0], nom: 'Committed' })
        ).resolves.toBeUndefined()
      })

      expect(mockNotifySuccess).toHaveBeenCalledWith('Client ajouté avec succès')
      expect(mockNotifyError).toHaveBeenCalledWith('refresh unavailable')
      expect(result.current.error).toBe('refresh unavailable')
    })

    it('does not trash payment documents when deleting a payment', async () => {
      const { result } = await renderDataHook()
      const payment = result.current.paiements[0]
      mockMutations.deletePaiement.mockImplementationOnce(async () => mutationOutcome({
        facture: 'https://drive.google.com/file/facture',
        recu: 'https://drive.google.com/file/recu',
      }))

      await act(async () => {
        await result.current.deletePaiement(payment)
      })

      expect(mockMutations.deletePaiement).toHaveBeenCalledWith(payment, true)
      expect(mockDocs.trashDriveFile).not.toHaveBeenCalled()
      expect(hoisted.notificationValue.warning).not.toHaveBeenCalled()
    })

    it('trashes a newly generated PDF if its link cannot be committed', async () => {
      const { result } = await renderDataHook()
      const payment = result.current.paiements.find((item) => !item.facture)!
      mockMutations.setPaiementDocument.mockRejectedValueOnce(new Error('link write failed'))

      await act(async () => {
        await expect(result.current.generateFactureForPaiement(payment)).rejects.toThrow(
          'link write failed'
        )
      })

      expect(mockDocs.trashDriveFile).toHaveBeenCalledWith('https://drive.google.com/file/new-facture')
    })

    it('keeps a generated PDF when the committed link refresh fails', async () => {
      const { result } = await renderDataHook()
      const payment = result.current.paiements.find((item) => !item.facture)!
      mockMutations.setPaiementDocument.mockRejectedValueOnce(
        new CommittedRefreshError(undefined)
      )
      mockSheets.loadSnapshot.mockRejectedValueOnce(new Error('refresh unavailable'))

      await act(async () => {
        await expect(result.current.generateFactureForPaiement(payment)).resolves.toBe(
          'https://drive.google.com/file/new-facture'
        )
      })

      expect(mockDocs.trashDriveFile).not.toHaveBeenCalled()
      expect(mockNotifySuccess).toHaveBeenCalledWith('Facture générée avec succès')
      expect(mockNotifyError).toHaveBeenCalledWith('refresh unavailable')
    })

    it('refuses a receipt for an unencaissé payment before generating a PDF', async () => {
      const { result } = await renderDataHook()
      const payment = result.current.paiements.find((item) => !item.date_encaissement)!

      await act(async () => {
        await expect(result.current.generateRecuForPaiement(payment)).rejects.toThrow(
          'Un reçu ne peut être généré que pour un paiement encaissé.'
        )
      })

      expect(mockDocs.generateRecu).not.toHaveBeenCalled()
      expect(mockMutations.setPaiementDocument).not.toHaveBeenCalled()
    })

    it('commits a generated facture URL through setPaiementDocument', async () => {
      const { result } = await renderDataHook()
      const payment = result.current.paiements.find((item) => !item.facture)!
      const url = 'https://drive.google.com/file/committed-facture'
      const snapshot = await mockSheets.loadSnapshot()
      const paiements = snapshot.paiements.map((current) => (
        current.reference === payment.reference
          ? { ...current, facture: url }
          : current
      ))
      mockMutations.setPaiementDocument.mockResolvedValueOnce({
        snapshot: { ...snapshot, paiements } as unknown as WriteSnapshot,
        result: undefined,
      })
      mockDocs.generateFacture.mockResolvedValueOnce(url)

      await act(async () => {
        await expect(result.current.generateFactureForPaiement(payment)).resolves.toBe(url)
      })

      expect(mockMutations.setPaiementDocument).toHaveBeenCalledWith(
        payment,
        'facture',
        url,
        true,
        expect.objectContaining({ operation: 'Générer une facture', origine: 'Paiement' })
      )
      expect(
        result.current.paiements.find((current) => current.reference === payment.reference)?.facture
      ).toBe(url)
    })

    it('throws for a facture when the payment client is unknown', async () => {
      const { result } = await renderDataHook()
      const payment = {
        ...result.current.paiements.find((item) => !item.facture)!,
        client: 'Unknown client',
      }

      await act(async () => {
        await expect(result.current.generateFactureForPaiement(payment)).rejects.toThrow(
          'Client introuvable pour ce paiement.'
        )
      })

      expect(mockDocs.generateFacture).not.toHaveBeenCalled()
      expect(mockMutations.setPaiementDocument).not.toHaveBeenCalled()
    })
  })

  // ==================== Comptes ====================

  describe('comptes', () => {
    it('calculates Mon compte balance from encaissed paiements minus depenses', async () => {
      const { result } = await renderDataHook()
      const monCompte = result.current.comptes.find(c => c.nom === 'Mon compte')
      expect(monCompte).toBeDefined()
      // Encaissed: mockPaiements[0].total = 1200
      // Depenses Mon compte: mockDepenses[0].montant = 150
      // Balance = 1200 - 150 = 1050
      expect(monCompte!.balance).toBe(1050)
    })

    it('calculates client account from associatif prestations minus depenses', async () => {
      const { result } = await renderDataHook()
      const assoCompte = result.current.comptes.find(c => c.nom === 'Association Locale')
      expect(assoCompte).toBeDefined()
      // Associatif prestations: mockPrestations[2].montant = 300
      // Depenses: mockDepenses[1].montant = 50
      // Balance = 300 - 50 = 250
      expect(assoCompte!.balance).toBe(250)
    })

    it('does not create account for client without associatif or depenses', async () => {
      const { result } = await renderDataHook()
      const dupontCompte = result.current.comptes.find(c => c.nom === 'Dupont SARL')
      expect(dupontCompte).toBeUndefined()
    })

    it('Mon compte only counts encaissed paiements', async () => {
      const { result } = await renderDataHook()
      const monCompte = result.current.comptes.find(c => c.nom === 'Mon compte')
      // Only mockPaiements[0] is encaissé
      expect(monCompte!.paiements).toHaveLength(1)
      expect(monCompte!.paiements![0].reference).toBe('2603050001')
    })

    it('Mon compte depenses only include "Mon compte" entries', async () => {
      const { result } = await renderDataHook()
      const monCompte = result.current.comptes.find(c => c.nom === 'Mon compte')
      expect(monCompte!.depenses).toHaveLength(1)
      expect(monCompte!.depenses![0].description).toBe('Fournitures de bureau')
    })
  })

  // ==================== Mode sécurisé ====================

  describe('safe mode', () => {
    const cleanReport = {
      issues: [],
      categories: [],
      totalChecks: 10,
      passedChecks: 10,
      errorCount: 0,
      warningCount: 0,
    }
    const errorReport = {
      ...cleanReport,
      errorCount: 1,
      issues: [{ severity: 'erreur' as const, categorie: 'Références croisées', message: 'Prestation orpheline' }],
    }
    const warningsReport = {
      ...cleanReport,
      warningCount: 1,
      issues: [{ severity: 'avertissement' as const, categorie: 'Formats', message: 'Email invalide' }],
    }

    it('reads the safeMode flag from getSafeMode on load', async () => {
      const { result } = await renderDataHook()
      expect(result.current.safeMode).toBe(true)
      expect(mockSetup.getSafeMode).toHaveBeenCalledWith('mock-spreadsheet-id')
    })

    it('reads safeMode=false from getSafeMode', async () => {
      mockSetup.getSafeMode.mockResolvedValue(false)
      const { result } = await renderDataHook()
      expect(result.current.safeMode).toBe(false)
    })

    it('runs one safe-mode audit after the first successful load per spreadsheet', async () => {
      const { result } = await renderDataHook()
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalledTimes(1))

      await act(async () => {
        await result.current.refreshAll()
      })

      expect(mockSheets.runDatabaseAudit).toHaveBeenCalledTimes(1)
    })

    it('runs the first-load audit for each newly selected spreadsheet', async () => {
      const { result, rerender } = renderHook(() => useData(), { wrapper })
      await waitFor(() => expect(result.current.dataReady).toBe(true))
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalledTimes(1))

      hoisted.configValue.config = {
        ...hoisted.configValue.config,
        spreadsheetId: 'another-spreadsheet',
      }
      await act(async () => rerender())

      await waitFor(() => expect(result.current.dataReady).toBe(true))
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalledTimes(2))
    })

    it('does not audit the prior repository mode while loading a safe-mode-off repository', async () => {
      mockSheets.runDatabaseAudit
        .mockResolvedValueOnce(cleanReport)
        .mockResolvedValue(errorReport)
      const { result, rerender } = renderHook(() => useData(), { wrapper })
      await waitFor(() => expect(result.current.dataReady).toBe(true))
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalledTimes(1))

      mockSetup.getSafeMode.mockResolvedValue(false)
      hoisted.configValue.config = {
        ...hoisted.configValue.config,
        spreadsheetId: 'safe-mode-off-spreadsheet',
      }
      await act(async () => rerender())

      await waitFor(() => {
        expect(result.current.dataReady).toBe(true)
        expect(result.current.safeMode).toBe(false)
      })
      await act(async () => { await Promise.resolve() })

      expect(mockSheets.runDatabaseAudit).toHaveBeenCalledTimes(1)
      expect(screen.queryByText(/Contactez immédiatement le support/)).not.toBeInTheDocument()
    })

    it('runs the audit after addPrestation', async () => {
      const { result } = await renderDataHook()
      await act(async () => {
        await result.current.addPrestation(mockPrestations[0])
      })
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalled())
    })

    it('runs the audit after deletePaiement', async () => {
      const { result } = await renderDataHook()
      await act(async () => {
        await result.current.deletePaiement(result.current.paiements[0])
      })
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalled())
    })

    it('runs the audit after generateFactureForPaiement', async () => {
      const { result } = await renderDataHook()
      await act(async () => {
        const payment = result.current.paiements.find((item) => !item.facture)!
        await result.current.generateFactureForPaiement(payment)
      })
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalled())
    })

    it('runs the audit without the Drive file-check option', async () => {
      const { result } = await renderDataHook()
      await act(async () => {
        await result.current.addPrestation(mockPrestations[0])
      })
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalled())
      expect(mockSheets.runDatabaseAudit).toHaveBeenCalledWith()
    })

    it('runs the audit even when the mutation fails', async () => {
      mockMutations.addPrestation.mockRejectedValueOnce(new Error('sheet write failed'))
      const { result } = await renderDataHook()
      await act(async () => {
        await expect(result.current.addPrestation(mockPrestations[0])).rejects.toThrow()
      })
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalled())
    })

    it('does not run the audit when safe mode is off', async () => {
      mockSetup.getSafeMode.mockResolvedValue(false)
      const { result } = await renderDataHook()
      await act(async () => {
        await result.current.addPrestation(mockPrestations[0])
      })
      await act(async () => { await Promise.resolve() })
      expect(mockSheets.runDatabaseAudit).not.toHaveBeenCalled()
    })

    it('shows the blocking alert and logs an AUDIT entry when errors are found', async () => {
      mockSheets.runDatabaseAudit.mockResolvedValue(errorReport)
      const { result } = await renderDataHook()
      await act(async () => {
        await result.current.addPrestation(mockPrestations[0])
      })
      await waitFor(() =>
        expect(screen.getByText(/Contactez immédiatement le support/)).toBeInTheDocument()
      )
      expect(mockSheets.logAudit).toHaveBeenCalledWith(errorReport, undefined, { automatique: true })
    })

    it('does not alert nor log when the report only has warnings', async () => {
      mockSheets.runDatabaseAudit.mockResolvedValue(warningsReport)
      const { result } = await renderDataHook()
      await act(async () => {
        await result.current.addPrestation(mockPrestations[0])
      })
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalled())
      await act(async () => { await Promise.resolve() })
      expect(screen.queryByText(/Contactez immédiatement le support/)).not.toBeInTheDocument()
      expect(mockSheets.logAudit).not.toHaveBeenCalled()
    })

    it('notifies an error (without popup) when the audit itself fails', async () => {
      mockSheets.runDatabaseAudit.mockRejectedValue(new Error('audit blew up'))
      const { result } = await renderDataHook()
      await act(async () => {
        await result.current.addPrestation(mockPrestations[0])
      })
      await waitFor(() =>
        expect(mockNotifyError).toHaveBeenCalledWith(
          'Mode sécurisé : impossible de vérifier la cohérence de la base de données.'
        )
      )
      expect(screen.queryByText(/Contactez immédiatement le support/)).not.toBeInTheDocument()
    })

    it('coalesces concurrent mutations into at most one extra audit run', async () => {
      let resolveAudit: (r: typeof cleanReport) => void = () => {}
      mockSheets.runDatabaseAudit
        .mockImplementationOnce(
          () => new Promise((resolve) => { resolveAudit = resolve })
        )
        .mockResolvedValue(cleanReport)

      const { result } = await renderDataHook()
      await act(async () => {
        await result.current.addPrestation(mockPrestations[0])
      })
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalledTimes(1))

      await act(async () => {
        await result.current.addDepense(mockDepenses[0])
        await result.current.addDepense(mockDepenses[0])
        await result.current.addDepense(mockDepenses[0])
      })
      expect(mockSheets.runDatabaseAudit).toHaveBeenCalledTimes(1)

      await act(async () => { resolveAudit(cleanReport) })
      await waitFor(() => expect(mockSheets.runDatabaseAudit).toHaveBeenCalledTimes(2))
    })

    it('setSafeMode persists the flag and updates state', async () => {
      const { result } = await renderDataHook()
      await act(async () => {
        await result.current.setSafeMode(false)
      })
      expect(mockSetup.setSafeMode).toHaveBeenCalledWith('mock-spreadsheet-id', false)
      expect(result.current.safeMode).toBe(false)
    })

    it('setSafeMode keeps the previous value on failure', async () => {
      mockSetup.setSafeMode.mockRejectedValue(new Error('write failed'))
      const { result } = await renderDataHook()
      await act(async () => {
        await expect(result.current.setSafeMode(false)).rejects.toThrow()
      })
      expect(result.current.safeMode).toBe(true)
      expect(mockNotifyError).toHaveBeenCalledWith('Impossible de modifier le mode sécurisé')
    })
  })
})
