/**
 * Blocking alert shown when the safe-mode audit detects inconsistencies
 * after a data modification.
 */

import Modal from './Modal';
import Button from './Button';
import { openAuditReportInNewTab } from '@/utils/auditDatabase';
import type { AuditReport } from '@/utils/auditDatabase';

interface SafeModeAlertModalProps {
  report: AuditReport | null;
  repoName: string;
  onClose: () => void;
}

export default function SafeModeAlertModal({ report, repoName, onClose }: SafeModeAlertModalProps) {
  const errorMessages = report
    ? report.issues.filter((i) => i.severity === 'erreur').map((i) => i.message)
    : [];
  const displayed = errorMessages.slice(0, 5);
  const remaining = errorMessages.length - displayed.length;

  return (
    <Modal
      isOpen={report !== null}
      onClose={onClose}
      title="Problème de cohérence détecté"
      size="md"
      footer={
        <>
          <Button
            variant="secondary"
            onClick={() => report && openAuditReportInNewTab(report, repoName)}
          >
            Voir le rapport détaillé
          </Button>
          <Button variant="primary" onClick={onClose}>
            J'ai compris
          </Button>
        </>
      }
    >
      <div className="flex gap-3">
        <svg className="w-6 h-6 text-red-600 flex-shrink-0 mt-0.5" fill="currentColor" viewBox="0 0 20 20">
          <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clipRule="evenodd" />
        </svg>
        <div className="space-y-3">
          <p className="text-sm text-gray-700">
            Le mode sécurisé a détecté une incohérence dans la base de données à la suite de la dernière modification.
          </p>
          <p className="text-sm font-semibold text-red-700">
            Contactez immédiatement le support et n'effectuez aucune autre modification en attendant.
          </p>
          <div>
            <p className="text-sm font-medium text-gray-900">
              {errorMessages.length} erreur(s) détectée(s) :
            </p>
            <ul className="mt-1 list-disc list-inside text-sm text-gray-700 space-y-1">
              {displayed.map((message, i) => (
                <li key={i}>{message}</li>
              ))}
              {remaining > 0 && <li>… et {remaining} autre(s)</li>}
            </ul>
          </div>
        </div>
      </div>
    </Modal>
  );
}
