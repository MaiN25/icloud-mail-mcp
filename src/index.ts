import type { Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { assertWriteGuard } from './readOnlyImap.js';

export async function start(env: NodeJS.ProcessEnv = process.env): Promise<Server> {
  const config = loadConfig(env);
  // Refuse to serve at all if the IMAP write guard is not working.
  await assertWriteGuard();
  const { app } = createApp(config);
  return new Promise(resolve => {
    const server = app.listen(config.port, () => {
      console.log(`iCloud Mail MCP server listening on port ${config.port}; MCP endpoint ${config.publicUrl}/mcp`);
      resolve(server);
    });
  });
}

// Runs only as the entry point; test/index.test.ts runs it in a child process, where coverage can't see it.
/* v8 ignore start */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
/* v8 ignore stop */
