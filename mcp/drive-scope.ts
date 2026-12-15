import { z } from 'zod';
import { getServiceAccessToken } from '@/services/runtime';

export const fileId = z.string().regex(/^[\w-]+$/);
export const folderMime = 'application/vnd.google-apps.folder';
export const sheetMime = 'application/vnd.google-apps.spreadsheet';
const shortcutMime = 'application/vnd.google-apps.shortcut';
export const nativePrefix = 'application/vnd.google-apps.';
export const fileFields = 'id,name,mimeType,parents,trashed,description,size,createdTime,modifiedTime,webViewLink,shortcutDetails';

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  trashed?: boolean;
  size?: string;
  shortcutDetails?: { targetId: string; targetResourceKey?: string };
}

export class GoogleRequestError extends Error {
  constructor(service: string, readonly status: number) {
    super(`${service} request failed (HTTP ${status}).`);
  }
}

export async function googleRequest(service: string, url: string, init: RequestInit = {}) {
  const token = await getServiceAccessToken();
  if (!token) throw new Error('Not authenticated.');
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(url, { ...init, headers });
  if (!response.ok) throw new GoogleRequestError(service, response.status);
  return response;
}

export function driveRequest(path: string, params: Record<string, string>, init?: RequestInit, upload = false) {
  const base = upload ? 'https://www.googleapis.com/upload/drive/v3/files' : 'https://www.googleapis.com/drive/v3/files';
  const query = new URLSearchParams(params);
  if (!path.endsWith('/export')) query.set('supportsAllDrives', 'true');
  return googleRequest('Drive', `${base}${path}?${query}`, init);
}

export class DriveScopeError extends Error {}

export function resourceHeaders(id: string, key?: string) {
  return key ? { 'X-Goog-Drive-Resource-Keys': `${id}/${fileId.parse(key)}` } : undefined;
}

export function scopedDrive(repositoryId: string) {
  fileId.parse(repositoryId);
  const fetched = new Map<string, Promise<DriveFile>>();
  function metadata(id: string, key?: string): Promise<DriveFile> {
    fileId.parse(id);
    if (!fetched.has(id)) {
      fetched.set(id, driveRequest(`/${id}`, { fields: fileFields }, { headers: resourceHeaders(id, key) })
        .then(async (response): Promise<DriveFile> => {
          const file = await response.json() as DriveFile;
          if (file.id !== id || typeof file.mimeType !== 'string') throw new DriveScopeError('Invalid Drive metadata.');
          return file;
        }));
    }
    return fetched.get(id)!;
  }

  async function checkAncestry(file: DriveFile) {
    const visited = new Set<string>();
    let current = file;
    for (;;) {
      if (current.trashed || visited.has(current.id)) throw new DriveScopeError('Invalid or trashed Drive ancestry.');
      if (current.id === repositoryId && current.mimeType === folderMime) return;
      visited.add(current.id);
      if (current.parents?.length !== 1) throw new DriveScopeError('File is outside the selected repository.');
      current = await metadata(current.parents[0]);
      if (current.mimeType !== folderMime) throw new DriveScopeError('Invalid Drive parent.');
    }
  }

  async function resolve(id: string, listed?: DriveFile) {
    const shortcuts = new Set<string>();
    let file = listed ?? await metadata(id);
    let resourceKey: string | undefined;
    for (;;) {
      await checkAncestry(file);
      if (file.mimeType !== shortcutMime) return { file, resourceKey };
      if (!file.shortcutDetails || shortcuts.has(file.id)) throw new DriveScopeError('Invalid or cyclic Drive shortcut.');
      shortcuts.add(file.id);
      resourceKey = file.shortcutDetails.targetResourceKey;
      file = await metadata(file.shortcutDetails.targetId, resourceKey);
    }
  }

  async function folder(id: string) {
    const resolved = await resolve(id);
    if (resolved.file.mimeType !== folderMime) throw new Error('The destination must be a Drive folder.');
    return resolved;
  }

  return { resolve, folder };
}
