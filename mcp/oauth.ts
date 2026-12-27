import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import { GOOGLE_SCOPES } from '@/constants';
import { loadClientCredentials, loadRefreshToken, MissingSessionError, saveRefreshToken } from './credentials';

const scopes = [...GOOGLE_SCOPES, 'https://www.googleapis.com/auth/userinfo.email'];
const host = '127.0.0.1';
const callbackPath = '/oauth/callback';

async function createClient() {
  const { client_id, client_secret } = await loadClientCredentials();
  return new OAuth2Client({ clientId: client_id, clientSecret: client_secret });
}

export class SignInRequiredError extends Error {}

function oauthErrorCode(error: unknown) {
  return (error as { response?: { data?: { error?: string } } } | null)?.response?.data?.error;
}

export async function startLogin(signal?: AbortSignal) {
  const client = await createClient();
  const state = randomBytes(32).toString('hex');
  const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
  if (!codeChallenge) throw new Error('Could not generate an OAuth PKCE challenge.');
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const authorizationCode = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  const server = createServer((req, res) => {
    const url = new URL(`http://${host}/${(req.url ?? '/').slice(1)}`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    if (req.method !== 'GET' || url.pathname !== callbackPath) {
      res.writeHead(404).end();
    } else if (url.searchParams.get('state') !== state) {
      res.writeHead(400).end('Invalid OAuth state.');
    } else {
      const code = url.searchParams.get('code');
      if (!code || url.searchParams.has('error')) {
        res.writeHead(400).end('Google authorization failed or was cancelled.');
        rejectCode(new Error('Google authorization failed or was cancelled.'));
      } else {
        res.end('Authorization received. Return to your MCP client or terminal.');
        resolveCode(code);
      }
    }
  });
  const listening = once(server, 'listening');
  server.listen(0, host);
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Could not bind an OAuth loopback port.');
  }
  const redirectUri = `http://${host}:${address.port}${callbackPath}`;
  const timeout = setTimeout(() => rejectCode(new Error('Google authorization timed out.')), 5 * 60_000);
  const cancel = () => rejectCode(new Error('Google authorization cancelled.'));
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const completed = authorizationCode.finally(() => {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
    server.close();
  }).then(async (code) => {
    const { tokens } = await client.getToken({ code, codeVerifier, redirect_uri: redirectUri }).catch(() => {
      throw new Error('Could not exchange the authorization code. Verify the Desktop OAuth client and try login again.');
    });
    if (!tokens.refresh_token) throw new Error('Google did not return a refresh token. Try login again.');
    if (scopes.some((scope) => !tokens.scope?.split(' ').includes(scope))) {
      throw new Error('Grant all requested Google permissions and try login again.');
    }
    signal?.throwIfAborted();
    await saveRefreshToken(tokens.refresh_token);
  });
  // The caller receives the completion separately from the URL.
  void completed.catch(() => {});
  try {
    const url = client.generateAuthUrl({
      redirect_uri: redirectUri,
      scope: scopes,
      access_type: 'offline',
      prompt: 'consent select_account',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: CodeChallengeMethod.S256,
    });
    return { url, completed };
  } catch (error) {
    cancel();
    throw error;
  }
}

export function openLoginBrowser(url: string) {
  const [command, ...args] = process.platform === 'darwin' ? ['open', url]
    : process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
      : ['xdg-open', url];
  try {
    const opener = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
    opener.on('error', () => {});
    opener.unref();
  } catch {
    // The tool response includes the URL even when no desktop browser is available.
  }
}

export async function login(): Promise<void> {
  const { url, completed } = await startLogin();
  console.error(`Open this URL in your browser to authorize JiCompta MCP:\n${url}`);
  await completed;
  console.error('JiCompta MCP login saved.');
}

export interface GoogleSession {
  getAccessToken: () => Promise<string>;
  email: string;
}

export async function loadGoogleSession(): Promise<GoogleSession> {
  const client = await createClient();
  const refreshToken = await loadRefreshToken().catch((error: unknown) => {
    if (error instanceof MissingSessionError) throw new SignInRequiredError(error.message);
    throw error;
  });
  client.setCredentials({ refresh_token: refreshToken });
  let checkedToken: string | undefined;
  const getAccessToken = async () => {
    try {
      const { token } = await client.getAccessToken();
      if (!token) throw new SignInRequiredError('Google returned no usable access token.');
      if (token !== checkedToken) {
        const granted = client.credentials.scope?.split(' ') ?? (await client.getTokenInfo(token)).scopes;
        if (scopes.some((scope) => !granted.includes(scope))) {
          throw new SignInRequiredError('Google sign-in is missing one or more required permissions.');
        }
        checkedToken = token;
      }
      return token;
    } catch (error) {
      if (error instanceof SignInRequiredError) throw error;
      if (['invalid_grant', 'invalid_token', 'insufficient_scope'].includes(oauthErrorCode(error) ?? '')) {
        throw new SignInRequiredError('Google sign-in has expired or been revoked.');
      }
      // Do not forward OAuth client errors; they may contain credentials.
      throw new Error('Could not refresh the Google session. Try again or use the login tool.');
    }
  };
  const token = await getAccessToken();
  const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401 || response.status === 403) throw new SignInRequiredError('Could not authorize the Google account.');
  if (!response.ok) throw new Error('Could not identify the Google account. Try again.');
  const { email } = await response.json();
  if (typeof email !== 'string' || !email) throw new Error('Google did not return an email for this account.');
  return { getAccessToken, email };
}
