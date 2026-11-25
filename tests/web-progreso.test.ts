import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { startWeb } from '../src/web.ts';

// T120: contador n/m en la cabecera del change y en la tarjeta de la bandeja.
let dir: string, store: Store, server: ReturnType<typeof startWeb>, change: string;
const req = (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`).then(r => r.text());
const add = (status: string, validator: string | null = null, review: string | null = null) => {
  const c = store.getChange(change);
  store.db.query(`INSERT INTO activities (id, workstream_id, change_id, kind, status, review_status, validator, created_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run(crypto.randomUUID(), c.workstreamId, change, 'validate', status, review, validator, '2026-01-01T00:00:00.000Z');
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fab-progreso-'));
  store = new Store(join(dir, 'fabrica.db'));
  const ws = store.createWorkstream({ slug: 'prueba', goal: 'g', repo: '/repo' });
  change = store.createChange(ws.id, 'Con progreso', 'd').id;
  store.db.query('DELETE FROM activities WHERE change_id=?').run(change);
  server = startWeb(dir, 0);
});
afterEach(() => { server?.stop(true); store?.close(); rmSync(dir, { recursive: true, force: true }); });

test('5 activities, 2 completadas: cabecera y tarjeta muestran 2/5 y la activity en curso', async () => {
  add('completed'); add('completed'); add('in_progress', 'tests'); add('pending'); add('pending', null, 'awaiting');
  expect(await req(`/changes/${change}`)).toContain('Progreso: <strong>2/5 · en curso: tests</strong>');
  expect(await req('/')).toContain('<span class="progress">2/5 · en curso: tests</span>');
});

test('una activity cancelada no cuenta en el total', async () => {
  add('completed'); add('completed'); add('pending'); add('canceled'); add('canceled'); add('pending', null, 'awaiting');
  const page = await req(`/changes/${change}`);
  expect(page).toContain('<strong>2/4</strong>'); expect(page).not.toContain('2/6');
  expect(await req('/')).toContain('>2/4<');
});
