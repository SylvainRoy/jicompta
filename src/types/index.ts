// ============================================
// Data Models - Matching Google Sheets structure
// ============================================

export interface Client {
  nom: string;
  email: string;
  telephone?: string;
  adresse?: string;
  numero_siret?: string;
  id?: string;
  _rowNumber?: number; // Internal: actual row number in Google Sheets
}

export interface TypePrestation {
  nom: string;
  montant_suggere: number;
  id?: string;
  _rowNumber?: number; // Internal: actual row number in Google Sheets
}

export interface Prestation {
  date: string; // Format: YYYY-MM-DD
  nom_client: string;
  type_prestation: string;
  montant: number;
  paiement_id?: string;
  associatif?: boolean;
  notes?: string;
  id?: string;
  _rowNumber?: number; // Internal: actual row number in Google Sheets (for updates)
}

export type ModeEncaissement = 'virement' | 'espece' | 'cheque' | 'paypal' | 'autre';

export interface Paiement {
  reference: string; // Format: yymmddnnnn
  client: string;
  total: number;
  date_encaissement?: string; // Format: YYYY-MM-DD
  mode_encaissement?: ModeEncaissement;
  facture?: string; // URL
  recu?: string; // URL
  notes?: string;
  id?: string;
  _rowNumber?: number; // Internal: actual row number in Google Sheets
}

export interface Depense {
  date: string; // Format: YYYY-MM-DD
  compte: string; // "Mon compte" or client name
  montant: number;
  description: string;
  id?: string;
  _rowNumber?: number; // Internal: actual row number in Google Sheets
}

export type JournalAction = 'AJOUT' | 'MODIFICATION' | 'SUPPRESSION' | 'AUDIT' | 'ERREUR';

export interface JournalLogEntry {
  action_id?: string;
  niveau?: 'ACTION' | 'DETAIL';
  operation?: string;
  origine?: string;
  statut?: 'OK' | 'ÉCHEC';
  revision?: number;
  utilisateur?: string;
  appareil?: string;
  timestamp: string; // ISO datetime when the action happened
  action: JournalAction;
  entite: string; // e.g. "Client", "Prestation", "Paiement", "Depense"
  identifiant: string; // human identifier (client name, payment reference, ...)
  description: string; // ready-to-read French description of the action
  avant: Record<string, unknown> | null; // snapshot before the change
  apres: Record<string, unknown> | null; // snapshot after the change
}

// ============================================
// UI State Models
// ============================================

export interface DashboardStats {
  totalPrestationsAnnee: number;
  totalPaiementsEncaisses: number;
  nombrePaiementsEnAttente: number;
  montantEnAttente: number;
}

export interface PrestationAvecStatut extends Prestation {
  estPaye: boolean;
}

export interface PaiementAvecStatut extends Paiement {
  estEncaisse: boolean;
  prestations: Prestation[];
}

export interface Compte {
  nom: string; // "Mon compte" or client name
  balance: number;
  prestations?: Prestation[]; // For association accounts
  paiements?: Paiement[]; // For "Mon compte"
  depenses?: Depense[];
}

// ============================================
// Form Models
// ============================================

export interface ClientFormData {
  nom: string;
  email: string;
  telephone: string;
  adresse: string;
  numero_siret: string;
}

export interface TypePrestationFormData {
  nom: string;
  montant_suggere: string;
}

export interface PrestationFormData {
  date: string;
  nom_client: string;
  type_prestation: string;
  montant: string;
  associatif?: boolean;
  notes?: string;
}

export interface PaiementFormData {
  prestationIds: string[];
  mode_encaissement?: ModeEncaissement;
  date_encaissement?: string;
  notes?: string;
}

export interface DepenseFormData {
  date: string;
  compte: string;
  montant: string;
  description: string;
}

// ============================================
// Auth Models
// ============================================

export interface AuthUser {
  email: string;
  name: string;
  picture?: string;
  accessToken: string;
  refreshToken?: string;
}

export interface AuthState {
  user: AuthUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  error: string | null;
}

// ============================================
// API Response Models
// ============================================

export interface GoogleSheetsResponse<T> {
  data: T[];
  error?: string;
}

export interface PDFGenerationResult {
  url: string;
  fileId: string;
  success: boolean;
  error?: string;
}

// ============================================
// Filter & Search Models
// ============================================

export interface PrestationFilters {
  annee?: number;
  client?: string;
  type?: string;
  statut?: 'tous' | 'paye' | 'non_paye' | 'associatif';
}

export interface PaiementFilters {
  annee?: number;
  client?: string;
  statut?: 'tous' | 'encaisse' | 'non_encaisse';
}

// ============================================
// Notification Models
// ============================================

export type NotificationType = 'success' | 'error' | 'warning' | 'info';

export interface Notification {
  id: string;
  type: NotificationType;
  message: string;
  duration?: number; // milliseconds
  action?: {
    label: string;
    onClick: () => void;
  };
}
