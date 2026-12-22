// Authentication, scopes and routing over real HTTP, stopping before any handler reaches a database or a mail server.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { createApp } from './app.js';
import { createAuthorizer } from './auth.js';

const reader = 'reader-test-token-0123456789';
const mail = 'mail-test-token-0123456789';
const server = createApp(createAuthorizer(JSON.stringify({
  reader: { token: reader, scopes: ['archive.read'] },
  mail: { token: mail, scopes: ['mail.read'] },
})), pino({ level: 'silent' }));
let url = '';
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
});
after(() => { server.close(); });

const status = async (method: string, path: string, token?: string) =>
  (await fetch(url + path, { method, headers: token ? { authorization: 'Bearer ' + token } : {} })).status;

test('every route needs a known token', async () => {
  for (const token of [undefined, 'wrong-token-0123456789']) {
    for (const [method, path] of [['GET', '/messages'], ['POST', '/mail/drafts'], ['GET', '/no-such-route']])
      assert.equal(await status(method, path, token), 401, method + ' ' + path);
  }
});

test('a token reaches only the routes of its scopes', async () => {
  const refused = [
    ['GET', '/mail'], ['GET', '/mail/read'], ['GET', '/mail/attachment'], ['POST', '/mail/drafts'],
    ['GET', '/calendar/events'], ['POST', '/calendar/events'], ['PATCH', '/calendar/events/01234567'], ['DELETE', '/calendar/events/01234567'],
    ['GET', '/todos'], ['POST', '/todos'], ['PATCH', '/todos/01234567'], ['POST', '/todos/01234567/done'], ['DELETE', '/todos/01234567'],
  ];
  for (const [method, path] of refused) assert.equal(await status(method, path, reader), 403, method + ' ' + path);
  // reading mail permits neither the archive nor saving drafts
  for (const [method, path] of [['GET', '/messages'], ['GET', '/messages/1/context'], ['GET', '/stats'], ['POST', '/mail/drafts']])
    assert.equal(await status(method, path, mail), 403, method + ' ' + path);
});

test('unknown paths and methods are told apart, with or without a trailing slash', async () => {
  assert.equal(await status('GET', '/notes', reader), 404);
  assert.equal(await status('DELETE', '/messages', reader), 405);
  assert.equal(await status('GET', '/mail/drafts/', mail), 405);
  assert.equal(await status('POST', '/mail/drafts/', mail), 403);
});
