import type { Client, Depense, Paiement, Prestation, TypePrestation } from '@/types';
import { MON_COMPTE, MODES_ENCAISSEMENT } from '@/constants';
import { fromCents, toCents } from '@/utils/money';
import { isValidISODate } from '@/utils/dateFormatter';
import { normalizeForSearch } from '@/utils/search';
import {
  locateRowIndex,
  runTransaction,
  StaleDataError,
  TransactionRejectedError,
  type DataSheet,
  type JournalMeta,
  type Op,
} from './transaction';
import type { WriteSnapshot } from './googleSheets';
import type { JournalActionContext } from './journal';

export interface MutationOutcome<T = void> {
  snapshot: WriteSnapshot;
  result: T;
  insertedIds?: string[];
}

export class DocumentAlreadyExistsError extends TransactionRejectedError {
  constructor(readonly url: string, kind: 'facture' | 'recu') {
    super(`Un document ${kind} existe déjà : ${url}`);
    this.name = 'DocumentAlreadyExistsError';
  }
}

const modeValues = new Set(MODES_ENCAISSEMENT.map((mode) => mode.value));

function normalized(value: string | undefined): string {
  return normalizeForSearch((value || '').trim());
}

function isValidDate(value: string | undefined): value is string {
  return !!value &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    isValidISODate(value) &&
    new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
}

function requireDate(value: string | undefined, label: string): void {
  if (!isValidDate(value)) {
    throw new TransactionRejectedError(`La date ${label} est invalide.`);
  }
}

function requirePositiveAmount(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TransactionRejectedError(`Le montant ${label} doit être un nombre positif et lisible.`);
  }
}

function optionalText(value: string | undefined): string {
  return (value || '').trim();
}

function requireName(value: string, label: string): string {
  const name = value.trim();
  if (!name) throw new TransactionRejectedError(`Le nom ${label} est obligatoire.`);
  return name;
}

function requireUniqueName(
  name: string,
  entities: { nom: string; _rowNumber?: number }[],
  label: string,
  exceptRow?: number
): void {
  const key = normalized(name);
  if (entities.some((entity) => entity._rowNumber !== exceptRow && normalized(entity.nom) === key)) {
    throw new TransactionRejectedError(`Un ${label} portant ce nom existe déjà.`);
  }
}

function requireClientExists(snapshot: WriteSnapshot, name: string): void {
  if (!snapshot.clients.some((client) => normalized(client.nom) === normalized(name))) {
    throw new TransactionRejectedError(`Le client « ${name.trim()} » n'existe pas.`);
  }
}

function requireDepenseAccount(snapshot: WriteSnapshot, compte: string): string {
  const account = compte.trim();
  if (!account) throw new TransactionRejectedError('Le compte de la dépense est obligatoire.');
  if (normalized(account) !== normalized(MON_COMPTE)) requireClientExists(snapshot, account);
  return account;
}

function valuesForClient(client: Client, nom: string) {
  return {
    nom,
    email: optionalText(client.email),
    telephone: optionalText(client.telephone),
    adresse: optionalText(client.adresse),
    numero_siret: optionalText(client.numero_siret),
  };
}

function valuesForType(type: TypePrestation, nom: string) {
  return { nom, montant_suggere: type.montant_suggere };
}

function valuesForPrestation(prestation: Prestation) {
  return {
    date: prestation.date.trim(),
    nom_client: prestation.nom_client.trim(),
    type_prestation: prestation.type_prestation.trim(),
    montant: prestation.montant,
    associatif: !!prestation.associatif,
    notes: optionalText(prestation.notes),
  };
}

function validatePrestation(snapshot: WriteSnapshot, prestation: Prestation): void {
  requireDate(prestation.date, 'de la prestation');
  requireClientExists(snapshot, prestation.nom_client);
  if (!snapshot.typesPrestations.some(
    (type) => normalized(type.nom) === normalized(prestation.type_prestation)
  )) {
    throw new TransactionRejectedError(
      `Le type de prestation « ${prestation.type_prestation.trim()} » n'existe pas.`
    );
  }
  requirePositiveAmount(prestation.montant, 'de la prestation');
}

