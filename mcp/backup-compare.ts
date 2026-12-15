import { SHEET_TABS } from '@/constants';
import type { readBackupSnapshot } from '@/services/googleSetup';

type Snapshot = Awaited<ReturnType<typeof readBackupSnapshot>>;
type Detail = Record<string, unknown>;

function columns(headers: unknown[]) {
  const occurrences = new Map<string, number>();
  return new Map(headers.map((value, index) => {
    const header = String(value ?? '');
    const occurrence = (occurrences.get(header) ?? 0) + 1;
    occurrences.set(header, occurrence);
    return [JSON.stringify([header, occurrence]), { header, occurrence, index }];
  }));
}

export function compareBackupSnapshots(a: Snapshot, b: Snapshot, limit: number) {
  const details: Detail[] = [];
  let detailCount = 0;
  function add(detail: Detail) {
    detailCount++;
    if (details.length < limit) details.push(detail);
  }

  function compareSheet(sheet: string, left: unknown[][] | undefined, right: unknown[][] | undefined, identity?: string) {
    const [headersA = [], ...rowsA] = left ?? [];
    const [headersB = [], ...rowsB] = right ?? [];
    const colsA = columns(headersA);
    const colsB = columns(headersB);
    const fields = [...new Set([...colsA.keys(), ...colsB.keys()])];
    const counts = { added: 0, removed: 0, changed: 0, fieldsChanged: 0, headersAdded: 0, headersRemoved: 0, headersReordered: false, missingIdsA: 0, missingIdsB: 0, duplicateIdsA: 0, duplicateIdsB: 0 };
    if (Boolean(left) !== Boolean(right)) add({ sheet, kind: left ? 'sheet_removed' : 'sheet_added' });
    const sharedA = [...colsA.keys()].filter((key) => colsB.has(key));
    const sharedB = [...colsB.keys()].filter((key) => colsA.has(key));
    if (sharedA.some((key, i) => key !== sharedB[i])) {
      counts.headersReordered = true;
      add({ sheet, kind: 'headers_reordered', a: headersA, b: headersB });
    }
    for (const key of fields) {
      const colA = colsA.get(key);
      const colB = colsB.get(key);
      if (!colA && colB) {
        counts.headersAdded++;
        add({ sheet, kind: 'header_added', header: colB.header, occurrence: colB.occurrence });
      } else if (colA && !colB) {
        counts.headersRemoved++;
        add({ sheet, kind: 'header_removed', header: colA.header, occurrence: colA.occurrence });
      }
    }
    if (!identity) return counts;
    function keyed(headers: unknown[], rows: unknown[][], side: 'A' | 'B') {
      const index = headers.findIndex((header) => String(header).trim().toLowerCase() === identity);
      const records = new Map<string, unknown[]>();
      const duplicateIds = new Set<string>();
      rows.forEach((row, i) => {
        if (row.every((cell) => cell === '' || cell == null)) return;
        let id = String(row[index] ?? '').trim();
        if (identity === 'key') id = id.toLowerCase();
        const rowNumber = i + 2;
        if (!id) {
          counts[`missingIds${side}`]++;
          add({ sheet, kind: 'missing_id', side: side.toLowerCase(), rowNumber });
        } else if (records.has(id)) {
          if (!duplicateIds.has(id)) counts[`duplicateIds${side}`]++;
          duplicateIds.add(id);
          add({ sheet, kind: 'duplicate_id', side: side.toLowerCase(), id, rowNumber });
        } else {
          records.set(id, row);
        }
      });
      return { records, duplicateIds, index };
    }
    const l = keyed(headersA, rowsA, 'A');
    const r = keyed(headersB, rowsB, 'B');
    for (const id of [...new Set([...l.records.keys(), ...r.records.keys()])].sort()) {
      if (l.duplicateIds.has(id) || r.duplicateIds.has(id)) continue;
      const rowA = l.records.get(id);
      const rowB = r.records.get(id);
      if (!rowA || !rowB) {
        const kind = rowA ? 'removed' : 'added';
        counts[kind]++;
        add({ sheet, kind, id, ...(identity === 'key' ? {
          value: rowA
            ? rowA[headersA.findIndex((header) => String(header).trim().toLowerCase() === 'value')] ?? null
            : rowB?.[headersB.findIndex((header) => String(header).trim().toLowerCase() === 'value')] ?? null,
        } : {}) });
        continue;
      }
      let changed = false;
      for (const key of fields) {
        const colA = colsA.get(key);
        const colB = colsB.get(key);
        if ((colA && colA.index === l.index) || (colB && colB.index === r.index)) continue;
        const valueA = colA ? rowA[colA.index] ?? null : null;
        const valueB = colB ? rowB[colB.index] ?? null : null;
        if ((valueA ?? '') === (valueB ?? '')) continue;
        changed = true;
        counts.fieldsChanged++;
        const col = colA ?? colB!;
        add({ sheet, kind: 'field_changed', id, field: col.header, occurrence: col.occurrence, a: valueA, b: valueB });
      }
      if (changed) counts.changed++;
    }
    return counts;
  }

  const tabs = [SHEET_TABS.CLIENTS, SHEET_TABS.TYPE_PRESTATION, SHEET_TABS.PRESTATION, SHEET_TABS.PAIEMENT, SHEET_TABS.DEPENSE];
  const sheets = Object.fromEntries(tabs.map((tab) => [tab, compareSheet(tab, a.valuesByTab[tab], b.valuesByTab[tab], 'id')]));
  sheets._Meta = compareSheet('_Meta', a.metaValues, b.metaValues, 'key');
  sheets.Journal = compareSheet('Journal', a.journalValues?.slice(0, 1), b.journalValues?.slice(0, 1));
  return { sheets, detailCount, details, truncated: detailCount > details.length };
}
