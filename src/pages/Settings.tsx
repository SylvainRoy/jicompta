/**
 * Settings Page
 * Allows users to view and manage their JiCompta configuration
 */

import { useState, useEffect, useRef } from 'react';
import { useConfig } from '@/contexts/ConfigContext';
import { useNotification } from '@/contexts/NotificationContext';
import { useData } from '@/contexts/DataContext';
import {
  autoSetup, checkExistingSetup, checkExistingSetupById, createBackup, listBackups,
  previewBackup, restoreFromBackup, deleteBackup, LATEST_SCHEMA_VERSION, getEnvironment, loadRepositories, removeRepository,
  type Backup, type BackupPreview, type SetupConfig,
} from '@/services/googleSetup';
import { runDatabaseAudit, logAudit, logErrorEntry } from '@/services/googleSheets';
import { createJournalAction } from '@/services/journal';
import { openAuditReportInNewTab, type AuditReport } from '@/utils/auditDatabase';
import Button from '@/components/common/Button';
import { formatDateForDisplay } from '@/utils/dateFormatter';

export default function Settings() {
  const { config, isConfigured, saveConfig } = useConfig();
  const { success, error: notifyError, warning, info } = useNotification();
  const { refreshAll, safeMode, setSafeMode, reloadAfterRestore } = useData();
  const [backups, setBackups] = useState<Backup[]>([]);
  const [isLoadingBackups, setIsLoadingBackups] = useState(false);
  const [isCreatingBackup, setIsCreatingBackup] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [showRestoreConfirm, setShowRestoreConfirm] = useState<Backup | null>(null);
  const [restorePreview, setRestorePreview] = useState<{ backupId: string; preview: BackupPreview } | null>(null);
  const isRestoreSchemaTooNew = Boolean(
    showRestoreConfirm &&
    restorePreview &&
    restorePreview.backupId === showRestoreConfirm.id &&
    restorePreview.preview.schemaVersion > LATEST_SCHEMA_VERSION
  );
  const [isLoadingRestorePreview, setIsLoadingRestorePreview] = useState(false);
  const [restorePreviewError, setRestorePreviewError] = useState<string | null>(null);
  const restorePreviewRequestRef = useRef(0);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState<Backup | null>(null);

  // Database audit
  const [isAuditing, setIsAuditing] = useState(false);
  const [auditReport, setAuditReport] = useState<AuditReport | null>(null);
  const [fileProgress, setFileProgress] = useState<{ done: number; total: number } | null>(null);
  const [isSavingSafeMode, setIsSavingSafeMode] = useState(false);

  // Repository management
  const [repositories, setRepositories] = useState<SetupConfig[]>([]);
  const [newRepoName, setNewRepoName] = useState('');
  const [newRepoId, setNewRepoId] = useState('');
  const [isSwitching, setIsSwitching] = useState(false);
  const [isAddingRepo, setIsAddingRepo] = useState(false);
  const [isLinkingRepo, setIsLinkingRepo] = useState(false);

  // Load repositories, backups, and environment on mount/config change
  useEffect(() => {
    setRepositories(loadRepositories());
  }, []);

  const [repoEnvironment, setRepoEnvironment] = useState<string | null>(null);

  useEffect(() => {
    if (isConfigured && config) {
      loadBackupsList();
      if (config.spreadsheetId) {
        getEnvironment(config.spreadsheetId).then(setRepoEnvironment).catch(() => setRepoEnvironment(null));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- config changes trigger reloads; this callback is recreated every render
  }, [isConfigured, config]);

  const loadBackupsList = async () => {
    if (!config) return;

    setIsLoadingBackups(true);
    try {
      const backupsList = await listBackups(config.folderComptabiliteId);
      setBackups(backupsList);
    } catch (error) {
      console.error('Failed to load backups:', error);
      notifyError('Échec du chargement des sauvegardes');
    } finally {
      setIsLoadingBackups(false);
    }
  };

  const handleCreateBackup = async () => {
    if (!config) return;

    setIsCreatingBackup(true);
    try {
      info('Création de la sauvegarde en cours...');
      const backup = await createBackup(config.spreadsheetId, config.folderComptabiliteId);
      success(`Sauvegarde créée: ${backup.name}`);
      await loadBackupsList();
    } catch (error) {
      console.error('Failed to create backup:', error);
      notifyError('Échec de la création de la sauvegarde');
    } finally {
      setIsCreatingBackup(false);
    }
  };

  const handleRestoreBackup = async (backup: Backup) => {
    if (!config || restorePreview?.backupId !== backup.id) return;

    setIsRestoring(true);
    try {
      warning('Restauration en cours... Cela peut prendre quelques instants.');
      await restoreFromBackup(backup.id, config.spreadsheetId);
      success('Sauvegarde restaurée avec succès!');
      setShowRestoreConfirm(null);
      setRestorePreview(null);
      await reloadAfterRestore().catch(() => {});
    } catch (error) {
      console.error('Failed to restore backup:', error);
      notifyError('Échec de la restauration');
    } finally {
      setIsRestoring(false);
      await loadBackupsList();
    }
  };

  const openRestoreConfirm = async (backup: Backup) => {
    const requestId = ++restorePreviewRequestRef.current;
    setShowRestoreConfirm(backup);
    setRestorePreview(null);
    setRestorePreviewError(null);
    setIsLoadingRestorePreview(true);
    try {
      const preview = await previewBackup(backup.id);
      if (restorePreviewRequestRef.current === requestId) {
        setRestorePreview({ backupId: backup.id, preview });
      }
    } catch (error) {
      console.error('Failed to preview backup:', error);
      if (restorePreviewRequestRef.current === requestId) {
        const message = error instanceof Error ? error.message : String(error);
        setRestorePreviewError(`Impossible de préparer l’aperçu de cette sauvegarde : ${message}`);
        notifyError('Impossible de lire la sauvegarde');
      }
    } finally {
      if (restorePreviewRequestRef.current === requestId) {
        setIsLoadingRestorePreview(false);
      }
    }
  };

  const closeRestoreConfirm = () => {
    restorePreviewRequestRef.current += 1;
    setShowRestoreConfirm(null);
    setRestorePreview(null);
    setRestorePreviewError(null);
    setIsLoadingRestorePreview(false);
  };

  const formatBackupDate = (dateStr: string) => {
    if (dateStr.length !== 6) return dateStr;
    const year = `20${dateStr.slice(0, 2)}`;
    const month = dateStr.slice(2, 4);
    const day = dateStr.slice(4, 6);
    return formatDateForDisplay(`${year}-${month}-${day}`);
  };

  const formatBackupTime = (timeStr: string) => {
    if (timeStr.length !== 6) return timeStr;
    const hours = timeStr.slice(0, 2);
    const minutes = timeStr.slice(2, 4);
    const seconds = timeStr.slice(4, 6);
    return `${hours}:${minutes}:${seconds}`;
  };

  const handleDeleteBackup = async (backup: Backup) => {
    setIsDeleting(true);
    try {
      await deleteBackup(backup.id);
      success(`Sauvegarde supprimée: ${backup.name}`);
      setShowDeleteConfirm(null);
      await loadBackupsList();
    } catch (error) {
      console.error('Failed to delete backup:', error);
      notifyError('Échec de la suppression de la sauvegarde');
    } finally {
      setIsDeleting(false);
    }
  };

  const handleAudit = async () => {
    const context = createJournalAction('Audit', 'Paramètres');
    setIsAuditing(true);
    try {
      info('Audit de la base de données en cours...');
      const report = await runDatabaseAudit({
        verifierFichiers: true,
        onProgress: (done, total) => setFileProgress({ done, total }),
      });

      setAuditReport(report);
      if (report.issues.length === 0) {
        success(`Audit terminé : aucune incohérence détectée (${report.totalChecks} vérifications réussies)`);
      } else {
        warning(`Audit terminé : ${report.errorCount} erreur(s), ${report.warningCount} avertissement(s) (${report.passedChecks}/${report.totalChecks} vérifications valides)`);
      }

      await logAudit(report, undefined, { context, spreadsheetId: config?.spreadsheetId });
      openAuditReportInNewTab(report, config?.folderName || 'Dépôt');
    } catch (error) {
      console.error('Audit failed:', error);
      void logErrorEntry('Audit', 'Base de données', error instanceof Error ? error.message : 'Échec de l’audit.', undefined, context, config?.spreadsheetId);
      notifyError(error instanceof Error ? error.message : 'Échec de l\'audit de la base de données');
    } finally {
      setIsAuditing(false);
      setFileProgress(null);
    }
  };

  const handleSwitchRepo = async (repo: SetupConfig) => {
    if (repo.folderComptabiliteId === config?.folderComptabiliteId) return;

    setIsSwitching(true);
    try {
      saveConfig(repo);
      setRepositories(loadRepositories());
      await refreshAll();
      success(`Basculé vers ${repo.folderName}`);
    } catch (error) {
      console.error('Switch failed:', error);
      notifyError('Échec du changement de dépôt');
    } finally {
      setIsSwitching(false);
    }
  };

  const handleAddRepo = async () => {
    const name = newRepoName.trim();
    if (!name) return;

    setIsAddingRepo(true);
    try {
      info(`Recherche de "${name}" dans Google Drive...`);
      const existing = await checkExistingSetup(name);

      if (existing) {
        saveConfig(existing);
        setRepositories(loadRepositories());
        await refreshAll();
        success(`Dépôt existant "${name}" trouvé et activé`);
      } else {
        info(`Création du dépôt "${name}"...`);
        const newConfig = await autoSetup(name);
        saveConfig(newConfig);
        setRepositories(loadRepositories());
        await refreshAll();
        success(`Nouveau dépôt "${name}" créé et activé`);
      }

      setNewRepoName('');
    } catch (error) {
      console.error('Add repo failed:', error);
      notifyError('Échec de l\'ajout du dépôt');
    } finally {
      setIsAddingRepo(false);
    }
  };

  const handleLinkRepoById = async () => {
    const id = newRepoId.trim();
    if (!id) return;

    setIsLinkingRepo(true);
    try {
      info('Recherche du dépôt par ID...');
      const existing = await checkExistingSetupById(id);

      if (existing) {
        saveConfig(existing);
        setRepositories(loadRepositories());
        await refreshAll();
        setNewRepoId('');
        success(`Dépôt "${existing.folderName}" lié et activé`);
      } else {
        notifyError('Aucun dépôt JiCompta valide trouvé dans ce dossier');
      }
    } catch (error) {
      console.error('Link repo by ID failed:', error);
      notifyError('Échec de la liaison du dépôt');
    } finally {
      setIsLinkingRepo(false);
    }
  };

  const handleRemoveRepo = (repo: SetupConfig) => {
    if (repo.folderComptabiliteId === config?.folderComptabiliteId) {
      notifyError('Impossible de retirer le dépôt actif');
      return;
    }
    const updated = removeRepository(repo.folderComptabiliteId);
    setRepositories(updated);
    success(`Dépôt "${repo.folderName}" retiré de la liste`);
  };

  const openInDrive = (id: string, type: 'spreadsheet' | 'document' | 'folder') => {
    let url = '';
    if (type === 'spreadsheet') {
      url = `https://docs.google.com/spreadsheets/d/${id}`;
    } else if (type === 'document') {
      url = `https://docs.google.com/document/d/${id}`;
    } else {
      url = `https://drive.google.com/drive/folders/${id}`;
    }
    window.open(url, '_blank');
  };

  return (
    <div className="w-full max-w-4xl mx-auto space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-gray-900">Paramètres</h1>
          <p className="text-sm text-gray-600 mt-1">
            Gérez vos dépôts, sauvegardes, accès au contenu et audits de la base de données.
          </p>
        </div>
        {isConfigured ? (
          <span className="px-3 py-1 text-xs font-semibold text-green-800 bg-green-100 rounded-full flex items-center gap-1.5">
            <span className="w-2 h-2 bg-green-600 rounded-full"></span>
            Dépôt configuré
          </span>
        ) : (
          <span className="px-3 py-1 text-xs font-semibold text-yellow-800 bg-yellow-100 rounded-full flex items-center gap-1.5">
            <span className="w-2 h-2 bg-yellow-600 rounded-full"></span>
            Non configuré
          </span>
        )}
      </div>

      {isConfigured && config && (
        <>
          {/* SECTION 1 : Sélection du dépôt */}
          <section className="bg-white rounded-lg shadow border border-gray-200 p-6">
            <div className="flex items-center gap-3 mb-4 pb-3 border-b border-gray-200">
              <div className="p-2 bg-blue-50 text-blue-600 rounded-lg">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
                </svg>
              </div>
              <div>
                <h2 className="text-lg font-semibold text-gray-900">Sélection du dépôt</h2>
                <p className="text-xs text-gray-500">Ajout et sélection du dépôt à utiliser dans Google Drive</p>
              </div>
            </div>

            {/* Repositories List */}
            <div className="space-y-3 mb-6">
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">
                Dépôts enregistrés ({repositories.length})
              </h3>

              <div className="space-y-2">
                {repositories.map((repo) => {
                  const isActive = repo.folderComptabiliteId === config.folderComptabiliteId;
                  return (
                    <div
                      key={repo.folderComptabiliteId}
                      className={`flex items-center justify-between border rounded-lg p-3 transition-colors ${
                        isActive ? 'border-blue-400 bg-blue-50/60' : 'border-gray-200 hover:bg-gray-50'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <span className={`flex-shrink-0 w-2.5 h-2.5 rounded-full ${isActive ? 'bg-blue-600' : 'bg-gray-300'}`} />
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-gray-900 truncate">
                            {repo.folderName} {isActive && <span className="text-xs font-normal text-blue-600 ml-1">(actif)</span>}
                          </p>
                          <p className="text-xs text-gray-500 font-mono truncate" title={repo.folderComptabiliteId}>
                            ID: {repo.folderComptabiliteId}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 flex-shrink-0">
                        {!isActive && (
                          <>
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => handleSwitchRepo(repo)}
                              disabled={isSwitching}
                            >
                              {isSwitching ? '...' : 'Activer'}
                            </Button>
                            <button
                              onClick={() => handleRemoveRepo(repo)}
                              className="px-3 py-1 text-xs font-medium text-red-600 bg-red-50 hover:bg-red-100 rounded transition-colors"
                              title="Retirer de la liste"
                            >
                              Retirer
                            </button>
                          </>
                        )}
                        <button
                          onClick={() => openInDrive(repo.folderComptabiliteId, 'folder')}
                          className="px-3 py-1 text-xs font-medium text-blue-600 bg-blue-50 hover:bg-blue-100 rounded transition-colors"
                        >
                          Ouvrir
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Add or Link Repository Form */}
            <div className="pt-4 border-t border-gray-100 space-y-4">
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">
                Ajouter ou lier un dépôt
              </h3>

              {/* Add by Name */}
              <div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newRepoName}
                    onChange={(e) => setNewRepoName(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && !isAddingRepo && newRepoName.trim() && handleAddRepo()}
                    placeholder="Nom du dépôt (ex: Association)"
                    className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                    disabled={isAddingRepo}
                  />
                  <Button
                    onClick={handleAddRepo}
                    variant="secondary"
                    disabled={isAddingRepo || !newRepoName.trim()}
                  >
                    {isAddingRepo ? 'Création...' : 'Ajouter / Détecter'}
                  </Button>
                </div>
                <p className="text-xs text-gray-500 mt-1">
                  Si le dépôt existe dans Google Drive, il sera détecté automatiquement. Sinon, il sera créé.
                </p>
              </div>

              {/* Link by Folder ID */}
              <div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newRepoId}
                    onChange={(e) => setNewRepoId(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && !isLinkingRepo && newRepoId.trim() && handleLinkRepoById()}
                    placeholder="ID du dossier Google Drive"
                    className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
                    disabled={isLinkingRepo}
                  />
                  <Button
                    onClick={handleLinkRepoById}
                    variant="secondary"
                    disabled={isLinkingRepo || !newRepoId.trim()}
                  >
                    {isLinkingRepo ? 'Recherche...' : 'Lier par ID'}
                  </Button>
                </div>
                <p className="text-xs text-gray-500 mt-1">
                  Liez directement un dépôt existant à partir de l'ID de son dossier Google Drive.
                </p>
              </div>
            </div>
          </section>

          {/* SECTION 2 : Accès au contenu du dépôt */}
          <section className="bg-white rounded-lg shadow border border-gray-200 p-6">
            <div className="flex items-center justify-between mb-4 pb-3 border-b border-gray-200">
              <div className="flex items-center gap-3">
                <div className="p-2 bg-indigo-50 text-indigo-600 rounded-lg">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
                  </svg>
                </div>
                <div>
                  <h2 className="text-lg font-semibold text-gray-900">Accès au contenu du dépôt</h2>
                  <p className="text-xs text-gray-500">
                    Version du schéma : <span className="font-semibold text-gray-800">{LATEST_SCHEMA_VERSION}</span>
                    {repoEnvironment && (
                      <>
                        <span className="mx-1.5">•</span>
                        Environnement : <span className={`font-semibold capitalize ${repoEnvironment === 'production' ? 'text-green-700' : 'text-purple-700'}`}>{repoEnvironment}</span>
                      </>
                    )}
                  </p>
                </div>
              </div>

              <button
                onClick={() => openInDrive(config.folderComptabiliteId, 'folder')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition-colors"
              >
                <span>Ouvrir le dossier du dépôt</span>
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                </svg>
              </button>
            </div>

            <div className="space-y-3">
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-2">
                Éléments et identifiants Google Drive
              </h3>

              {/* Grid of Resources */}
              <div className="grid grid-cols-1 gap-3">
                {/* Tableur */}
                <div className="flex items-center justify-between border border-gray-200 rounded-lg p-3 hover:bg-gray-50 transition-colors">
                  <div className="min-w-0 pr-2">
                    <p className="text-sm font-medium text-gray-900">Tableur JiCompta</p>
                    <p className="text-xs text-gray-500 font-mono truncate" title={config.spreadsheetId}>
                      ID: {config.spreadsheetId}
                    </p>
                  </div>
                  <button
                    onClick={() => openInDrive(config.spreadsheetId, 'spreadsheet')}
                    className="px-3 py-1 text-xs font-medium text-blue-600 bg-blue-50 hover:bg-blue-100 rounded transition-colors flex-shrink-0"
                  >
                    Ouvrir Tableur
                  </button>
                </div>

                {/* Modèle de Facture */}
                <div className="flex items-center justify-between border border-gray-200 rounded-lg p-3 hover:bg-gray-50 transition-colors">
                  <div className="min-w-0 pr-2">
                    <p className="text-sm font-medium text-gray-900">Modèle de Facture</p>
                    <p className="text-xs text-gray-500 font-mono truncate" title={config.templateFactureId}>
                      ID: {config.templateFactureId}
                    </p>
                  </div>
                  <button
                    onClick={() => openInDrive(config.templateFactureId, 'document')}
                    className="px-3 py-1 text-xs font-medium text-blue-600 bg-blue-50 hover:bg-blue-100 rounded transition-colors flex-shrink-0"
                  >
                    Ouvrir Modèle
                  </button>
                </div>

                {/* Modèle de Reçu */}
                <div className="flex items-center justify-between border border-gray-200 rounded-lg p-3 hover:bg-gray-50 transition-colors">
                  <div className="min-w-0 pr-2">
                    <p className="text-sm font-medium text-gray-900">Modèle de Reçu</p>
                    <p className="text-xs text-gray-500 font-mono truncate" title={config.templateRecuId}>
                      ID: {config.templateRecuId}
                    </p>
                  </div>
                  <button
                    onClick={() => openInDrive(config.templateRecuId, 'document')}
                    className="px-3 py-1 text-xs font-medium text-blue-600 bg-blue-50 hover:bg-blue-100 rounded transition-colors flex-shrink-0"
                  >
                    Ouvrir Modèle
                  </button>
                </div>

                {/* Dossier Factures */}
                <div className="flex items-center justify-between border border-gray-200 rounded-lg p-3 hover:bg-gray-50 transition-colors">
                  <div className="min-w-0 pr-2">
                    <p className="text-sm font-medium text-gray-900">Dossier Factures</p>
                    <p className="text-xs text-gray-500 font-mono truncate" title={config.folderFacturesId}>
                      ID: {config.folderFacturesId}
                    </p>
                  </div>
                  <button
                    onClick={() => openInDrive(config.folderFacturesId, 'folder')}
                    className="px-3 py-1 text-xs font-medium text-blue-600 bg-blue-50 hover:bg-blue-100 rounded transition-colors flex-shrink-0"
                  >
                    Ouvrir Dossier
                  </button>
                </div>

                {/* Dossier Reçus */}
                <div className="flex items-center justify-between border border-gray-200 rounded-lg p-3 hover:bg-gray-50 transition-colors">
                  <div className="min-w-0 pr-2">
                    <p className="text-sm font-medium text-gray-900">Dossier Reçus</p>
                    <p className="text-xs text-gray-500 font-mono truncate" title={config.folderRecusId}>
                      ID: {config.folderRecusId}
                    </p>
                  </div>
                  <button
                    onClick={() => openInDrive(config.folderRecusId, 'folder')}
                    className="px-3 py-1 text-xs font-medium text-blue-600 bg-blue-50 hover:bg-blue-100 rounded transition-colors flex-shrink-0"
                  >
                    Ouvrir Dossier
                  </button>
                </div>
              </div>
            </div>
          </section>

          {/* SECTION 3 : Sauvegarde & Restauration du dépôt */}
          <section className="bg-white rounded-lg shadow border border-gray-200 p-6">
            <div className="flex items-center justify-between mb-4 pb-3 border-b border-gray-200">
              <div className="flex items-center gap-3">
                <div className="p-2 bg-emerald-50 text-emerald-600 rounded-lg">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" />
                  </svg>
                </div>
                <div>
                  <h2 className="text-lg font-semibold text-gray-900">Sauvegarde & Restauration du dépôt</h2>
                  <p className="text-xs text-gray-500">Création et restauration des sauvegardes du dépôt</p>
                </div>
              </div>

              <Button
                onClick={handleCreateBackup}
                variant="primary"
                disabled={isCreatingBackup}
              >
                {isCreatingBackup ? 'Création...' : '+ Créer une sauvegarde'}
              </Button>
            </div>

            {/* Backups List */}
            {isLoadingBackups ? (
              <div className="text-center py-8">
                <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
                <p className="text-sm text-gray-600 mt-2">Chargement des sauvegardes...</p>
              </div>
            ) : backups.length === 0 ? (
              <div className="bg-gray-50 border border-gray-200 rounded-lg p-6 text-center">
                <svg className="w-12 h-12 text-gray-400 mx-auto mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" />
                </svg>
                <p className="text-gray-600 text-sm">Aucune sauvegarde disponible</p>
                <p className="text-gray-500 text-xs mt-1">Créez votre première sauvegarde pour sécuriser vos données</p>
              </div>
            ) : (
              <div className="space-y-2">
                {backups.map((backup) => (
                  <div
                    key={backup.id}
                    className="flex flex-wrap items-center justify-between gap-2 border border-gray-200 rounded-lg p-3.5 hover:bg-gray-50 transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="flex-shrink-0 w-9 h-9 bg-emerald-100 rounded-lg flex items-center justify-center">
                        <svg className="w-5 h-5 text-emerald-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4" />
                        </svg>
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-gray-900 truncate">{backup.name}</p>
                        <p className="text-xs text-gray-500">
                          Créé le {formatBackupDate(backup.date)} à {formatBackupTime(backup.time)}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 flex-shrink-0 ml-auto">
                      <button
                        onClick={() => openInDrive(backup.id, 'spreadsheet')}
                        className="px-3 py-1 text-xs font-medium text-gray-600 bg-gray-100 hover:bg-gray-200 rounded transition-colors"
                        title="Ouvrir dans Drive"
                      >
                        Voir
                      </button>
                      <button
                        onClick={() => void openRestoreConfirm(backup)}
                        className="px-3 py-1 text-xs font-medium text-orange-600 bg-orange-50 hover:bg-orange-100 rounded transition-colors"
                        disabled={isRestoring || isDeleting}
                      >
                        Restaurer
                      </button>
                      <button
                        onClick={() => setShowDeleteConfirm(backup)}
                        className="px-3 py-1 text-xs font-medium text-red-600 bg-red-50 hover:bg-red-100 rounded transition-colors"
                        title="Supprimer"
                        disabled={isDeleting}
                      >
                        Supprimer
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* SECTION 4 : Audit du dépôt */}
          <section className="bg-white rounded-lg shadow border border-gray-200 p-6">
            <div className="flex items-center justify-between mb-4 pb-3 border-b border-gray-200">
              <div className="flex items-center gap-3">
                <div className="p-2 bg-amber-50 text-amber-600 rounded-lg">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                </div>
                <div>
                  <h2 className="text-lg font-semibold text-gray-900">Audit du dépôt</h2>
                  <p className="text-xs text-gray-500">Génère un rapport d'audit détaillé et l'ouvre dans une nouvelle page</p>
                </div>
              </div>

              <Button
                onClick={handleAudit}
                variant="primary"
                disabled={isAuditing}
              >
                {isAuditing
                  ? fileProgress
                    ? `Vérification des fichiers (${fileProgress.done}/${fileProgress.total})...`
                    : 'Génération...'
                  : '🔍 Auditer le dépôt'}
              </Button>
            </div>

            <div className="flex items-start justify-between gap-4 mb-4">
              <div>
                <label htmlFor="safe-mode" className="text-sm font-medium text-gray-900">
                  Mode sécurisé
                </label>
                <p className="text-xs text-gray-500 mt-1 max-w-xl">
                  Lorsqu'il est activé, un audit de la base de données est lancé automatiquement après chaque modification. En cas d'incohérence, une alerte vous demande de contacter le support. Ce réglage est enregistré dans le dépôt et s'applique à tous les appareils.
                </p>
              </div>
              <label className={`relative inline-flex flex-shrink-0 ${isSavingSafeMode ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}>
                <input
                  id="safe-mode"
                  type="checkbox"
                  role="switch"
                  aria-label="Mode sécurisé"
                  checked={safeMode}
                  disabled={isSavingSafeMode}
                  onChange={async () => {
                    setIsSavingSafeMode(true);
                    try {
                      await setSafeMode(!safeMode);
                    } catch {
                      // Error already notified by the context
                    } finally {
                      setIsSavingSafeMode(false);
                    }
                  }}
                  className="sr-only peer"
                />
                <span
                  aria-hidden="true"
                  className={`h-6 w-11 rounded-full transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500 peer-focus-visible:ring-offset-2 ${safeMode ? 'bg-blue-600' : 'bg-gray-300'}`}
                />
                <span
                  aria-hidden="true"
                  className={`absolute left-1 top-1 h-4 w-4 rounded-full bg-white transition-transform ${safeMode ? 'translate-x-5' : ''}`}
                />
              </label>
            </div>

            <p className="text-sm text-gray-600 mb-4">
              L'audit vérifie l'intégrité de vos données (références croisées, doublons, totaux des paiements et formats) ainsi que l'existence et le nommage des factures et reçus dans Google Drive repère ceux qui ne sont rattachés à aucun paiement et vérifie qu'ils sont rangés dans le bon dossier (Factures/année, Recus/année), puis l'enregistre dans le journal d'activité. La vérification des fichiers peut prendre un moment. Les audits automatiques du mode sécurisé ne vérifient pas les fichiers.
            </p>

            {auditReport !== null && (
              <div className="bg-gray-50 border border-gray-200 rounded-lg p-4 flex items-center justify-between">
                <div>
                  <p className="text-sm font-semibold text-gray-900">
                    Dernier audit généré : {auditReport.passedChecks}/{auditReport.totalChecks} contrôles validés
                  </p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {auditReport.errorCount} erreur(s), {auditReport.warningCount} avertissement(s)
                  </p>
                </div>
                <Button
                  onClick={() => openAuditReportInNewTab(auditReport, config?.folderName || 'Dépôt')}
                  variant="secondary"
                  size="sm"
                >
                  Ouvrir l'audit dans un nouvel onglet
                </Button>
              </div>
            )}
          </section>

        </>
      )}

      {!isConfigured && (
        <div className="bg-white rounded-lg shadow p-8 text-center border border-gray-200">
          <p className="text-gray-600 mb-4">
            Aucune configuration trouvée. Veuillez lancer le setup automatique depuis la page de connexion.
          </p>
        </div>
      )}

      {/* Info Card */}
      <div className="bg-blue-50 border border-blue-200 rounded-lg p-6">
        <h2 className="text-base font-semibold text-blue-900 mb-3">À propos de la configuration</h2>
        <ul className="text-xs text-blue-800 space-y-2">
          <li className="flex items-start gap-2">
            <span className="font-bold">•</span>
            <span>La configuration et la liste des dépôts sont stockées localement dans votre navigateur</span>
          </li>
          <li className="flex items-start gap-2">
            <span className="font-bold">•</span>
            <span>Toutes vos données restent dans votre Google Drive personnel</span>
          </li>
          <li className="flex items-start gap-2">
            <span className="font-bold">•</span>
            <span>Vous pouvez personnaliser les modèles de facture et de reçu directement dans Google Docs</span>
          </li>
        </ul>
      </div>

      <p className="text-xs text-gray-400 text-center">
        Build {__BUILD_DATE__} &middot; {__COMMIT_HASH__}
      </p>

      {/* Modals */}
      {showRestoreConfirm && (
        <div className="fixed inset-0 bg-gray-900 bg-opacity-50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="flex-shrink-0 w-12 h-12 bg-orange-100 rounded-full flex items-center justify-center">
                <svg className="w-6 h-6 text-orange-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
              </div>
              <h3 className="text-lg font-semibold text-gray-900">
                Confirmer la restauration
              </h3>
            </div>
            <p className="text-gray-600 mb-2 text-sm">
              Êtes-vous sûr de vouloir restaurer depuis la sauvegarde:
            </p>
            <p className="text-sm font-medium text-gray-900 bg-gray-100 rounded px-3 py-2 mb-4">
              {showRestoreConfirm.name}
            </p>
            <div className="border border-gray-200 rounded-lg p-3 mb-4 text-sm">
              <h4 className="font-semibold text-gray-900 mb-2">Aperçu de la sauvegarde</h4>
              {isLoadingRestorePreview && (
                <p className="text-gray-600" role="status">Lecture et vérification de la sauvegarde...</p>
              )}
              {restorePreviewError && (
                <div>
                  <p className="text-red-700" role="alert">{restorePreviewError}</p>
                  <Button
                    onClick={() => { void openRestoreConfirm(showRestoreConfirm); }}
                    variant="secondary"
                    size="sm"
                    disabled={isLoadingRestorePreview}
                  >
                    Réessayer
                  </Button>
                </div>
              )}
              {restorePreview?.backupId === showRestoreConfirm.id && (
                <>
                  <p className="text-gray-600 mb-2">
                    Version du schéma : {restorePreview.preview.schemaVersion}
                  </p>
                  {isRestoreSchemaTooNew && (
                    <p className="text-red-700" role="alert">
                      Cette sauvegarde utilise un schéma plus récent. Mettez l'application à jour.
                    </p>
                  )}
                  <ul className="grid grid-cols-2 gap-x-4 gap-y-1 text-gray-700">
                    <li>Clients : {restorePreview.preview.counts.clients}</li>
                    <li>Types : {restorePreview.preview.counts.typesPrestations}</li>
                    <li>Prestations : {restorePreview.preview.counts.prestations}</li>
                    <li>Paiements : {restorePreview.preview.counts.paiements}</li>
                    <li>Dépenses : {restorePreview.preview.counts.depenses}</li>
                  </ul>
                  <p className="mt-2 text-red-700">
                    Erreurs d’audit : {restorePreview.preview.report.errorCount}
                  </p>
                  <p className="text-amber-700">
                    Avertissements d’audit : {restorePreview.preview.report.warningCount}
                  </p>
                </>
              )}
            </div>
            <p className="text-sm text-orange-600 mb-6">
              ⚠️ Attention: Toutes les données actuelles seront remplacées par celles de la sauvegarde. Cette action est irréversible.
            </p>
            <div className="flex gap-3">
              <Button
                onClick={() => handleRestoreBackup(showRestoreConfirm)}
                variant="primary"
                disabled={
                  isRestoring ||
                  isLoadingRestorePreview ||
                  restorePreview?.backupId !== showRestoreConfirm.id ||
                  isRestoreSchemaTooNew
                }
                fullWidth
              >
                {isRestoring ? 'Restauration...' : 'Restaurer'}
              </Button>
              <Button
                onClick={closeRestoreConfirm}
                variant="secondary"
                disabled={isRestoring}
                fullWidth
              >
                Annuler
              </Button>
            </div>
          </div>
        </div>
      )}

      {showDeleteConfirm && (
        <div className="fixed inset-0 bg-gray-900 bg-opacity-50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-lg shadow-xl max-w-md w-full p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="flex-shrink-0 w-12 h-12 bg-red-100 rounded-full flex items-center justify-center">
                <svg className="w-6 h-6 text-red-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </div>
              <h3 className="text-lg font-semibold text-gray-900">
                Confirmer la suppression
              </h3>
            </div>
            <p className="text-gray-600 mb-2 text-sm">
              Êtes-vous sûr de vouloir supprimer la sauvegarde:
            </p>
            <p className="text-sm font-medium text-gray-900 bg-gray-100 rounded px-3 py-2 mb-4">
              {showDeleteConfirm.name}
            </p>
            <p className="text-sm text-red-600 mb-6">
              ⚠️ Cette action est irréversible. La sauvegarde sera définitivement supprimée.
            </p>
            <div className="flex gap-3">
              <Button
                onClick={() => handleDeleteBackup(showDeleteConfirm)}
                variant="primary"
                disabled={isDeleting}
                fullWidth
              >
                {isDeleting ? 'Suppression...' : 'Supprimer'}
              </Button>
              <Button
                onClick={() => setShowDeleteConfirm(null)}
                variant="secondary"
                disabled={isDeleting}
                fullWidth
              >
                Annuler
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
