import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest'
import { server } from '../../mocks/server'
import { http, HttpResponse } from 'msw'
import { API_LIMITS, STORAGE_KEYS } from '@/constants'
import { mockConfig } from '../../mocks/data'
import { setRetryBaseDelay } from '@/services/apiRetry'
import {
  loadConfig,
  getConfigValue,
  loadRepositories,
  saveRepositories,
  addRepository,
  removeRepository,
  checkExistingSetup,
  createSpreadsheet,
  createBackup,
  listBackups,
  deleteBackup,
  runMigrations,
  getEnvironment,
  getSafeMode,
  setSafeMode,
  verifyEnvironmentAccess,
  clearEnvironmentCache,
  defaultEnvironmentForHost,
  PRODUCTION_DOMAIN,
  LATEST_SCHEMA_VERSION,
} from '@/services/googleSetup'

const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets'
const DRIVE_BASE = 'https://www.googleapis.com/drive/v3'

function mockSpreadsheetCreation() {
  const creationBodies: { properties?: { locale?: string }; sheets?: unknown[] }[] = []
  const valuesBodies: { data?: { range: string; values: unknown[][] }[] }[] = []

  server.use(
    http.post(SHEETS_BASE, async ({ request }) => {
      const body = await request.json() as typeof creationBodies[number]
      creationBodies.push(body)
      return HttpResponse.json({
        spreadsheetId: 'new-spreadsheet',
        sheets: body.sheets?.map((_, sheetId) => ({ properties: { sheetId } })),
      })
    }),
    http.post(/\/v4\/spreadsheets\/[^/]+\/values:batchUpdate$/, async ({ request }) => {
      valuesBodies.push(await request.json() as typeof valuesBodies[number])
      return HttpResponse.json({})
    }),
    http.post(/\/v4\/spreadsheets\/[^/]+:batchUpdate$/, () => HttpResponse.json({})),
    http.get(`${DRIVE_BASE}/files/new-spreadsheet`, () => HttpResponse.json({ parents: [] })),
    http.patch(`${DRIVE_BASE}/files/new-spreadsheet`, () => HttpResponse.json({}))
  )

  return { creationBodies, valuesBodies }
}

function seedAuth() {
  localStorage.setItem(STORAGE_KEYS.AUTH_USER, JSON.stringify({
    email: 'test@example.com', name: 'Test', accessToken: 'tok-123',
  }))
  localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, 'tok-123')
  localStorage.setItem('jicompta_token_expires_at', String(Date.now() + 3600_000))
}

function seedConfig() {
  localStorage.setItem('jicompta_config', JSON.stringify(mockConfig))
}

function mockPendingMigrationSheets() {
  const writeRequests: string[] = []
  let schemaVersion = '0'
  const captureWrite = async ({ request }: { request: Request }) => {
    const path = decodeURIComponent(new URL(request.url).pathname)
    writeRequests.push(`${request.method} ${path}`)
    const body = await request.json() as {
      values?: unknown[][]
      data?: { range: string; values?: unknown[][] }[]
    }
    const updates = body.data ?? [{ range: path, values: body.values }]
    updates.forEach(({ range, values }) => {
      if (range.includes('_Meta!B2') && values?.[0]?.[0] !== undefined) {
        schemaVersion = String(values[0][0])
      }
    })
    return HttpResponse.json({})
  }

  server.use(
    http.get(`${SHEETS_BASE}/:id`, () =>
      HttpResponse.json({ sheets: [{ properties: { title: '_Meta' } }] })
    ),
    http.get(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
      const path = decodeURIComponent(new URL(request.url).pathname)
      if (path.includes('_Meta')) {
        return HttpResponse.json({
          values: [['schema_version', schemaVersion], ['environment', 'test']],
        })
      }
      return HttpResponse.json({ values: [] })
    }),
    http.put(`${SHEETS_BASE}/:id/values/:range*`, captureWrite),
    http.post(`${SHEETS_BASE}/:id/:action*`, captureWrite)
  )

  return { writeRequests, getSchemaVersion: () => schemaVersion }
}

