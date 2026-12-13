/**
 * Search utilities
 * Accent- and case-insensitive matching (e.g. "Celine" matches "Céline").
 */

/**
 * Normalize a string for comparison: strips diacritics, maps œ→oe and æ→ae,
 * lowercases the result.
 * @param value - The value to normalize (null/undefined become '')
 */
export function normalizeForSearch(value: string | null | undefined): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/œ/g, 'oe')
    .replace(/æ/g, 'ae');
}

/**
 * True if the query is empty or contained in any of the fields
 * (accent/case-insensitive).
 */
export function matchesSearch(query: string, ...fields: (string | null | undefined)[]): boolean {
  const q = normalizeForSearch(query.trim());
  if (!q) return true;
  return fields.some((field) => normalizeForSearch(field).includes(q));
}

const nameCollator = new Intl.Collator('fr', { sensitivity: 'base', numeric: true });

/** Alphabetical comparison for display (French collation, accent/case-insensitive). */
export function compareNames(a: string | null | undefined, b: string | null | undefined): number {
  return nameCollator.compare(a ?? '', b ?? '');
}
