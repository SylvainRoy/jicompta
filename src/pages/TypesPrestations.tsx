/**
 * Types de Prestations Page - Complete CRUD
 */

import { useState, useMemo } from 'react';
import { useData } from '@/contexts/DataContext';
import { useNotification } from '@/contexts/NotificationContext';
import type { TypePrestation } from '@/types';
import Button from '@/components/common/Button';
import Modal, { ConfirmModal } from '@/components/common/Modal';
import SearchBar from '@/components/common/SearchBar';
import EmptyState from '@/components/common/EmptyState';
import Loading from '@/components/common/Loading';
import TypePrestationForm from '@/components/forms/TypePrestationForm';
import TypePrestationCard from '@/components/common/TypePrestationCard';
import ActionMenu from '@/components/common/ActionMenu';
import { formatCurrency } from '@/utils/currencyFormatter';
import { matchesSearch, compareNames } from '@/utils/search';

export default function TypesPrestations() {
  const { typesPrestations, prestations, isLoading, addTypePrestation, updateTypePrestation, deleteTypePrestation } = useData();
  const { error: notifyError } = useNotification();

  // UI State
  const [searchQuery, setSearchQuery] = useState('');
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [editingType, setEditingType] = useState<TypePrestation | null>(null);
  const [pendingRename, setPendingRename] = useState<{ type: TypePrestation; index: number; oldName: string } | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  const [deletingType, setDeletingType] = useState<TypePrestation | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Filtered types based on search
  const filteredTypes = useMemo(() => {
    let filtered = searchQuery.trim()
      ? typesPrestations.filter((type) => matchesSearch(searchQuery, type.nom))
      : typesPrestations;

    // Sort alphabetically by name
    return [...filtered].sort((a, b) => compareNames(a.nom, b.nom));
  }, [typesPrestations, searchQuery]);

  // Handlers
  const handleAdd = async (type: TypePrestation) => {
    await addTypePrestation(type);
    setIsAddModalOpen(false);
  };

  const handleEdit = async (type: TypePrestation) => {
    if (editingType) {
      const actualIndex = typesPrestations.findIndex(
        (t) => t._rowNumber === editingType._rowNumber
      );
      if (actualIndex === -1) {
        notifyError('Type de prestation introuvable. Veuillez rafraîchir les données.');
        setEditingType(null);
        return;
      }
      if (typesPrestations[actualIndex].nom !== type.nom) {
        setPendingRename({ type, index: actualIndex, oldName: typesPrestations[actualIndex].nom });
        return;
      }
      await updateTypePrestation(actualIndex, type);
      setEditingType(null);
    }
  };

  const handleConfirmRename = async () => {
    if (pendingRename && !isRenaming) {
      setIsRenaming(true);
      try {
        await updateTypePrestation(pendingRename.index, pendingRename.type);
        setEditingType(null);
      } catch {
        // Error is handled in DataContext; the edit form stays open
      } finally {
        setPendingRename(null);
        setIsRenaming(false);
      }
    }
  };

  const renameCount = pendingRename
    ? prestations.filter((p) => String(p.type_prestation).trim() === pendingRename.oldName.trim()).length
    : 0;

  const handleDelete = async () => {
    if (deletingType !== null && !isDeleting) {
      setIsDeleting(true);
      try {
        const actualIndex = typesPrestations.findIndex(
          (t) => t._rowNumber === deletingType._rowNumber
        );
        if (actualIndex === -1) {
          notifyError('Type de prestation introuvable. Veuillez rafraîchir les données.');
          setDeletingType(null);
          return;
        }
        await deleteTypePrestation(actualIndex);
        setDeletingType(null);
      } catch (error) {
        // Error is handled in DataContext
        setDeletingType(null);
      } finally {
        setIsDeleting(false);
      }
    }
  };

  if (isLoading) {
    return (
      <div className="flex justify-center items-center py-12">
        <Loading size="lg" message="Chargement des types de prestations..." />
      </div>
    );
  }

  return (
    <div>
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
        <h1 className="text-2xl sm:text-3xl font-bold text-gray-900">Types de Prestations</h1>
        <Button onClick={() => setIsAddModalOpen(true)} variant="primary" className="w-full sm:w-auto">
          + Ajouter un type
        </Button>
      </div>

      {/* Search Bar */}
      {typesPrestations.length > 0 && (
        <div className="mb-6">
          <SearchBar
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="Rechercher un type de prestation..."
          />
        </div>
      )}

      {/* Table or Empty State */}
      {filteredTypes.length === 0 ? (
        <div className="bg-white rounded-lg shadow p-6">
          <EmptyState
            icon={
              <svg className="w-16 h-16 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A1.994 1.994 0 013 12V7a4 4 0 014-4z" />
              </svg>
            }
            title={searchQuery ? 'Aucun type trouvé' : 'Aucun type de prestation'}
            description={
              searchQuery
                ? 'Aucun type ne correspond à votre recherche.'
                : 'Commencez par ajouter votre premier type de prestation.'
            }
            action={
              !searchQuery
                ? {
                    label: 'Ajouter un type',
                    onClick: () => setIsAddModalOpen(true),
                  }
                : undefined
            }
          />
        </div>
      ) : (
        <>
          {/* Mobile View - Cards (< md breakpoint) */}
          <div className="md:hidden space-y-4">
            {filteredTypes.map((type) => {
              const actualIndex = typesPrestations.indexOf(type);
              return (
                <TypePrestationCard
                  key={actualIndex}
                  typePrestation={type}
                  onEdit={() => setEditingType(type)}
                  onDelete={() => setDeletingType(type)}
                />
              );
            })}

            {/* Results count - Mobile */}
            <div className="bg-white rounded-lg border border-gray-200 px-4 py-3">
              <p className="text-sm text-gray-700 text-center">
                {filteredTypes.length} type{filteredTypes.length > 1 ? 's' : ''}
                {searchQuery && ` (${typesPrestations.length} au total)`}
              </p>
            </div>
          </div>

          {/* Desktop View - Table (≥ md breakpoint) */}
          <div className="hidden md:block bg-white rounded-lg shadow overflow-hidden">
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-gray-200">
                <thead className="bg-gray-50">
                  <tr>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Nom
                    </th>
                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Montant suggéré
                    </th>
                    <th className="px-6 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody className="bg-white divide-y divide-gray-200">
                  {filteredTypes.map((type) => {
                    const actualIndex = typesPrestations.indexOf(type);

                    return (
                      <tr key={actualIndex} className="hover:bg-gray-50">
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="text-sm font-medium text-gray-900">{type.nom}</div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="text-sm font-semibold text-blue-600">
                            {formatCurrency(type.montant_suggere)}
                          </div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                          <div className="flex justify-end gap-1">
                            <ActionMenu
                              actions={[
                                {
                                  label: 'Modifier',
                                  icon: (
                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                                    </svg>
                                  ),
                                  onClick: () => setEditingType(type),
                                },
                                {
                                  label: 'Supprimer',
                                  variant: 'danger',
                                  icon: (
                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                    </svg>
                                  ),
                                  onClick: () => setDeletingType(type),
                                },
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
                {filteredTypes.length} type{filteredTypes.length > 1 ? 's' : ''}
                {searchQuery && ` (${typesPrestations.length} au total)`}
              </p>
            </div>
          </div>
        </>
      )}

      {/* Add Modal */}
      <Modal
        isOpen={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        title="Ajouter un type de prestation"
        size="md"
      >
        <TypePrestationForm
          existingNames={typesPrestations.map((t) => t.nom)}
          onSubmit={handleAdd}
          onCancel={() => setIsAddModalOpen(false)}
        />
      </Modal>

      {/* Edit Modal */}
      {editingType && (
        <Modal
          isOpen={true}
          onClose={() => setEditingType(null)}
          title="Modifier le type de prestation"
          size="md"
        >
          <TypePrestationForm
            typePrestation={editingType}
            existingNames={typesPrestations
              .filter((t) => t._rowNumber !== editingType._rowNumber)
              .map((t) => t.nom)}
            onSubmit={handleEdit}
            onCancel={() => setEditingType(null)}
          />
        </Modal>
      )}

      {/* Rename Confirmation */}
      <ConfirmModal
        isOpen={pendingRename !== null}
        onClose={() => !isRenaming && setPendingRename(null)}
        onConfirm={handleConfirmRename}
        isLoading={isRenaming}
        title="Renommer le type de prestation"
        message={
          pendingRename
            ? `Renommer « ${pendingRename.oldName} » en « ${pendingRename.type.nom} » mettra à jour ${renameCount} prestation(s). Les factures et reçus déjà générés conserveront l'ancien nom.`
            : ''
        }
        confirmText="Renommer"
        cancelText="Annuler"
        variant="primary"
      />

      {/* Delete Confirmation */}
      <ConfirmModal
        isOpen={deletingType !== null}
        onClose={() => !isDeleting && setDeletingType(null)}
        onConfirm={handleDelete}
        title="Supprimer le type de prestation"
        message={`Êtes-vous sûr de vouloir supprimer le type "${
          deletingType?.nom ?? ''
        }" ? Cette action est irréversible.`}
        confirmText="Supprimer"
        cancelText="Annuler"
        variant="danger"
        isLoading={isDeleting}
      />
    </div>
  );
}
