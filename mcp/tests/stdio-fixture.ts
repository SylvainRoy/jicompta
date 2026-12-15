import { setupServer } from 'msw/node';
import { routeDiagnosticsToStderr, serve } from '../server';
import { handlers, session } from './google-fixtures';

routeDiagnosticsToStderr();
console.log('stdio diagnostics');
setupServer(...handlers).listen({ onUnhandledRequest: 'error' });
await serve('folder-id', session);
