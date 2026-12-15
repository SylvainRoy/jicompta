import { loadAuthData } from './googleAuth';
import { getServiceRuntime } from './runtime';

export const JOURNAL_COLUMNS = [
  'timestamp', 'action', 'entite', 'identifiant', 'description', 'avant', 'apres',
  'action_id', 'niveau', 'operation', 'origine', 'statut', 'revision', 'utilisateur', 'appareil',
] as const;

export function createJournalAction(operation: string, origine: string) {
  const identity = getServiceRuntime()?.journalIdentity();
  const ua = globalThis.navigator?.userAgent ?? '';
  const browser = /Edg(?:e|A|iOS)?\//.test(ua) ? 'Edge'
    : /CriOS|Chrome/.test(ua) ? 'Chrome'
    : /FxiOS|Firefox/.test(ua) ? 'Firefox'
    : /Safari/.test(ua) ? 'Safari' : '';
  const platform = /Android/.test(ua) ? 'Android'
    : /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Windows/.test(ua) ? 'Windows'
    : /Macintosh/.test(ua) ? 'macOS'
    : /Linux/.test(ua) ? 'Linux' : '';
  return {
    action_id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    operation,
    origine,
    utilisateur: identity?.utilisateur ?? loadAuthData()?.email ?? '',
    appareil: identity?.appareil ?? [browser, platform].filter(Boolean).join(' / '),
  };
}

export type JournalActionContext = ReturnType<typeof createJournalAction>;

export function journalValues(row: Record<string, unknown>, columns: Record<string, number>): unknown[] {
  const values = new Array(Math.max(-1, ...Object.values(columns)) + 1).fill('');
  for (const [field, value] of Object.entries(row)) {
    if (columns[field] !== undefined) values[columns[field]] = value;
  }
  return values;
}
