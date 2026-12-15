import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { server } from '../../mocks/server'
import { http, HttpResponse } from 'msw'
import { API_LIMITS, STORAGE_KEYS } from '@/constants'
import { mockConfig, mockSheetsRows } from '../../mocks/data'
import {
  getClients,
  getTypesPrestations,
  getPrestations,
  getPaiements,
  getDepenses,
  logAudit,
  runDatabaseAudit,
  clearColumnMapCache,
  loadSnapshot,
  columnLetter,
  setRetryBaseDelay,
} from '@/services/googleSheets'

const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets'
const DRIVE_BASE = 'https://www.googleapis.com/drive/v3'

function seedAuthAndConfig() {
  localStorage.setItem(STORAGE_KEYS.AUTH_USER, JSON.stringify({
    email: 'test@example.com', name: 'Test', accessToken: 'tok-123',
  }))
  localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, 'tok-123')
  localStorage.setItem('jicompta_token_expires_at', String(Date.now() + 3600_000))
  localStorage.setItem('jicompta_config', JSON.stringify(mockConfig))
}

function sheetsValuesResponse(headers: string[], rows: unknown[][]) {
  return { values: [headers, ...rows] }
}

function defaultBatchGetResponse() {
  return HttpResponse.json({
    valueRanges: [
      mockSheetsRows.clients,
      mockSheetsRows.typesPrestations,
      mockSheetsRows.prestations,
      mockSheetsRows.paiements,
      mockSheetsRows.depenses,
    ].map(({ headers, rows }) => ({ values: [headers, ...rows] })),
  })
}

/** Dispatch range reads and batch reads to the correct mock data by sheet tab name */
function sheetsGetHandlers(overrides?: Record<string, () => ReturnType<typeof HttpResponse.json>>) {
  const withStableIdsAndNumbers = (
    tab: string,
    fixture: { headers: string[]; rows: unknown[][] }
  ) => {
    const headers = [...fixture.headers, 'id']
    const amountFields = new Set(['montant_suggere', 'montant', 'total'])
    const rows = fixture.rows.map((row, index) => [
      ...row.map((value, columnIndex) => {
        const field = fixture.headers[columnIndex]
        return amountFields.has(field) && typeof value === 'string' ? Number(value) : value
      }),
      `${tab.toLowerCase()}-${index + 1}`,
    ])
    return { headers, rows }
  }
  const fixtures = {
    Clients: withStableIdsAndNumbers('Clients', mockSheetsRows.clients),
    TypeDePrestation: withStableIdsAndNumbers('TypeDePrestation', mockSheetsRows.typesPrestations),
    Prestation: withStableIdsAndNumbers('Prestation', mockSheetsRows.prestations),
    Paiement: withStableIdsAndNumbers('Paiement', mockSheetsRows.paiements),
    Depense: withStableIdsAndNumbers('Depense', mockSheetsRows.depenses),
    Journal: {
      headers: ['timestamp', 'action', 'entite', 'identifiant', 'description', 'avant', 'apres'],
      rows: [],
    },
    _Meta: {
      headers: ['key', 'value'],
      rows: [
        ['schema_version', '6'],
        ['revision', '0'],
        ['last_paiement_reference', '2603150001'],
        ['safe_mode', 'true'],
        ['environment', 'production'],
      ],
    },
  }
  const dataByTab: Record<string, () => Response> = {
    ...Object.fromEntries(
      Object.entries(fixtures).map(([tab, fixture]) => [
        tab,
        () => HttpResponse.json(sheetsValuesResponse(fixture.headers, fixture.rows)),
      ])
    ),
    ...overrides,
  }
  const responseForTab = (tab: string) => {
    const data = dataByTab[tab]
    return data ? data() : new HttpResponse(null, { status: 404 })
  }

  return [
    http.get(/\/v4\/spreadsheets\/[^/]+\/values:batchGet$/, async ({ request }) => {
      const ranges = new URL(request.url).searchParams.getAll('ranges')
      const valueRanges = []
      for (const range of ranges) {
        const tab = decodeURIComponent(range).split('!')[0]
        const response = await responseForTab(tab)
        if (!response.ok) return response
        const body = await response.json() as { values?: string[][] }
        valueRanges.push({ range, values: body.values })
      }
      return HttpResponse.json({ valueRanges })
    }),
    http.get(`${SHEETS_BASE}/:id`, () =>
      HttpResponse.json({
        sheets: Object.keys(fixtures).map((title, index) => ({
          properties: {
            sheetId: index + 1,
            title,
            gridProperties: { rowCount: 100, columnCount: 20 },
          },
        })),
      })
    ),
    http.get(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
      const path = decodeURIComponent(new URL(request.url).pathname)
      for (const tab of Object.keys(fixtures)) {
        if (path.includes(`/values/${tab}`)) return responseForTab(tab)
      }
      return new HttpResponse(null, { status: 404 })
    }),
  ]
}

