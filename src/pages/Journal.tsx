/**
 * Journal - Read-only history of every action taken in the app.
 *
 * Presents the audit trail in plain French so a non-technical user can
 * understand what happened, when, and what changed.
 */

import { useState, useEffect, useMemo, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { ROUTES } from '@/constants';
import * as sheetsService from '@/services/googleSheets';
import { useAuth } from '@/contexts/AuthContext';
import { useConfig } from '@/contexts/ConfigContext';
import { useNotification } from '@/contexts/NotificationContext';
import type { JournalLogEntry, JournalAction } from '@/types';
import { matchesSearch } from '@/utils/search';
import Loading from '@/components/common/Loading';
import EmptyState from '@/components/common/EmptyState';
import SearchBar from '@/components/common/SearchBar';
import Button from '@/components/common/Button';

// ---- French presentation helpers ----------------------------------------

const ACTION_LABELS: Record<JournalAction, string> = {
  AJOUT: 'Ajout',
  MODIFICATION: 'Modification',
  SUPPRESSION: 'Suppression',
  AUDIT: 'Audit',
  ERREUR: 'Erreur',
};

const ACTION_BADGE: Record<JournalAction, string> = {
  AJOUT: 'bg-green-100 text-green-800',
  MODIFICATION: 'bg-blue-100 text-blue-800',
  SUPPRESSION: 'bg-red-100 text-red-800',
  AUDIT: 'bg-purple-100 text-purple-800',
  ERREUR: 'bg-red-100 text-red-900 border border-red-200',
};

const ACTION_DOT: Record<JournalAction, string> = {
  AJOUT: 'bg-green-500',
  MODIFICATION: 'bg-blue-500',
  SUPPRESSION: 'bg-red-500',
  AUDIT: 'bg-purple-500',
  ERREUR: 'bg-red-600',
};

/** Friendly French label for each known entity type */
const ENTITE_LABELS: Record<string, string> = {
  Client: 'Client',
  Prestation: 'Prestation',
  Paiement: 'Paiement',
  Depense: 'Dépense',
  TypePrestation: 'Type de prestation',
  Audit: 'Audit',
};

/** Friendly French label for each known field name */
const FIELD_LABELS: Record<string, string> = {
  nom: 'Nom',
  email: 'Email',
  telephone: 'Téléphone',
  adresse: 'Adresse',
  numero_siret: 'Numéro SIRET',
  date: 'Date',
  nom_client: 'Client',
  type_prestation: 'Type de prestation',
  montant: 'Montant',
  montant_suggere: 'Montant suggéré',
  paiement_id: 'Paiement associé',
  associatif: 'Associatif',
  notes: 'Notes',
  reference: 'Référence',
  client: 'Client',
  total: 'Total',
  date_encaissement: "Date d'encaissement",
  mode_encaissement: "Mode d'encaissement",
  facture: 'Facture',
  recu: 'Reçu',
  compte: 'Compte',
  description: 'Description',
  erreurs: 'Erreurs',
  avertissements: 'Avertissements',
  statut: 'Statut',
  nb_erreurs: "Nombre d'erreurs",
  nb_avertissements: "Nombre d'avertissements",
};

function fieldLabel(key: string): string {
  return FIELD_LABELS[key] || key;
}

function entiteLabel(entite: string): string {
  return ENTITE_LABELS[entite] || entite;
}

/** Render a raw snapshot value in a human-friendly way */
function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '(vide)';
  if (typeof value === 'boolean') return value ? 'Oui' : 'Non';
  const str = String(value);
  if (str === 'TRUE' || str === 'true') return 'Oui';
  if (str === 'FALSE' || str === 'false') return 'Non';
  return str;
}

interface FieldChange {
  field: string;
  avant: unknown;
  apres: unknown;
}

