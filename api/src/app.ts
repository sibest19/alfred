// The API's routes: each with its method, path and scope. Every request but /health needs a configured bearer token
// and the route's scope, checked here before any handler runs.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { sql } from '@alfred/db';
import { chats, contacts, context, messages, readArchiveAttachment, stats } from './archive/archive.js';
import type { createAuthorizer, Scope } from './auth.js';
import { createEvent, deleteEvent, listEvents, updateEvent } from './calendar/calendar.js';
import { HttpError, readJson, type Query } from './http.js';
import { createDraft } from './mail/draft.js';
import { readMail, readMailAttachment, searchMail } from './mail/mail.js';
import { createTodo, deleteTodo, doneTodo, listTodos, updateTodo } from './calendar/todos.js';

// --- routing ---

type Handler = (req: IncomingMessage, q: Query, id: string) => Promise<unknown>;
const routes: [string, RegExp, Scope, Handler][] = [
  ['GET', /^\/messages$/, 'archive.read', (_r, q) => messages(q)],
  ['GET', /^\/messages\/(\d+)\/context$/, 'archive.read', (_r, q, id) => context(id, q)],
  ['GET', /^\/messages\/(\d+)\/attachment$/, 'archive.read', (_r, q, id) => readArchiveAttachment(id, q)],
  ['GET', /^\/stats$/, 'archive.read', (_r, q) => stats(q)],
  ['GET', /^\/chats$/, 'archive.read', (_r, q) => chats(q)],
  ['GET', /^\/contacts$/, 'archive.read', (_r, q) => contacts(q)],
  ['POST', /^\/mail\/drafts$/, 'mail.drafts', async (r) => createDraft(await readJson(r))],
  ['GET', /^\/mail$/, 'mail.read', (_r, q) => searchMail(q)],
  ['GET', /^\/mail\/read$/, 'mail.read', (_r, q) => readMail(q)],
  ['GET', /^\/mail\/attachment$/, 'mail.read', (_r, q) => readMailAttachment(q)],
  ['GET', /^\/calendar\/events$/, 'calendar.read', (_r, q) => listEvents(q)],
  ['POST', /^\/calendar\/events$/, 'calendar.create', async (r) => createEvent(await readJson(r))],
  ['PATCH', /^\/calendar\/events\/([0-9a-f]{8})$/, 'calendar.update', async (r, _q, id) => updateEvent(id, await readJson(r))],
  ['DELETE', /^\/calendar\/events\/([0-9a-f]{8})$/, 'calendar.delete', (_r, q, id) => deleteEvent(id, q)],
  ['GET', /^\/todos$/, 'todos.read', (_r, q) => listTodos(q)],
  ['POST', /^\/todos$/, 'todos.manage', async (r) => createTodo(await readJson(r))],
  ['PATCH', /^\/todos\/([0-9a-f]{8})$/, 'todos.manage', async (r, _q, id) => updateTodo(id, await readJson(r))],
  ['POST', /^\/todos\/([0-9a-f]{8})\/done$/, 'todos.manage', (_r, _q, id) => doneTodo(id)],
  ['DELETE', /^\/todos\/([0-9a-f]{8})$/, 'todos.manage', (_r, _q, id) => deleteTodo(id)],
];

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

// Which credential made each request, by name, for the request log: an audit trail of the API's writes
const callers = new WeakMap<IncomingMessage, string>();

async function handle(authorize: ReturnType<typeof createAuthorizer>, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://api');
  if (url.pathname === '/health') {
    await sql`SELECT 1`;
    return send(res, 200, { ok: true });
  }
  const caller = authorize(req.headers.authorization);
  if (!caller) return send(res, 401, { error: 'missing or wrong bearer token' });
  callers.set(req, caller.name);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  let methodMismatch = false;
  for (const [method, pattern, scope, handler] of routes) {
    const m = pattern.exec(path);
    if (!m) continue;
    if (method !== req.method) {
      methodMismatch = true;
      continue;
    }
    if (!caller.scopes.has(scope)) return send(res, 403, { error: 'token does not permit this operation' });
    return send(res, method === 'POST' && ['/calendar/events', '/todos'].includes(path) ? 201 : 200, await handler(req, url.searchParams, m[1] ?? ''));
  }
  send(res, methodMismatch ? 405 : 404, { error: methodMismatch ? 'method not allowed' : 'not found' });
}

/** The server, not yet listening. */
export function createApp(authorize: ReturnType<typeof createAuthorizer>, log: Logger) {
  return createServer((req, res) => {
    const started = Date.now();
    handle(authorize, req, res)
      .catch((err) => {
        if (err instanceof HttpError) return send(res, err.status, { error: err.message });
        log.error({ err, method: req.method, url: req.url?.split('?')[0] }, 'request failed');
        send(res, 500, { error: 'internal error' });
      })
      .finally(() => {
        if (req.url !== '/health') {
          log.info({ method: req.method, path: req.url?.split('?')[0], caller: callers.get(req), status: res.statusCode, ms: Date.now() - started }, 'request');
        }
      });
  });
}
