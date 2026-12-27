import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AsyncEntry } from '@napi-rs/keyring';
import { z } from 'zod';

const configDir = join(homedir(), '.config', 'jicompta-mcp');
const sessionFile = join(configDir, 'session');
const clientSchema = z.object({ client_id: z.string().min(1), client_secret: z.string().min(1) });

export async function loadClientCredentials() {
  const { JICOMPTA_GOOGLE_CLIENT_ID, JICOMPTA_GOOGLE_CLIENT_SECRET } = process.env;
  if (JICOMPTA_GOOGLE_CLIENT_ID !== undefined || JICOMPTA_GOOGLE_CLIENT_SECRET !== undefined) {
    const parsed = clientSchema.safeParse({
      client_id: JICOMPTA_GOOGLE_CLIENT_ID,
      client_secret: JICOMPTA_GOOGLE_CLIENT_SECRET,
    });
    if (!parsed.success) throw new Error('Set both JICOMPTA_GOOGLE_CLIENT_ID and JICOMPTA_GOOGLE_CLIENT_SECRET.');
    return parsed.data;
  }

  try {
    const raw: unknown = JSON.parse(await readFile(join(configDir, 'oauth-client.json'), 'utf8'));
    return z.object({ installed: clientSchema }).parse(raw).installed;
  } catch {
    throw new Error('Provide a Google Desktop OAuth client in ~/.config/jicompta-mcp/oauth-client.json or via environment variables.');
  }
}

async function encryptionKey(create: boolean): Promise<Buffer> {
  try {
    const entry = new AsyncEntry('jicompta-mcp', 'session-key', { linux: { store: 'secret-service' } });
    const existing = await entry.getPassword();
    if (existing) {
      const key = Buffer.from(existing, 'base64');
      if (key.length !== 32) throw new Error('Invalid key');
      return key;
    }
    if (!create) throw new Error('Missing key');
    const key = randomBytes(32);
    await entry.setPassword(key.toString('base64'));
    return key;
  } catch {
    throw new Error('Cannot access the JiCompta MCP encryption key. Unlock your OS credential store and run login if needed.');
  }
}

export async function saveRefreshToken(token: string): Promise<void> {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await encryptionKey(true), nonce);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const temp = join(configDir, `session-${randomUUID()}`);
  try {
    await writeFile(temp, Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]), { mode: 0o600, flag: 'wx' });
    await rename(temp, sessionFile);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function loadRefreshToken(): Promise<string> {
  const stored = await readFile(sessionFile).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new MissingSessionError();
    throw new Error('Cannot read the JiCompta MCP session file. Check its permissions.');
  });
  const key = await encryptionKey(false);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, stored.subarray(0, 12));
    decipher.setAuthTag(stored.subarray(12, 28));
    return Buffer.concat([decipher.update(stored.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Could not decrypt the JiCompta MCP session. Run login again.');
  }
}

export class MissingSessionError extends Error {
  constructor() {
    super('No readable JiCompta MCP session. Run the login command first.');
  }
}