function entityAt<T extends Client | TypePrestation | Prestation | Paiement | Depense>(
  snapshot: WriteSnapshot,
  sheet: DataSheet,
  rowIndex: number
): T {
  const key = {
    Clients: 'clients',
    TypeDePrestation: 'typesPrestations',
    Prestation: 'prestations',
    Paiement: 'paiements',
    Depense: 'depenses',
  }[sheet] as 'clients' | 'typesPrestations' | 'prestations' | 'paiements' | 'depenses';
  const entity = snapshot[key].find((item) => item._rowNumber === rowIndex);
  if (!entity) throw new TransactionRejectedError('Élément introuvable dans les données actualisées.');
  return entity as T;
}

function metaFor(action: JournalMeta['action'], entite: string, identifiant: string, description: string): JournalMeta {
  return { action, entite, identifiant, description };
}

function journalUpdate(
  entite: string,
  identifiant: string,
  description: string
): JournalMeta {
  return metaFor('MODIFICATION', entite, identifiant, description);
}

export function addClient(client: Client, safeMode: boolean): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    const nom = requireName(client.nom, 'du client');
    if (normalized(nom) === normalized(MON_COMPTE)) {
      throw new TransactionRejectedError('Ce nom est réservé.');
    }
    requireUniqueName(nom, snapshot.clients, 'client');
    const values = valuesForClient(client, nom);
    return {
      ops: [{
        kind: 'insert',
        sheet: 'Clients',
        values,
        journal: metaFor('AJOUT', 'Client', nom, `Ajout du client « ${nom} »`),
      }],
      result: undefined,
    };
  }, { safeMode, operation: 'Ajouter un client', origine: 'Client' });
}

export function updateClient(
  original: Client,
  client: Client,
  safeMode: boolean
): Promise<MutationOutcome<{ prestations: number; paiements: number; depenses: number }>> {
  return runTransaction((snapshot) => {
    const rowIndex = locateRowIndex(snapshot, 'Clients', original);
    const current = entityAt<Client>(snapshot, 'Clients', rowIndex);
    const nom = requireName(client.nom, 'du client');
    if (normalized(nom) === normalized(MON_COMPTE)) {
      throw new TransactionRejectedError('Ce nom est réservé.');
    }
    requireUniqueName(nom, snapshot.clients, 'client', rowIndex);
    const values = valuesForClient(client, nom);
    const renamed = current.nom.trim() !== nom;
    const oldNameKey = normalized(current.nom);
    const ops: Op[] = [{
      kind: 'update' as const,
      sheet: 'Clients' as const,
      rowIndex,
      values,
      journal: journalUpdate('Client', nom, `Modification du client « ${nom} »`),
    }];

    const prestations = renamed
      ? snapshot.prestations.filter((item) => normalized(item.nom_client) === oldNameKey)
      : [];
    const paiements = renamed
      ? snapshot.paiements.filter((item) => normalized(item.client) === oldNameKey)
      : [];
    const depenses = renamed
      ? snapshot.depenses.filter((item) => normalized(item.compte) === oldNameKey)
      : [];
    for (const item of prestations) {
      ops.push({
        kind: 'update',
        sheet: 'Prestation',
        rowIndex: item._rowNumber!,
        values: { nom_client: nom },
        journal: journalUpdate(
          'Prestation',
          item.id || `${item.nom_client} - ${item.date}`,
          `Mise à jour du client de la prestation vers « ${nom} »`
        ),
      });
    }
    for (const item of paiements) {
      ops.push({
        kind: 'update',
        sheet: 'Paiement',
        rowIndex: item._rowNumber!,
        values: { client: nom },
        journal: journalUpdate(
          'Paiement',
          item.reference,
          `Mise à jour du client du paiement vers « ${nom} »`
        ),
      });
    }
    for (const item of depenses) {
      ops.push({
        kind: 'update',
        sheet: 'Depense',
        rowIndex: item._rowNumber!,
        values: { compte: nom },
        journal: journalUpdate(
          'Depense',
          item.id || `${item.compte} - ${item.date}`,
          `Mise à jour du compte de la dépense vers « ${nom} »`
        ),
      });
    }
    return {
      ops,
      result: {
        prestations: prestations.length,
        paiements: paiements.length,
        depenses: depenses.length,
      },
    };
  }, { safeMode, operation: 'Modifier un client', origine: 'Client' });
}

