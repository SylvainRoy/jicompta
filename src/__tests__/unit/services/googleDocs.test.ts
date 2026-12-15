import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { server } from '../../mocks/server'
import { http, HttpResponse } from 'msw'
import { STORAGE_KEYS } from '@/constants'
import { mockConfig, mockClients, mockPrestations, mockPaiements } from '../../mocks/data'
import { generateFacture, generateRecu, generateTaxReport, extractDriveFileId, checkFileLinks, listRepositoryFiles, paiementYear } from '@/services/googleDocs'

const DOCS_BASE = 'https://docs.googleapis.com/v1'
const DRIVE_BASE = 'https://www.googleapis.com/drive/v3'
const UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3'

function seedAuthAndConfig() {
  localStorage.setItem(STORAGE_KEYS.AUTH_USER, JSON.stringify({
    email: 'test@example.com', name: 'Test', accessToken: 'tok-123',
  }))
  localStorage.setItem(STORAGE_KEYS.AUTH_TOKEN, 'tok-123')
  localStorage.setItem('jicompta_token_expires_at', String(Date.now() + 3600_000))
  localStorage.setItem('jicompta_config', JSON.stringify(mockConfig))
}

function setupPdfHandlers() {
  server.use(
    // Drive: search for year folder → not found
    http.get(`${DRIVE_BASE}/files`, ({ request }) => {
      const url = new URL(request.url)
      const q = url.searchParams.get('q') || ''
      if (q.includes('folder')) {
        return HttpResponse.json({ files: [] })
      }
      return HttpResponse.json({ files: [] })
    }),
    // Drive: create year folder / doc file
    http.post(`${DRIVE_BASE}/files`, () => {
      return HttpResponse.json({ id: 'doc-file-id' })
    }),
    // Drive: copy template
    http.post(`${DRIVE_BASE}/files/:id/copy`, () => {
      return HttpResponse.json({ id: 'temp-doc-id' })
    }),
    // Docs: batchUpdate (replace text)
    http.post(`${DOCS_BASE}/documents/:id\\:batchUpdate`, () => {
      return HttpResponse.json({ replies: [] })
    }),
    // Drive: export as PDF
    http.get(`${DRIVE_BASE}/files/:id/export`, () => {
      return new HttpResponse(new TextEncoder().encode('fake-pdf'), {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      })
    }),
    // Drive: upload PDF
    http.post(`${UPLOAD_BASE}/files`, () => {
      return HttpResponse.json({ id: 'pdf-file-id' })
    }),
    // Drive: set permissions
    http.post(`${DRIVE_BASE}/files/:id/permissions`, () => {
      return HttpResponse.json({ id: 'permission-id' })
    }),
    // Drive: delete temp doc
    http.delete(`${DRIVE_BASE}/files/:id`, () => {
      return new HttpResponse(null, { status: 204 })
    }),
  )
}

function setSystemTime(date: string) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(date))
  seedAuthAndConfig()
}

function captureYearFolderRequests() {
  const searchedQueries: string[] = []
  const createdFolders: string[] = []

  server.use(
    http.get(`${DRIVE_BASE}/files`, ({ request }) => {
      searchedQueries.push(new URL(request.url).searchParams.get('q') || '')
      return HttpResponse.json({ files: [] })
    }),
    http.post(`${DRIVE_BASE}/files`, async ({ request }) => {
      const body = await request.json() as { name?: string }
      createdFolders.push(body.name || '')
      return HttpResponse.json({ id: 'year-folder-id' })
    }),
  )

  return { searchedQueries, createdFolders }
}

