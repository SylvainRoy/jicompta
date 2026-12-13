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
  const { isAuthenticated } = useAuth();
  const { isConfigured, config } = useConfig();
  const { error: notifyError, success: notifySuccess } = useNotification();
  const migrationsRunFor = useRef<string | null>(null);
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
  });

  // Run migrations if needed (once per spreadsheet)
  const runMigrationsIfNeeded = useCallback(async () => {
    if (!config?.spreadsheetId || migrationsRunFor.current === config.spreadsheetId) {
      return;
    }

    try {
      console.log('Running database migrations...');
      await setupService.runMigrations(config.spreadsheetId);
      migrationsRunFor.current = config.spreadsheetId;
      console.log('Migrations completed');
    } catch (error) {
      console.error('Migration error:', error);
      // Don't throw - allow app to continue even if migrations fail
      // The error will be caught when trying to access the sheet
    }
  }, [config]);

  // Declare refreshAll first (hoisted for use in useEffect)
  const refreshAll = useCallback(async () => {
    setState((prev) => ({ ...prev, isLoading: true, error: null }));

    try {
      // Verify environment access & run migrations before first data load
      if (config?.spreadsheetId) {
        await setupService.verifyEnvironmentAccess(config.spreadsheetId);
      }
      await runMigrationsIfNeeded();

      const [clientsRes, typesRes, prestationsRes, paiementsRes, depensesRes, safeModeValue] = await Promise.all([
        sheetsService.getClients(),
        sheetsService.getTypesPrestations(),
        sheetsService.getPrestations(),
        sheetsService.getPaiements(),
        sheetsService.getDepenses(),
        config?.spreadsheetId
          ? setupService.getSafeMode(config.spreadsheetId)
          : Promise.resolve(safeModeRef.current),
      ]);

      if (config?.spreadsheetId) {
        setSafeModeState(safeModeValue);
        safeModeRef.current = safeModeValue;
      }

      setState({
        clients: clientsRes.data,
        typesPrestations: typesRes.data,
        prestations: prestationsRes.data,
        paiements: paiementsRes.data,
        depenses: depensesRes.data,
        isLoading: false,
        error: null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load data';
      setState({
        clients: [],
        typesPrestations: [],
        prestations: [],
        paiements: [],
        depenses: [],
        isLoading: false,
        error: message,
      });
      notifyError(message);
    }
  }, [notifyError, runMigrationsIfNeeded, config]);

  // ==================== MODE SECURISE ====================

  const setSafeMode = useCallback(async (enabled: boolean) => {
    if (!config?.spreadsheetId) return;
    try {
      await setupService.setSafeMode(config.spreadsheetId, enabled);
      setSafeModeState(enabled);
      safeModeRef.current = enabled;
      notifySuccess(enabled ? 'Mode sécurisé activé' : 'Mode sécurisé désactivé');
    } catch (error) {
      notifyError('Impossible de modifier le mode sécurisé');
      throw error;
    }
  }, [config, notifyError, notifySuccess]);

  // Runs the database audit on fresh sheet data after a mutation, when safe
  // mode is enabled. Coalesced: concurrent calls trigger at most one extra run.
  const auditAfterChange = useCallback(() => {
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
      refreshAll();
    }
  }, [isAuthenticated, isConfigured, refreshAll]);

  // Auto-refresh when app becomes visible (switching devices or tabs)
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && isAuthenticated && isConfigured) {
        console.log('👁️ DataContext: App became visible, refreshing data');
        refreshAll();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [isAuthenticated, isConfigured, refreshAll]);

  // ==================== CLIENTS ====================

  const refreshClients = useCallback(async () => {
    try {
      setState((prev) => ({ ...prev, isLoading: true, error: null }));
      const response = await sheetsService.getClients();

      if (response.error) {
        throw new Error(response.error);
      }

      setState((prev) => ({
        ...prev,
        clients: response.data,
        isLoading: false,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load clients';
      setState((prev) => ({ ...prev, error: message, isLoading: false }));
      notifyError(message);
    }
  }, [notifyError]);

  const addClient = useCallback(async (client: Client) => {
    try {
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
  }, [state.clients, refreshClients, notifyError, notifySuccess, auditAfterChange]);

  const updateClient = useCallback(async (index: number, client: Client) => {
    try {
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
  }, [state.clients, refreshClients, refreshAll, notifyError, notifySuccess, auditAfterChange]);

  const deleteClient = useCallback(async (index: number) => {
    try {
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
  }, [state.clients, state.prestations, state.paiements, state.depenses, refreshClients, notifyError, notifySuccess, auditAfterChange]);

  const getClientByName = useCallback((name: string) => {
    return state.clients.find(c => c.nom === name);
  }, [state.clients]);

  // ==================== TYPES PRESTATIONS ====================

  const refreshTypesPrestations = useCallback(async () => {
    try {
      setState((prev) => ({ ...prev, isLoading: true, error: null }));
      const response = await sheetsService.getTypesPrestations();

      if (response.error) {
        throw new Error(response.error);
      }

      setState((prev) => ({
        ...prev,
        typesPrestations: response.data,
        isLoading: false,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load types';
      setState((prev) => ({ ...prev, error: message, isLoading: false }));
      notifyError(message);
    }
  }, [notifyError]);

  const addTypePrestation = useCallback(async (type: TypePrestation) => {
    try {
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
  }, [state.typesPrestations, refreshTypesPrestations, notifyError, notifySuccess, auditAfterChange]);

  const updateTypePrestation = useCallback(async (index: number, type: TypePrestation) => {
    try {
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
  }, [state.typesPrestations, refreshTypesPrestations, refreshAll, notifyError, notifySuccess, auditAfterChange]);

  const deleteTypePrestation = useCallback(async (index: number) => {
    try {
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
  }, [state.typesPrestations, state.prestations, refreshTypesPrestations, notifyError, notifySuccess, auditAfterChange]);

  // ==================== PRESTATIONS ====================

  const refreshPrestations = useCallback(async () => {
    try {
      setState((prev) => ({ ...prev, isLoading: true, error: null }));
      const response = await sheetsService.getPrestations();

      if (response.error) {
        throw new Error(response.error);
      }

      setState((prev) => ({
        ...prev,
        prestations: response.data,
        isLoading: false,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load prestations';
      setState((prev) => ({ ...prev, error: message, isLoading: false }));
      notifyError(message);
    }
  }, [notifyError]);

  const addPrestation = useCallback(async (prestation: Prestation) => {
    try {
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
  }, [refreshPrestations, notifyError, notifySuccess, auditAfterChange]);

  const updatePrestation = useCallback(async (index: number, prestation: Prestation) => {
    try {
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
  }, [state.prestations, refreshPrestations, notifyError, notifySuccess, auditAfterChange]);

  const deletePrestation = useCallback(async (index: number) => {
    try {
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
  }, [state.prestations, refreshPrestations, notifyError, notifySuccess, auditAfterChange]);

  // ==================== PAIEMENTS ====================

  const refreshPaiements = useCallback(async () => {
    try {
      setState((prev) => ({ ...prev, isLoading: true, error: null }));
      const response = await sheetsService.getPaiements();

      if (response.error) {
        throw new Error(response.error);
      }

      setState((prev) => ({
        ...prev,
        paiements: response.data,
        isLoading: false,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load paiements';
      setState((prev) => ({ ...prev, error: message, isLoading: false }));
      notifyError(message);
    }
  }, [notifyError]);

  const addPaiement = useCallback(async (paiement: Paiement, prestationRowNumbers: number[]) => {
    try {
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
      await Promise.all([refreshPaiements(), refreshPrestations()]);
      notifySuccess('Paiement créé avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to add paiement';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [state.paiements, state.prestations, refreshPaiements, refreshPrestations, notifyError, notifySuccess, auditAfterChange]);

  const updatePaiement = useCallback(async (index: number, paiement: Paiement) => {
    try {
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
  }, [state.paiements, refreshPaiements, notifyError, notifySuccess, auditAfterChange]);

  const deletePaiement = useCallback(async (index: number) => {
    try {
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
      await Promise.all([refreshPaiements(), refreshPrestations()]);
      notifySuccess('Paiement supprimé avec succès');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to delete paiement';
      notifyError(message);
      throw error;
    } finally {
      auditAfterChange();
    }
  }, [state.paiements, state.prestations, refreshPaiements, refreshPrestations, notifyError, notifySuccess, auditAfterChange]);

  const generateFactureForPaiement = useCallback(async (index: number): Promise<string> => {
    try {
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
  }, [state.paiements, state.clients, state.prestations, refreshPaiements, notifyError, notifySuccess, auditAfterChange]);

  const generateRecuForPaiement = useCallback(async (index: number): Promise<string> => {
    try {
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
  }, [state.paiements, state.clients, state.prestations, refreshPaiements, notifyError, notifySuccess, auditAfterChange]);

  // ==================== DEPENSES ====================

  const refreshDepenses = useCallback(async () => {
    try {
      setState((prev) => ({ ...prev, isLoading: true, error: null }));
      const response = await sheetsService.getDepenses();

      if (response.error) {
        throw new Error(response.error);
      }

      setState((prev) => ({
        ...prev,
        depenses: response.data,
        isLoading: false,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load depenses';
      setState((prev) => ({ ...prev, error: message, isLoading: false }));
      notifyError(message);
    }
  }, [notifyError]);

  const addDepense = useCallback(async (depense: Depense) => {
    try {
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
  }, [refreshDepenses, notifyError, notifySuccess, auditAfterChange]);

  const updateDepense = useCallback(async (index: number, depense: Depense) => {
    try {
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
  }, [state.depenses, refreshDepenses, notifyError, notifySuccess, auditAfterChange]);

  const deleteDepense = useCallback(async (index: number) => {
    try {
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
  }, [state.depenses, refreshDepenses, notifyError, notifySuccess, auditAfterChange]);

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
    state.paiements.forEach((paiement) => {
      if (paiement.date_encaissement) {
        monCompte.balance += paiement.total;
        monCompte.paiements!.push(paiement);
      }
    });

    // Debit: All expenses on "Mon compte"
    state.depenses.forEach((depense) => {
      if (depense.compte === MON_COMPTE) {
        monCompte.balance -= depense.montant;
        monCompte.depenses!.push(depense);
      }
    });

    comptesMap.set(MON_COMPTE, monCompte);

    // Create accounts for clients with associative prestations or expenses
    state.clients.forEach((client) => {
      const clientPrestations = state.prestations.filter(
        (p) => p.nom_client === client.nom && p.associatif
      );
      const clientDepenses = state.depenses.filter((d) => d.compte === client.nom);

      if (clientPrestations.length > 0 || clientDepenses.length > 0) {
        let balance = 0;

        // Credit: Associative prestations
        clientPrestations.forEach((prestation) => {
          balance += prestation.montant;
        });

        // Debit: Expenses
        clientDepenses.forEach((depense) => {
          balance -= depense.montant;
        });

        // Debug logging for account calculation
        if (clientPrestations.length > 0 || clientDepenses.length > 0) {
          console.log(`📊 Compte "${client.nom}":`, {
            prestations: clientPrestations.length,
            totalPrestations: clientPrestations.reduce((sum, p) => sum + p.montant, 0),
            depenses: clientDepenses.length,
            totalDepenses: clientDepenses.reduce((sum, d) => sum + d.montant, 0),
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
