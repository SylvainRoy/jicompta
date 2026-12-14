/**
 * Data Context
 * Manages application data (Clients, Types, Prestations, Paiements)
 */

import { createContext, useContext, useState, useEffect, ReactNode, useCallback, useMemo, useRef } from 'react';
import type { Client, TypePrestation, Prestation, Paiement, Depense, Compte } from '@/types';
import * as sheetsService from '@/services/googleSheets';
import * as docsService from '@/services/googleDocs';
import * as setupService from '@/services/googleSetup';
import { generatePaiementID, isNameTaken } from '@/utils/validators';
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
  updateClient: (index: number, client: Client) => Promise<void>;
  deleteClient: (index: number) => Promise<void>;
  getClientByName: (name: string) => Client | undefined;

  // Types Prestations
  refreshTypesPrestations: () => Promise<void>;
  addTypePrestation: (type: TypePrestation) => Promise<void>;
  updateTypePrestation: (index: number, type: TypePrestation) => Promise<void>;
  deleteTypePrestation: (index: number) => Promise<void>;

  // Prestations
  refreshPrestations: () => Promise<void>;
  addPrestation: (prestation: Prestation) => Promise<void>;
  updatePrestation: (index: number, prestation: Prestation) => Promise<void>;
  deletePrestation: (index: number) => Promise<void>;

  // Paiements
  refreshPaiements: () => Promise<void>;
  addPaiement: (paiement: Paiement, prestationRowNumbers: number[]) => Promise<void>;
  updatePaiement: (index: number, paiement: Paiement) => Promise<void>;
  deletePaiement: (index: number) => Promise<void>;
  generateFactureForPaiement: (index: number) => Promise<string>;
  generateRecuForPaiement: (index: number) => Promise<string>;

  // Depenses
  refreshDepenses: () => Promise<void>;
  addDepense: (depense: Depense) => Promise<void>;
  updateDepense: (index: number, depense: Depense) => Promise<void>;
  deleteDepense: (index: number) => Promise<void>;

  // Comptes
  comptes: Compte[];

  // Mode sécurisé
  safeMode: boolean;
  setSafeMode: (enabled: boolean) => Promise<void>;
  auditAfterChange: () => void;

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
  const { error: notifyError, success: notifySuccess } = useNotification();
  const migrationsRunFor = useRef<string | null>(null);
  const loadedForKeyRef = useRef<string | null>(null);
  const dataReadyRef = useRef(false);
  const dataKey = `${user?.email || ''}|${config?.spreadsheetId || ''}`;
  const [safeMode, setSafeModeState] = useState<boolean>(true);
  const safeModeRef = useRef<boolean>(true);
  const [safeModeAlert, setSafeModeAlert] = useState<AuditReport | null>(null);
  const auditInFlightRef = useRef<boolean>(false);
  const auditPendingRef = useRef<boolean>(false);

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
    try {
      assertDataReady();
      if (isNameTaken(client.nom, [MON_COMPTE])) {
        throw new Error('Ce nom est réservé.');
      }
      if (isNameTaken(client.nom, state.clients.map((c) => c.nom))) {
        throw new Error('Un client portant ce nom existe déjà.');
      }
      await sheetsService.addClient(client);
      await refreshClients();
      notifySuccess('Client ajouté avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to add client';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.clients, refreshClients, notifyError, notifySuccess, auditAfterChange]);

  const updateClient = useCallback(async (index: number, client: Client) => {
    try {
      assertDataReady();
      const existing = state.clients[index];
      const actualRowNumber = existing?._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('Client missing _rowNumber metadata');
      }

      if (existing.nom !== client.nom) {
        if (isNameTaken(client.nom, [MON_COMPTE])) {
          throw new Error('Ce nom est réservé.');
        }
        if (isNameTaken(client.nom, state.clients.filter((c) => c._rowNumber !== existing._rowNumber).map((c) => c.nom))) {
          throw new Error('Un client portant ce nom existe déjà.');
        }
        const counts = await sheetsService.renameClient(actualRowNumber, client, existing.nom);
        await refreshAll();
        notifySuccess(`Client renommé : ${counts.prestations} prestation(s), ${counts.paiements} paiement(s), ${counts.depenses} dépense(s) mis à jour`);
        return;
      }

      await sheetsService.updateClient(actualRowNumber, client);
      await refreshClients();
      notifySuccess('Client modifié avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update client';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.clients, refreshClients, refreshAll, notifyError, notifySuccess, auditAfterChange]);

  const deleteClient = useCallback(async (index: number) => {
    try {
      assertDataReady();
      // Check if client has related prestations, paiements, or depenses (has account)
      const client = state.clients[index];
      const hasPrestations = state.prestations.some(p => p.nom_client === client.nom);
      const hasPaiements = state.paiements.some(p => p.client === client.nom);
      const hasDepenses = state.depenses.some(d => d.compte === client.nom);
      const hasPrestationsAssociatives = state.prestations.some(p => p.nom_client === client.nom && p.associatif);

      if (hasPrestations || hasPaiements) {
        throw new Error('Ce client a des prestations ou paiements associés. Suppression impossible.');
      }

      if (hasDepenses || hasPrestationsAssociatives) {
        throw new Error('Ce client a un compte avec des dépenses ou prestations associatives. Suppression impossible.');
      }

      const actualRowNumber = state.clients[index]?._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('Client missing _rowNumber metadata');
      }

      await sheetsService.deleteClient(actualRowNumber);
      await refreshClients();
      notifySuccess('Client supprimé avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to delete client';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.clients, state.prestations, state.paiements, state.depenses, refreshClients, notifyError, notifySuccess, auditAfterChange]);

  const getClientByName = useCallback((name: string) => {
    return state.clients.find(c => c.nom === name);
  }, [state.clients]);

  // ==================== TYPES PRESTATIONS ====================

  const refreshTypesPrestations = useCallback(async () => refreshAll(), [refreshAll]);

  const addTypePrestation = useCallback(async (type: TypePrestation) => {
    try {
      assertDataReady();
      if (isNameTaken(type.nom, state.typesPrestations.map((t) => t.nom))) {
        throw new Error('Un type de prestation portant ce nom existe déjà.');
      }
      await sheetsService.addTypePrestation(type);
      await refreshTypesPrestations();
      notifySuccess('Type de prestation ajouté avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to add type';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.typesPrestations, refreshTypesPrestations, notifyError, notifySuccess, auditAfterChange]);

  const updateTypePrestation = useCallback(async (index: number, type: TypePrestation) => {
    try {
      assertDataReady();
      const existing = state.typesPrestations[index];
      const actualRowNumber = existing?._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('TypePrestation missing _rowNumber metadata');
      }

      if (existing.nom !== type.nom) {
        if (isNameTaken(type.nom, state.typesPrestations.filter((t) => t._rowNumber !== existing._rowNumber).map((t) => t.nom))) {
          throw new Error('Un type de prestation portant ce nom existe déjà.');
        }
        const counts = await sheetsService.renameTypePrestation(actualRowNumber, type, existing.nom);
        await refreshAll();
        notifySuccess(`Type de prestation renommé : ${counts.prestations} prestation(s) mise(s) à jour`);
        return;
      }

      await sheetsService.updateTypePrestation(actualRowNumber, type);
      await refreshTypesPrestations();
      notifySuccess('Type de prestation modifié avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update type';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.typesPrestations, refreshTypesPrestations, refreshAll, notifyError, notifySuccess, auditAfterChange]);

  const deleteTypePrestation = useCallback(async (index: number) => {
    try {
      assertDataReady();
      const type = state.typesPrestations[index];
      const hasPrestations = state.prestations.some(p => p.type_prestation === type.nom);

      if (hasPrestations) {
        throw new Error('Ce type a des prestations associées. Suppression impossible.');
      }

      const actualRowNumber = state.typesPrestations[index]?._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('TypePrestation missing _rowNumber metadata');
      }

      await sheetsService.deleteTypePrestation(actualRowNumber);
      await refreshTypesPrestations();
      notifySuccess('Type de prestation supprimé avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to delete type';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.typesPrestations, state.prestations, refreshTypesPrestations, notifyError, notifySuccess, auditAfterChange]);

  // ==================== PRESTATIONS ====================

  const refreshPrestations = useCallback(async () => refreshAll(), [refreshAll]);

  const addPrestation = useCallback(async (prestation: Prestation) => {
    try {
      assertDataReady();
      await sheetsService.addPrestation(prestation);
      await refreshPrestations();
      notifySuccess('Prestation ajoutée avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to add prestation';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, refreshPrestations, notifyError, notifySuccess, auditAfterChange]);

  const updatePrestation = useCallback(async (index: number, prestation: Prestation) => {
    try {
      assertDataReady();
      console.log('📝 DataContext.updatePrestation called:', { index, prestation });
      if (index < 0 || index >= state.prestations.length) {
        throw new Error(`Invalid prestation index: ${index} (total: ${state.prestations.length})`);
      }

      // Get the actual row number from the prestation being updated
      const actualRowNumber = state.prestations[index]._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('Prestation missing _rowNumber metadata');
      }

      console.log(`📝 Updating prestation at array index ${index}, sheet row ${actualRowNumber + 2}`);
      await sheetsService.updatePrestation(actualRowNumber, prestation);
      await refreshPrestations();
      notifySuccess('Prestation modifiée avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update prestation';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.prestations, refreshPrestations, notifyError, notifySuccess, auditAfterChange]);

  const deletePrestation = useCallback(async (index: number) => {
    try {
      assertDataReady();
      if (index < 0 || index >= state.prestations.length) {
        throw new Error(`Invalid prestation index: ${index} (total: ${state.prestations.length})`);
      }

      // Get the actual row number from the prestation being deleted
      const actualRowNumber = state.prestations[index]._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('Prestation missing _rowNumber metadata');
      }

      console.log(`🗑️ Deleting prestation at array index ${index}, sheet row ${actualRowNumber + 2}`);
      await sheetsService.deletePrestation(actualRowNumber);
      await refreshPrestations();
      notifySuccess('Prestation supprimée avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to delete prestation';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.prestations, refreshPrestations, notifyError, notifySuccess, auditAfterChange]);

  // ==================== PAIEMENTS ====================

  const refreshPaiements = useCallback(async () => refreshAll(), [refreshAll]);

  const addPaiement = useCallback(async (paiement: Paiement, prestationRowNumbers: number[]) => {
    try {
      assertDataReady();
      // Resolve and validate all prestations before any write
      const resolved = prestationRowNumbers.map((rowNumber) => {
        const prestation = state.prestations.find((p) => p._rowNumber === rowNumber);
        if (!prestation) {
          throw new Error('Prestation introuvable. Veuillez rafraîchir les données.');
        }
        if (prestation.associatif) {
          throw new Error('Impossible de créer un paiement pour des prestations associatives.');
        }
        if (prestation.paiement_id) {
          throw new Error('Une prestation sélectionnée est déjà rattachée à un paiement.');
        }
        return prestation;
      });

      // Generate payment reference
      const existingRefs = state.paiements.map(p => p.reference);
      const reference = generatePaiementID(existingRefs);

      const paiementWithRef: Paiement = {
        ...paiement,
        reference,
      };

      // Add paiement to Google Sheets
      await sheetsService.addPaiement(paiementWithRef);

      // Update prestations with paiement_id
      for (let i = 0; i < prestationRowNumbers.length; i++) {
        await sheetsService.updatePrestation(prestationRowNumbers[i], {
          ...resolved[i],
          paiement_id: reference,
        });
      }

      // Refresh all data
      await refreshAll();
      notifySuccess('Paiement créé avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to add paiement';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.paiements, state.prestations, refreshAll, notifyError, notifySuccess, auditAfterChange]);

  const updatePaiement = useCallback(async (index: number, paiement: Paiement) => {
    try {
      assertDataReady();
      const actualRowNumber = state.paiements[index]?._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('Paiement missing _rowNumber metadata');
      }
      await sheetsService.updatePaiement(actualRowNumber, paiement);
      await refreshPaiements();
      notifySuccess('Paiement modifié avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update paiement';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.paiements, refreshPaiements, notifyError, notifySuccess, auditAfterChange]);

  const deletePaiement = useCallback(async (index: number) => {
    try {
      assertDataReady();
      const targetPaiement = state.paiements[index];
      if (!targetPaiement) {
        throw new Error('Paiement not found');
      }

      const actualRowNumber = targetPaiement._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('Paiement missing _rowNumber metadata');
      }

      // Unlink linked prestations silently in a single batch request
      const linkedPrestationRows = state.prestations
        .filter((p) => p.paiement_id === targetPaiement.reference && p._rowNumber !== undefined)
        .map((p) => p._rowNumber as number);

      if (linkedPrestationRows.length > 0) {
        await sheetsService.updatePrestationsPaiementId(linkedPrestationRows, '');
      }

      await sheetsService.deletePaiement(actualRowNumber);
      await refreshAll();
      notifySuccess('Paiement supprimé avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to delete paiement';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.paiements, state.prestations, refreshAll, notifyError, notifySuccess, auditAfterChange]);

  const generateFactureForPaiement = useCallback(async (index: number): Promise<string> => {
    try {
      assertDataReady();
      const paiement = state.paiements[index];
      if (!paiement) {
        throw new Error('Paiement not found');
      }

      const actualRowNumber = paiement._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('Paiement missing _rowNumber metadata');
      }

      // Get client
      const client = state.clients.find(c => c.nom === paiement.client);
      if (!client) {
        throw new Error('Client not found');
      }

      // Get prestations for this paiement
      const prestations = state.prestations.filter(p => p.paiement_id === paiement.reference);

      // Generate facture PDF
      const factureUrl = await docsService.generateFacture(paiement, client, prestations);

      // Update paiement with facture URL
      const updatedPaiement: Paiement = {
        ...paiement,
        facture: factureUrl,
      };

      await sheetsService.updatePaiement(actualRowNumber, updatedPaiement);
      await refreshPaiements();
      notifySuccess('Facture générée avec succès');

      return factureUrl;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to generate facture';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.paiements, state.clients, state.prestations, refreshPaiements, notifyError, notifySuccess, auditAfterChange]);

  const generateRecuForPaiement = useCallback(async (index: number): Promise<string> => {
    try {
      assertDataReady();
      const paiement = state.paiements[index];
      if (!paiement) {
        throw new Error('Paiement not found');
      }

      const actualRowNumber = paiement._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('Paiement missing _rowNumber metadata');
      }

      if (!paiement.date_encaissement) {
        throw new Error('Cannot generate reçu: payment not yet encaissé');
      }

      // Get client
      const client = state.clients.find(c => c.nom === paiement.client);
      if (!client) {
        throw new Error('Client not found');
      }

      // Get prestations for this paiement
      const prestations = state.prestations.filter(p => p.paiement_id === paiement.reference);

      // Generate reçu PDF
      const recuUrl = await docsService.generateRecu(paiement, client, prestations);

      // Update paiement with reçu URL
      const updatedPaiement: Paiement = {
        ...paiement,
        recu: recuUrl,
      };

      await sheetsService.updatePaiement(actualRowNumber, updatedPaiement);
      await refreshPaiements();
      notifySuccess('Reçu généré avec succès');

      return recuUrl;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to generate reçu';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.paiements, state.clients, state.prestations, refreshPaiements, notifyError, notifySuccess, auditAfterChange]);

  // ==================== DEPENSES ====================

  const refreshDepenses = useCallback(async () => refreshAll(), [refreshAll]);

  const addDepense = useCallback(async (depense: Depense) => {
    try {
      assertDataReady();
      await sheetsService.addDepense(depense);
      await refreshDepenses();
      notifySuccess('Dépense ajoutée avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to add depense';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, refreshDepenses, notifyError, notifySuccess, auditAfterChange]);

  const updateDepense = useCallback(async (index: number, depense: Depense) => {
    try {
      assertDataReady();
      const actualRowNumber = state.depenses[index]?._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('Depense missing _rowNumber metadata');
      }
      await sheetsService.updateDepense(actualRowNumber, depense);
      await refreshDepenses();
      notifySuccess('Dépense modifiée avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update depense';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.depenses, refreshDepenses, notifyError, notifySuccess, auditAfterChange]);

  const deleteDepense = useCallback(async (index: number) => {
    try {
      assertDataReady();
      const actualRowNumber = state.depenses[index]?._rowNumber;
      if (actualRowNumber === undefined) {
        throw new Error('Depense missing _rowNumber metadata');
      }
      await sheetsService.deleteDepense(actualRowNumber);
      await refreshDepenses();
      notifySuccess('Dépense supprimée avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to delete depense';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [assertDataReady, state.depenses, refreshDepenses, notifyError, notifySuccess, auditAfterChange]);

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
