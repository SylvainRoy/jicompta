import { describe, it, expect, vi, afterEach } from 'vitest'
import { computeTaxReport, renderTaxReportHtml, generateTaxReport } from '@/services/googleDocs'
import type { Client, Prestation, Paiement, Depense } from '@/types'

// Dataset spanning 2025 / 2026 / 2027
const clients: Client[] = [
  { nom: 'Client Asso', email: '' },
  { nom: 'Client Futur', email: '' },
  { nom: 'Client Net Zero', email: '' },
]

const paiements: Paiement[] = [
  { reference: '2511150001', client: 'Client A', total: 1000, date_encaissement: '2025-11-15' },
  { reference: '2602150001', client: 'Client A', total: 500, date_encaissement: '2026-02-15' },
  { reference: '2608100001', client: 'Client B', total: 300, date_encaissement: '2026-08-10' },
  { reference: '2701010001', client: 'Client A', total: 999, date_encaissement: '2027-01-01' },
]

const depenses: Depense[] = [
  { date: '2025-03-01', compte: 'Mon compte', montant: 200, description: 'Frais 2025' },
  { date: '2026-05-20', compte: 'Mon compte', montant: 50, description: 'Frais 2026' },
  { date: '2027-02-01', compte: 'Mon compte', montant: 77, description: 'Frais 2027' },
  { date: '2026-06-10', compte: 'Client Asso', montant: 30, description: 'Remboursement' },
  { date: '2025-02-01', compte: 'Client Net Zero', montant: 60, description: 'Débit 2025' },
]

const prestations: Prestation[] = [
  // Associative credits
  { date: '2025-04-01', nom_client: 'Client Asso', type_prestation: 'Don', montant: 100, paiement_id: '', associatif: true },
  { date: '2026-07-05', nom_client: 'Client Asso', type_prestation: 'Don', montant: 40, paiement_id: '', associatif: true },
  // Non-ISO date → ignored everywhere in the account computations
  { date: '15/12/2025', nom_client: 'Client Asso', type_prestation: 'Don', montant: 999, paiement_id: '', associatif: true },
  // 2025 activity netting 0 → hidden
  { date: '2025-01-10', nom_client: 'Client Net Zero', type_prestation: 'Don', montant: 60, paiement_id: '', associatif: true },
  // 2027-only activity → hidden for 2026
  { date: '2027-01-15', nom_client: 'Client Futur', type_prestation: 'Don', montant: 80, paiement_id: '', associatif: true },
  // Encaissée en 2026 mais réalisée en 2025
  { date: '2025-12-15', nom_client: 'Client A', type_prestation: 'Conseil', montant: 500, paiement_id: '2602150001', associatif: false },
  // Réalisée et encaissée en 2026
  { date: '2026-08-01', nom_client: 'Client B', type_prestation: 'Conseil', montant: 300, paiement_id: '2608100001', associatif: false },
  // Réalisée en 2026, jamais encaissée
  { date: '2026-03-10', nom_client: 'Client A', type_prestation: 'Conseil', montant: 500, paiement_id: '', associatif: false },
]

const typesPrestations = [{ nom: 'Conseil', montant_suggere: 500 }]

const compute = (year: number) =>
  computeTaxReport(year, prestations, paiements, clients, typesPrestations, depenses)

const data2026 = compute(2026)
const monCompte = data2026.accounts.find((a) => a.nom === 'Mon compte')!
const clientAsso = data2026.accounts.find((a) => a.nom === 'Client Asso')!

