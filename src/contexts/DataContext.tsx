/**
 * Data Context
 * Manages application data (Clients, Types, Prestations, Paiements)
 */

import { createContext, useContext, useState, useEffect, ReactNode, useCallback, useMemo, useRef } from 'react';
import type { Client, TypePrestation, Prestation, Paiement, Depense, Compte } from '@/types';
import * as sheetsService from '@/services/googleSheets';
import * as mutationsService from '@/services/mutations';
import { createJournalAction } from '@/services/journal';
import * as docsService from '@/services/googleDocs';
import * as setupService from '@/services/googleSetup';
import { CommittedRefreshError, StaleDataError } from '@/services/transaction';
import { DocumentAlreadyExistsError, type MutationOutcome } from '@/services/mutations';
import { MON_COMPTE } from '@/constants';
import { sumAmounts } from '@/utils/money';
import { useAuth } from './AuthContext';
import { useConfig } from './ConfigContext';
import { useNotification } from './NotificationContext';
import SafeModeAlertModal from '@/components/common/SafeModeAlertModal';
import type { AuditReport } from '@/utils/auditDatabase';

interface DataState {
  clients: Client[];
  typesPrestations: TypePrestation[];
  prestations: Prestation[];
  paiements: Paiement[];
  depenses: Depense[];
  isLoading: boolean;
  error: string | null;
  dataReady: boolean;
}

interface DataContextValue extends DataState {
  // Clients
  refreshClients: () => Promise<void>;
  addClient: (client: Client) => Promise<void>;
  updateClient: (original: Client, client: Client) => Promise<void>;
  deleteClient: (original: Client) => Promise<void>;
  getClientByName: (name: string) => Client | undefined;

  // Types Prestations
  refreshTypesPrestations: () => Promise<void>;
  addTypePrestation: (type: TypePrestation) => Promise<void>;
  updateTypePrestation: (original: TypePrestation, type: TypePrestation) => Promise<void>;
  deleteTypePrestation: (original: TypePrestation) => Promise<void>;

  // Prestations
  refreshPrestations: () => Promise<void>;
  addPrestation: (prestation: Prestation) => Promise<void>;
  updatePrestation: (original: Prestation, prestation: Prestation) => Promise<void>;
  deletePrestation: (original: Prestation) => Promise<void>;

  // Paiements
  refreshPaiements: () => Promise<void>;
  addPaiement: (paiement: Paiement, prestations: Prestation[]) => Promise<void>;
  updatePaiement: (original: Paiement, paiement: Paiement) => Promise<void>;
  deletePaiement: (original: Paiement) => Promise<void>;
  generateFactureForPaiement: (paiement: Paiement) => Promise<string>;
  generateRecuForPaiement: (paiement: Paiement) => Promise<string>;

  // Depenses
  refreshDepenses: () => Promise<void>;
  addDepense: (depense: Depense) => Promise<void>;
  updateDepense: (original: Depense, depense: Depense) => Promise<void>;
  deleteDepense: (original: Depense) => Promise<void>;

  // Comptes
  comptes: Compte[];

  // Mode sécurisé
  safeMode: boolean;
  setSafeMode: (enabled: boolean) => Promise<void>;
  auditAfterChange: () => void;
  reloadAfterRestore: () => Promise<void>;

  // Global
  refreshAll: () => Promise<void>;
}

const DataContext = createContext<DataContextValue | undefined>(undefined);

interface DataProviderProps {
  children: ReactNode;
}

