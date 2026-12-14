import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { server } from '../../mocks/server'
import { http, HttpResponse } from 'msw'
import { API_LIMITS, STORAGE_KEYS } from '@/constants'
import { mockConfig, mockSheetsRows } from '../../mocks/data'
import {
  getClients,
  addClient,
  updateClient,
  deleteClient,
  getTypesPrestations,
  addTypePrestation,
  deleteTypePrestation,
  getPrestations,
  addPrestation,
  updatePrestationsPaiementId,
  getPaiements,
  addPaiement,
  getDepenses,
  addDepense,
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

function sheetsValuesResponse(headers: string[], rows: string[][]) {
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
  const dataByTab: Record<string, () => Response> = {
    Clients: () => HttpResponse.json(sheetsValuesResponse(mockSheetsRows.clients.headers, mockSheetsRows.clients.rows)),
    TypeDePrestation: () => HttpResponse.json(sheetsValuesResponse(mockSheetsRows.typesPrestations.headers, mockSheetsRows.typesPrestations.rows)),
    Prestation: () => HttpResponse.json(sheetsValuesResponse(mockSheetsRows.prestations.headers, mockSheetsRows.prestations.rows)),
    Paiement: () => HttpResponse.json(sheetsValuesResponse(mockSheetsRows.paiements.headers, mockSheetsRows.paiements.rows)),
    Depense: () => HttpResponse.json(sheetsValuesResponse(mockSheetsRows.depenses.headers, mockSheetsRows.depenses.rows)),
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
    http.get(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
      const path = decodeURIComponent(new URL(request.url).pathname)
      for (const tab of ['Clients', 'TypeDePrestation', 'Prestation', 'Paiement', 'Depense']) {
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

  // ==================== WRITE operations ====================

  describe('addClient', () => {
    it('sends POST with correct values', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          capturedBodies.push(await request.json())
          return HttpResponse.json({ updates: { updatedRows: 1 } })
        })
      )
      await addClient({
        nom: 'New Client',
        email: 'new@test.fr',
        telephone: '0600000000',
        _rowNumber: -1,
      })
      const dataBody = capturedBodies[0]
      expect(dataBody.values).toBeDefined()
      expect(dataBody.values[0]).toContain('New Client')
      expect(dataBody.values[0]).toContain('new@test.fr')
    })

    it('does not retry non-GET requests on server errors', async () => {
      let calls = 0
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, () => {
          calls++
          return new HttpResponse(null, { status: 503 })
        })
      )

      await expect(addClient({ nom: 'New Client', email: 'new@test.fr' })).rejects.toMatchObject({
        status: 503,
      })
      expect(calls).toBe(1)
    })
  })

  describe('updateClient', () => {
    it('sends PUT to correct row range', async () => {
      let capturedUrl = ''
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
          capturedUrl = decodeURIComponent(request.url)
          return HttpResponse.json({ updatedRows: 1 })
        })
      )
      await updateClient(0, {
        nom: 'Updated Client',
        email: 'updated@test.fr',
        _rowNumber: 0,
      })
      expect(capturedUrl).toContain('A2')
    })
  })

  describe('deleteClient', () => {
    it('writes empty row to the correct range', async () => {
      let capturedBody: any = null
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          capturedBody = await request.json()
          return HttpResponse.json({ updatedRows: 1 })
        })
      )
      await deleteClient(1)
      expect(capturedBody.values[0].every((v: string) => v === '')).toBe(true)
    })
  })

  describe('addTypePrestation', () => {
    it('appends with correct values', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          capturedBodies.push(await request.json())
          return HttpResponse.json({ updates: { updatedRows: 1 } })
        })
      )
      await addTypePrestation({ nom: 'Audit', montant_suggere: 1500, _rowNumber: -1 })
      const dataBody = capturedBodies[0]
      expect(dataBody.values[0]).toContain('Audit')
      expect(dataBody.values[0]).toContain(1500)
    })
  })

  describe('deleteTypePrestation', () => {
    it('writes empty row', async () => {
      let capturedBody: any = null
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          capturedBody = await request.json()
          return HttpResponse.json({ updatedRows: 1 })
        })
      )
      await deleteTypePrestation(0)
      expect(capturedBody.values[0].every((v: string) => v === '')).toBe(true)
    })
  })

  describe('addPrestation', () => {
    it('sends associatif as TRUE/FALSE string', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          capturedBodies.push(await request.json())
          return HttpResponse.json({ updates: { updatedRows: 1 } })
        })
      )
      await addPrestation({
        date: '2026-04-01',
        nom_client: 'Test',
        type_prestation: 'Conseil',
        montant: 100,
        associatif: true,
        _rowNumber: -1,
      })
      expect(capturedBodies[0].values[0]).toContain('TRUE')
    })

    it('sends notes in the row', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          capturedBodies.push(await request.json())
          return HttpResponse.json({ updates: { updatedRows: 1 } })
        })
      )
      await addPrestation({
        date: '2026-04-01',
        nom_client: 'Test',
        type_prestation: 'Conseil',
        montant: 100,
        associatif: false,
        notes: 'Ma note',
        _rowNumber: -1,
      })
      expect(capturedBodies[0].values[0]).toContain('Ma note')
    })

    it('sends empty string when notes is undefined', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          capturedBodies.push(await request.json())
          return HttpResponse.json({ updates: { updatedRows: 1 } })
        })
      )
      await addPrestation({
        date: '2026-04-01',
        nom_client: 'Test',
        type_prestation: 'Conseil',
        montant: 100,
        associatif: false,
        _rowNumber: -1,
      })
      // The notes column (index 6) should be empty string
      const notesColIndex = mockSheetsRows.prestations.headers.indexOf('notes')
      expect(capturedBodies[0].values[0][notesColIndex]).toBe('')
    })
  })

  describe('updatePrestationsPaiementId', () => {
    it('sends batchUpdate with correct cell references', async () => {
      let capturedBody: any = null
      server.use(
        http.post(`${SHEETS_BASE}/:id/values\\:batchUpdate`, async ({ request }) => {
          capturedBody = await request.json()
          return HttpResponse.json({ totalUpdatedRows: 2 })
        })
      )
      await updatePrestationsPaiementId([0, 2], 'PAY001')
      expect(capturedBody.data).toHaveLength(2)
      expect(capturedBody.data[0].values[0][0]).toBe('PAY001')
      expect(capturedBody.data[0].range).toContain('E2')
      expect(capturedBody.data[1].range).toContain('E4')
    })
  })

  describe('addPaiement', () => {
    it('appends with optional fields as empty strings', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          capturedBodies.push(await request.json())
          return HttpResponse.json({ updates: { updatedRows: 1 } })
        })
      )
      await addPaiement({
        reference: 'REF001',
        client: 'Client',
        total: 1000,
        _rowNumber: -1,
      })
      expect(capturedBodies[0].values[0]).toContain('REF001')
      expect(capturedBodies[0].values[0]).toContain(1000)
    })

    it('sends notes in the row', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          capturedBodies.push(await request.json())
          return HttpResponse.json({ updates: { updatedRows: 1 } })
        })
      )
      await addPaiement({
        reference: 'REF002',
        client: 'Client',
        total: 500,
        notes: 'Note paiement',
        _rowNumber: -1,
      })
      expect(capturedBodies[0].values[0]).toContain('Note paiement')
    })

    it('sends empty string when notes is undefined', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          capturedBodies.push(await request.json())
          return HttpResponse.json({ updates: { updatedRows: 1 } })
        })
      )
      await addPaiement({
        reference: 'REF003',
        client: 'Client',
        total: 300,
        _rowNumber: -1,
      })
      const notesColIndex = mockSheetsRows.paiements.headers.indexOf('notes')
      expect(capturedBodies[0].values[0][notesColIndex]).toBe('')
    })
  })

  describe('addDepense', () => {
    it('appends depense row', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          capturedBodies.push(await request.json())
          return HttpResponse.json({ updates: { updatedRows: 1 } })
        })
      )
      await addDepense({
        date: '2026-04-01',
        compte: 'Mon compte',
        montant: 200,
        description: 'Test',
        _rowNumber: -1,
      })
      expect(capturedBodies[0].values[0]).toContain('Mon compte')
      expect(capturedBodies[0].values[0]).toContain(200)
    })
  })

  // ==================== logAudit ====================

  describe('logAudit', () => {
    it('appends an audit log entry to the Journal sheet', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          if (path.includes('Journal')) {
            return HttpResponse.json({
              values: [['timestamp', 'action', 'entite', 'identifiant', 'description', 'avant', 'apres']]
            })
          }
        }),
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          if (path.includes('Journal')) {
            capturedBodies.push(await request.json())
            return HttpResponse.json({ updates: { updatedRows: 1 } })
          }
        })
      )

      await logAudit(2, 5)

      expect(capturedBodies).toHaveLength(1)
      const values = capturedBodies[0].values[0]
      expect(values).toContain('AUDIT')
      expect(values).toContain('Audit')
      expect(values).toContain('Base de données')
      expect(values).toContain('Audit de la base de données : 2 erreur(s) et 5 avertissement(s) détecté(s)')
      expect(values).toContain(JSON.stringify({ erreurs: 2, avertissements: 5 }))
    })

    it('appends audit log entry with detailed error and warning messages', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          if (path.includes('Journal')) {
            return HttpResponse.json({
              values: [['timestamp', 'action', 'entite', 'identifiant', 'description', 'avant', 'apres']]
            })
          }
        }),
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          if (path.includes('Journal')) {
            capturedBodies.push(await request.json())
            return HttpResponse.json({ updates: { updatedRows: 1 } })
          }
        })
      )

      await logAudit([
        { severity: 'erreur', categorie: 'Références croisées', message: 'Client "Inconnu" n\'existe pas' },
        { severity: 'avertissement', categorie: 'Formats', message: 'Email "bad-email" invalide' },
      ])

      expect(capturedBodies).toHaveLength(1)
      const values = capturedBodies[0].values[0]
      expect(values).toContain('AUDIT')
      expect(values).toContain('Audit de la base de données : 1 erreur(s) et 1 avertissement(s) détecté(s)')
      expect(values).toContain(JSON.stringify({
        erreurs: ['Client "Inconnu" n\'existe pas'],
        avertissements: ['Email "bad-email" invalide'],
      }))
    })

    it('uses the "Audit automatique (mode sécurisé)" label when automatique is set', async () => {
      const capturedBodies: any[] = []
      server.use(
        http.get(`${SHEETS_BASE}/:id/values/:range*`, ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          if (path.includes('Journal')) {
            return HttpResponse.json({
              values: [['timestamp', 'action', 'entite', 'identifiant', 'description', 'avant', 'apres']]
            })
          }
        }),
        http.put(`${SHEETS_BASE}/:id/values/:range*`, async ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname)
          if (path.includes('Journal')) {
            capturedBodies.push(await request.json())
            return HttpResponse.json({ updates: { updatedRows: 1 } })
          }
        })
      )

      await logAudit([
        { severity: 'erreur', categorie: 'Références croisées', message: 'Prestation orpheline' },
      ], undefined, { automatique: true })

      expect(capturedBodies).toHaveLength(1)
      const values = capturedBodies[0].values[0]
      expect(values).toContain('AUDIT')
      expect(values).toContain('Audit automatique (mode sécurisé) : 1 erreur(s) et 0 avertissement(s) détecté(s)')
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
                mockSheetsRows.paiements.headers,
                [
                  [
                    '2603050001', 'Martin & Co', '1200', '2026-03-10', 'virement',
                    'https://drive.google.com/file/d/facture-id-01/view',
                    'https://drive.google.com/file/d/recu-id-00001/view',
                    '',
                  ],
                  // No links on this paiement → nothing to check
                  ['2603150001', 'Dupont SARL', '500', '', '', ' ', '', ''],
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
                mockSheetsRows.paiements.headers,
                [
                  // Both paiements link the SAME file (deduped request)
                  ['2603050001', 'Martin & Co', '1200', '2026-03-10', 'virement', 'https://drive.google.com/file/d/facture-id-01/view', '', ''],
                  ['2603150001', 'Dupont SARL', '500', '', '', 'https://drive.google.com/file/d/facture-id-01/view', '', ''],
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
                mockSheetsRows.paiements.headers,
                [
                  ['2603050001', 'Martin & Co', '1200', '2026-03-10', 'virement', 'https://drive.google.com/file/d/facture-id-01/view', '', ''],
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
                mockSheetsRows.paiements.headers,
                [
                  ['2603050001', 'Martin & Co', '1200', '2026-03-10', 'virement', 'https://drive.google.com/file/d/facture-id-01/view', '', ''],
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
