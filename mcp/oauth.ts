import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import { GOOGLE_SCOPES } from '@/constants';
import { loadClientCredentials, loadRefreshToken, saveRefreshToken } from './credentials';

const scopes = [...GOOGLE_SCOPES, 'https://www.googleapis.com/auth/userinfo.email'];
const host = '127.0.0.1';
const callbackPath = '/oauth/callback';

async function createClient() {
  const { client_id, client_secret } = await loadClientCredentials();
  return new OAuth2Client({ clientId: client_id, clientSecret: client_secret });
}

export async function login(): Promise<void> {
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
        res.end('Authorization received. Return to the terminal to finish.');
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
  let code: string;
  try {
    const url = client.generateAuthUrl({
      redirect_uri: redirectUri,
      scope: scopes,
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: CodeChallengeMethod.S256,
    });
    console.error(`Open this URL in your browser to authorize JiCompta MCP:\n${url}`);
    code = await authorizationCode;
  } finally {
    clearTimeout(timeout);
    server.close();
  }

  const { tokens } = await client.getToken({ code, codeVerifier, redirect_uri: redirectUri }).catch(() => {
    throw new Error('Could not exchange the authorization code. Verify the Desktop OAuth client and run login again.');
  });
  if (!tokens.refresh_token) throw new Error('Google did not return a refresh token. Run login again.');
  const granted = new Set(tokens.scope?.split(' '));
  if (scopes.some((scope) => !granted.has(scope))) throw new Error('Grant all requested Google permissions and run login again.');
  await saveRefreshToken(tokens.refresh_token);
  console.error('JiCompta MCP login saved.');
}

export interface GoogleSession {
  getAccessToken: () => Promise<string>;
  email: string;
}

export async function loadGoogleSession(): Promise<GoogleSession> {
  const client = await createClient();
  client.setCredentials({ refresh_token: await loadRefreshToken() });
  const getAccessToken = async () => {
    try {
      const { token } = await client.getAccessToken();
      if (token) return token;
    } catch {
      // Do not forward OAuth client errors; they may contain credentials.
    }
    throw new Error('Could not refresh the Google session. Run login again.');
  };
  const token = await getAccessToken();
  const response = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error('Could not identify the Google account. Run login again.');
  const { email } = await response.json();
  if (typeof email !== 'string' || !email) throw new Error('Google did not return an email for this account.');
  return { getAccessToken, email };
}
