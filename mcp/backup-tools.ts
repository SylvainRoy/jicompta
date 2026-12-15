import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  createBackup, deleteBackup, readBackupSnapshot, restoreFromBackup, runMigrations, type SetupConfig,
} from '@/services/googleSetup';
import { getServiceAccessToken } from '@/services/runtime';
import { compareBackupSnapshots } from './backup-compare';
import { jsonResult } from './tool-result';

const prefix = 'compta_backup_';
const sheetMime = 'application/vnd.google-apps.spreadsheet';
const filesUrl = 'https://www.googleapis.com/drive/v3/files';
const backupId = z.string().regex(/^[\w-]+$/);
const fields = 'id,name,mimeType,parents,trashed,description,createdTime,modifiedTime';

interface BackupFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  trashed?: boolean;
  description?: string;
  createdTime?: string;
  modifiedTime?: string;
}

async function driveRequest<T>(path: string, body?: object): Promise<T> {
  const token = await getServiceAccessToken();
  if (!token) throw new Error('Not authenticated');
  const response = await fetch(`${filesUrl}${path}`, {
    method: body ? 'PATCH' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`Drive backup request failed (HTTP ${response.status}).`);
  return response.json();
}

function isRepositoryBackup(file: BackupFile, config: SetupConfig) {
  return file.id !== config.spreadsheetId && !file.trashed && file.mimeType === sheetMime &&
    file.name.startsWith(prefix) && file.parents?.includes(config.folderComptabiliteId);
}

async function readBackupFile(id: string, config: SetupConfig) {
  const file = await driveRequest<BackupFile>(`/${id}?fields=${fields}&supportsAllDrives=true`);
  if (!isRepositoryBackup(file, config)) throw new Error('This file is not a backup of the selected repository.');
  return file;
}

export function registerBackupTools(server: McpServer, config: SetupConfig) {
  server.registerTool('backup_create', {
    description: 'Create a spreadsheet backup of the selected repository.',
    inputSchema: {},
    annotations: { destructiveHint: false },
  }, async () => jsonResult({ backup: await createBackup(config.spreadsheetId, config.folderComptabiliteId) }));
  server.registerTool('backup_list', {
    description: 'List spreadsheet backups, newest first. Pass nextPageToken to get the next page.',
    inputSchema: { pageToken: z.string().min(1).optional(), limit: z.number().int().min(1).max(200).default(50) },
    annotations: { readOnlyHint: true },
  }, async ({ pageToken, limit }) => {
    const query = new URLSearchParams({
      q: `name contains '${prefix}' and '${config.folderComptabiliteId}' in parents and mimeType='${sheetMime}' and trashed=false`,
      fields: `nextPageToken,files(${fields})`,
      pageSize: String(limit),
      orderBy: 'createdTime desc',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) query.set('pageToken', pageToken);
    const page = await driveRequest<{ files?: BackupFile[]; nextPageToken?: string }>(`?${query}`);
    return jsonResult({
      backups: (page.files ?? []).filter((file) => isRepositoryBackup(file, config)),
      nextPageToken: page.nextPageToken ?? null,
    });
  });
  server.registerTool('backup_read', {
    description: 'Read the typed business sheet data, metadata and journal from a repository backup.',
    inputSchema: { id: backupId },
    annotations: { readOnlyHint: true },
  }, async ({ id }) => {
    const backup = await readBackupFile(id, config);
    const { valuesByTab, meta, metaSheet, journal } = await readBackupSnapshot(id);
    return jsonResult({ backup, sheets: valuesByTab, meta, metaSheet, journal });
  });
  server.registerTool('backup_update', {
    description: 'Rename a backup or update its Drive description, without changing spreadsheet data.',
    inputSchema: { id: backupId, name: z.string().trim().regex(/^compta_backup_.+$/).optional(), description: z.string().optional() },
    annotations: { destructiveHint: true },
  }, async ({ id, name, description }) => {
    if (name === undefined && description === undefined) throw new Error('Provide name or description.');
    await readBackupFile(id, config);
    return jsonResult({ backup: await driveRequest<BackupFile>(`/${id}?fields=${fields}&supportsAllDrives=true`, { name, description }) });
  });
  server.registerTool('backup_delete', {
    description: 'Permanently delete a backup belonging to the selected repository.',
    inputSchema: { id: backupId },
    annotations: { destructiveHint: true },
  }, async ({ id }) => {
    await readBackupFile(id, config);
    await deleteBackup(id);
    return jsonResult({ deleted: true, id });
  });
  server.registerTool('backup_restore', {
    description: 'Restore business sheets from a backup after taking a safety copy, then run migrations.',
    inputSchema: { id: backupId },
    annotations: { destructiveHint: true },
  }, async ({ id }) => {
    await readBackupFile(id, config);
    const safetyBackup = await restoreFromBackup(id, config.spreadsheetId);
    try {
      await runMigrations(config.spreadsheetId);
    } catch (error) {
      return jsonResult({
        restored: true, migrationsCompleted: false, safetyBackup,
        warning: error instanceof Error ? error.message : 'Could not migrate the restored repository.',
      });
    }
    return jsonResult({ restored: true, migrationsCompleted: true, safetyBackup });
  });
  server.registerTool('backup_compare', {
    description: 'Compare a backup to another backup or live business data by stable ID, with bounded details.',
    inputSchema: { a: backupId, b: z.union([z.literal('live'), backupId]), limit: z.number().int().min(0).max(500).default(100) },
    annotations: { readOnlyHint: true },
  }, async ({ a, b, limit }) => {
    await Promise.all([readBackupFile(a, config), ...(b === 'live' ? [] : [readBackupFile(b, config)])]);
    const [left, right] = await Promise.all([
      readBackupSnapshot(a), readBackupSnapshot(b === 'live' ? config.spreadsheetId : b),
    ]);
    return jsonResult({ a, b, ...compareBackupSnapshots(left, right, limit) });
  });
}