export function deleteClient(original: Client, safeMode: boolean): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    const rowIndex = locateRowIndex(snapshot, 'Clients', original);
    const current = entityAt<Client>(snapshot, 'Clients', rowIndex);
    const key = normalized(current.nom);
    const referenced =
      snapshot.prestations.some((item) => normalized(item.nom_client) === key) ||
      snapshot.paiements.some((item) => normalized(item.client) === key) ||
      snapshot.depenses.some((item) => normalized(item.compte) === key);
    if (referenced) {
      throw new TransactionRejectedError(
        'Ce client est référencé par des prestations, paiements ou dépenses. Suppression impossible.'
      );
    }
    return {
      ops: [{
        kind: 'clear',
        sheet: 'Clients',
        rowIndex,
        journal: metaFor('SUPPRESSION', 'Client', current.nom, `Suppression du client « ${current.nom} »`),
      }],
      result: undefined,
    };
  }, { safeMode, operation: 'Supprimer un client', origine: 'Client' });
}

export function addTypePrestation(
  type: TypePrestation,
  safeMode: boolean
): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    const nom = requireName(type.nom, 'du type de prestation');
    requireUniqueName(nom, snapshot.typesPrestations, 'type de prestation');
    requirePositiveAmount(type.montant_suggere, 'suggéré');
    return {
      ops: [{
        kind: 'insert',
        sheet: 'TypeDePrestation',
        values: valuesForType(type, nom),
        journal: metaFor('AJOUT', 'TypePrestation', nom, `Ajout du type de prestation « ${nom} »`),
      }],
      result: undefined,
    };
  }, { safeMode, operation: 'Ajouter un type de prestation', origine: 'TypePrestation' });
}

export function updateTypePrestation(
  original: TypePrestation,
  type: TypePrestation,
  safeMode: boolean
): Promise<MutationOutcome<{ prestations: number }>> {
  return runTransaction((snapshot) => {
    const rowIndex = locateRowIndex(snapshot, 'TypeDePrestation', original);
    const current = entityAt<TypePrestation>(snapshot, 'TypeDePrestation', rowIndex);
    const nom = requireName(type.nom, 'du type de prestation');
    requireUniqueName(nom, snapshot.typesPrestations, 'type de prestation', rowIndex);
    requirePositiveAmount(type.montant_suggere, 'suggéré');
    const renamed = current.nom.trim() !== nom;
    const references = renamed
      ? snapshot.prestations.filter((item) => normalized(item.type_prestation) === normalized(current.nom))
      : [];
    const ops: Op[] = [{
      kind: 'update' as const,
      sheet: 'TypeDePrestation' as const,
      rowIndex,
      values: valuesForType(type, nom),
      journal: journalUpdate('TypePrestation', nom, `Modification du type de prestation « ${nom} »`),
    }];
    for (const item of references) {
      ops.push({
        kind: 'update',
        sheet: 'Prestation',
        rowIndex: item._rowNumber!,
        values: { type_prestation: nom },
        journal: journalUpdate(
          'Prestation',
          item.id || `${item.nom_client} - ${item.date}`,
          `Mise à jour du type de prestation vers « ${nom} »`
        ),
      });
    }
    return { ops, result: { prestations: references.length } };
  }, { safeMode, operation: 'Modifier un type de prestation', origine: 'TypePrestation' });
}

export function deleteTypePrestation(
  original: TypePrestation,
  safeMode: boolean
): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    const rowIndex = locateRowIndex(snapshot, 'TypeDePrestation', original);
    const current = entityAt<TypePrestation>(snapshot, 'TypeDePrestation', rowIndex);
    if (snapshot.prestations.some(
      (item) => normalized(item.type_prestation) === normalized(current.nom)
    )) {
      throw new TransactionRejectedError(
        'Ce type de prestation est utilisé par des prestations. Suppression impossible.'
      );
    }
    return {
      ops: [{
        kind: 'clear',
        sheet: 'TypeDePrestation',
        rowIndex,
        journal: metaFor(
          'SUPPRESSION',
          'TypePrestation',
          current.nom,
          `Suppression du type de prestation « ${current.nom} »`
        ),
      }],
      result: undefined,
    };
  }, { safeMode, operation: 'Supprimer un type de prestation', origine: 'TypePrestation' });
}

