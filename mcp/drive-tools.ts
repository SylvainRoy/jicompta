import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { SetupConfig } from '@/services/googleSetup';
import {
  DriveScopeError, GoogleRequestError, driveRequest, fileFields, fileId, folderMime,
  nativePrefix, resourceHeaders, scopedDrive, sheetMime, type DriveFile,
} from './drive-scope';
import { jsonResult } from './tool-result';

const maxBytes = 5 * 1024 * 1024;
const docsMime = 'application/vnd.google-apps.document';
const formats = { text: 'text/plain', csv: 'text/csv', pdf: 'application/pdf' };
const bodySchema = z.base64().max(Math.ceil(maxBytes / 3) * 4);
const nameSchema = z.string().min(1).max(255);
const mimeSchema = z.string().regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/)
  .refine((mime) => !mime.toLowerCase().startsWith(nativePrefix), 'Use a non-Google-native MIME type.');

type Cursor = {
  folderId: string; recursive: boolean; queue: string[]; seen: Set<string>; googlePage?: string;
};

function metadataRequest(metadata: object, bytes?: Buffer, mime?: string, keyHeaders?: HeadersInit) {
  const headers = new Headers(keyHeaders);
  if (!bytes) {
    headers.set('Content-Type', 'application/json');
    return { headers, body: JSON.stringify(metadata) };
  }
  const boundary = randomUUID();
  headers.set('Content-Type', `multipart/related; boundary=${boundary}`);
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`),
    bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { headers, body: new Uint8Array(body) };
}

function content(base64: string) {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > maxBytes) throw new Error('Content exceeds the 5 MiB limit.');
  return bytes;
}

async function readBytes(response: Response, limit: number) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('Content exceeds maxBytes.');
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > limit) {
          await reader.cancel();
          throw new Error('Content exceeds maxBytes.');
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  return Buffer.concat(chunks, length);
}

export function registerDriveTools(server: McpServer, config: SetupConfig) {
  const cursors = new Map<string, Cursor>();
  server.registerTool('drive_list', {
    description: 'List files in a repository folder, optionally recursively. Repeat options and pass nextPageToken to continue.',
    inputSchema: {
      folderId: fileId.optional(), recursive: z.boolean().default(false),
      limit: z.number().int().min(1).max(100).default(50), pageToken: z.string().uuid().optional(),
    },
    annotations: { readOnlyHint: true },
  }, async ({ folderId = config.folderComptabiliteId, recursive, limit, pageToken }) => {
    const repositoryId = config.folderComptabiliteId;
    const scope = scopedDrive(repositoryId);
    const cursor = pageToken ? cursors.get(pageToken) : { folderId, recursive, queue: [folderId], seen: new Set<string>() };
    if (!cursor || cursor.folderId !== folderId || cursor.recursive !== recursive) throw new Error('Invalid or expired page token.');
    if (pageToken) cursors.delete(pageToken);
    const files: { entry: DriveFile; targetId: string; targetMimeType: string }[] = [];
    for (let i = 0; cursor.queue.length && files.length < limit && i < 10; i++) {
      const { file: parent, resourceKey } = await scope.folder(cursor.queue[0]);
      cursor.seen.add(parent.id);
      const response = await driveRequest('', {
        q: `'${parent.id}' in parents and trashed=false`,
        fields: `nextPageToken,files(${fileFields})`, includeItemsFromAllDrives: 'true',
        pageSize: String(limit - files.length), orderBy: 'name',
        ...(cursor.googlePage ? { pageToken: cursor.googlePage } : {}),
      }, { headers: resourceHeaders(parent.id, resourceKey) });
      const page = await response.json() as { files?: DriveFile[]; nextPageToken?: string };
      for (const entry of page.files ?? []) {
        if (entry.parents?.length !== 1 || entry.parents[0] !== parent.id) continue;
        try {
          const { file } = await scope.resolve(entry.id, entry);
          files.push({ entry, targetId: file.id, targetMimeType: file.mimeType });
          if (recursive && file.mimeType === folderMime && !cursor.seen.has(file.id)) {
            cursor.seen.add(file.id);
            cursor.queue.push(entry.id);
          }
        } catch (error) {
          if (!(error instanceof DriveScopeError || (error instanceof GoogleRequestError && [403, 404].includes(error.status)))) throw error;
        }
      }
      cursor.googlePage = page.nextPageToken;
      if (!cursor.googlePage) cursor.queue.shift();
    }
    const nextPageToken = cursor.queue.length ? randomUUID() : null;
    if (nextPageToken) {
      if (cursors.size >= 128) cursors.delete(cursors.keys().next().value!);
      cursors.set(nextPageToken, cursor);
    }
    return jsonResult({ files, nextPageToken });
  });

  server.registerTool('drive_get_metadata', {
    description: 'Read Drive metadata, resolving shortcuts to targets inside the repository.',
    inputSchema: { id: fileId }, annotations: { readOnlyHint: true },
  }, async ({ id }) => {
    const { file } = await scopedDrive(config.folderComptabiliteId).resolve(id);
    return jsonResult({ requestedId: id, file });
  });

  server.registerTool('drive_read', {
    description: 'Read a Drive file as base64, or export a Google Doc (text/pdf) or Sheet (csv/pdf).',
    inputSchema: { id: fileId, format: z.enum(['text', 'csv', 'pdf']).optional(), maxBytes: z.number().int().min(1).max(maxBytes).default(maxBytes) },
    annotations: { readOnlyHint: true },
  }, async ({ id, format, maxBytes: limit }) => {
    const { file, resourceKey } = await scopedDrive(config.folderComptabiliteId).resolve(id);
    const options = { headers: resourceHeaders(file.id, resourceKey) };
    let response: Response;
    let mimeType = file.mimeType;
    if (file.mimeType.startsWith(nativePrefix)) {
      if (!format || !((file.mimeType === docsMime && format !== 'csv') || (file.mimeType === sheetMime && format !== 'text'))) {
        throw new Error('Choose text or pdf for Google Docs, csv or pdf for Google Sheets.');
      }
      mimeType = formats[format];
      response = await driveRequest(`/${file.id}/export`, { mimeType }, options);
    } else {
      if (format) throw new Error('format is only for Google Docs and Sheets exports.');
      if (Number(file.size) > limit) throw new Error('Content exceeds maxBytes.');
      response = await driveRequest(`/${file.id}`, { alt: 'media' }, options);
    }
    const bytes = await readBytes(response, limit);
    return jsonResult({ id: file.id, mimeType, size: bytes.length, base64: bytes.toString('base64') });
  });

  server.registerTool('drive_upload', {
    description: 'Create a file with base64 content in a repository folder.',
    inputSchema: { folderId: fileId.optional(), name: nameSchema, mimeType: mimeSchema, description: z.string().optional(), base64: bodySchema },
    annotations: { destructiveHint: false },
  }, async ({ folderId = config.folderComptabiliteId, name, mimeType, description, base64 }) => {
    const { file: parent, resourceKey } = await scopedDrive(config.folderComptabiliteId).folder(folderId);
    const request = metadataRequest({ name, mimeType, description, parents: [parent.id] }, content(base64), mimeType, resourceHeaders(parent.id, resourceKey));
    const response = await driveRequest('', { uploadType: 'multipart', fields: fileFields }, { method: 'POST', ...request }, true);
    return jsonResult({ file: await response.json() });
  });

  server.registerTool('drive_update', {
    description: 'Update file metadata or binary content; moves must stay inside the repository.',
    inputSchema: { id: fileId, name: nameSchema.optional(), description: z.string().optional(), folderId: fileId.optional(), mimeType: mimeSchema.optional(), base64: bodySchema.optional() },
    annotations: { destructiveHint: true },
  }, async ({ id, name, description, folderId, mimeType, base64 }) => {
    const repositoryId = config.folderComptabiliteId;
    const scope = scopedDrive(repositoryId);
    const { file, resourceKey } = await scope.resolve(id);
    if (file.id === repositoryId && folderId !== undefined) throw new Error('Cannot move the repository root.');
    if (file.mimeType.startsWith(nativePrefix) && (base64 !== undefined || mimeType !== undefined)) {
      throw new Error('Google-native file content cannot be replaced here. For Sheets use sheet_write_range or sheet_append.');
    }
    if ([name, description, folderId, mimeType, base64].every((value) => value === undefined)) throw new Error('No update supplied.');
    const params: Record<string, string> = { fields: fileFields };
    let headers = resourceHeaders(file.id, resourceKey);
    if (folderId !== undefined) {
      const { file: destination, resourceKey: destinationKey } = await scope.folder(folderId);
      if (file.parents?.[0] !== destination.id) {
        params.addParents = destination.id;
        params.removeParents = file.parents![0];
      }
      const keys = [headers?.['X-Goog-Drive-Resource-Keys'], resourceHeaders(destination.id, destinationKey)?.['X-Goog-Drive-Resource-Keys']].filter(Boolean);
      if (keys.length) headers = { 'X-Goog-Drive-Resource-Keys': keys.join(',') };
    }
    const bytes = base64 === undefined ? undefined : content(base64);
    if (bytes) params.uploadType = 'multipart';
    const request = metadataRequest({ name, description, mimeType }, bytes, mimeType ?? file.mimeType, headers);
    const response = await driveRequest(`/${file.id}`, params, { method: 'PATCH', ...request }, bytes !== undefined);
    return jsonResult({ file: await response.json() });
  });

  server.registerTool('drive_trash', {
    description: 'Move a file inside the repository to the Drive trash (follows scoped shortcuts).',
    inputSchema: { id: fileId }, annotations: { destructiveHint: true },
  }, async ({ id }) => {
    const repositoryId = config.folderComptabiliteId;
    const { file, resourceKey } = await scopedDrive(repositoryId).resolve(id);
    if (file.id === repositoryId) throw new Error('Cannot trash the repository root.');
    const request = metadataRequest({ trashed: true }, undefined, undefined, resourceHeaders(file.id, resourceKey));
    const response = await driveRequest(`/${file.id}`, { fields: fileFields }, { method: 'PATCH', ...request });
    return jsonResult({ file: await response.json() });
  });
}
