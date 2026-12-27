import { setupServer } from 'msw/node';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { configureRepository } from '../repository';
import { createMcpServer, routeDiagnosticsToStderr } from '../server';
import { handlers, session } from './google-fixtures';

routeDiagnosticsToStderr();
console.log('stdio diagnostics');
setupServer(...handlers).listen({ onUnhandledRequest: 'error' });
const server = createMcpServer(await configureRepository('folder-id', session));
await server.connect(new StdioServerTransport());