export function addPrestation(
  prestation: Prestation,
  safeMode: boolean
): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    validatePrestation(snapshot, prestation);
    const values = { ...valuesForPrestation(prestation), paiement_id: '' };
    return {
      ops: [{
        kind: 'insert',
        sheet: 'Prestation',
        values,
        journal: metaFor(
          'AJOUT',
          'Prestation',
          `${values.nom_client} - ${values.date}`,
          `Ajout d'une prestation « ${values.type_prestation} » pour ${values.nom_client} le ${values.date}`
        ),
      }],
      result: undefined,
    };
  }, { safeMode, operation: 'Ajouter une prestation', origine: 'Prestation' });
}

export function updatePrestation(
  original: Prestation,
  prestation: Prestation,
  safeMode: boolean
): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    const rowIndex = locateRowIndex(snapshot, 'Prestation', original);
    const current = entityAt<Prestation>(snapshot, 'Prestation', rowIndex);
    if (current.paiement_id) {
      throw new TransactionRejectedError('Une prestation rattachée à un paiement ne peut pas être modifiée.');
    }
    validatePrestation(snapshot, prestation);
    const values = valuesForPrestation(prestation);
    return {
      ops: [{
        kind: 'update',
        sheet: 'Prestation',
        rowIndex,
        values,
        journal: journalUpdate(
          'Prestation',
          current.id || `${current.nom_client} - ${current.date}`,
          `Modification de la prestation « ${values.type_prestation} » pour ${values.nom_client}`
        ),
      }],
      result: undefined,
    };
  }, { safeMode, operation: 'Modifier une prestation', origine: 'Prestation' });
}

export function deletePrestation(
  original: Prestation,
  safeMode: boolean
): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    const rowIndex = locateRowIndex(snapshot, 'Prestation', original);
    const current = entityAt<Prestation>(snapshot, 'Prestation', rowIndex);
    if (current.paiement_id) {
      throw new TransactionRejectedError('Une prestation rattachée à un paiement ne peut pas être supprimée.');
    }
    return {
      ops: [{
        kind: 'clear',
        sheet: 'Prestation',
        rowIndex,
        journal: metaFor(
          'SUPPRESSION',
          'Prestation',
          current.id || `${current.nom_client} - ${current.date}`,
          `Suppression de la prestation « ${current.type_prestation} » pour ${current.nom_client}`
        ),
      }],
      result: undefined,
    };
  }, { safeMode, operation: 'Supprimer une prestation', origine: 'Prestation' });
}

