import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { clearColumnMapCache } from '@/services/googleSheets';
import type { SetupConfig } from '@/services/googleSetup';
import { loadGoogleSession, openLoginBrowser, SignInRequiredError, startLogin, type GoogleSession } from './oauth';
import { configureRepository } from './repository';
import { jsonResult } from './tool-result';

export function createSignIn(repository: string, config: SetupConfig) {
  const shutdown = new AbortController();
  let resolvedRepository: string | undefined;
  let session: GoogleSession | undefined;
  let pending: Awaited<ReturnType<typeof startLogin>> | undefined;
  let failed: string | undefined;
  let tail = Promise.resolve();

  function schedule<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const next = tail.then(() => {
      shutdown.signal.throwIfAborted();
      signal.throwIfAborted();
      return run();
    });
    tail = next.then(() => {}, () => {});
    return next;
  }

  async function beginLogin(): Promise<string> {
    if (pending) return pending.url;
    const flow = await startLogin(shutdown.signal);
    pending = flow;
    failed = undefined;
    openLoginBrowser(flow.url);
    void flow.completed.then(() => {
      session = undefined;
      pending = undefined;
    }, (error: unknown) => {
      failed = error instanceof Error ? error.message : 'Google sign-in did not complete.';
      pending = undefined;
    });
    return flow.url;
  }

  function signInResult(url: string, required: boolean) {
    const message = 'Google sign-in required. The server tried to open your browser. Ask the user to open this URL if needed, complete sign-in, and then retry.';
    return jsonResult({ status: 'sign_in_required', url, message: `${message} ${url}` }, required);
  }

  function runTool(run: () => Promise<CallToolResult>, signal: AbortSignal): Promise<CallToolResult> {
    return schedule(async () => {
      if (pending) return signInResult(pending.url, true);
      if (failed) {
        const message = failed;
        failed = undefined;
        return jsonResult({ error: message }, true);
      }
      try {
        if (session) {
          await session.getAccessToken();
        } else {
          const nextSession = await loadGoogleSession();
          const nextConfig = await configureRepository(resolvedRepository ?? repository, nextSession);
          resolvedRepository ??= nextConfig.folderComptabiliteId;
          Object.assign(config, nextConfig);
          clearColumnMapCache();
          session = nextSession;
        }
      } catch (error) {
        if (!(error instanceof SignInRequiredError)) throw error;
        session = undefined;
        signal.throwIfAborted();
        return signInResult(await beginLogin(), true);
      }
      signal.throwIfAborted();
      return run();
    }, signal);
  }

  return {
    runTool,
    login: (signal: AbortSignal) => schedule(async () => signInResult(await beginLogin(), false), signal),
    close: () => shutdown.abort(),
  };
}
