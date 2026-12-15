import { checkExistingSetupById, type SetupConfig } from '@/services/googleSetup';
import { setServiceRuntime } from '@/services/runtime';
import type { GoogleSession } from './oauth';

const driveFiles = 'https://www.googleapis.com/drive/v3/files';
const folderMime = 'application/vnd.google-apps.folder';

async function resolveFolderId(repository: string, getAccessToken: GoogleSession['getAccessToken']): Promise<string> {
  const headers = { Authorization: `Bearer ${await getAccessToken()}` };
  if (/^[\w-]+$/.test(repository)) {
    const response = await fetch(`${driveFiles}/${repository}?fields=id,mimeType,trashed&supportsAllDrives=true`, { headers });
    if (response.ok) {
      const { id, mimeType, trashed } = await response.json();
      if (typeof id === 'string' && mimeType === folderMime && !trashed) return id;
    } else if (response.status !== 404 && response.status !== 400) {
      throw new Error(`Drive folder lookup failed (HTTP ${response.status}).`);
    }
  }

  const escaped = repository.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const query = new URLSearchParams({
    q: `name='${escaped}' and mimeType='${folderMime}' and trashed=false`,
    fields: 'nextPageToken,files(id)',
    pageSize: '2',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  let id: string | undefined;
  let pageToken: string | undefined;
  do {
    if (pageToken) query.set('pageToken', pageToken);
    const response = await fetch(`${driveFiles}?${query}`, { headers });
    if (!response.ok) throw new Error(`Drive folder search failed (HTTP ${response.status}).`);
    const { files, nextPageToken }: { files?: { id: string }[]; nextPageToken?: string } = await response.json();
    for (const file of files ?? []) {
      if (id) throw new Error('More than one Drive folder matches this name. Use the folder ID instead.');
      id = file.id;
    }
    pageToken = nextPageToken;
  } while (pageToken);

  if (!id) throw new Error('No Drive folder matches this repository name or ID.');
  return id;
}

export async function configureRepository(repository: string, session: GoogleSession): Promise<SetupConfig> {
  const folderId = await resolveFolderId(repository, session.getAccessToken);
  let config: SetupConfig | null = null;
  setServiceRuntime({
    getAccessToken: session.getAccessToken,
    loadConfig: () => config,
    journalIdentity: () => ({ utilisateur: session.email, appareil: 'MCP' }),
    verifyEnvironmentAccess: async () => {},
  });
  try {
    config = await checkExistingSetupById(folderId);
    if (!config) throw new Error('This folder does not contain a complete JiCompta repository.');
    return config;
  } catch (error) {
    setServiceRuntime(undefined);
    throw error;
  }
}
