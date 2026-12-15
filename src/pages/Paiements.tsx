/**
 * Paiements Page - Complete CRUD
 */

import { useState, useMemo, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useData } from '@/contexts/DataContext';
import { useNotification } from '@/contexts/NotificationContext';
import type { Paiement, Prestation } from '@/types';
import Button from '@/components/common/Button';
import Modal from '@/components/common/Modal';
import SearchBar from '@/components/common/SearchBar';
import EmptyState from '@/components/common/EmptyState';
import Loading from '@/components/common/Loading';
import PaiementForm from '@/components/forms/PaiementForm';
import PaiementCard from '@/components/common/PaiementCard';
import ActionMenu from '@/components/common/ActionMenu';
import Tooltip from '@/components/common/Tooltip';
import PaiementDetailModal from '@/components/common/PaiementDetailModal';
import SortableHeader from '@/components/common/SortableHeader';
import { useSortConfig, compareValues } from '@/hooks/useSortConfig';
import { formatCurrency } from '@/utils/currencyFormatter';
import { formatDateForDisplay } from '@/utils/dateFormatter';
import { matchesSearch } from '@/utils/search';

export default function Paiements() {
  const {
    paiements,
    prestations,
    isLoading,
    dataReady,
    addPaiement,
    updatePaiement,
    deletePaiement,
    generateFactureForPaiement,
    generateRecuForPaiement,
  } = useData();

  const { info: notifyInfo, removeNotification } = useNotification();
  const [searchParams, setSearchParams] = useSearchParams();

  // UI State
  const [searchQuery, setSearchQuery] = useState('');
  const [filterStatut, setFilterStatut] = useState<string>('');
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [editingPaiement, setEditingPaiement] = useState<Paiement | null>(null);
  const [generatingFacture, setGeneratingFacture] = useState<string | null>(null);
  const [generatingRecu, setGeneratingRecu] = useState<string | null>(null);
  const [deletingPaiement, setDeletingPaiement] = useState<Paiement | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [viewingPaiement, setViewingPaiement] = useState<Paiement | null>(null);
  const { sortConfig, toggleSort } = useSortConfig<string>('reference', 'desc');

  // Initialize filter and search from URL parameters
  useEffect(() => {
    const filterParam = searchParams.get('filter');
    const clientParam = searchParams.get('client');
    const viewPaymentParam = searchParams.get('viewPayment');

    if (filterParam) {
      setFilterStatut(filterParam);
    }

    if (clientParam) {
      setSearchQuery(decodeURIComponent(clientParam));
    }

    // Handle viewPayment parameter - open detail modal for specific payment
    if (viewPaymentParam && dataReady && !isLoading) {
      const targetPaiement = paiements.find(p => p.reference === viewPaymentParam);
      if (targetPaiement) {
        setViewingPaiement(targetPaiement);
      }
    }

    // Clear the URL parameters after reading them
    if (filterParam || clientParam || (viewPaymentParam && dataReady && !isLoading)) {
      const remaining = new URLSearchParams(searchParams);
      remaining.delete('filter');
      remaining.delete('client');
      if (dataReady && !isLoading) remaining.delete('viewPayment');
      setSearchParams(remaining, { replace: true });
    }
  }, [searchParams, setSearchParams, paiements, dataReady, isLoading]);

  // Filtered paiements based on search and status filter
  const filteredPaiements = useMemo(() => {
    let filtered = paiements;

    // Filter by search query
    if (searchQuery.trim()) {
      filtered = filtered.filter((paiement) =>
        matchesSearch(searchQuery, paiement.client, paiement.reference)
      );
    }

    // Filter by status
    if (filterStatut) {
      if (filterStatut === 'encaisse') {
        filtered = filtered.filter((paiement) => !!paiement.date_encaissement);
      } else if (filterStatut === 'en_attente') {
        filtered = filtered.filter((paiement) => !paiement.date_encaissement);
      }
    }

    // Sort by selected column
    return [...filtered].sort((a, b) => {
      const valA = a[sortConfig.column as keyof Paiement];
      const valB = b[sortConfig.column as keyof Paiement];
      return compareValues(valA, valB, sortConfig.direction);
    });
  }, [paiements, searchQuery, filterStatut, sortConfig]);

  // Get prestations count for each paiement
  const getPrestationsCount = (reference: string): number => {
    return prestations.filter((p) => p.paiement_id === reference).length;
  };

  // Check if there are unpaid prestations (non-associative and without payment reference)
  const hasUnpaidPrestations = prestations.some((p) => !p.paiement_id && !p.associatif);

  // Handlers
  const handleAdd = async (paiement: Paiement, selectedPrestations: Prestation[]) => {
    await addPaiement(paiement, selectedPrestations);
    setIsAddModalOpen(false);
  };

  const handleEdit = async (paiement: Paiement) => {
    if (editingPaiement) {
      await updatePaiement(editingPaiement, paiement);
      setEditingPaiement(null);
    }
  };

  const handleDelete = async () => {
    if (!deletingPaiement || isDeleting) return;

    // Cannot delete if payment has been received
    if (deletingPaiement.date_encaissement) {
      return;
    }

    setIsDeleting(true);
    try {
      await deletePaiement(deletingPaiement);
      setDeletingPaiement(null);
    } catch (error) {
      console.error('Error deleting payment:', error);
      // Modal will stay open so user can retry or cancel
    } finally {
      setIsDeleting(false);
    }
  };

  const handleGenerateFacture = async (paiement: Paiement) => {
    let notificationId: string | undefined;
    try {
      // If facture already exists, just open it
      if (paiement.facture) {
        window.open(paiement.facture, '_blank');
        return;
      }

      // Set loading state
      setGeneratingFacture(paiement.reference);

      // Show persistent notification
      notificationId = notifyInfo('🔄 Génération de la facture en cours...', true);

      // Generate facture
      const factureUrl = await generateFactureForPaiement(paiement);

      // Open PDF in new tab
      window.open(factureUrl, '_blank');
    } catch (error) {
      console.error('Error with facture:', error);
    } finally {
      if (notificationId) removeNotification(notificationId);
      setGeneratingFacture(null);
    }
  };

  const handleGenerateRecu = async (paiement: Paiement) => {
    let notificationId: string | undefined;
    try {
      // If reçu already exists, just open it
      if (paiement.recu) {
        window.open(paiement.recu, '_blank');
        return;
      }

      // Set loading state
      setGeneratingRecu(paiement.reference);

      // Show persistent notification
      notificationId = notifyInfo('🔄 Génération du reçu en cours...', true);

      // Generate reçu
      const recuUrl = await generateRecuForPaiement(paiement);

      // Open PDF in new tab
      window.open(recuUrl, '_blank');
    } catch (error) {
      console.error('Error with reçu:', error);
    } finally {
      if (notificationId) removeNotification(notificationId);
      setGeneratingRecu(null);
    }
  };

  const getStatutDisplay = (paiement: Paiement) => {
    const isEncaisse = !!paiement.date_encaissement;
    return {
      label: isEncaisse ? 'Encaissé' : 'En attente',
      color: isEncaisse ? 'bg-green-100 text-green-800' : 'bg-yellow-100 text-yellow-800',
    };
  };

  if (isLoading) {
    return (
      <div className="flex justify-center items-center py-12">
        <Loading size="lg" message="Chargement des paiements..." />
      </div>
    );
  }

  return (
    <div>
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
        <h1 className="text-2xl sm:text-3xl font-bold text-gray-900">Paiements</h1>
        <Button
          onClick={() => setIsAddModalOpen(true)}
          variant="primary"
          className="w-full sm:w-auto"
          disabled={!hasUnpaidPrestations}
        >
          + Créer un paiement
        </Button>
      </div>

      {/* Warning if no unpaid prestations */}
      {!hasUnpaidPrestations && (
        <div className="mb-6 bg-yellow-50 border border-yellow-200 rounded-lg p-4">
          <div className="flex gap-3">
            <svg className="w-5 h-5 text-yellow-600 flex-shrink-0 mt-0.5" fill="currentColor" viewBox="0 0 20 20">
              <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clipRule="evenodd" />
            </svg>
            <div>
              <h3 className="text-sm font-medium text-yellow-800">Aucune prestation disponible</h3>
              <p className="text-sm text-yellow-700 mt-1">
                Toutes les prestations sont déjà liées à un paiement encaissé. Créez de nouvelles prestations pour pouvoir créer un paiement.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Search and Filter Bar */}
      {paiements.length > 0 && (
        <div className="mb-6 flex flex-col sm:flex-row gap-4">
          <div className="flex-1">
            <SearchBar
              value={searchQuery}
              onChange={setSearchQuery}
              placeholder="Rechercher par client ou référence..."
            />
          </div>
          <div className="sm:w-48">
            <select
              value={filterStatut}
              onChange={(e) => setFilterStatut(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent bg-white"
            >
              <option value="">Tous les statuts</option>
              <option value="en_attente">En attente</option>
              <option value="encaisse">Encaissé</option>
            </select>
          </div>
        </div>
      )}

      {/* Table or Empty State */}
      {filteredPaiements.length === 0 ? (
        <div className="bg-white rounded-lg shadow p-6">
          <EmptyState
            icon={
              <svg className="w-16 h-16 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" />
              </svg>
            }
            title={searchQuery || filterStatut ? 'Aucun paiement trouvé' : 'Aucun paiement'}
            description={
              searchQuery || filterStatut
                ? 'Aucun paiement ne correspond à vos critères.'
                : 'Commencez par créer votre premier paiement.'
            }
            action={
              !searchQuery && !filterStatut && hasUnpaidPrestations
                ? {
                    label: 'Créer un paiement',
                    onClick: () => setIsAddModalOpen(true),
                  }
                : undefined
            }
          />
        </div>
      ) : (
        <>
          {/* Card View */}
          <div className="lg:hidden space-y-4">
            {filteredPaiements.map((paiement) => {
              const actualIndex = paiements.indexOf(paiement);
              const prestationsCount = getPrestationsCount(paiement.reference);
              return (
                <PaiementCard
                  key={paiement.id || paiement.reference}
                  paiement={paiement}
                  prestationsCount={prestationsCount}
                  onViewDetails={() => setViewingPaiement(paiement)}
                  onEdit={() => setEditingPaiement(paiement)}
                  onDelete={() => setDeletingPaiement(paiement)}
                  onGenerateFacture={() => handleGenerateFacture(paiement)}
                  onGenerateRecu={() => handleGenerateRecu(paiement)}
                  isGeneratingFacture={generatingFacture === paiement.reference}
                  isGeneratingRecu={generatingRecu === paiement.reference}
                />
              );
            })}

            {/* Results count - Mobile */}
            <div className="bg-white rounded-lg border border-gray-200 px-4 py-3">
              <p className="text-sm text-gray-700 text-center">
                {filteredPaiements.length} paiement{filteredPaiements.length > 1 ? 's' : ''}
                {(searchQuery || filterStatut) && ` (${paiements.length} au total)`}
              </p>
            </div>
          </div>

          {/* Table View */}
          <div className="hidden lg:block bg-white rounded-lg shadow overflow-hidden">
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-gray-200">
                <thead className="bg-gray-50">
                  <tr>
                    <SortableHeader label="Référence" column="reference" currentColumn={sortConfig.column} currentDirection={sortConfig.direction} onSort={toggleSort} />
                    <SortableHeader label="Client" column="client" currentColumn={sortConfig.column} currentDirection={sortConfig.direction} onSort={toggleSort} />
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Prestations
                    </th>
                    <SortableHeader label="Total" column="total" currentColumn={sortConfig.column} currentDirection={sortConfig.direction} onSort={toggleSort} />
                    <SortableHeader label="Date encaissement" column="date_encaissement" currentColumn={sortConfig.column} currentDirection={sortConfig.direction} onSort={toggleSort} />
                    <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider 2xl:px-6">
                      Statut
                    </th>
                    <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider 2xl:px-6">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="bg-white divide-y divide-gray-200">
                  {filteredPaiements.map((paiement) => {
                    const actualIndex = paiements.indexOf(paiement);
                    const statut = getStatutDisplay(paiement);
                    const prestationsCount = getPrestationsCount(paiement.reference);

                    return (
                      <tr key={actualIndex} className="hover:bg-gray-50">
                        <td className="px-6 py-4 whitespace-nowrap">
                          <button
                            onClick={() => setViewingPaiement(paiement)}
                            className="text-sm font-mono font-medium text-blue-600 hover:text-blue-800 hover:underline"
                          >
                            #{paiement.reference}
                          </button>
                        </td>
                        <td className="px-6 py-4 [overflow-wrap:anywhere]">
                          <div className="text-sm font-medium text-gray-900">{paiement.client}</div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <button
                            onClick={() => setViewingPaiement(paiement)}
                            className="text-sm text-blue-600 hover:text-blue-800 hover:underline"
                          >
                            {prestationsCount} prestation{prestationsCount > 1 ? 's' : ''}
                          </button>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="text-sm font-semibold text-blue-600">
                            {formatCurrency(paiement.total)}
                          </div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="text-sm text-gray-900">
                            {paiement.date_encaissement
                              ? formatDateForDisplay(paiement.date_encaissement)
                              : '-'}
                          </div>
                        </td>
                        <td className="px-4 py-4 whitespace-nowrap 2xl:px-6">
                          <span
                            className={`inline-flex px-2 py-1 text-xs font-semibold rounded-full ${statut.color}`}
                          >
                            {statut.label}
                          </span>
                        </td>
                        <td className="px-4 py-4 whitespace-nowrap text-right text-sm font-medium 2xl:px-6">
                          <div className="flex justify-end items-center gap-2">
                            {paiement.notes && (
                              <Tooltip content={paiement.notes}>
                                <button
                                  onClick={() => setViewingPaiement(paiement)}
                                  className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded transition-colors"
                                >
                                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 8h10M7 12h4m1 8l-4-4H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-3l-4 4z" />
                                  </svg>
                                </button>
                              </Tooltip>
                            )}
                            <ActionMenu
                              actions={[
                                {
                                  label: 'Modifier',
                                  icon: (
                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                                    </svg>
                                  ),
                                  onClick: () => setEditingPaiement(paiement),
                                },
                                ...(!paiement.date_encaissement ? [{
                                  label: 'Supprimer',
                                  variant: 'danger' as const,
                                  icon: (
                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                    </svg>
                                  ),
                                  onClick: () => setDeletingPaiement(paiement),
                                }] : []),
                                {
                                  label: generatingFacture === paiement.reference ? 'Génération de facture...' : (paiement.facture ? 'Voir la facture' : 'Générer la facture'),
                                  disabled: generatingFacture === paiement.reference,
                                  icon: generatingFacture === paiement.reference ? (
                                    <svg className="animate-spin w-4 h-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                                    </svg>
                                  ) : (
                                    <svg className="w-4 h-4 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                                    </svg>
                                  ),
                                  onClick: () => handleGenerateFacture(paiement),
                                },
                                ...(paiement.date_encaissement ? [{
                                  label: generatingRecu === paiement.reference ? 'Génération du reçu...' : (paiement.recu ? 'Voir le reçu' : 'Générer le reçu'),
                                  disabled: generatingRecu === paiement.reference,
                                  icon: generatingRecu === paiement.reference ? (
                                    <svg className="animate-spin w-4 h-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                                    </svg>
                                  ) : (
                                    <svg className="w-4 h-4 text-purple-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
                                    </svg>
                                  ),
                                  onClick: () => handleGenerateRecu(paiement),
                                }] : []),
                              ]}
                            />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Results count - Desktop */}
            <div className="bg-gray-50 px-6 py-3 border-t border-gray-200">
              <p className="text-sm text-gray-700">
                {filteredPaiements.length} paiement{filteredPaiements.length > 1 ? 's' : ''}
                {(searchQuery || filterStatut) && ` (${paiements.length} au total)`}
              </p>
            </div>
          </div>
        </>
      )}

      {/* Add Modal */}
      <Modal
        isOpen={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        title="Créer un paiement"
        size="lg"
      >
        <PaiementForm
          prestations={prestations}
          onSubmit={handleAdd}
          onCancel={() => setIsAddModalOpen(false)}
        />
      </Modal>

      {/* Edit Modal */}
      {editingPaiement && (
        <Modal
          isOpen={true}
          onClose={() => setEditingPaiement(null)}
          title="Modifier le paiement"
          size="md"
        >
          <PaiementForm
            paiement={editingPaiement}
            prestations={prestations}
            onSubmit={handleEdit}
            onCancel={() => setEditingPaiement(null)}
          />
        </Modal>
      )}

      {/* Delete Confirmation Modal */}
      {deletingPaiement && (
        <Modal
          isOpen={true}
          onClose={() => !isDeleting && setDeletingPaiement(null)}
          title="Supprimer le paiement"
          size="sm"
        >
          <div className="space-y-4">
            <p className="text-gray-700">
              Êtes-vous sûr de vouloir supprimer le paiement <span className="font-mono font-semibold">#{deletingPaiement.reference}</span> ?
            </p>
            <p className="text-sm text-gray-600">
              Les prestations liées seront dissociées de ce paiement.
            </p>
            <div className="flex justify-end gap-3 pt-4">
              <Button
                onClick={() => setDeletingPaiement(null)}
                variant="secondary"
                disabled={isDeleting}
              >
                Annuler
              </Button>
              <Button
                onClick={handleDelete}
                variant="danger"
                disabled={isDeleting}
              >
                {isDeleting ? 'Suppression...' : 'Supprimer'}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Detail Modal */}
      {viewingPaiement && (
        <PaiementDetailModal
          isOpen={true}
          onClose={() => setViewingPaiement(null)}
          paiement={viewingPaiement}
          prestations={prestations}
        />
      )}
    </div>
  );
}