describe('googleSheets service', () => {
  beforeEach(() => {
    clearColumnMapCache()
    seedAuthAndConfig()
    // Override default handlers with range-aware handler
    server.use(...sheetsGetHandlers())
    setRetryBaseDelay(0)
  })

  afterEach(() => {
    setRetryBaseDelay(API_LIMITS.RETRY_DELAY)
  })

  // ==================== GET operations ====================

  describe('getClients', () => {
    it('parses clients from sheet data', async () => {
      const result = await getClients()
      expect(result.data).toHaveLength(3)
      expect(result.data[0].nom).toBe('Dupont SARL')
      expect(result.data[0].email).toBe('dupont@example.fr')
      expect(result.data[0].telephone).toBe('0612345678')
      expect(result.data[0]._rowNumber).toBe(0)
      expect(result.data[2].nom).toBe('Association Locale')
      expect(result.data[2].telephone).toBeUndefined()
    })

    it('skips empty rows', async () => {
      server.use(...sheetsGetHandlers({
        Clients: () => HttpResponse.json(sheetsValuesResponse(
          mockSheetsRows.clients.headers,
          [['', '', '', '', ''], ...mockSheetsRows.clients.rows]
        )),
      }))
      clearColumnMapCache()
      const result = await getClients()
      expect(result.data).toHaveLength(3)
      expect(result.data[0]._rowNumber).toBe(1)
    })

    it('returns empty array with error on API failure', async () => {
      server.use(...sheetsGetHandlers({
        Clients: () => { throw HttpResponse.json({ error: { message: 'Server error' } }, { status: 500 }) },
      }))
      clearColumnMapCache()
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const result = await getClients()
      expect(result.data).toEqual([])
      expect(result.error).toBeDefined()
      spy.mockRestore()
    })

    it('handles empty sheet (no data rows)', async () => {
      server.use(...sheetsGetHandlers({
        Clients: () => HttpResponse.json({ values: [mockSheetsRows.clients.headers] }),
      }))
      clearColumnMapCache()
      const result = await getClients()
      expect(result.data).toEqual([])
    })
  })

  describe('getTypesPrestations', () => {
    it('parses types with numeric montant_suggere', async () => {
      const result = await getTypesPrestations()
      expect(result.data).toHaveLength(3)
      expect(result.data[0].nom).toBe('Conseil')
      expect(result.data[0].montant_suggere).toBe(500)
      expect(result.data[1].montant_suggere).toBe(1200)
    })
  })

  describe('getPrestations', () => {
    it('parses prestations with boolean associatif', async () => {
      const result = await getPrestations()
      expect(result.data).toHaveLength(3)
      expect(result.data[0].associatif).toBe(false)
      expect(result.data[2].associatif).toBe(true)
    })

    it('parses paiement_id as optional string', async () => {
      const result = await getPrestations()
      expect(result.data[0].paiement_id).toBeUndefined()
      expect(result.data[1].paiement_id).toBe('2603050001')
    })

    it('parses notes as optional string', async () => {
      const result = await getPrestations()
      expect(result.data[0].notes).toBe('Première consultation')
      expect(result.data[1].notes).toBeUndefined()
    })
  })

  describe('getPaiements', () => {
    it('parses paiements with optional fields', async () => {
      const result = await getPaiements()
      expect(result.data).toHaveLength(2)
      expect(result.data[0].date_encaissement).toBe('2026-03-10')
      expect(result.data[0].mode_encaissement).toBe('virement')
      expect(result.data[1].date_encaissement).toBeUndefined()
      expect(result.data[1].mode_encaissement).toBeUndefined()
    })

    it('parses notes as optional string', async () => {
      const result = await getPaiements()
      expect(result.data[0].notes).toBe('Paiement reçu par virement')
      expect(result.data[1].notes).toBeUndefined()
    })
  })

  describe('getDepenses', () => {
    it('parses depenses correctly', async () => {
      const result = await getDepenses()
      expect(result.data).toHaveLength(2)
      expect(result.data[0].compte).toBe('Mon compte')
      expect(result.data[0].montant).toBe(150)
      expect(result.data[1].compte).toBe('Association Locale')
    })
  })

  describe('loadSnapshot', () => {
    it('reads all five sheets in one unformatted batch request', async () => {
      let calls = 0
      let requestUrl: URL | undefined
      server.use(
        http.get(/\/v4\/spreadsheets\/[^/]+\/values:batchGet$/, ({ request }) => {
          calls++
          requestUrl = new URL(request.url)
          return defaultBatchGetResponse()
        })
      )

      await loadSnapshot()

      expect(calls).toBe(1)
      expect(requestUrl?.searchParams.getAll('ranges')).toEqual([
        'Clients',
        'TypeDePrestation',
        'Prestation',
        'Paiement',
        'Depense',
      ])
      expect(requestUrl?.searchParams.get('valueRenderOption')).toBe('UNFORMATTED_VALUE')
      expect(requestUrl?.searchParams.get('dateTimeRenderOption')).toBe('FORMATTED_STRING')
    })

    it('loads write metadata, sheet dimensions, and parsed entity IDs', async () => {
      let metadataUrl: URL | undefined
      const defaults = [
        mockSheetsRows.typesPrestations,
        mockSheetsRows.prestations,
        mockSheetsRows.paiements,
        mockSheetsRows.depenses,
      ]
      server.use(
        http.get(/\/v4\/spreadsheets\/[^/]+\/values:batchGet$/, () =>
          HttpResponse.json({
            valueRanges: [
              { values: [['nom', 'email', 'telephone', 'adresse', 'numero_siret', 'id'], ['Ada', '', '', '', '', 'client-1']] },
              ...defaults.map(({ headers, rows }) => ({ values: [headers, ...rows] })),
            ],
          })
        ),
        http.get(`${SHEETS_BASE}/:id`, ({ request }) => {
          metadataUrl = new URL(request.url)
          return HttpResponse.json({
            sheets: ['Clients', 'TypeDePrestation', 'Prestation', 'Paiement', 'Depense', 'Journal', '_Meta']
              .map((title, sheetId) => ({
                properties: { title, sheetId, gridProperties: { rowCount: 100, columnCount: 12 } },
              })),
          })
        }),
        http.get(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          const range = path.split('/values/')[1]
          if (range.startsWith('Journal')) {
            return HttpResponse.json({
              values: [['timestamp', 'action', 'entite', 'identifiant', 'description', 'avant', 'apres']],
            })
          }
          if (range.startsWith('_Meta')) {
            return HttpResponse.json({
              values: [
                ['key', 'value'],
                ['schema_version', '6'],
                ['revision', '8'],
                ['last_paiement_reference', '2603150004'],
              ],
            })
          }
          return new HttpResponse(null, { status: 404 })
        })
      )

      const snapshot = await loadSnapshot({ forWrite: true })

      expect(snapshot.clients[0].id).toBe('client-1')
      expect(snapshot.sheetIds).toMatchObject({ Clients: 0, Journal: 5, _Meta: 6 })
      expect(snapshot.dimensions.Journal).toEqual({ rowCount: 100, columnCount: 12 })
      expect(snapshot.meta).toEqual({
        schemaVersion: 6,
        revision: 8,
        lastPaiementReference: '2603150004',
        rowIndexByKey: {
          schema_version: 1,
          revision: 2,
          last_paiement_reference: 3,
          key: 0,
        },
      })
      expect(metadataUrl?.searchParams.get('fields')).toBe('sheets.properties(sheetId,title,gridProperties)')
    })

    it('round-trips decimal amounts without locale-dependent parsing', async () => {
      const prestations = mockSheetsRows.prestations.rows.map((row) => [...row])
      prestations[0][3] = '45.5'
      server.use(...sheetsGetHandlers({
        Prestation: () => HttpResponse.json(
          sheetsValuesResponse(mockSheetsRows.prestations.headers, prestations)
        ),
      }))

      const snapshot = await loadSnapshot()
      expect(snapshot.prestations[0].montant).toBe(45.5)
    })

    it('rejects snapshots with a missing required header', async () => {
      server.use(...sheetsGetHandlers({
        Clients: () => HttpResponse.json(
          sheetsValuesResponse(['email', 'telephone', 'adresse', 'numero_siret'], [])
        ),
      }))

      await expect(loadSnapshot()).rejects.toThrow(
        'Colonne "nom" manquante dans la feuille "Clients"'
      )
    })

    it('strictly parses French amount strings and exposes malformed values to the audit', async () => {
      const types = mockSheetsRows.typesPrestations.rows.map((row) => [...row])
      types[0][1] = 'abc'
      types[1][1] = '45,5'
      types[2][1] = '1 234,50 €'
      server.use(...sheetsGetHandlers({
        TypeDePrestation: () => HttpResponse.json(
          sheetsValuesResponse(mockSheetsRows.typesPrestations.headers, types)
        ),
      }))

      const snapshot = await loadSnapshot()
      expect(Number.isNaN(snapshot.typesPrestations[0].montant_suggere)).toBe(true)
      expect(snapshot.typesPrestations[1].montant_suggere).toBe(45.5)
      expect(snapshot.typesPrestations[2].montant_suggere).toBe(1234.5)
      const report = await runDatabaseAudit()
      expect(report.issues.some((issue) => issue.message.includes('montant illisible'))).toBe(true)
    })

    it('retries one transient 503 and succeeds', async () => {
      let calls = 0
      server.use(
        http.get(/\/v4\/spreadsheets\/[^/]+\/values:batchGet$/, () => {
          calls++
          return calls === 1
            ? new HttpResponse(null, { status: 503 })
            : defaultBatchGetResponse()
        })
      )

      const snapshot = await loadSnapshot()
      expect(snapshot.clients).toHaveLength(3)
      expect(calls).toBe(2)
    })

    it('stops after the configured total attempts and keeps HTTP status', async () => {
      let calls = 0
      server.use(
        http.get(/\/v4\/spreadsheets\/[^/]+\/values:batchGet$/, () => {
          calls++
          return new HttpResponse(null, { status: 503 })
        })
      )

      await expect(loadSnapshot()).rejects.toMatchObject({ status: 503 })
      expect(calls).toBe(API_LIMITS.MAX_RETRIES)
    })
  })

  describe('columnLetter', () => {
    it('converts indexes beyond Z using base 26', () => {
      expect(columnLetter(25)).toBe('Z')
      expect(columnLetter(26)).toBe('AA')
      expect(columnLetter(27)).toBe('AB')
    })
  })

  describe('logAudit', () => {
    it('appends audit details with appendCells and swallows journal write failures', async () => {
      let capturedBody: any
      clearColumnMapCache()
      server.use(
        http.get(`${SHEETS_BASE}/:id`, () => HttpResponse.json({
          sheets: [{ properties: { sheetId: 17, title: 'Journal' } }],
        })),
        http.get(`${SHEETS_BASE}/:id/values/Journal!1:1`, () => HttpResponse.json({
          values: [['timestamp', 'action', 'entite', 'identifiant', 'description', 'avant', 'apres']],
        })),
        http.post(`${SHEETS_BASE}/:id\\:batchUpdate`, async ({ request }) => {
          capturedBody = await request.json()
          return HttpResponse.json({ replies: [{}] })
        })
      )

      await logAudit([
        { severity: 'erreur', categorie: 'Références croisées', message: 'Prestation orpheline' },
      ], undefined, { automatique: true })

      const append = capturedBody.requests[0].appendCells
      const values = append.rows[0].values.map((cell: any) => cell.userEnteredValue?.stringValue)
      expect(append.sheetId).toBe(17)
      expect(values[1]).toBe('AUDIT')
      expect(values[4]).toContain('Audit automatique')
      expect(values[6]).toContain('Prestation orpheline')

      server.use(
        http.get(`${SHEETS_BASE}/:id`, () => HttpResponse.json({
          sheets: [{ properties: { sheetId: 17, title: 'Journal' } }],
        })),
        http.post(`${SHEETS_BASE}/:id\\:batchUpdate`, () => new HttpResponse(null, { status: 503 }))
      )
      clearColumnMapCache()
      await expect(logAudit(1, 0)).resolves.toBeUndefined()
    })
  })

  // ==================== runDatabaseAudit ====================

  describe('runDatabaseAudit', () => {
    it('returns a report when all sheets are readable', async () => {
      const report = await runDatabaseAudit()
      expect(report).toBeDefined()
      expect(report.errorCount).toBeGreaterThanOrEqual(0)
      expect(report.totalChecks).toBeGreaterThan(0)
      expect(Array.isArray(report.issues)).toBe(true)
      expect(report.categories.flatMap((category) => category.checks).map((check) => check.id))
        .toContain('raw_schema_version')
    })

    it('throws when one sheet cannot be read', async () => {
      server.use(
        ...sheetsGetHandlers({
          Depense: () => new HttpResponse(null, { status: 500 }),
        })
      )
      await expect(runDatabaseAudit()).rejects.toThrow(/Lecture des données impossible/)
    })

    it('never calls Drive without the verifierFichiers option', async () => {
      let driveCalls = 0
      server.use(
        http.get(`${DRIVE_BASE}/files/:id`, () => {
          driveCalls++
          return HttpResponse.json({ id: 'x' })
        })
      )

      await runDatabaseAudit()
      expect(driveCalls).toBe(0)
    })

    it('checks facture and reçu links and adds a Fichiers category', async () => {
      server.use(
        ...sheetsGetHandlers({
          Paiement: () =>
            HttpResponse.json(
              sheetsValuesResponse(
                [...mockSheetsRows.paiements.headers, 'id'],
                [
                  [
                    '2603050001', 'Martin & Co', 1200, '2026-03-10', 'virement',
                    'https://drive.google.com/file/d/facture-id-01/view',
                    'https://drive.google.com/file/d/recu-id-00001/view',
                    '', 'payment-a',
                  ],
                  // No links on this paiement → nothing to check
                  ['2603150001', 'Dupont SARL', 500, '', '', ' ', '', '', 'payment-b'],
                ]
              )
            ),
        })
      )

      const checkedIds: string[] = []
      server.use(
        http.get(`${DRIVE_BASE}/files/:id`, ({ params }) => {
          checkedIds.push(params.id as string)
          return HttpResponse.json({ id: params.id, trashed: params.id === 'recu-id-00001' })
        })
      )

      const progress: [number, number][] = []
      const report = await runDatabaseAudit({
        verifierFichiers: true,
        onProgress: (done, total) => progress.push([done, total]),
      })

      expect(checkedIds.sort()).toEqual(['facture-id-01', 'recu-id-00001'])
      expect(progress.at(-1)).toEqual([2, 2])

      const fichiersCat = report.categories.find((c) => c.categorie === 'Fichiers')
      expect(fichiersCat).toBeDefined()
      expect(fichiersCat?.status).toBe('erreur')
      const check = fichiersCat?.checks.find((c) => c.id === 'fichiers_liens')
      expect(check?.issues.map((i) => i.message)).toEqual([
        'Paiement 2603050001 (Martin & Co): le reçu est dans la corbeille',
      ])
    })

    it('reports a file name carrying another paiement reference', async () => {
      server.use(
        ...sheetsGetHandlers({
          Paiement: () =>
            HttpResponse.json(
              sheetsValuesResponse(
                [...mockSheetsRows.paiements.headers, 'id'],
                [
                  // Both paiements link the SAME file (deduped request)
                  ['2603050001', 'Martin & Co', 1200, '2026-03-10', 'virement', 'https://drive.google.com/file/d/facture-id-01/view', '', '', 'payment-a'],
                  ['2603150001', 'Dupont SARL', 500, '', '', 'https://drive.google.com/file/d/facture-id-01/view', '', '', 'payment-b'],
                ]
              )
            ),
        })
      )
      server.use(
        http.get(`${DRIVE_BASE}/files/:id`, ({ params }) =>
          HttpResponse.json({
            id: params.id,
            trashed: false,
            name: 'Facture_2603050001_Martin & Co.pdf',
          })
        )
      )

      const report = await runDatabaseAudit({ verifierFichiers: true })

      const namesCheck = report.categories
        .find((c) => c.categorie === 'Fichiers')
        ?.checks.find((c) => c.id === 'fichiers_noms')
      expect(namesCheck?.status).toBe('erreur')
      // Only the mismatching paiement errors; the matching one is clean
      expect(namesCheck?.issues.map((i) => i.message)).toEqual([
        'Paiement 2603150001 (Dupont SARL): la facture « Facture_2603050001_Martin & Co.pdf » porte la référence 2603050001',
      ])
    })

    it('warns about repository files not linked from any paiement', async () => {
      server.use(
        ...sheetsGetHandlers({
          Paiement: () =>
            HttpResponse.json(
              sheetsValuesResponse(
                [...mockSheetsRows.paiements.headers, 'id'],
                [
                  ['2603050001', 'Martin & Co', 1200, '2026-03-10', 'virement', 'https://drive.google.com/file/d/facture-id-01/view', '', '', 'payment-a'],
                ]
              )
            ),
        })
      )
      server.use(
        http.get(`${DRIVE_BASE}/files/:id`, ({ params }) =>
          HttpResponse.json({
            id: params.id,
            trashed: false,
            name: 'Facture_2603050001_Martin & Co.pdf',
          })
        ),
        http.get(`${DRIVE_BASE}/files`, ({ request }) => {
          const q = new URL(request.url).searchParams.get('q') || ''
          if (q.includes("'mock-folder-factures-id' in parents")) {
            return HttpResponse.json({
              files: [
                // The linked file → not reported
                { id: 'facture-id-01', name: 'Facture_2603050001_Martin & Co.pdf', mimeType: 'application/pdf' },
                // An orphan referencing a deleted paiement
                { id: 'facture-old-01', name: 'Facture_9999999999_Old.pdf', mimeType: 'application/pdf' },
              ],
            })
          }
          return HttpResponse.json({ files: [] })
        })
      )

      const report = await runDatabaseAudit({ verifierFichiers: true })

      const orphelins = report.categories
        .find((c) => c.categorie === 'Fichiers')
        ?.checks.find((c) => c.id === 'fichiers_orphelins')
      expect(orphelins?.status).toBe('avertissement')
      expect(orphelins?.issues.map((i) => i.message)).toEqual([
        "Facture « Facture_9999999999_Old.pdf » (Factures) : le paiement 9999999999 n'existe plus dans la base (paiement supprimé après émission de la facture ?)",
      ])
    })

    it('warns when a linked file sits in the wrong year folder', async () => {
      server.use(
        ...sheetsGetHandlers({
          Paiement: () =>
            HttpResponse.json(
              sheetsValuesResponse(
                [...mockSheetsRows.paiements.headers, 'id'],
                [
                  ['2603050001', 'Martin & Co', 1200, '2026-03-10', 'virement', 'https://drive.google.com/file/d/facture-id-01/view', '', '', 'payment-a'],
                ]
              )
            ),
        })
      )
      server.use(
        http.get(`${DRIVE_BASE}/files/:id`, ({ params }) =>
          HttpResponse.json({
            id: params.id,
            trashed: false,
            name: 'Facture_2603050001_Martin & Co.pdf',
            parents: ['year-2025'],
            createdTime: '2026-06-15T10:00:00Z',
          })
        ),
        http.get(`${DRIVE_BASE}/files`, ({ request }) => {
          const q = new URL(request.url).searchParams.get('q') || ''
          if (q.includes("'mock-folder-factures-id' in parents")) {
            return HttpResponse.json({
              files: [
                { id: 'year-2025', name: '2025', mimeType: 'application/vnd.google-apps.folder' },
                { id: 'facture-id-01', name: 'Facture_2603050001_Martin & Co.pdf', mimeType: 'application/pdf', createdTime: '2026-06-15T10:00:00Z' },
              ],
            })
          }
          if (q.includes("'year-2025' in parents")) {
            return HttpResponse.json({ files: [] })
          }
          return HttpResponse.json({ files: [] })
        })
      )

      const report = await runDatabaseAudit({ verifierFichiers: true })

      const emplacement = report.categories
        .find((c) => c.categorie === 'Fichiers')
        ?.checks.find((c) => c.id === 'fichiers_emplacement')
      expect(emplacement?.status).toBe('avertissement')
      expect(emplacement?.issues.map((i) => i.message)).toEqual([
        'Paiement 2603050001 (Martin & Co): La facture « Facture_2603050001_Martin & Co.pdf » est rangée dans Factures/2025 (attendu : Factures/2026)',
      ])
    })
  })

  // ==================== Auth guard ====================

  describe('authentication guard', () => {
    it('throws when not authenticated', async () => {
      localStorage.clear()
      clearColumnMapCache()
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const result = await getClients()
      expect(result.data).toEqual([])
      expect(result.error).toBeDefined()
      spy.mockRestore()
    })
  })

  // ==================== Column map cache ====================

  describe('clearColumnMapCache', () => {
    it('forces re-reading headers on next call', async () => {
      // First call populates cache
      await getClients()

      clearColumnMapCache()
      let readCount = 0
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          if (path.includes('Clients')) readCount++
          return HttpResponse.json(
            sheetsValuesResponse(mockSheetsRows.clients.headers, mockSheetsRows.clients.rows)
          )
        })
      )
      await getClients()
      expect(readCount).toBe(1)
    })
  })
})