function todayPaymentPrefix(): string {
  const today = new Date();
  return `${String(today.getFullYear()).slice(-2)}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
}

function allocatePaymentReference(snapshot: WriteSnapshot): string {
  const prefix = todayPaymentPrefix();
  const journalActionColumn = snapshot.journal.columns.action;
  const journalEntityColumn = snapshot.journal.columns.entite;
  const journalIdentifierColumn = snapshot.journal.columns.identifiant;
  const journalReferences = snapshot.journal.rows.flatMap((row) => {
    if (row[snapshot.journal.columns.niveau] === 'DETAIL' || row[snapshot.journal.columns.statut] === 'ÉCHEC') return [];
    if (
      journalActionColumn === undefined ||
      journalEntityColumn === undefined ||
      journalIdentifierColumn === undefined
    ) {
      return [];
    }
    const action = String(row[journalActionColumn] ?? '').trim().toUpperCase();
    const entity = String(row[journalEntityColumn] ?? '').trim().toLowerCase();
    return action === 'AJOUT' && entity === 'paiement'
      ? [String(row[journalIdentifierColumn] ?? '').trim()]
      : [];
  });
  const references = [
    ...snapshot.paiements.map((payment) => payment.reference),
    snapshot.meta.lastPaiementReference,
    ...journalReferences,
  ];
  const maxSequence = references.reduce((max, reference) => {
    if (!/^\d{10}$/.test(reference) || reference.slice(0, 6) !== prefix) return max;
    return Math.max(max, Number(reference.slice(6)));
  }, 0);
  if (maxSequence >= 9999) {
    throw new TransactionRejectedError('La séquence des références de paiement est épuisée pour aujourd’hui.');
  }
  return `${prefix}${String(maxSequence + 1).padStart(4, '0')}`;
}

function candidateForPrestation(snapshot: WriteSnapshot, prestation: Prestation): Prestation | undefined {
  if (prestation.id) return snapshot.prestations.find((item) => item.id === prestation.id);
  if (prestation._rowNumber === undefined) return undefined;
  return snapshot.prestations.find((item) => item._rowNumber === prestation._rowNumber);
}

export function addPaiement(
  paiement: Pick<Paiement, 'client' | 'notes' | 'date_encaissement' | 'mode_encaissement'>,
  prestations: Prestation[],
  safeMode: boolean
): Promise<MutationOutcome<string>> {
  return runTransaction((snapshot) => {
    if (prestations.length === 0) {
      throw new TransactionRejectedError('Sélectionnez au moins une prestation pour créer un paiement.');
    }
    requireClientExists(snapshot, paiement.client);
    const selected: { rowIndex: number; prestation: Prestation }[] = [];
    const usedRows = new Set<number>();
    for (const original of prestations) {
      const current = candidateForPrestation(snapshot, original);
      if (!current || current._rowNumber === undefined) {
        throw new TransactionRejectedError('Une prestation sélectionnée est introuvable. Actualisez les données.');
      }
      if (!Number.isFinite(original.montant) || !Number.isFinite(current.montant)) {
        const name = current.type_prestation || original.type_prestation || 'inconnue';
        throw new TransactionRejectedError(`Le montant de la prestation « ${name} » est illisible.`);
      }
      const rowIndex = locateRowIndex(snapshot, 'Prestation', original);
      const fresh = entityAt<Prestation>(snapshot, 'Prestation', rowIndex);
      if (usedRows.has(rowIndex)) {
        throw new TransactionRejectedError('Une prestation ne peut être sélectionnée qu’une seule fois.');
      }
      usedRows.add(rowIndex);
      if (fresh.associatif) {
        throw new TransactionRejectedError('Impossible de créer un paiement pour des prestations associatives.');
      }
      if (fresh.paiement_id) {
        throw new TransactionRejectedError('Une prestation sélectionnée est déjà rattachée à un paiement.');
      }
      if (normalized(fresh.nom_client) !== normalized(paiement.client)) {
        throw new TransactionRejectedError(
          `La prestation « ${fresh.type_prestation} » n’appartient pas au client « ${paiement.client} ».`
        );
      }
      selected.push({ rowIndex, prestation: fresh });
    }

    const dateEncaissement = optionalText(paiement.date_encaissement);
    const mode = paiement.mode_encaissement || '';
    if (dateEncaissement) {
      requireDate(dateEncaissement, 'd’encaissement');
      if (!mode) throw new TransactionRejectedError('Le mode d’encaissement est obligatoire.');
    }
    if (mode && !modeValues.has(mode)) {
      throw new TransactionRejectedError('Le mode d’encaissement est invalide.');
    }

    const totalCents = selected.reduce((sum, entry) => sum + toCents(entry.prestation.montant), 0);
    if (!Number.isFinite(totalCents)) {
      throw new TransactionRejectedError('Le montant total du paiement est illisible.');
    }
    const total = fromCents(totalCents);
    const reference = allocatePaymentReference(snapshot);
    const lastPaiementReference = snapshot.meta.lastPaiementReference;
    const counter = /^\d{10}$/.test(lastPaiementReference) && lastPaiementReference > reference
      ? lastPaiementReference
      : reference;
    const values = {
      reference,
      client: paiement.client.trim(),
      total,
      date_encaissement: dateEncaissement,
      mode_encaissement: mode,
      facture: '',
      recu: '',
      notes: optionalText(paiement.notes),
    };
    const ops: Op[] = [{
      kind: 'insert' as const,
      sheet: 'Paiement' as const,
      values,
      journal: metaFor(
        'AJOUT',
        'Paiement',
        reference,
        `Ajout du paiement ${reference} pour ${values.client} (${total} €)`
      ),
    }];
    for (const entry of selected) {
      ops.push({
        kind: 'update',
        sheet: 'Prestation',
        rowIndex: entry.rowIndex,
        values: { paiement_id: reference },
        journal: journalUpdate(
          'Prestation',
          entry.prestation.id || `${entry.prestation.nom_client} - ${entry.prestation.date}`,
          `Rattachement de la prestation au paiement ${reference}`
        ),
      });
    }
    return {
      ops,
      meta: { last_paiement_reference: counter },
      result: reference,
    };
  }, { safeMode, operation: 'Créer un paiement', origine: 'Paiement' });
}

export function updatePaiement(
  original: Paiement,
  paiement: Paiement,
  safeMode: boolean
): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    const rowIndex = locateRowIndex(snapshot, 'Paiement', original);
    const current = entityAt<Paiement>(snapshot, 'Paiement', rowIndex);
    const date = optionalText(paiement.date_encaissement);
    const mode = paiement.mode_encaissement || '';
    if (date) {
      requireDate(date, 'd’encaissement');
      if (!mode) throw new TransactionRejectedError('Le mode d’encaissement est obligatoire.');
    } else if (current.recu) {
      throw new TransactionRejectedError(
        `La date d’encaissement ne peut pas être retirée car un reçu existe : ${current.recu}`
      );
    }
    if (mode && !modeValues.has(mode)) {
      throw new TransactionRejectedError('Le mode d’encaissement est invalide.');
    }
    return {
      ops: [{
        kind: 'update',
        sheet: 'Paiement',
        rowIndex,
        values: {
          date_encaissement: date,
          mode_encaissement: mode,
          notes: optionalText(paiement.notes),
        },
        journal: journalUpdate(
          'Paiement',
          current.reference,
          `Modification du paiement ${current.reference}`
        ),
      }],
      result: undefined,
    };
  }, { safeMode, operation: 'Modifier un paiement', origine: 'Paiement' });
}

export function setPaiementDocument(
  original: Paiement,
  kind: 'facture' | 'recu',
  url: string,
  safeMode: boolean,
  context?: JournalActionContext,
  reportUnconfirmedWrite = false,
): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    if (!original.id) throw new StaleDataError();
    const current = snapshot.paiements.find((payment) => payment.id === original.id);
    if (!current || current._rowNumber === undefined) throw new StaleDataError();
    if (current.reference !== original.reference) {
      throw new StaleDataError();
    }
    if (kind === 'recu' && !current.date_encaissement?.trim()) {
      throw new TransactionRejectedError('Un reçu ne peut être généré que pour un paiement encaissé.');
    }
    const rowIndex = current._rowNumber;
    if (current[kind]) throw new DocumentAlreadyExistsError(current[kind]!, kind);
    if (!url.trim()) throw new TransactionRejectedError('Le lien du document est obligatoire.');
    return {
      ops: [{
        kind: 'update',
        sheet: 'Paiement',
        rowIndex,
        values: { [kind]: url.trim() },
        journal: journalUpdate(
          'Paiement',
          current.reference,
          `Ajout du lien de ${kind} pour le paiement ${current.reference}`
        ),
      }],
      result: undefined,
    };
  }, { safeMode, operation: kind === 'facture' ? 'Générer une facture' : 'Générer un reçu', origine: 'Paiement', context, logFailure: !context, reportUnconfirmedWrite });
}

export function changePaiementDocument(
  original: Paiement,
  kind: 'facture' | 'recu',
  newUrl: string | null,
  safeMode: boolean,
  context: JournalActionContext
): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    if (!original.id) throw new StaleDataError();
    const rowIndex = locateRowIndex(snapshot, 'Paiement', original);
    const current = entityAt<Paiement>(snapshot, 'Paiement', rowIndex);
    if (!current[kind]?.trim()) throw new TransactionRejectedError('Ce paiement ne possède pas ce document.');
    if (newUrl !== null) {
      if (kind === 'recu' && !current.date_encaissement?.trim()) {
        throw new TransactionRejectedError('Un reçu ne peut être généré que pour un paiement encaissé.');
      }
      if (!newUrl.trim() || newUrl.trim() === current[kind]?.trim()) {
        throw new TransactionRejectedError('Un nouveau lien de document est obligatoire.');
      }
    }
    return {
      ops: [{
        kind: 'update',
        sheet: 'Paiement',
        rowIndex,
        values: { [kind]: newUrl?.trim() ?? '' },
        journal: journalUpdate(
          'Paiement',
          current.reference,
          `${newUrl === null ? 'Retrait' : 'Remplacement'} du lien de ${kind} pour le paiement ${current.reference}`
        ),
      }],
      result: undefined,
    };
  }, { safeMode, context, logFailure: false, reportUnconfirmedWrite: true });
}

export function deletePaiement(
  original: Paiement,
  safeMode: boolean
): Promise<MutationOutcome<{ facture?: string; recu?: string }>> {
  return runTransaction((snapshot) => {
    const rowIndex = locateRowIndex(snapshot, 'Paiement', original);
    const current = entityAt<Paiement>(snapshot, 'Paiement', rowIndex);
    if (current.date_encaissement) {
      throw new TransactionRejectedError('Un paiement encaissé ne peut pas être supprimé.');
    }
    const linkedPrestations = snapshot.prestations.filter(
      (prestation) => prestation.paiement_id?.trim() === current.reference.trim()
    );
    const ops: Op[] = linkedPrestations.map((prestation) => ({
      kind: 'update' as const,
      sheet: 'Prestation' as const,
      rowIndex: prestation._rowNumber!,
      values: { paiement_id: '' },
      journal: journalUpdate(
        'Prestation',
        prestation.id || `${prestation.nom_client} - ${prestation.date}`,
        `Détachement de la prestation du paiement ${current.reference}`
      ),
    }));
    ops.push({
      kind: 'clear',
      sheet: 'Paiement',
      rowIndex,
      journal: metaFor(
        'SUPPRESSION',
        'Paiement',
        current.reference,
        `Suppression du paiement ${current.reference} pour ${current.client}`
      ),
    });
    return {
      ops,
      result: { facture: current.facture, recu: current.recu },
    };
  }, { safeMode, operation: 'Supprimer un paiement', origine: 'Paiement' });
}

export function addDepense(depense: Depense, safeMode: boolean): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    requireDate(depense.date, 'de la dépense');
    requirePositiveAmount(depense.montant, 'de la dépense');
    const description = depense.description.trim();
    if (!description) throw new TransactionRejectedError('La description de la dépense est obligatoire.');
    const compte = requireDepenseAccount(snapshot, depense.compte);
    const values = { date: depense.date.trim(), compte, montant: depense.montant, description };
    return {
      ops: [{
        kind: 'insert',
        sheet: 'Depense',
        values,
        journal: metaFor(
          'AJOUT',
          'Depense',
          `${compte} - ${values.date}`,
          `Ajout d'une dépense « ${description} » sur le compte ${compte} le ${values.date}`
        ),
      }],
      result: undefined,
    };
  }, { safeMode, operation: 'Ajouter une dépense', origine: 'Depense' });
}