describe('googleDocs service', () => {
  beforeEach(() => {
    seedAuthAndConfig()
    setupPdfHandlers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('paiementYear', () => {
    it('uses the encaissement year before the payment reference year', () => {
      expect(paiementYear({
        ...mockPaiements[0],
        reference: '2512300001',
        date_encaissement: '2026-01-05',
      })).toBe(2026)
    })

    it('uses the current-format payment reference year when not encaisse', () => {
      expect(paiementYear({
        ...mockPaiements[1],
        reference: '2512300001',
      })).toBe(2025)
    })

    it('uses the legacy payment reference year when not encaisse', () => {
      expect(paiementYear({
        ...mockPaiements[1],
        reference: '251203008',
      })).toBe(2025)
    })

    it('falls back to the current year for an invalid reference', () => {
      setSystemTime('2027-01-10T12:00:00')
      expect(paiementYear({
        ...mockPaiements[1],
        reference: 'abc',
      })).toBe(2027)
    })
  })

  describe('generateFacture', () => {
    it('returns a PDF URL on success', async () => {
      const paiement = mockPaiements[1] // Dupont SARL, not encaissé
      const client = mockClients[0]
      const prestations = [mockPrestations[0]]

      const url = await generateFacture(paiement, client, prestations)
      expect(url).toBe('https://drive.google.com/file/d/pdf-file-id/view')
    })

    it('sends correct template replacements', async () => {
      let capturedBody: any = null
      server.use(
        http.post(`${DOCS_BASE}/documents/:id\\:batchUpdate`, async ({ request }) => {
          capturedBody = await request.json()
          return HttpResponse.json({ replies: [] })
        })
      )

      const paiement = mockPaiements[0] // Martin & Co, encaissé
      const client = mockClients[1]
      const prestations = [mockPrestations[1]]

      await generateFacture(paiement, client, prestations)

      expect(capturedBody.requests).toBeDefined()
      const texts = capturedBody.requests.map((r: any) => r.replaceAllText.containsText.text)
      expect(texts).toContain('{{REFERENCE_PAIEMENT}}')
      expect(texts).toContain('{{NOM_CLIENT}}')
      expect(texts).toContain('{{TOTAL}}')

      const replacements = Object.fromEntries(
        capturedBody.requests.map((r: any) => [
          r.replaceAllText.containsText.text,
          r.replaceAllText.replaceText,
        ])
      )
      expect(replacements['{{REFERENCE_PAIEMENT}}']).toBe('2603050001')
      expect(replacements['{{NOM_CLIENT}}']).toBe('Martin & Co')
    })

    it('uses the payment reference year for the folder when generated the following year', async () => {
      setSystemTime('2027-01-10T12:00:00')
      const { searchedQueries, createdFolders } = captureYearFolderRequests()

      await generateFacture(
        { ...mockPaiements[1], reference: '2612150001' },
        mockClients[0],
        [mockPrestations[0]],
      )

      expect(searchedQueries).toEqual(expect.arrayContaining([
        expect.stringContaining("name='2026'"),
      ]))
      expect(createdFolders).toContain('2026')
    })

    it('throws when not authenticated', async () => {
      localStorage.clear()
      await expect(
        generateFacture(mockPaiements[0], mockClients[0], [])
      ).rejects.toThrow()
    })
  })

  describe('generateRecu', () => {
    it('returns a PDF URL for encaissé paiement', async () => {
      const paiement = mockPaiements[0] // encaissé
      const client = mockClients[1]
      const prestations = [mockPrestations[1]]

      const url = await generateRecu(paiement, client, prestations)
      expect(url).toBe('https://drive.google.com/file/d/pdf-file-id/view')
    })

    it('uses the encaissement year for the folder when generated the following year', async () => {
      setSystemTime('2027-01-10T12:00:00')
      const { searchedQueries, createdFolders } = captureYearFolderRequests()

      await generateRecu(
        { ...mockPaiements[0], date_encaissement: '2026-12-31' },
        mockClients[1],
        [mockPrestations[1]],
      )

      expect(searchedQueries).toEqual(expect.arrayContaining([
        expect.stringContaining("name='2026'"),
      ]))
      expect(createdFolders).toContain('2026')
    })

    it('throws when paiement is not encaissé', async () => {
      const paiement = mockPaiements[1] // no date_encaissement
      const client = mockClients[0]

      await expect(
        generateRecu(paiement, client, [])
      ).rejects.toThrow('Cannot generate reçu: payment not yet encaissé')
    })

    it('includes date_encaissement in replacements', async () => {
      let capturedBody: any = null
      server.use(
        http.post(`${DOCS_BASE}/documents/:id\\:batchUpdate`, async ({ request }) => {
          capturedBody = await request.json()
          return HttpResponse.json({ replies: [] })
        })
      )

      const paiement = mockPaiements[0]
      const client = mockClients[1]
      await generateRecu(paiement, client, [mockPrestations[1]])

      const replacements = Object.fromEntries(
        capturedBody.requests.map((r: any) => [
          r.replaceAllText.containsText.text,
          r.replaceAllText.replaceText,
        ])
      )
      expect(replacements['{{DATE_ENCAISSEMENT}}']).toBe('10/03/2026')
    })

    it('propagates API errors', async () => {
      server.use(
        http.post(`${DRIVE_BASE}/files/:id/copy`, () => {
          return new HttpResponse('Template not found', { status: 404 })
        })
      )
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(
        generateRecu(mockPaiements[0], mockClients[1], [])
      ).rejects.toThrow()
      spy.mockRestore()
    })
  })

  describe('generateTaxReport', () => {
    it('opens tax report in a new tab with monospace formatting', async () => {
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)

      const filename = await generateTaxReport(
        2026,
        mockPrestations,
        mockPaiements,
        mockClients,
        [{ nom: 'Conseil', montant_suggere: 500 }],
        []
      )

      expect(filename).toBe('Rapport_Fiscal_2026.html')
      expect(openSpy).toHaveBeenCalledWith(expect.stringMatching(/^blob:/), '_blank')

      openSpy.mockRestore()
    })
  })
})

describe('extractDriveFileId', () => {
  it('extracts id from /file/d/ and /document/d/ links', () => {
    expect(extractDriveFileId('https://drive.google.com/file/d/1AbC_def-123xY/view?usp=sharing')).toBe('1AbC_def-123xY')
    expect(extractDriveFileId('https://docs.google.com/document/d/1AbC_def-123xY/edit')).toBe('1AbC_def-123xY')
  })

  it('extracts id from ?id= and &id= params', () => {
    expect(extractDriveFileId('https://drive.google.com/open?id=1AbC_def-123xY')).toBe('1AbC_def-123xY')
    expect(extractDriveFileId('https://drive.google.com/uc?id=1AbC_def-123xY&export=download')).toBe('1AbC_def-123xY')
  })

  it('returns null for unrecognized links', () => {
    expect(extractDriveFileId('https://example.com/foo')).toBeNull()
    expect(extractDriveFileId('not a url')).toBeNull()
    expect(extractDriveFileId('https://drive.google.com/file/d/short/view')).toBeNull()
  })
})

describe('checkFileLinks', () => {
  beforeEach(() => {
    seedAuthAndConfig()
  })

  const fileIdUrl = (id: string) => `https://drive.google.com/file/d/${id}/view`

  function link(partial: Partial<import('@/services/googleDocs').FileLinkToCheck> = {}) {
    return {
      reference: '2603010001',
      client: 'Dupont SARL',
      kind: 'facture' as const,
      url: fileIdUrl('file-id-000001'),
      ...partial,
    }
  }

  function useFilesHandler(handler: (id: string) => HttpResponse | Promise<HttpResponse>) {
    let count = 0
    server.use(
      http.get(`${DRIVE_BASE}/files/:id`, async ({ params }) => {
        count++
        return handler(params.id as string)
      })
    )
    return () => count
  }

  it('maps 200 / trashed / 404 / 403 to the right statuses', async () => {
    server.use(
      http.get(`${DRIVE_BASE}/files/:id`, ({ params }) => {
        const id = params.id as string
        if (id === 'id-ok-000001') return HttpResponse.json({ id, trashed: false })
        if (id === 'id-trashed01') return HttpResponse.json({ id, trashed: true })
        if (id === 'id-missing01') return HttpResponse.json({ error: 'not found' }, { status: 404 })
        if (id === 'id-forbid001') return HttpResponse.json({ error: 'forbidden' }, { status: 403 })
        return HttpResponse.json({ id, trashed: false })
      })
    )

    const results = await checkFileLinks([
      link({ url: fileIdUrl('id-ok-000001') }),
      link({ url: fileIdUrl('id-trashed01') }),
      link({ url: fileIdUrl('id-missing01') }),
      link({ url: fileIdUrl('id-forbid001') }),
    ])

    expect(results.map((r) => r.status)).toEqual(['ok', 'corbeille', 'introuvable', 'inaccessible'])
  })

  it('dedupes requests by file id and maps the result to every link', async () => {
    const getCount = useFilesHandler((id) => HttpResponse.json({ id, trashed: false }))

    const results = await checkFileLinks([
      link({ reference: 'A' }),
      link({ reference: 'B', kind: 'recu' }),
      link({ url: fileIdUrl('other-id-0001') }),
    ])

    expect(getCount()).toBe(2)
    expect(results.map((r) => r.status)).toEqual(['ok', 'ok', 'ok'])
  })

  it('marks unrecognized urls as lien_invalide without any request', async () => {
    const getCount = useFilesHandler((id) => HttpResponse.json({ id }))

    const results = await checkFileLinks([link({ url: 'https://example.com/not-a-drive-link' })])

    expect(getCount()).toBe(0)
    expect(results[0].status).toBe('lien_invalide')
  })

  it('throws the session-expired message on 401', async () => {
    useFilesHandler(() => HttpResponse.json({ error: 'unauthorized' }, { status: 401 }))

    await expect(checkFileLinks([link()])).rejects.toThrow(
      "Session expirée : reconnectez-vous puis relancez l'audit."
    )
  })

  it('retries once on 500 and succeeds', async () => {
    let calls = 0
    useFilesHandler((id) => {
      calls++
      return calls === 1
        ? HttpResponse.json({ error: 'boom' }, { status: 500 })
        : HttpResponse.json({ id, trashed: false })
    })

    const results = await checkFileLinks([link()])
    expect(results[0].status).toBe('ok')
    expect(calls).toBe(2)
  }, 10000)

  it('throws after two consecutive 500s', async () => {
    useFilesHandler(() => HttpResponse.json({ error: 'boom' }, { status: 500 }))

    await expect(checkFileLinks([link()])).rejects.toThrow(
      'Vérification des fichiers impossible (erreur Drive 500)'
    )
  }, 10000)

  it('reports progress per distinct file id, ending at total', async () => {
    useFilesHandler((id) => HttpResponse.json({ id, trashed: false }))
    const progress: [number, number][] = []

    await checkFileLinks(
      [link(), link({ kind: 'recu' }), link({ url: fileIdUrl('other-id-0001') })],
      (done, total) => progress.push([done, total])
    )

    expect(progress).toHaveLength(2)
    expect(progress.at(-1)).toEqual([2, 2])
    expect(progress.every(([, total]) => total === 2)).toBe(true)
  })

  it('returns the file name for ok and trashed files, not for missing ones', async () => {
    server.use(
      http.get(`${DRIVE_BASE}/files/:id`, ({ params }) => {
        const id = params.id as string
        if (id === 'id-missing01') return HttpResponse.json({ error: 'not found' }, { status: 404 })
        return HttpResponse.json({ id, trashed: id === 'id-trashed01', name: `Facture_${id}.pdf` })
      })
    )

    const results = await checkFileLinks([
      link({ url: fileIdUrl('id-ok-000001') }),
      link({ url: fileIdUrl('id-trashed01') }),
      link({ url: fileIdUrl('id-missing01') }),
    ])

    expect(results[0].name).toBe('Facture_id-ok-000001.pdf')
    expect(results[1].name).toBe('Facture_id-trashed01.pdf')
    expect(results[2].name).toBeUndefined()
  })

  it('requests the name field and shares it across deduped links', async () => {
    const requestedUrls: string[] = []
    server.use(
      http.get(`${DRIVE_BASE}/files/:id`, ({ request, params }) => {
        requestedUrls.push(request.url)
        return HttpResponse.json({ id: params.id, trashed: false, name: 'Recu_X.pdf' })
      })
    )

    const results = await checkFileLinks([link(), link({ kind: 'recu' })])

    expect(requestedUrls).toHaveLength(1)
    expect(new URL(requestedUrls[0]).searchParams.get('fields')).toBe('id,trashed,name,parents,createdTime')
    expect(results[0].name).toBe('Recu_X.pdf')
    expect(results[1].name).toBe('Recu_X.pdf')
  })

  it('returns parents and createdTime for ok files and shares them across deduped links', async () => {
    server.use(
      http.get(`${DRIVE_BASE}/files/:id`, ({ params }) =>
        HttpResponse.json({
          id: params.id,
          trashed: false,
          name: 'Facture_X.pdf',
          parents: ['folder-2026'],
          createdTime: '2026-06-15T10:00:00Z',
        })
      )
    )

    const results = await checkFileLinks([link(), link({ kind: 'recu' })])

    expect(results[0].parents).toEqual(['folder-2026'])
    expect(results[0].createdTime).toBe('2026-06-15T10:00:00Z')
    expect(results[1].parents).toEqual(['folder-2026'])
    expect(results[1].createdTime).toBe('2026-06-15T10:00:00Z')
  })

  it('never exceeds 5 concurrent requests', async () => {
    let inFlight = 0
    let maxInFlight = 0
    server.use(
      http.get(`${DRIVE_BASE}/files/:id`, async ({ params }) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((r) => setTimeout(r, 10))
        inFlight--
        return HttpResponse.json({ id: params.id, trashed: false })
      })
    )

    const links = Array.from({ length: 12 }, (_, i) =>
      link({ url: fileIdUrl(`file-id-${String(i).padStart(6, '0')}`) })
    )
    const results = await checkFileLinks(links)

    expect(results).toHaveLength(12)
    expect(maxInFlight).toBeLessThanOrEqual(5)
    expect(maxInFlight).toBeGreaterThan(1)
  })
})

