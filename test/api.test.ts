import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import { createApp, type AppOptions } from '../src/app.js';
import { AuthService } from '../src/auth.js';
import { openDatabase } from '../src/database.js';

const password = 'correct horse battery';

async function startServer(options?: AppOptions) {
  const db = openDatabase(':memory:');
  const server = createApp(db, options).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;

  const request = async (method: string, path: string, body?: unknown, token?: string) => {
    const response = await fetch(url + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => {
        db.close();
        resolve();
      });
      server.closeAllConnections();
    });
  return { request, close };
}

let api: Awaited<ReturnType<typeof startServer>>;
before(async () => {
  api = await startServer({ authRequestsPerMinute: 1000 });
});
after(() => api.close());

async function newUser(): Promise<string> {
  const { body } = await api.request('POST', '/auth/register', { email: `${randomUUID()}@example.com`, password });
  return body.token;
}

const note = (overrides = {}) => ({ id: randomUUID(), title: 'Milk', body: '', deleted: false, baseRevision: 0, ...overrides });
const push = (token: string, ...changes: object[]) => api.request('POST', '/sync', { changes }, token);
const pull = (token: string, query = '') => api.request('GET', `/sync${query}`, undefined, token);

test('registers, rejects duplicates and logs in regardless of email case', async () => {
  const email = `${randomUUID()}@example.com`;
  assert.equal((await api.request('POST', '/auth/register', { email, password })).status, 201);
  assert.equal((await api.request('POST', '/auth/register', { email: email.toUpperCase(), password })).status, 409);
  assert.equal((await api.request('POST', '/auth/login', { email: email.toUpperCase(), password })).status, 200);
  assert.equal((await api.request('POST', '/auth/login', { email, password: 'wrong password' })).status, 401);
  assert.equal((await api.request('POST', '/auth/login', { email: 'nobody@example.com', password })).status, 401);
});

test('requires a valid token, and logout ends the session', async () => {
  assert.equal((await api.request('GET', '/sync')).status, 401);
  assert.equal((await pull('not-a-token')).status, 401);
  const token = await newUser();
  assert.equal((await pull(token)).status, 200);
  assert.equal((await api.request('POST', '/auth/logout', undefined, token)).status, 204);
  assert.equal((await pull(token)).status, 401);
});

test('sessions expire', async () => {
  const db = openDatabase(':memory:');
  let now = 0;
  const auth = new AuthService(db, () => now);
  const token = await auth.register('a@example.com', password);
  assert.ok(token);
  assert.equal(auth.userIdFor(token), 1);
  now = 31 * 24 * 60 * 60 * 1000;
  assert.equal(auth.userIdFor(token), null);
  db.close();
});

test('a second device receives only what changed since its cursor', async () => {
  const token = await newUser();
  const first = note();
  await push(token, first, note({ title: 'Eggs' }));
  const initial = await pull(token);
  assert.deepEqual(initial.body.notes.map((n: { title: string }) => n.title), ['Milk', 'Eggs']);

  await push(token, { ...first, deleted: true, baseRevision: 1 });
  const next = await pull(token, `?cursor=${initial.body.cursor}`);
  assert.equal(next.body.notes.length, 1);
  assert.equal(next.body.notes[0].id, first.id);
  assert.equal(next.body.notes[0].deleted, true);
});

test('pages through changes', async () => {
  const token = await newUser();
  await push(token, note({ title: 'a' }), note({ title: 'b' }), note({ title: 'c' }));
  const one = (await pull(token, '?limit=2')).body;
  assert.equal(one.notes.length, 2);
  assert.equal(one.hasMore, true);
  const two = (await pull(token, `?limit=2&cursor=${one.cursor}`)).body;
  assert.deepEqual([two.notes[0].title, two.hasMore], ['c', false]);
});

test('a stale edit is a conflict and does not overwrite newer text', async () => {
  const token = await newUser();
  const original = note();
  await push(token, original);
  await push(token, { ...original, title: 'Phone edit', baseRevision: 1 });
  const { body } = await push(token, { ...original, title: 'Tablet edit', baseRevision: 1 });
  assert.equal(body.results[0].status, 'conflict');
  assert.equal(body.results[0].current.title, 'Phone edit');
  assert.equal((await pull(token)).body.notes[0].title, 'Phone edit');
});

test('resending the same change is safe', async () => {
  const token = await newUser();
  const change = note();
  const first = await push(token, change);
  assert.deepEqual((await push(token, change)).body, first.body);
});

test('users cannot see or change each other\'s notes', async () => {
  const [alice, bob] = [await newUser(), await newUser()];
  const shared = note({ title: 'Private' });
  await push(alice, shared);
  assert.deepEqual((await pull(bob)).body.notes, []);
  await push(bob, { ...shared, title: 'Other' });
  assert.equal((await pull(alice)).body.notes[0].title, 'Private');
});

test('rejects invalid input', async () => {
  const token = await newUser();
  assert.equal((await push(token, note({ id: 'nope' }))).status, 400);
  assert.equal((await api.request('POST', '/sync', '{bad json', token)).status, 400);
  assert.equal((await api.request('POST', '/auth/register', { email: 'x', password: 'short' })).status, 400);
  assert.equal((await pull(token, '?cursor=-1')).status, 400);
  assert.equal((await api.request('GET', '/missing')).status, 404);
});

test('limits repeated login attempts', async () => {
  const limited = await startServer({ authRequestsPerMinute: 2 });
  const attempt = () => limited.request('POST', '/auth/login', { email: 'a@example.com', password });
  assert.deepEqual([(await attempt()).status, (await attempt()).status, (await attempt()).status], [401, 401, 429]);
  await limited.close();
});
