// HTTP API over the archive, mail, calendars and to-dos, for an agent that shouldn't hold database credentials.
// Its own service and container, so a restart never touches the WhatsApp session.
// Reads the archive, saves unsent mail drafts and writes calendar events (iCloud, Radicale) and to-dos (Radicale).
import { pino } from 'pino';
import { sql } from '@alfred/db';
import { createApp } from './app.js';
import { createAuthorizer } from './auth.js';
import { config } from './config.js';
import { tz } from './http.js';

const log = pino({ level: config.logLevel });
let authorize: ReturnType<typeof createAuthorizer>;
try { authorize = createAuthorizer(config.apiScopedTokens); }
catch (err) {
  log.fatal(err instanceof Error ? err.message : 'Invalid API authorization configuration');
  process.exit(1);
}

const server = createApp(authorize, log);
server.listen(config.httpPort, () => log.info({ port: config.httpPort, timezone: tz }, 'api listening'));

const shutdown = () => {
  server.close();
  void sql.end({ timeout: 5 }).then(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