describe('listRepositoryFiles', () => {
  beforeEach(() => {
    seedAuthAndConfig()
  })

  const FOLDER_MIME = 'application/vnd.google-apps.folder'

  function filesHandler(
    folders: Record<string, { files: { id: string; name: string; mimeType: string; createdTime?: string }[]; nextPageToken?: string }>
  ) {
    const requests: { q: string | null; pageToken: string | null }[] = []
    server.use(
      http.get(`${DRIVE_BASE}/files`, ({ request }) => {
        const url = new URL(request.url)
        const q = url.searchParams.get('q') || ''
        requests.push({ q, pageToken: url.searchParams.get('pageToken') })
        const folderId = q.match(/'([^']+)' in parents/)?.[1] || ''
        const page = folders[folderId] || { files: [] }
        return HttpResponse.json({ files: page.files, nextPageToken: page.nextPageToken })
      })
    )
    return requests
  }

  it('lists files recursively with their folder paths, skipping subfolders', async () => {
    const requests = filesHandler({
      'mock-folder-factures-id': {
        files: [
          { id: 'f1', name: 'Facture_2601010001_X.pdf', mimeType: 'application/pdf' },
          { id: 'year-folder', name: '2026', mimeType: FOLDER_MIME },
        ],
      },
      'year-folder': {
        files: [{ id: 'f2', name: 'Facture_2601020001_Y.pdf', mimeType: 'application/pdf', createdTime: '2026-06-15T10:00:00Z' }],
      },
      'mock-folder-recus-id': {
        files: [{ id: 'r1', name: 'Recu_2601010001_X.pdf', mimeType: 'application/pdf' }],
      },
    })

    const { files, missingFolders, folders } = await listRepositoryFiles()

    expect(missingFolders).toEqual([])
    expect(files).toEqual([
      { id: 'f1', name: 'Facture_2601010001_X.pdf', mimeType: 'application/pdf', kind: 'facture', folderPath: 'Factures', parentId: 'mock-folder-factures-id', createdTime: undefined },
      { id: 'f2', name: 'Facture_2601020001_Y.pdf', mimeType: 'application/pdf', kind: 'facture', folderPath: 'Factures/2026', parentId: 'year-folder', createdTime: '2026-06-15T10:00:00Z' },
      { id: 'r1', name: 'Recu_2601010001_X.pdf', mimeType: 'application/pdf', kind: 'recu', folderPath: 'Recus', parentId: 'mock-folder-recus-id', createdTime: undefined },
    ])
    expect(folders).toEqual({
      'mock-folder-factures-id': { path: 'Factures', kind: 'facture' },
      'year-folder': { path: 'Factures/2026', kind: 'facture' },
      'mock-folder-recus-id': { path: 'Recus', kind: 'recu' },
    })
    // Folders are not returned as files and every query excludes the trash
    expect(files.find((f) => f.mimeType === FOLDER_MIME)).toBeUndefined()
    expect(requests.every((r) => r.q?.includes('trashed=false'))).toBe(true)
  })

  it('follows nextPageToken paging', async () => {
    let recusCalls = 0
    server.use(
      http.get(`${DRIVE_BASE}/files`, ({ request }) => {
        const url = new URL(request.url)
        const q = url.searchParams.get('q') || ''
        const folderId = q.match(/'([^']+)' in parents/)?.[1] || ''
        if (folderId === 'mock-folder-recus-id') {
          recusCalls++
          if (!url.searchParams.get('pageToken')) {
            return HttpResponse.json({ files: [], nextPageToken: 'page2' })
          }
          return HttpResponse.json({
            files: [{ id: 'r2', name: 'Recu_X.pdf', mimeType: 'application/pdf' }],
          })
        }
        return HttpResponse.json({ files: [] })
      })
    )

    const { files } = await listRepositoryFiles()
    expect(recusCalls).toBe(2)
    expect(files).toHaveLength(1)
    expect(files[0].id).toBe('r2')
  })

  it('reports a missing folder id in missingFolders', async () => {
    localStorage.setItem(
      'jicompta_config',
      JSON.stringify({ ...mockConfig, folderRecusId: undefined })
    )
    filesHandler({ 'mock-folder-factures-id': { files: [] } })

    const { missingFolders } = await listRepositoryFiles()
    expect(missingFolders).toEqual(['recu'])
  })

  it('throws the session-expired message on 401', async () => {
    server.use(
      http.get(`${DRIVE_BASE}/files`, () =>
        HttpResponse.json({ error: 'unauthorized' }, { status: 401 })
      )
    )
    await expect(listRepositoryFiles()).rejects.toThrow('Session expirée')
  })

  it('throws after two consecutive 500s', async () => {
    server.use(
      http.get(`${DRIVE_BASE}/files`, () =>
        HttpResponse.json({ error: 'boom' }, { status: 500 })
      )
    )
    await expect(listRepositoryFiles()).rejects.toThrow(
      'Inventaire des fichiers impossible (erreur Drive 500)'
    )
  }, 10000)

  it('throws on 403 instead of treating the folder as empty', async () => {
    server.use(
      http.get(`${DRIVE_BASE}/files`, () =>
        HttpResponse.json({ error: 'forbidden' }, { status: 403 })
      )
    )
    await expect(listRepositoryFiles()).rejects.toThrow(
      'Inventaire des fichiers impossible (erreur Drive 403)'
    )
  })

  it('does not loop forever on folder cycles', async () => {
    filesHandler({
      'mock-folder-factures-id': {
        files: [{ id: 'folder-b', name: 'B', mimeType: FOLDER_MIME }],
      },
      'folder-b': {
        files: [
          { id: 'mock-folder-factures-id', name: 'A', mimeType: FOLDER_MIME },
          { id: 'f1', name: 'Facture_X.pdf', mimeType: 'application/pdf' },
        ],
      },
      'mock-folder-recus-id': { files: [] },
    })

    const { files } = await listRepositoryFiles()
    expect(files).toHaveLength(1)
    expect(files[0].folderPath).toBe('Factures/B')
  })
})