describe('computeTaxReport', () => {
  it('computes Mon compte opening, year movements and closing for 2026', () => {
    expect(monCompte.opening).toBe(800)
    expect(monCompte.closing).toBe(1550)
    expect(monCompte.movements).toEqual([
      { date: '2026-02-15', nature: 'Paiement encaissé', libelle: '2602150001', credit: 500, debit: 0 },
      { date: '2026-05-20', nature: 'Dépense', libelle: 'Frais 2026', credit: 0, debit: 50 },
      { date: '2026-08-10', nature: 'Paiement encaissé', libelle: '2608100001', credit: 300, debit: 0 },
    ])
  })

  it('shows the client account with opening and 2026 movements', () => {
    expect(clientAsso.opening).toBe(100)
    expect(clientAsso.closing).toBe(110)
    expect(clientAsso.movements).toEqual([
      { date: '2026-06-10', nature: 'Dépense', libelle: 'Remboursement', credit: 0, debit: 30 },
      { date: '2026-07-05', nature: 'Prestation associative', libelle: 'Don', credit: 40, debit: 0 },
    ])
  })

  it('hides clients without opening or year movements and ignores non-ISO dates', () => {
    expect(data2026.accounts.map((a) => a.nom)).toEqual(['Mon compte', 'Client Asso'])
  })

  it('reports the summary counts', () => {
    expect(data2026.summary).toEqual({
      chiffreAffaires: 800,
      clientsAyantPaye: 2,
      // The 2025-12-15 prestation counts as encaissée, not réalisée
      prestationsEncaissees: 2,
      prestationsRealisees: 2,
      paiementsEncaisses: 2,
    })
  })

  it('fills months, quarters, breakdowns and detail rows', () => {
    expect(data2026.months).toHaveLength(12)
    expect(data2026.months[1]).toEqual({ label: 'Février', encaissements: 500, depenses: 0 })
    expect(data2026.months[4]).toEqual({ label: 'Mai', encaissements: 0, depenses: 50 })
    expect(data2026.quarters).toHaveLength(4)
    expect(data2026.quarters[0]).toEqual({ label: 'T1 (Janvier - Mars)', encaissements: 500, depenses: 0 })
    expect(data2026.byClient.map((r) => r.label)).toEqual(['Client A', 'Client B'])
    expect(data2026.byType).toEqual([{ label: 'Conseil', montant: 800 }])
    expect(data2026.byMethod).toEqual([{ label: 'Non spécifié', montant: 800 }])
    expect(data2026.prestations.map((p) => p.datePrestation)).toEqual(['2025-12-15', '2026-08-01'])
    expect(data2026.paiements.map((p) => p.reference)).toEqual(['2602150001', '2608100001'])
  })

  it('includes the notes', () => {
    expect(data2026.notes.some((n) =>
      n.includes(`L'état des comptes présente pour chaque compte le solde au 01/01/2026`)
    )).toBe(true)
    expect(data2026.notes).toHaveLength(9)
  })

  it('produces a correct 2025 report', () => {
    const data2025 = compute(2025)
    const mc = data2025.accounts.find((a) => a.nom === 'Mon compte')!
    expect(mc.opening).toBe(0)
    expect(mc.closing).toBe(800)
    expect(mc.movements.map((m) => m.libelle)).toEqual(['Frais 2025', '2511150001'])
    const allLibelles = data2025.accounts.flatMap((a) => a.movements.map((m) => m.libelle))
    expect(allLibelles).not.toContain('Frais 2026')
    expect(allLibelles).not.toContain('Frais 2027')
    expect(allLibelles).not.toContain('2602150001')
    expect(allLibelles).not.toContain('2701010001')
  })
})

describe('renderTaxReportHtml', () => {
  const html = renderTaxReportHtml(data2026)

  it('renders every section as a table with totals in tfoot', () => {
    const sections = html.split('<h2>').slice(1)
    expect(sections.length).toBe(10)
    expect(html.match(/<table>/g)!.length).toBeGreaterThanOrEqual(10)
    expect(html).toContain('<tfoot><tr><td>TOTAL</td>')
    expect(html).toContain('Rapport fiscal 2026')
    expect(html).toContain('Période du 01/01/2026 au 31/12/2026')
    expect(html).toContain('État des comptes au 31/12/2026')
    expect(html).toContain('Solde au 01/01/2026')
    expect(html).toContain('Solde au 31/12/2026')
    expect(html).toContain('Total des mouvements')
  })

  it('escapes multi-line HTML in a single cell', () => {
    const evil: Depense[] = [
      ...depenses,
      { date: '2026-05-21', compte: 'Mon compte', montant: 5, description: 'Ligne 1\nLigne 2 <script>alert(1)</script>' },
    ]
    const h = renderTaxReportHtml(computeTaxReport(2026, prestations, paiements, clients, typesPrestations, evil))
    expect(h).not.toContain('<script>alert(1)</script>')
    expect(h).toContain('Ligne 1\nLigne 2 &lt;script&gt;alert(1)&lt;/script&gt;')
    const cell = h.match(/<td class="preline">Ligne 1[\s\S]*?<\/td>/)!
    expect(cell).not.toBeNull()
    expect(cell[0]).toContain('alert(1)')
  })

  it('has print styles and no print button', () => {
    expect(html).not.toContain('window.print()')
    expect(html).not.toContain('<button')
    expect(html).toContain('@media print')
    expect(html).toContain('@page')
    expect(html).toContain('tfoot { display: table-row-group; }')
  })

  it('marks negative bénéfice with the negative class', () => {
    const h = renderTaxReportHtml(computeTaxReport(2026, prestations, paiements, clients, typesPrestations, [
      { date: '2026-02-10', compte: 'Mon compte', montant: 9000, description: 'Grosse dépense' },
    ]))
    expect(h).toContain('class="num negative"')
  })
})

describe('generateTaxReport', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('creates a Blob with the rendered HTML and opens it', async () => {
    const openMock = vi.fn()
    const urlMock = vi.fn().mockReturnValue('blob:fake')
    vi.stubGlobal('open', openMock)
    vi.stubGlobal('URL', { ...URL, createObjectURL: urlMock })
    window.open = openMock
    window.URL.createObjectURL = urlMock

    const name = await generateTaxReport(2026, prestations, paiements, clients, typesPrestations, depenses)
    expect(name).toBe('Rapport_Fiscal_2026.html')
    expect(urlMock).toHaveBeenCalledWith(expect.any(Blob))
    const blob = urlMock.mock.calls[0][0] as Blob
    expect(blob.type).toContain('text/html')
    expect(await blob.text()).toContain('Rapport fiscal 2026')
    expect(openMock).toHaveBeenCalledWith('blob:fake', '_blank')
  })
})