export function DataProvider({ children }: DataProviderProps) {
  const { isAuthenticated, user } = useAuth();
  const { isConfigured, config } = useConfig();
  const {
    error: notifyError,
    success: notifySuccess,
    warning: notifyWarning,
  } = useNotification();
  const migrationsRunFor = useRef<string | null>(null);
  const loadedForKeyRef = useRef<string | null>(null);
  const safeModeLoadedForRef = useRef<string | null>(null);
  const dataReadyRef = useRef(false);
  const dataKey = `${user?.email || ''}|${config?.spreadsheetId || ''}`;
  const [safeMode, setSafeModeState] = useState<boolean>(true);
  const safeModeRef = useRef<boolean>(true);
  const [safeModeAlert, setSafeModeAlert] = useState<AuditReport | null>(null);
  const auditInFlightRef = useRef<boolean>(false);
  const auditPendingRef = useRef<boolean>(false);
  const auditedOnLoadForRef = useRef(new Set<string>());

  const [state, setState] = useState<DataState>({
    clients: [],
    typesPrestations: [],
    prestations: [],
    paiements: [],
    depenses: [],
    isLoading: false,
    error: null,
    dataReady: false,
  });

  const refreshGeneration = useRef(0);

  const assertDataReady = useCallback(() => {
    if (!dataReadyRef.current) {
      throw new Error('Les données ne sont pas complètement chargées. Rafraîchissez avant de modifier.');
    }
  }, []);

  // Run migrations if needed (once per spreadsheet)
  const runMigrationsIfNeeded = useCallback(async () => {
    if (!config?.spreadsheetId || migrationsRunFor.current === config.spreadsheetId) {
      return;
    }

    console.log('Running database migrations...');
    await setupService.runMigrations(config.spreadsheetId);
    migrationsRunFor.current = config.spreadsheetId;
    console.log('Migrations completed');
  }, [config]);

  // Declare refreshAll first (hoisted for use in useEffect)
  const refreshAll = useCallback(async () => {
    const generation = ++refreshGeneration.current;
    const dataKeyChanged = loadedForKeyRef.current !== dataKey;
    const canKeepDataReady = !dataKeyChanged && dataReadyRef.current;
    if (!canKeepDataReady) dataReadyRef.current = false;
    setState((prev) => ({
      ...prev,
      ...(dataKeyChanged
        ? {
            clients: [],
            typesPrestations: [],
            prestations: [],
            paiements: [],
            depenses: [],
          }
        : {}),
      isLoading: true,
      dataReady: canKeepDataReady,
    }));

    try {
      // Verify environment access & run migrations before first data load
      if (config?.spreadsheetId) {
        await setupService.verifyEnvironmentAccess(config.spreadsheetId);
      }
      try {
        await runMigrationsIfNeeded();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Mise à jour de la base impossible : ${message}`);
      }
      const schemaVersion = config?.spreadsheetId
        ? await setupService.getSchemaVersion(config.spreadsheetId)
        : setupService.LATEST_SCHEMA_VERSION;
      if (schemaVersion > setupService.LATEST_SCHEMA_VERSION) {
        throw new Error(
          "La base a été mise à jour par une version plus récente de JiCompta. Rechargez la page pour mettre à jour l'application."
        );
      }
      const [snapshot, safeModeValue] = await Promise.all([
        sheetsService.loadSnapshot(),
        config?.spreadsheetId
          ? setupService.getSafeMode(config.spreadsheetId)
          : Promise.resolve(safeModeRef.current),
      ]);

      if (generation !== refreshGeneration.current) return;

      loadedForKeyRef.current = dataKey;
      safeModeLoadedForRef.current = config?.spreadsheetId || null;
      if (config?.spreadsheetId) {
        setSafeModeState(safeModeValue);
        safeModeRef.current = safeModeValue;
      }

      dataReadyRef.current = true;
      setState((prev) => ({
        ...prev,
        clients: snapshot.clients,
        typesPrestations: snapshot.typesPrestations,
        prestations: snapshot.prestations,
        paiements: snapshot.paiements,
        depenses: snapshot.depenses,
        isLoading: false,
        error: null,
        dataReady: true,
      }));
    } catch (error) {
      if (generation !== refreshGeneration.current) return;
      migrationsRunFor.current = null;
      const message = error instanceof Error ? error.message : 'Failed to load data';
      dataReadyRef.current = false;
      setState((prev) => ({
        ...prev,
        isLoading: false,
        error: message,
        dataReady: false,
      }));
      notifyError(message);
      throw error instanceof Error ? error : new Error(message);
    }
  }, [notifyError, runMigrationsIfNeeded, config, dataKey]);

  // ==================== MODE SECURISE ====================

  const setSafeMode = useCallback(async (enabled: boolean) => {
    try {
      assertDataReady();
      if (!config?.spreadsheetId) return;
      await setupService.setSafeMode(config.spreadsheetId, enabled);
      setSafeModeState(enabled);
      safeModeRef.current = enabled;
      safeModeLoadedForRef.current = config.spreadsheetId;
      notifySuccess(enabled ? 'Mode sécurisé activé' : 'Mode sécurisé désactivé');
    } catch (error) {
      notifyError('Impossible de modifier le mode sécurisé');
      throw error;
    }
  }, [assertDataReady, config, notifyError, notifySuccess]);

  // Runs the database audit on fresh sheet data after a mutation, when safe
  // mode is enabled. Coalesced: concurrent calls trigger at most one extra run.
  const auditAfterChange = useCallback(() => {
    if (!dataReadyRef.current) return;
    if (!safeModeRef.current) return;
    if (auditInFlightRef.current) {
      auditPendingRef.current = true;
      return;
    }
    auditInFlightRef.current = true;
    void (async () => {
      try {
        do {
          auditPendingRef.current = false;
          if (!safeModeRef.current) break;
          try {
            const report = await sheetsService.runDatabaseAudit();
            if (report.errorCount > 0) {
              setSafeModeAlert(report);
              await sheetsService.logAudit(report, undefined, { automatique: true });
            }
          } catch (error) {
            console.error('Safe mode audit failed:', error);
            notifyError('Mode sécurisé : impossible de vérifier la cohérence de la base de données.');
          }
        } while (auditPendingRef.current);
      } finally {
        auditInFlightRef.current = false;
      }
    })();
  }, [notifyError]);

  const reloadAfterRestore = useCallback(async () => {
    migrationsRunFor.current = null;
    await refreshAll();
    auditAfterChange();
  }, [auditAfterChange, refreshAll]);

  useEffect(() => {
    const spreadsheetId = config?.spreadsheetId;
    if (
      !state.dataReady ||
      !spreadsheetId ||
      loadedForKeyRef.current !== dataKey ||
      safeModeLoadedForRef.current !== spreadsheetId ||
      !safeMode
    ) return;
    if (auditedOnLoadForRef.current.has(spreadsheetId)) return;
    auditedOnLoadForRef.current.add(spreadsheetId);
    auditAfterChange();
  }, [auditAfterChange, config?.spreadsheetId, dataKey, safeMode, state.dataReady]);

  const applyTransactionSnapshot = useCallback((snapshot: Awaited<ReturnType<typeof sheetsService.loadSnapshot>>) => {
    refreshGeneration.current += 1;
    loadedForKeyRef.current = dataKey;
    dataReadyRef.current = true;
    setState((prev) => ({
      ...prev,
      clients: snapshot.clients,
      typesPrestations: snapshot.typesPrestations,
      prestations: snapshot.prestations,
      paiements: snapshot.paiements,
      depenses: snapshot.depenses,
      isLoading: false,
      error: null,
      dataReady: true,
    }));
  }, [dataKey]);

  const executeMutation = useCallback(async <T,>(
    operation: () => Promise<MutationOutcome<T>>,
    successMessage: (result: T) => string,
    afterCommit?: (result: T) => Promise<void>
  ): Promise<T> => {
    try {
      assertDataReady();
      const outcome = await operation();
      applyTransactionSnapshot(outcome.snapshot);
      if (afterCommit) await afterCommit(outcome.result);
      notifySuccess(successMessage(outcome.result));
      return outcome.result;
    } catch (error) {
      if (error instanceof CommittedRefreshError) {
        const result = error.result as T;
        notifySuccess(successMessage(result));
        await refreshAll().catch(() => {});
        return result;
      }
      if (error instanceof StaleDataError) await refreshAll().catch(() => {});
      const message = error instanceof Error ? error.message : 'La modification a échoué.';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [
    applyTransactionSnapshot,
    assertDataReady,
    auditAfterChange,
    notifyError,
    notifySuccess,
    refreshAll,
  ]);

  // Load all data when authenticated and configured
  useEffect(() => {
    if (isAuthenticated && isConfigured) {
      console.log('🔄 DataContext: Chargement des données (auth + config OK)');
      void refreshAll().catch(() => {});
    }
  }, [isAuthenticated, isConfigured, refreshAll]);

  // Auto-refresh when app becomes visible (switching devices or tabs)
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && isAuthenticated && isConfigured) {
        console.log('👁️ DataContext: App became visible, refreshing data');
        void refreshAll().catch(() => {});
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [isAuthenticated, isConfigured, refreshAll]);

  // ==================== CLIENTS ====================

  const refreshClients = useCallback(async () => refreshAll(), [refreshAll]);

  const addClient = useCallback(async (client: Client) => {
    await executeMutation(
      () => mutationsService.addClient(client, safeModeRef.current),
      () => 'Client ajouté avec succès'
    );
  }, [executeMutation]);

  const updateClient = useCallback(async (original: Client, client: Client) => {
    const renamed = original.nom.trim() !== client.nom.trim();
    await executeMutation(
      () => mutationsService.updateClient(original, client, safeModeRef.current),
      (counts) => renamed
        ? `Client renommé : ${counts.prestations} prestation(s), ${counts.paiements} paiement(s), ${counts.depenses} dépense(s) mis à jour`
        : 'Client modifié avec succès'
    );
  }, [executeMutation]);

  const deleteClient = useCallback(async (original: Client) => {
    await executeMutation(
      () => mutationsService.deleteClient(original, safeModeRef.current),
      () => 'Client supprimé avec succès'
    );
  }, [executeMutation]);

  const getClientByName = useCallback((name: string) => {
    return state.clients.find((client) => client.nom === name);
  }, [state.clients]);

  // ==================== TYPES PRESTATIONS ====================

  const refreshTypesPrestations = useCallback(async () => refreshAll(), [refreshAll]);

  const addTypePrestation = useCallback(async (type: TypePrestation) => {
    await executeMutation(
      () => mutationsService.addTypePrestation(type, safeModeRef.current),
      () => 'Type de prestation ajouté avec succès'
    );
  }, [executeMutation]);

  const updateTypePrestation = useCallback(async (original: TypePrestation, type: TypePrestation) => {
    const renamed = original.nom.trim() !== type.nom.trim();
    await executeMutation(
      () => mutationsService.updateTypePrestation(original, type, safeModeRef.current),
      (result) => renamed
        ? `Type de prestation renommé : ${result.prestations} prestation(s) mise(s) à jour`
        : 'Type de prestation modifié avec succès'
    );
  }, [executeMutation]);

  const deleteTypePrestation = useCallback(async (original: TypePrestation) => {
    await executeMutation(
      () => mutationsService.deleteTypePrestation(original, safeModeRef.current),
      () => 'Type de prestation supprimé avec succès'
    );
  }, [executeMutation]);

  // ==================== PRESTATIONS ====================

  const refreshPrestations = useCallback(async () => refreshAll(), [refreshAll]);

  const addPrestation = useCallback(async (prestation: Prestation) => {
    await executeMutation(
      () => mutationsService.addPrestation(prestation, safeModeRef.current),
      () => 'Prestation ajoutée avec succès'
    );
  }, [executeMutation]);

  const updatePrestation = useCallback(async (original: Prestation, prestation: Prestation) => {
    await executeMutation(
      () => mutationsService.updatePrestation(original, prestation, safeModeRef.current),
      () => 'Prestation modifiée avec succès'
    );
  }, [executeMutation]);

  const deletePrestation = useCallback(async (original: Prestation) => {
    await executeMutation(
      () => mutationsService.deletePrestation(original, safeModeRef.current),
      () => 'Prestation supprimée avec succès'
    );
  }, [executeMutation]);

  // ==================== PAIEMENTS ====================

  const refreshPaiements = useCallback(async () => refreshAll(), [refreshAll]);

  const addPaiement = useCallback(async (paiement: Paiement, prestations: Prestation[]) => {
    await executeMutation(
      () => mutationsService.addPaiement(paiement, prestations, safeModeRef.current),
      () => 'Paiement ajouté avec succès'
    );
  }, [executeMutation]);

  const updatePaiement = useCallback(async (original: Paiement, paiement: Paiement) => {
    await executeMutation(
      () => mutationsService.updatePaiement(original, paiement, safeModeRef.current),
      () => 'Paiement modifié avec succès'
    );
  }, [executeMutation]);

  const deletePaiement = useCallback(async (original: Paiement) => {
    await executeMutation(
      () => mutationsService.deletePaiement(original, safeModeRef.current),
      () => 'Paiement supprimé avec succès'
    );
  }, [executeMutation]);

  const generatePaiementDocument = useCallback(async (
    paiement: Paiement,
    kind: 'facture' | 'recu'
  ): Promise<string> => {
    const journalAction = createJournalAction(kind === 'facture' ? 'Générer une facture' : 'Générer un reçu', 'Paiement');
    const spreadsheetId = config?.spreadsheetId;
    let generatedUrl: string | undefined;
    try {
      assertDataReady();
      if (kind === 'recu' && !paiement.date_encaissement?.trim()) {
        throw new Error('Un reçu ne peut être généré que pour un paiement encaissé.');
      }
      const existingUrl = paiement[kind];
      if (existingUrl) return existingUrl;

      const client = state.clients.find((item) => item.nom === paiement.client);
      if (!client) throw new Error('Client introuvable pour ce paiement.');
      const prestations = state.prestations.filter((item) => item.paiement_id === paiement.reference);
      generatedUrl = kind === 'facture'
        ? await docsService.generateFacture(paiement, client, prestations)
        : await docsService.generateRecu(paiement, client, prestations);
      if (setupService.loadConfig()?.spreadsheetId !== spreadsheetId) {
        throw new Error('Le dépôt a changé pendant la génération du document.');
      }
      const outcome = await mutationsService.setPaiementDocument(
        paiement,
        kind,
        generatedUrl,
        safeModeRef.current,
        journalAction
      );
      applyTransactionSnapshot(outcome.snapshot);
      notifySuccess(kind === 'facture' ? 'Facture générée avec succès' : 'Reçu généré avec succès');
      return generatedUrl;
    } catch (error) {
      if (error instanceof CommittedRefreshError && generatedUrl) {
        notifySuccess(kind === 'facture' ? 'Facture générée avec succès' : 'Reçu généré avec succès');
        await refreshAll().catch(() => {});
        return generatedUrl;
      }
      if (generatedUrl) {
        try {
          await docsService.trashDriveFile(generatedUrl);
        } catch {
          notifyWarning('Le document généré n’a pas pu être mis à la corbeille.');
        }
      }
      if (error instanceof DocumentAlreadyExistsError) {
        window.open(error.url, '_blank');
        return error.url;
      }
      if (error instanceof StaleDataError) await refreshAll().catch(() => {});
      const message = error instanceof Error ? error.message : 'La génération du document a échoué.';
      void sheetsService.logErrorEntry('Paiement', paiement.reference, message, undefined, journalAction, spreadsheetId);
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [
    applyTransactionSnapshot,
    assertDataReady,
    auditAfterChange,
    config?.spreadsheetId,
    notifyError,
    notifySuccess,
    notifyWarning,
    refreshAll,
    state.clients,
    state.prestations,
  ]);

  const generateFactureForPaiement = useCallback(
    (paiement: Paiement) => generatePaiementDocument(paiement, 'facture'),
    [generatePaiementDocument]
  );

  const generateRecuForPaiement = useCallback(
    (paiement: Paiement) => generatePaiementDocument(paiement, 'recu'),
    [generatePaiementDocument]
  );

  // ==================== DEPENSES ====================

  const refreshDepenses = useCallback(async () => refreshAll(), [refreshAll]);

  const addDepense = useCallback(async (depense: Depense) => {
    await executeMutation(
      () => mutationsService.addDepense(depense, safeModeRef.current),
      () => 'Dépense ajoutée avec succès'
    );
  }, [executeMutation]);

  const updateDepense = useCallback(async (original: Depense, depense: Depense) => {
    await executeMutation(
      () => mutationsService.updateDepense(original, depense, safeModeRef.current),
      () => 'Dépense modifiée avec succès'
    );
  }, [executeMutation]);

  const deleteDepense = useCallback(async (original: Depense) => {
    await executeMutation(
      () => mutationsService.deleteDepense(original, safeModeRef.current),
      () => 'Dépense supprimée avec succès'
    );
  }, [executeMutation]);

  // ==================== COMPTES ====================

  const comptes = useMemo<Compte[]>(() => {
    const comptesMap = new Map<string, Compte>();

    // Create "Mon compte" for user's personal account
    const monCompte: Compte = {
      nom: MON_COMPTE,
      balance: 0,
      paiements: [],
      depenses: [],
    };

    // Credit: All encaissed payments (non-associatif)
    const paidPayments = state.paiements.filter((paiement) => paiement.date_encaissement);
    const personalExpenses = state.depenses.filter((depense) => depense.compte === MON_COMPTE);
    monCompte.balance = sumAmounts([
      ...paidPayments.map((paiement) => paiement.total),
      ...personalExpenses.map((depense) => -depense.montant),
    ]);
    monCompte.paiements = paidPayments;
    monCompte.depenses = personalExpenses;

    comptesMap.set(MON_COMPTE, monCompte);

    // Create accounts for clients with associative prestations or expenses
    state.clients.forEach((client) => {
      const clientPrestations = state.prestations.filter(
        (p) => p.nom_client === client.nom && p.associatif
      );
      const clientDepenses = state.depenses.filter((d) => d.compte === client.nom);

      if (clientPrestations.length > 0 || clientDepenses.length > 0) {
        const balance = sumAmounts([
          ...clientPrestations.map((prestation) => prestation.montant),
          ...clientDepenses.map((depense) => -depense.montant),
        ]);

        // Debug logging for account calculation
        if (clientPrestations.length > 0 || clientDepenses.length > 0) {
          console.log(`📊 Compte "${client.nom}":`, {
            prestations: clientPrestations.length,
            totalPrestations: sumAmounts(clientPrestations.map((p) => p.montant)),
            depenses: clientDepenses.length,
            totalDepenses: sumAmounts(clientDepenses.map((d) => d.montant)),
            balance,
          });
        }

        comptesMap.set(client.nom, {
          nom: client.nom,
          balance,
          prestations: clientPrestations,
          depenses: clientDepenses,
        });
      }
    });

    return Array.from(comptesMap.values());
  }, [state.clients, state.prestations, state.paiements, state.depenses]);

  // ==================== GLOBAL ====================
  // refreshAll is defined earlier in the file before useEffect

  const value: DataContextValue = {
    ...state,
    refreshClients,
    addClient,
    updateClient,
    deleteClient,
    getClientByName,
    refreshTypesPrestations,
    addTypePrestation,
    updateTypePrestation,
    deleteTypePrestation,
    refreshPrestations,
    addPrestation,
    updatePrestation,
    deletePrestation,
    refreshPaiements,
    addPaiement,
    updatePaiement,
    deletePaiement,
    generateFactureForPaiement,
    generateRecuForPaiement,
    refreshDepenses,
    addDepense,
    updateDepense,
    deleteDepense,
    comptes,
    safeMode,
    setSafeMode,
    auditAfterChange,
    reloadAfterRestore,
    refreshAll,
  };

  return (
    <DataContext.Provider value={value}>
      {children}
      <SafeModeAlertModal
        report={safeModeAlert}
        repoName={config?.folderName || 'Dépôt'}
        onClose={() => setSafeModeAlert(null)}
      />
    </DataContext.Provider>
  );
}

export function useData() {
  const context = useContext(DataContext);

  if (context === undefined) {
    throw new Error('useData must be used within a DataProvider');
  }

  return context;
}