describe('googleSetup service', () => {
  beforeEach(() => {
    seedAuth()
    clearEnvironmentCache()
    setRetryBaseDelay(0)
  })

  afterEach(() => {
    setRetryBaseDelay(API_LIMITS.RETRY_DELAY)
  })

  // ==================== loadConfig ====================

  describe('loadConfig', () => {
    it('returns null when nothing stored', () => {
      expect(loadConfig()).toBeNull()
    })

    it('returns parsed config when stored', () => {
      seedConfig()
      const config = loadConfig()
      expect(config).not.toBeNull()
      expect(config!.spreadsheetId).toBe('mock-spreadsheet-id')
      expect(config!.folderName).toBe('Comptabilite')
    })

    it('returns null on corrupt JSON', () => {
      localStorage.setItem('jicompta_config', 'not-json')
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      expect(loadConfig()).toBeNull()
      spy.mockRestore()
    })
  })

  // ==================== getConfigValue ====================

  describe('getConfigValue', () => {
    it('returns the requested value', () => {
      seedConfig()
      expect(getConfigValue('spreadsheetId')).toBe('mock-spreadsheet-id')
      expect(getConfigValue('folderName')).toBe('Comptabilite')
    })

    it('throws when config is missing', () => {
      expect(() => getConfigValue('spreadsheetId')).toThrow('Configuration not found')
    })

    it('throws when specific key is empty', () => {
      localStorage.setItem('jicompta_config', JSON.stringify({ ...mockConfig, templateRecuId: '' }))
      expect(() => getConfigValue('templateRecuId')).toThrow("Configuration value 'templateRecuId' not found")
    })
  })

  describe('createSpreadsheet', () => {
    it('sets the spreadsheet locale to fr_FR', async () => {
      const { creationBodies, valuesBodies } = mockSpreadsheetCreation()

      await expect(createSpreadsheet('folder-id')).resolves.toBe('new-spreadsheet')
      expect(creationBodies[0].properties?.locale).toBe('fr_FR')
      expect(valuesBodies[0].data).toEqual(expect.arrayContaining([
        { range: 'Clients!A1:F1', values: [['nom', 'email', 'telephone', 'adresse', 'numero_siret', 'id']] },
        { range: 'TypeDePrestation!A1:C1', values: [['nom', 'montant_suggere', 'id']] },
        { range: 'Prestation!A1:H1', values: [['date', 'nom_client', 'type_prestation', 'montant', 'paiement_id', 'associatif', 'notes', 'id']] },
        { range: 'Paiement!A1:I1', values: [['reference', 'client', 'total', 'date_encaissement', 'mode_encaissement', 'facture', 'recu', 'notes', 'id']] },
        { range: 'Depense!A1:E1', values: [['date', 'compte', 'montant', 'description', 'id']] },
        {
          range: '_Meta!A1:B5',
          values: [
            ['key', 'value'],
            ['schema_version', String(LATEST_SCHEMA_VERSION)],
            ['environment', 'test'],
            ['revision', '0'],
            ['last_paiement_reference', ''],
          ],
        },
      ]))
    })

    it.each([
      ['test', 'jicompta-test.web.app'],
      ['production', 'jicompta.web.app'],
    ] as const)('writes the %s environment for host %s', async (expectedEnvironment, hostname) => {
      const { valuesBodies } = mockSpreadsheetCreation()
      const environment = defaultEnvironmentForHost(hostname)

      await createSpreadsheet('folder-id', environment)

      const metaValues = valuesBodies[0].data?.find(({ range }) => range === '_Meta!A1:B5')?.values
      expect(environment).toBe(expectedEnvironment)
      expect(metaValues).toContainEqual(['environment', expectedEnvironment])
    })
  })

  // ==================== Repository management ====================

  describe('loadRepositories', () => {
    it('returns empty array when nothing stored', () => {
      expect(loadRepositories()).toEqual([])
    })

    it('bootstraps from current config if no repository list exists', () => {
      seedConfig()
      const repos = loadRepositories()
      expect(repos).toHaveLength(1)
      expect(repos[0].spreadsheetId).toBe('mock-spreadsheet-id')
    })

    it('returns stored repositories', () => {
      const repos = [mockConfig, { ...mockConfig, folderComptabiliteId: 'other-id', folderName: 'Other' }]
      localStorage.setItem('jicompta_repositories', JSON.stringify(repos))
      expect(loadRepositories()).toHaveLength(2)
    })

    it('ensures folderName fallback on legacy entries', () => {
      const legacy = { ...mockConfig, folderName: undefined }
      localStorage.setItem('jicompta_repositories', JSON.stringify([legacy]))
      const repos = loadRepositories()
      expect(repos[0].folderName).toBe('Comptabilite')
    })

    it('handles corrupt JSON gracefully', () => {
      localStorage.setItem('jicompta_repositories', 'bad-json')
      expect(loadRepositories()).toEqual([])
    })
  })

  describe('saveRepositories', () => {
    it('persists to localStorage', () => {
      saveRepositories([mockConfig])
      const stored = JSON.parse(localStorage.getItem('jicompta_repositories')!)
      expect(stored).toHaveLength(1)
      expect(stored[0].spreadsheetId).toBe('mock-spreadsheet-id')
    })
  })

  describe('addRepository', () => {
    it('adds a new repository', () => {
      seedConfig()
      const newConfig = { ...mockConfig, folderComptabiliteId: 'new-folder-id', folderName: 'New' }
      const repos = addRepository(newConfig)
      expect(repos).toHaveLength(2)
    })

    it('updates existing repository with same folderComptabiliteId', () => {
      seedConfig()
      const updated = { ...mockConfig, version: '99' }
      const repos = addRepository(updated)
      expect(repos).toHaveLength(1)
      expect(repos[0].version).toBe('99')
    })
  })

  describe('removeRepository', () => {
    it('removes a repository by folderComptabiliteId', () => {
      seedConfig()
      const repos = removeRepository(mockConfig.folderComptabiliteId)
      expect(repos).toHaveLength(0)
    })
  })

  // ==================== checkExistingSetup ====================

  describe('checkExistingSetup', () => {
    it('returns null when no folder found', async () => {
      server.use(
        http.get(`${DRIVE_BASE}/files`, () => {
          return HttpResponse.json({ files: [] })
        })
      )
      const result = await checkExistingSetup()
      expect(result).toBeNull()
    })

    it('returns config when full setup is detected', async () => {
      // Chain of Drive API calls for detectSetupInFolder
      server.use(
        http.get(`${DRIVE_BASE}/files`, ({ request }) => {
          const url = new URL(request.url)
          const q = url.searchParams.get('q') || ''

          // 1st call: find Comptabilite folder
          if (q.includes("name='Comptabilite'") && q.includes('folder')) {
            return HttpResponse.json({ files: [{ id: 'folder-1', name: 'Comptabilite' }] })
          }
          // 2nd call: find Compta spreadsheet inside folder
          if (q.includes("name='Compta'") && q.includes('spreadsheet')) {
            return HttpResponse.json({ files: [{ id: 'ss-1', name: 'Compta', createdTime: '2026-01-01' }] })
          }
          // 3rd call: find subfolders
          if (q.includes('folder') && q.includes("'folder-1' in parents") && !q.includes("name=")) {
            return HttpResponse.json({
              files: [
                { id: 'f-factures', name: 'Factures' },
                { id: 'f-recus', name: 'Recus' },
                { id: 'f-modeles', name: 'Modeles' },
              ],
            })
          }
          // 4th call: find templates in Modeles
          if (q.includes("'f-modeles' in parents")) {
            return HttpResponse.json({
              files: [
                { id: 't-facture', name: 'Modèle de Facture' },
                { id: 't-recu', name: 'Modèle de Reçu' },
              ],
            })
          }
          return HttpResponse.json({ files: [] })
        })
      )

      const result = await checkExistingSetup()
      expect(result).not.toBeNull()
      expect(result!.spreadsheetId).toBe('ss-1')
      expect(result!.folderComptabiliteId).toBe('folder-1')
      expect(result!.templateFactureId).toBe('t-facture')
      expect(result!.templateRecuId).toBe('t-recu')
      expect(result!.folderFacturesId).toBe('f-factures')
      expect(result!.folderRecusId).toBe('f-recus')
    })

    it('returns null on API error', async () => {
      server.use(
        http.get(`${DRIVE_BASE}/files`, () => {
          return new HttpResponse('Server error', { status: 500 })
        })
      )
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const result = await checkExistingSetup()
      expect(result).toBeNull()
      spy.mockRestore()
    })
  })

  // ==================== Backup operations ====================

  describe('createBackup', () => {
    it('copies spreadsheet and returns backup info', async () => {
      let capturedBody: any = null
      server.use(
        http.post(`${DRIVE_BASE}/files/:id/copy`, async ({ request }) => {
          capturedBody = await request.json()
          return HttpResponse.json({
            id: 'backup-id',
            createdTime: '2026-03-20T10:00:00Z',
          })
        })
      )
      const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
      const result = await createBackup('ss-1', 'parent-folder')
      expect(result.id).toBe('backup-id')
      expect(result.name).toMatch(/^compta_backup_\d{6}_\d{6}$/)
      expect(capturedBody.parents).toEqual(['parent-folder'])
      spy.mockRestore()
    })
  })

  describe('listBackups', () => {
    it('returns parsed backup list sorted by date', async () => {
      server.use(
        http.get(`${DRIVE_BASE}/files`, () => {
          return HttpResponse.json({
            files: [
              { id: 'b1', name: 'compta_backup_260320_100000', createdTime: '2026-03-20T10:00:00Z' },
              { id: 'b2', name: 'compta_backup_260319_090000', createdTime: '2026-03-19T09:00:00Z' },
            ],
          })
        })
      )
      const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
      const backups = await listBackups('folder-id')
      expect(backups).toHaveLength(2)
      expect(backups[0].id).toBe('b1')
      expect(backups[0].date).toBe('260320')
      expect(backups[0].time).toBe('100000')
      spy.mockRestore()
    })

    it('returns empty array when no backups', async () => {
      server.use(
        http.get(`${DRIVE_BASE}/files`, () => {
          return HttpResponse.json({ files: [] })
        })
      )
      const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
      const backups = await listBackups('folder-id')
      expect(backups).toEqual([])
      spy.mockRestore()
    })
  })

  describe('deleteBackup', () => {
    it('calls DELETE on Drive API', async () => {
      let deletedId = ''
      server.use(
        http.delete(`${DRIVE_BASE}/files/:id`, ({ params }) => {
          deletedId = params.id as string
          return new HttpResponse(null, { status: 204 })
        })
      )
      const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
      await deleteBackup('backup-to-delete')
      expect(deletedId).toBe('backup-to-delete')
      spy.mockRestore()
    })
  })

  // ==================== Migrations ====================

  describe('runMigrations', () => {
    it('does nothing when schema is up to date', async () => {
      // Simulate _Meta sheet already exists with latest version
      server.use(
        http.get(`${SHEETS_BASE}/:id`, () => {
          return HttpResponse.json({
            sheets: [{ properties: { title: '_Meta' } }],
          })
        }),
        http.get(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          if (path.includes('_Meta')) {
            return HttpResponse.json({
              values: [['schema_version', String(LATEST_SCHEMA_VERSION)], ['environment', 'test']],
            })
          }
          return HttpResponse.json({ values: [] })
        })
      )
      const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
      await runMigrations('test-spreadsheet')
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('up to date'))
      spy.mockRestore()
    })

    it('refuses pending migrations when the pre-migration backup copy fails', async () => {
      seedConfig()
      const { writeRequests, getSchemaVersion } = mockPendingMigrationSheets()
      let backupCopyCalls = 0
      server.use(
        http.post(`${DRIVE_BASE}/files/:id/copy`, () => {
          backupCopyCalls++
          return HttpResponse.json({ error: 'copy failed' }, { status: 500 })
        })
      )

      await expect(runMigrations('test-spreadsheet')).rejects.toThrow(
        /Sauvegarde avant migration impossible/
      )
      expect(backupCopyCalls).toBe(1)
      expect(writeRequests).toEqual([])
      expect(getSchemaVersion()).toBe('0')
    })

    it.each([
      { label: 'config is missing', config: null },
      { label: 'folderComptabiliteId is missing', config: { ...mockConfig, folderComptabiliteId: '' } },
    ])('refuses pending migrations when $label', async ({ config }) => {
      if (config) {
        localStorage.setItem('jicompta_config', JSON.stringify(config))
      } else {
        localStorage.removeItem('jicompta_config')
      }
      const { writeRequests, getSchemaVersion } = mockPendingMigrationSheets()
      let backupCopyCalls = 0
      server.use(
        http.post(`${DRIVE_BASE}/files/:id/copy`, () => {
          backupCopyCalls++
          return HttpResponse.json({ id: 'backup-id', createdTime: new Date().toISOString() })
        })
      )

      await expect(runMigrations('test-spreadsheet')).rejects.toThrow(
        /Sauvegarde avant migration impossible/
      )
      expect(backupCopyCalls).toBe(0)
      expect(writeRequests).toEqual([])
      expect(getSchemaVersion()).toBe('0')
    })

    it('creates _Meta sheet if missing and runs pending migrations', async () => {
      const apiCalls: string[] = []
      seedConfig()
      let backupCopyCalls = 0

      server.use(
        // GET spreadsheet metadata — no _Meta sheet initially, then has it after creation
        http.get(`${SHEETS_BASE}/:id`, ({ request }) => {
          const url = new URL(request.url)
          if (url.searchParams.get('includeGridData') === 'false') {
            // Used by migration checks and ensureMetaSheet
            return HttpResponse.json({
              sheets: [
                { properties: { title: 'Clients', sheetId: 0 } },
                { properties: { title: 'Prestation', sheetId: 2 } },
                { properties: { title: '_Meta', sheetId: 99 } },
                { properties: { title: 'Depense', sheetId: 5 } },
                { properties: { title: 'Journal', sheetId: 6 } },
              ],
            })
          }
          return HttpResponse.json({ sheets: [] })
        }),
        // GET values (for schema version reads and migration checks)
        http.get(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          if (path.includes('_Meta')) {
            // Return version 0 and environment test
            return HttpResponse.json({
              values: [['schema_version', '0'], ['environment', 'test']],
            })
          }
          if (path.includes('Prestation!F1')) {
            // Migration 2 checks if column F header exists
            return HttpResponse.json({ values: [['associatif']] })
          }
          return HttpResponse.json({ values: [] })
        }),
        // POST — batchUpdate, append, etc.
        http.post(`${SHEETS_BASE}/:id/:action*`, async ({ request }) => {
          apiCalls.push(`POST ${new URL(request.url).pathname}`)
          return HttpResponse.json({ replies: [{}] })
        }),
        // PUT — write values
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async () => {
          return HttpResponse.json({ updatedRows: 1 })
        }),
        // Backup: copy spreadsheet
        http.post(`${DRIVE_BASE}/files/:id/copy`, () => {
          backupCopyCalls++
          return HttpResponse.json({ id: 'backup-id', createdTime: new Date().toISOString() })
        }),
      )

      const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
      await runMigrations('test-spreadsheet')
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('migration'))
      expect(backupCopyCalls).toBe(1)
      spy.mockRestore()
    })

    it('backfills IDs idempotently and seeds the payment counter from the Journal', async () => {
      seedConfig()
      const grids: Record<string, unknown[][]> = {
        Clients: [['nom', 'email', 'telephone', 'adresse', 'numero_siret'], ['Ada', '', '', '', '']],
        TypeDePrestation: [['nom', 'montant_suggere'], ['Conseil', 100]],
        Prestation: [
          ['date', 'nom_client', 'type_prestation', 'montant', 'paiement_id', 'associatif', 'notes'],
          ['2026-01-01', 'Ada', 'Conseil', 100, '', false, ''],
        ],
        Paiement: [
          ['reference', 'client', 'total', 'date_encaissement', 'mode_encaissement', 'facture', 'recu', 'notes'],
          ['2601010004', 'Ada', 100, '', '', '', '', ''],
        ],
        Depense: [['date', 'compte', 'montant', 'description'], ['2026-01-02', 'Ada', 10, 'Frais']],
        Journal: [
          ['timestamp', 'action', 'entite', 'identifiant', 'description', 'avant', 'apres'],
          ['2026-01-01T00:00:00.000Z', 'AJOUT', 'Paiement', '2601010005', 'Création', '', ''],
        ],
        _Meta: [
          ['key', 'value'],
          ['schema_version', '5'],
          ['environment', 'test'],
          ['last_paiement_reference', ''],
        ],
      }
      let valuesBatchUpdateCalls = 0
      let journalHeaderWrites = 0
      const columnIndex = (letters: string) =>
        letters.split('').reduce((result, letter) => result * 26 + letter.charCodeAt(0) - 64, 0) - 1
      const applyValues = (range: string, values: unknown[][]) => {
        const match = /^(.+)!([A-Z]+)(\d+)/.exec(range)
        if (!match) throw new Error(`Unexpected test range: ${range}`)
        const [, title, letters, rowText] = match
        const grid = grids[title] || (grids[title] = [])
        const startRow = Number(rowText) - 1
        const startColumn = columnIndex(letters)
        values.forEach((row, rowOffset) => {
          const rowIndex = startRow + rowOffset
          while (grid.length <= rowIndex) grid.push([])
          row.forEach((value, columnOffset) => {
            grid[rowIndex][startColumn + columnOffset] = value
          })
        })
      }
      server.use(
        http.get(`${SHEETS_BASE}/:id`, () =>
          HttpResponse.json({
            sheets: Object.keys(grids).map((title, sheetId) => ({
              properties: { title, sheetId },
            })),
          })
        ),
        http.get(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          const range = path.split('/values/')[1]
          const title = range.split('!')[0]
          return HttpResponse.json({ values: grids[title] || [] })
        }),
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          const range = path.split('/values/')[1]
          const body = await request.json() as { values?: unknown[][] }
          applyValues(range, body.values || [])
          return HttpResponse.json({ updatedRows: body.values?.length || 0 })
        }),
        http.post(`${SHEETS_BASE}/:id/values:batchUpdate`, async ({ request }) => {
          valuesBatchUpdateCalls++
          const body = await request.json() as { data?: { range: string; values: unknown[][] }[] }
          for (const update of body.data || []) applyValues(update.range, update.values)
          return HttpResponse.json({})
        }),
        http.post(`${SHEETS_BASE}/:id\\:batchUpdate`, async ({ request }) => {
          const body = await request.json() as { requests: Array<{ updateCells?: {
            range: { startColumnIndex: number }
            rows: Array<{ values: Array<{ userEnteredValue: { stringValue: string } }> }>
          } }> }
          for (const { updateCells } of body.requests) {
            if (!updateCells) continue
            journalHeaderWrites++
            updateCells.rows[0].values.forEach(({ userEnteredValue }, index) => {
              grids.Journal[0][updateCells.range.startColumnIndex + index] = userEnteredValue.stringValue
            })
          }
          return HttpResponse.json({})
        }),
        http.post(`${DRIVE_BASE}/files/:id/copy`, () =>
          HttpResponse.json({ id: 'backup-id', createdTime: new Date().toISOString() })
        )
      )

      const spy = vi.spyOn(console, 'log').mockImplementation(() => {})
      await runMigrations('test-spreadsheet')
      const idsAfterFirstRun = ['Clients', 'TypeDePrestation', 'Prestation', 'Paiement', 'Depense']
        .map((title) => grids[title][1][grids[title][0].length - 1])
      expect(idsAfterFirstRun.every((id) => typeof id === 'string' && id.length > 0)).toBe(true)
      expect(grids._Meta.find((row) => row[0] === 'revision')?.[1]).toBe('0')
      expect(grids._Meta.find((row) => row[0] === 'last_paiement_reference')?.[1]).toBe('2601010005')
      expect(valuesBatchUpdateCalls).toBe(1)

      grids._Meta[1][1] = '5'
      await runMigrations('test-spreadsheet')
      expect(valuesBatchUpdateCalls).toBe(1)
      expect(['Clients', 'TypeDePrestation', 'Prestation', 'Paiement', 'Depense']
        .map((title) => grids[title][1][grids[title][0].length - 1])).toEqual(idsAfterFirstRun)
      expect(grids.Clients[0].filter((header) => header === 'id')).toHaveLength(1)
      expect(grids.Journal[0].slice(7)).toEqual(['action_id', 'niveau', 'operation', 'origine', 'statut', 'revision', 'utilisateur', 'appareil'])
      expect(grids.Journal[1][3]).toBe('2601010005')
      expect(journalHeaderWrites).toBe(1)
      spy.mockRestore()
    })
  })

  describe('getEnvironment and verifyEnvironmentAccess', () => {
    it('returns environment from _Meta tab', async () => {
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () => {
          return HttpResponse.json({
            values: [['schema_version', '5'], ['environment', 'test']],
          })
        })
      )
      const env = await getEnvironment('test-sheet')
      expect(env).toBe('test')
    })

    it('defaults to production if environment key is missing', async () => {
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () => {
          return HttpResponse.json({
            values: [['schema_version', '5']],
          })
        })
      )
      const env = await getEnvironment('test-sheet')
      expect(env).toBe('production')
    })

    it.each([
      ['HTTP 500', () => new HttpResponse(null, { status: 500 })],
      ['network failure', () => HttpResponse.error()],
    ])('throws and does not cache an environment read failure (%s)', async (_failure, failureResponse) => {
      let calls = 0
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () => {
          calls++
          if (calls <= API_LIMITS.MAX_RETRIES) return failureResponse()
          return HttpResponse.json({ values: [['environment', 'test']] })
        })
      )

      await expect(getEnvironment('failing-sheet')).rejects.toThrow(
        "Impossible de lire l'environnement du dépôt :"
      )
      expect(calls).toBe(API_LIMITS.MAX_RETRIES)
      await expect(getEnvironment('failing-sheet')).resolves.toBe('test')
      expect(calls).toBe(API_LIMITS.MAX_RETRIES + 1)
    })

    it('retries a 429 sheets response and then succeeds', async () => {
      let calls = 0
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () => {
          calls++
          return calls === 1
            ? new HttpResponse(null, { status: 429 })
            : HttpResponse.json({ values: [['environment', 'test']] })
        })
      )

      await expect(getEnvironment('quota-sheet')).resolves.toBe('test')
      expect(calls).toBe(2)
    })

    it('shows the quota error after the final 429 sheets response', async () => {
      let calls = 0
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () => {
          calls++
          return new HttpResponse(null, { status: 429 })
        })
      )

      await expect(getEnvironment('quota-sheet')).rejects.toThrow(
        "Impossible de lire l'environnement du dépôt : Quota de requêtes Google dépassé (HTTP 429). Réessayez dans une minute."
      )
      expect(calls).toBe(API_LIMITS.MAX_RETRIES)
    })

    it('allows production environment when on PRODUCTION_DOMAIN', async () => {
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () => {
          return HttpResponse.json({
            values: [['environment', 'production']],
          })
        })
      )
      await expect(verifyEnvironmentAccess('test-sheet', PRODUCTION_DOMAIN)).resolves.not.toThrow()
    })

    it('blocks production environment when on non-production domain', async () => {
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () => {
          return HttpResponse.json({
            values: [['environment', 'production']],
          })
        })
      )
      await expect(verifyEnvironmentAccess('test-sheet', 'localhost')).rejects.toThrow(/Accès réservé exclusivement au domaine/)
    })

    it('allows test environment on any domain', async () => {
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () => {
          return HttpResponse.json({
            values: [['environment', 'test']],
          })
        })
      )
      await expect(verifyEnvironmentAccess('test-sheet', 'localhost')).resolves.not.toThrow()
    })

    it('propagates environment read errors instead of treating the repository as production', async () => {
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () =>
          new HttpResponse(null, { status: 500 })
        )
      )

      await expect(verifyEnvironmentAccess('failing-sheet', 'localhost')).rejects.toThrow(
        "Impossible de lire l'environnement du dépôt :"
      )
    })
  })

  describe('defaultEnvironmentForHost', () => {
    it('selects production only for the production hostname', () => {
      expect(defaultEnvironmentForHost('jicompta.web.app')).toBe('production')
      expect(defaultEnvironmentForHost('jicompta-test.web.app')).toBe('test')
      expect(defaultEnvironmentForHost('localhost')).toBe('test')
    })
  })

  // ==================== getSafeMode / setSafeMode ====================

  describe('getSafeMode', () => {
    const metaHandler = (values: unknown[][]) =>
      http.get(`${SHEETS_BASE}/:id/values/:range*`, () => HttpResponse.json({ values }))

    it('returns true when the safe_mode key is missing', async () => {
      server.use(metaHandler([['key', 'value'], ['schema_version', '5'], ['environment', 'production']]))
      expect(await getSafeMode('test-sheet')).toBe(true)
    })

    it('returns false when safe_mode is FALSE', async () => {
      server.use(metaHandler([['safe_mode', 'FALSE']]))
      expect(await getSafeMode('test-sheet')).toBe(false)
    })

    it('returns false for " false " (case/whitespace tolerant)', async () => {
      server.use(metaHandler([['safe_mode', ' false ']]))
      expect(await getSafeMode('test-sheet')).toBe(false)
    })

    it('returns true when safe_mode is TRUE', async () => {
      server.use(metaHandler([['safe_mode', 'TRUE']]))
      expect(await getSafeMode('test-sheet')).toBe(true)
    })

    it('returns true on request error (safe default)', async () => {
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () => HttpResponse.error())
      )
      expect(await getSafeMode('test-sheet')).toBe(true)
    })
  })

  describe('setSafeMode', () => {
    const metaExists = () =>
      http.get(`${SHEETS_BASE}/:id`, () =>
        HttpResponse.json({ sheets: [{ properties: { title: '_Meta' } }] })
      )

    it('updates the existing safe_mode row', async () => {
      const puts: { path: string; body: any }[] = []
      server.use(
        metaExists(),
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () =>
          HttpResponse.json({
            values: [['key', 'value'], ['schema_version', '5'], ['environment', 'production'], ['safe_mode', 'TRUE']],
          })
        ),
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          puts.push({
            path: decodeURIComponent(new URL(request.url).pathname),
            body: await request.json(),
          })
          return HttpResponse.json({ updatedRows: 1 })
        })
      )

      await setSafeMode('test-sheet', false)

      expect(puts).toHaveLength(1)
      expect(puts[0].path).toContain('_Meta!B4')
      expect(puts[0].body.values).toEqual([['FALSE']])
    })

    it('appends safe_mode after the last row when the key is missing', async () => {
      const puts: { path: string; body: any }[] = []
      server.use(
        metaExists(),
        http.get(`${SHEETS_BASE}/:id/values/:range*`, () =>
          HttpResponse.json({
            values: [['key', 'value'], ['schema_version', '5'], ['environment', 'production']],
          })
        ),
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          puts.push({
            path: decodeURIComponent(new URL(request.url).pathname),
            body: await request.json(),
          })
          return HttpResponse.json({ updatedRows: 1 })
        })
      )

      await setSafeMode('test-sheet', false)

      expect(puts).toHaveLength(1)
      expect(puts[0].path).toContain('_Meta!A4:B4')
      expect(puts[0].body.values).toEqual([['safe_mode', 'FALSE']])
    })
  })

  // ==================== LATEST_SCHEMA_VERSION ====================

  describe('LATEST_SCHEMA_VERSION', () => {
    it('is a positive number', () => {
      expect(LATEST_SCHEMA_VERSION).toBeGreaterThan(0)
    })
  })
})
