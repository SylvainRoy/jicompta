import { loadGoogleSession, login } from './oauth';
import { routeDiagnosticsToStderr, serve } from './server';

routeDiagnosticsToStderr();

async function main() {
  const [argument, ...extra] = process.argv.slice(2);
  if (!argument?.trim() || argument.startsWith('-') || extra.length) {
    throw new Error('Usage: jicompta-mcp <Drive folder ID or name> | login');
  }
  if (argument === 'login') {
    await login();
  } else {
    await serve(argument.trim(), await loadGoogleSession());
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'JiCompta MCP startup failed.');
  process.exitCode = 1;
});
