import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import SafeModeAlertModal from '@/components/common/SafeModeAlertModal'
import type { AuditIssue, AuditReport } from '@/utils/auditDatabase'

const mockOpenReport = vi.hoisted(() => vi.fn())

vi.mock('@/utils/auditDatabase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/auditDatabase')>()
  return {
    ...actual,
    openAuditReportInNewTab: mockOpenReport,
  }
})

function makeReport(issues: AuditIssue[]): AuditReport {
  return {
    issues,
    categories: [],
    totalChecks: 10,
    passedChecks: 5,
    errorCount: issues.filter((i) => i.severity === 'erreur').length,
    warningCount: issues.filter((i) => i.severity === 'avertissement').length,
  }
}

const err = (message: string): AuditIssue => ({
  severity: 'erreur',
  categorie: 'Références croisées',
  message,
})

describe('SafeModeAlertModal', () => {
  it('renders nothing when report is null', () => {
    const { container } = render(
      <SafeModeAlertModal report={null} repoName="Comptabilite" onClose={vi.fn()} />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the blocking French message when a report is provided', () => {
    render(
      <SafeModeAlertModal
        report={makeReport([err('Prestation orpheline')])}
        repoName="Comptabilite"
        onClose={vi.fn()}
      />
    )
    expect(screen.getByText('Problème de cohérence détecté')).toBeInTheDocument()
    expect(
      screen.getByText(/Le mode sécurisé a détecté une incohérence dans la base de données/)
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Contactez immédiatement le support et n'effectuez aucune autre modification/)
    ).toBeInTheDocument()
  })

  it('lists at most 5 error messages and summarizes the rest; warnings are not listed', () => {
    const issues = [
      ...Array.from({ length: 7 }, (_, i) => err(`Erreur ${i + 1}`)),
      { severity: 'avertissement' as const, categorie: 'Formats', message: 'Un avertissement' },
    ]
    render(
      <SafeModeAlertModal report={makeReport(issues)} repoName="Comptabilite" onClose={vi.fn()} />
    )
    expect(screen.getByText('7 erreur(s) détectée(s) :')).toBeInTheDocument()
    for (let i = 1; i <= 5; i++) {
      expect(screen.getByText(`Erreur ${i}`)).toBeInTheDocument()
    }
    expect(screen.queryByText('Erreur 6')).not.toBeInTheDocument()
    expect(screen.queryByText('Erreur 7')).not.toBeInTheDocument()
    expect(screen.getByText('… et 2 autre(s)')).toBeInTheDocument()
    expect(screen.queryByText('Un avertissement')).not.toBeInTheDocument()
  })

  it('calls onClose when "J\'ai compris" is clicked', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <SafeModeAlertModal
        report={makeReport([err('Erreur 1')])}
        repoName="Comptabilite"
        onClose={onClose}
      />
    )
    await user.click(screen.getByRole('button', { name: "J'ai compris" }))
    expect(onClose).toHaveBeenCalled()
  })

  it('opens the detailed report when "Voir le rapport détaillé" is clicked', async () => {
    const user = userEvent.setup()
    const report = makeReport([err('Erreur 1')])
    render(
      <SafeModeAlertModal report={report} repoName="Comptabilite" onClose={vi.fn()} />
    )
    await user.click(screen.getByRole('button', { name: 'Voir le rapport détaillé' }))
    expect(mockOpenReport).toHaveBeenCalledWith(report, 'Comptabilite')
  })
})