/** Compute the meaningful field-level changes for an entry */
function getChanges(entry: JournalLogEntry): FieldChange[] {
  const { action, avant, apres } = entry;

  if ((action === 'AJOUT' || action === 'AUDIT' || action === 'ERREUR' || !avant) && apres) {
    return Object.entries(apres)
      .filter(([key, v]) => (!entry.action_id || key !== 'id') && v !== null && v !== undefined && v !== '')
      .map(([field, v]) => ({ field, avant: '', apres: v }));
  }

  if (action === 'SUPPRESSION' && avant) {
    return Object.entries(avant)
      .filter(([key, v]) => (!entry.action_id || key !== 'id') && v !== null && v !== undefined && v !== '')
      .map(([field, v]) => ({ field, avant: v, apres: '' }));
  }

  if (action === 'MODIFICATION' && avant && apres) {
    const keys = new Set([...Object.keys(avant), ...Object.keys(apres)]);
    const changes: FieldChange[] = [];
    keys.forEach((field) => {
      if (entry.action_id && field === 'id') return;
      const before = avant[field];
      const after = apres[field];
      if (String(before ?? '') !== String(after ?? '')) {
        changes.push({ field, avant: before, apres: after });
      }
    });
    return changes;
  }

  return [];
}

/** Group entries by calendar day (newest day first; entries already newest-first) */
function groupByDay<T extends JournalLogEntry>(entries: T[]): { key: string; label: string; entries: T[] }[] {
  const groups: { key: string; label: string; entries: T[] }[] = [];
  const byKey = new Map<string, T[]>();

  for (const entry of entries) {
    const date = new Date(entry.timestamp);
    const key = isNaN(date.getTime())
      ? 'inconnu'
      : `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key)!.push(entry);
  }

  const today = new Date();
  const todayKey = `${today.getFullYear()}-${today.getMonth()}-${today.getDate()}`;
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const yesterdayKey = `${yesterday.getFullYear()}-${yesterday.getMonth()}-${yesterday.getDate()}`;

  for (const [key, groupEntries] of byKey) {
    let label: string;
    if (key === todayKey) {
      label = "Aujourd'hui";
    } else if (key === yesterdayKey) {
      label = 'Hier';
    } else {
      const d = new Date(groupEntries[0].timestamp);
      label = isNaN(d.getTime())
        ? 'Date inconnue'
        : d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    }
    groups.push({ key, label, entries: groupEntries });
  }

  return groups;
}

const PAGE_SIZE = 30;

function operationLabel(entry: JournalLogEntry) {
  return entry.operation || ACTION_LABELS[entry.action];
}

function groupActions(entries: JournalLogEntry[]) {
  const details = new Map<string, JournalLogEntry[]>();
  for (const entry of entries) {
    if (!entry.action_id || entry.niveau !== 'DETAIL') continue;
    const group = details.get(entry.action_id) ?? [];
    group.unshift(entry);
    details.set(entry.action_id, group);
  }
  const actionIds = new Set(entries.filter((entry) => entry.niveau === 'ACTION').map((entry) => entry.action_id));
  return entries.flatMap((entry, index) => {
    if (entry.niveau === 'DETAIL' && actionIds.has(entry.action_id)) return [];
    return [{
      ...entry,
      key: entry.niveau === 'ACTION' && entry.action_id ? entry.action_id : `row-${index}`,
      details: entry.niveau === 'ACTION' && entry.action_id ? details.get(entry.action_id) ?? [entry] : [entry],
    }];
  });
}

function entityLink(entry: JournalLogEntry) {
  if (entry.entite === 'Paiement' && entry.action !== 'SUPPRESSION' && /^\d{9,10}$/.test(entry.identifiant)) {
    return `${ROUTES.PAIEMENTS}?viewPayment=${encodeURIComponent(entry.identifiant)}`;
  }
  return null;
}

export default function Journal() {
  const { isAuthenticated } = useAuth();
  const { isConfigured } = useConfig();
  const { error: notifyError } = useNotification();

  const [entries, setEntries] = useState<JournalLogEntry[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [operationFilter, setOperationFilter] = useState('');
  const [originFilter, setOriginFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const loadJournal = useCallback(async () => {
    setIsLoading(true);
    try {
      const response = await sheetsService.getJournal();
      if (response.error) throw new Error(response.error);
      setEntries(response.data);
      setPage(0);
      setExpanded(new Set());
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Impossible de charger le journal';
      notifyError(message);
    } finally {
      setIsLoading(false);
    }
  }, [notifyError]);

  useEffect(() => {
    if (isAuthenticated && isConfigured) {
      loadJournal();
    }
  }, [isAuthenticated, isConfigured, loadJournal]);

  const actions = useMemo(() => groupActions(entries), [entries]);
  const operations = [...new Set(actions.map(operationLabel))].filter(Boolean).sort();
  const origins = [...new Set(actions.flatMap((entry) => entry.origine ? [entry.origine] : []))].sort();

  const filtered = useMemo(() => {
    return actions.filter((entry) => {
      if (operationFilter && operationLabel(entry) !== operationFilter) return false;
      if (originFilter && entry.origine !== originFilter) return false;
      if (statusFilter && (entry.statut ?? 'Ancien format') !== statusFilter) return false;
      return !searchQuery.trim() || [entry, ...entry.details].some((e) =>
        matchesSearch(searchQuery, e.description, e.identifiant, entiteLabel(e.entite), e.operation, e.utilisateur)
      );
    });
  }, [actions, searchQuery, operationFilter, originFilter, statusFilter]);

  const groups = groupByDay(filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE));

  const toggleExpanded = (index: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  if (isLoading) {
    return (
      <div className="flex justify-center items-center py-12">
        <Loading size="lg" message="Chargement du journal..." />
      </div>
    );
  }

  return (
    <div>
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-2">
        <h1 className="text-2xl sm:text-3xl font-bold text-gray-900">Journal d'activité</h1>
        <Button onClick={loadJournal} variant="secondary">
          Actualiser
        </Button>
      </div>
      <p className="text-gray-600 mb-6">
        Retrouvez ici l'historique de toutes les actions effectuées : ajouts, modifications et suppressions.
      </p>

      {entries.length === 0 ? (
        <div className="bg-white rounded-lg shadow p-6">
          <EmptyState
            icon={
              <svg className="w-12 h-12 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            }
            title="Aucune activité enregistrée"
            description="Les actions que vous effectuerez dans l'application apparaîtront ici."
          />
        </div>
      ) : (
        <>
          {/* Filters */}
          <div className="flex flex-col gap-3 mb-6">
            <SearchBar
              value={searchQuery}
              onChange={(value) => { setSearchQuery(value); setPage(0); }}
              placeholder="Rechercher dans le journal..."
            />
            <div className="flex flex-wrap gap-3">
              {[
                { label: 'Opération', value: operationFilter, set: setOperationFilter, options: operations },
                { label: 'Origine', value: originFilter, set: setOriginFilter, options: origins },
                { label: 'Statut', value: statusFilter, set: setStatusFilter, options: ['OK', 'ÉCHEC', 'Ancien format'] },
              ].map(({ label, value, set, options }) => (
                <select key={label} aria-label={label} value={value}
                  onChange={(e) => { set(e.target.value); setPage(0); }}
                  className="px-3 py-2 border border-gray-300 rounded-lg text-sm">
                  <option value="">{label} : tout</option>
                  {options.map((option) => <option key={option} value={option}>{entiteLabel(option)}</option>)}
                </select>
              ))}
            </div>
          </div>

          {filtered.length === 0 ? (
            <div className="bg-white rounded-lg shadow p-6">
              <EmptyState
                title="Aucun résultat"
                description="Aucune action ne correspond à votre recherche."
              />
            </div>
          ) : (
            <div className="space-y-8">
              {groups.map((group) => (
                <div key={group.key}>
                  <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wide mb-3 first-letter:uppercase">
                    {group.label}
                  </h2>
                  <div className="bg-white rounded-lg shadow divide-y divide-gray-100">
                    {group.entries.map((entry) => {
                      const isOpen = expanded.has(entry.key);
                      const hasDetails = entry.details.some((detail) => detail.niveau === 'DETAIL' || getChanges(detail).length > 0);
                      const link = entityLink(entry);
                      return (
                        <div key={entry.key} className="p-4">
                          <div className="flex items-start gap-3">
                            <span
                              className={`mt-1.5 w-2.5 h-2.5 rounded-full flex-shrink-0 ${ACTION_DOT[entry.action]}`}
                              aria-hidden="true"
                            />
                            <div className="flex-1 min-w-0">
                              <div className="flex flex-wrap items-center gap-2 mb-1">
                                <span
                                  className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${ACTION_BADGE[entry.action]}`}
                                >
                                  {operationLabel(entry)}
                                </span>
                                <span className="text-xs text-gray-500">{entry.origine ? entiteLabel(entry.origine) : entiteLabel(entry.entite)}</span>
                                <span className="text-xs text-gray-500">{entry.statut ?? 'Ancien format'}</span>
                                <span className="text-xs text-gray-400">
                                  · {new Date(entry.timestamp).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                                </span>
                              </div>
                              <p className="text-gray-900">{entry.description}</p>
                              {link && <Link className="text-sm text-blue-600" to={link}>Paiement {entry.identifiant}</Link>}
                              {(entry.utilisateur || entry.appareil) && (
                                <p className="text-xs text-gray-500">{[entry.utilisateur, entry.appareil].filter(Boolean).join(' · ')}</p>
                              )}

                              {hasDetails && (
                                <>
                                  <button
                                    type="button"
                                    aria-expanded={isOpen}
                                    onClick={() => toggleExpanded(entry.key)}
                                    className="mt-2 text-sm text-blue-600 hover:text-blue-800 font-medium"
                                  >
                                    {isOpen ? 'Masquer les détails' : 'Voir les détails'}
                                  </button>

                                  {isOpen && (
                                    <div className="mt-3 rounded-lg bg-gray-50 p-3 space-y-2">
                                      {entry.details.map((detail, index) => (
                                        <div key={index} className="space-y-1">
                                          {entry.niveau === 'ACTION' && detail.niveau === 'DETAIL' && (
                                            <p className="text-sm font-medium">{detail.description} · {detail.identifiant}</p>
                                          )}
                                          {getChanges(detail).map((change) => (
                                            <div key={change.field} className="text-sm">
                                              <span className="font-medium text-gray-700">
                                                {fieldLabel(change.field)} :
                                              </span>{' '}
                                              {detail.action === 'MODIFICATION' && detail.avant ? (
                                                <span className="text-gray-600">
                                                  <span className="line-through text-gray-400">
                                                    {displayValue(change.avant)}
                                                  </span>{' '}
                                                  → <span className="text-gray-900">{displayValue(change.apres)}</span>
                                                </span>
                                              ) : Array.isArray(detail.action === 'SUPPRESSION' ? change.avant : change.apres) ? (
                                                <ul className="mt-1 ml-4 list-disc space-y-1 text-gray-800">
                                                  {((detail.action === 'SUPPRESSION' ? change.avant : change.apres) as unknown[]).map((item, idx) => (
                                                    <li key={idx}>{displayValue(item)}</li>
                                                  ))}
                                                </ul>
                                              ) : (
                                                <span className="text-gray-900">
                                                  {displayValue(detail.action === 'SUPPRESSION' ? change.avant : change.apres)}
                                                </span>
                                              )}
                                            </div>
                                          ))}
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
          {filtered.length > PAGE_SIZE && (
            <div className="flex items-center justify-center gap-4 mt-6">
              <Button variant="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Précédent</Button>
              <span>Page {page + 1} sur {Math.ceil(filtered.length / PAGE_SIZE)}</span>
              <Button variant="secondary" disabled={(page + 1) * PAGE_SIZE >= filtered.length} onClick={() => setPage(page + 1)}>Suivant</Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
