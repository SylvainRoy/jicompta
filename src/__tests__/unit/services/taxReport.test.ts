import { describe, it, expect } from 'vitest'
import { buildTaxReportText } from '@/services/googleDocs'
import { formatCurrency } from '@/utils/currencyFormatter'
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

function accountsBlock(text: string): string {
  return text.slice(text.indexOf('ÉTAT DES COMPTES'), text.indexOf('NOTES IMPORTANTES'))
}

describe('buildTaxReportText', () => {
  const text2026 = buildTaxReportText(2026, prestations, paiements, clients, typesPrestations, depenses)
  const block2026 = accountsBlock(text2026)

  it('computes Mon compte opening, year movements and closing for 2026', () => {
    expect(block2026).toContain('ÉTAT DES COMPTES AU 31/12/2026')
    expect(block2026).toContain(`Mon compte:\n  Solde au 01/01/2026: ${formatCurrency(800)}`)
    expect(block2026).toContain(`Paiements encaissés en 2026 (2): +${formatCurrency(800)}`)
    expect(block2026).toContain(`15/02/2026 - 2602150001 - ${formatCurrency(500)}`)
    expect(block2026).toContain(`10/08/2026 - 2608100001 - ${formatCurrency(300)}`)
    expect(block2026).toContain(`Dépenses en 2026 (1): -${formatCurrency(50)}`)
    expect(block2026).toContain(`20/05/2026 - Frais 2026 - ${formatCurrency(50)}`)
    expect(block2026).toContain(`Solde au 31/12/2026: ${formatCurrency(1550)}`)
  })

  it('excludes movements of other years from the accounts block', () => {
    expect(block2026).not.toContain('2511150001')
    expect(block2026).not.toContain('Frais 2025')
    expect(block2026).not.toContain('2701010001')
    expect(block2026).not.toContain('Frais 2027')
    expect(block2026).not.toContain('Débit 2025')
  })

  it('shows the client account with opening and 2026 movements', () => {
    expect(block2026).toContain(`Client Asso:\n  Solde au 01/01/2026: ${formatCurrency(100)}`)
    expect(block2026).toContain(`Prestations associatives en 2026 (1): +${formatCurrency(40)}`)
    expect(block2026).toContain(`05/07/2026 - Don - ${formatCurrency(40)}`)
    expect(block2026).toContain(`Dépenses en 2026 (1): -${formatCurrency(30)}`)
    expect(block2026).toContain(`10/06/2026 - Remboursement - ${formatCurrency(30)}`)
    expect(block2026).toContain(`Solde au 31/12/2026: ${formatCurrency(110)}`)
  })

  it('hides clients without opening or year movements', () => {
    expect(block2026).not.toContain('Client Net Zero')
    expect(block2026).not.toContain('Client Futur')
  })

  it('reports the new summary counts', () => {
    expect(text2026).toContain(`Nombre de clients ayant payé en 2026: 2`)
    // The 2025-12-15 prestation counts as encaissée, not réalisée
    expect(text2026).toContain(`Nombre de prestations encaissées: 2`)
    expect(text2026).toContain(`Nombre de prestations réalisées en 2026: 2`)
    expect(text2026).toContain(`Nombre de paiements encaissés: 2`)
  })

  it('includes the encaissement note and the updated accounts note', () => {
    expect(text2026).toContain(
      "Les prestations sont rattachées à l'année de leur encaissement ; certaines peuvent dater de l'année précédente."
    )
    expect(text2026).toContain(
      `L'état des comptes présente pour chaque compte le solde au 01/01/2026, les mouvements de l'année et le solde au 31/12/2026 ; les opérations postérieures au 31/12/2026 sont exclues`
    )
  })

  it('produces a correct 2025 report', () => {
    const text2025 = buildTaxReportText(2025, prestations, paiements, clients, typesPrestations, depenses)
    const block2025 = accountsBlock(text2025)

    expect(block2025).toContain(`Solde au 31/12/2025: ${formatCurrency(800)}`)
    expect(block2025).toContain('2511150001')
    expect(block2025).toContain('Frais 2025')
    expect(block2025).not.toContain('2602150001')
    expect(block2025).not.toContain('Frais 2026')
    expect(block2025).not.toContain('2701010001')
    expect(block2025).not.toContain('Frais 2027')
  })
})