export function updateDepense(
  original: Depense,
  depense: Depense,
  safeMode: boolean
): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    const rowIndex = locateRowIndex(snapshot, 'Depense', original);
    const current = entityAt<Depense>(snapshot, 'Depense', rowIndex);
    requireDate(depense.date, 'de la dépense');
    requirePositiveAmount(depense.montant, 'de la dépense');
    const description = depense.description.trim();
    if (!description) throw new TransactionRejectedError('La description de la dépense est obligatoire.');
    const compte = requireDepenseAccount(snapshot, depense.compte);
    const values = { date: depense.date.trim(), compte, montant: depense.montant, description };
    return {
      ops: [{
        kind: 'update',
        sheet: 'Depense',
        rowIndex,
        values,
        journal: journalUpdate(
          'Depense',
          current.id || `${current.compte} - ${current.date}`,
          `Modification de la dépense « ${description} » sur le compte ${compte}`
        ),
      }],
      result: undefined,
    };
  }, { safeMode, operation: 'Modifier une dépense', origine: 'Depense' });
}

export function deleteDepense(
  original: Depense,
  safeMode: boolean
): Promise<MutationOutcome> {
  return runTransaction((snapshot) => {
    const rowIndex = locateRowIndex(snapshot, 'Depense', original);
    const current = entityAt<Depense>(snapshot, 'Depense', rowIndex);
    return {
      ops: [{
        kind: 'clear',
        sheet: 'Depense',
        rowIndex,
        journal: metaFor(
          'SUPPRESSION',
          'Depense',
          current.id || `${current.compte} - ${current.date}`,
          `Suppression de la dépense « ${current.description} » sur le compte ${current.compte}`
        ),
      }],
      result: undefined,
    };
  }, { safeMode, operation: 'Supprimer une dépense', origine: 'Depense' });
}
