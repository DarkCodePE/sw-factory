import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { startWeb } from '../src/web.ts';
import { AdmissionDb } from '../src/admission/db.ts';
import { ensureSchema } from '../src/scorers.ts';
import { costRateAt } from '../src/attempt-cost.ts';
import { viewerRead } from '../src/web-cli.ts';

const SECRET = 'ghp_' + 'a'.repeat(30);
let dir: string, store: Store, server: ReturnType<typeof startWeb>, key: string, change: string, activity: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fab-t122-'));
  store = new Store(join(dir, 'fabrica.db'));
  const ws = store.createWorkstream({ slug: 'prueba', goal: 'Objetivo', repo: '/ruta/secreta/repo' });
  const c = store.createChange(ws.id, 'Título', 'Descripción');
  change = c.id; activity = store.listActivities({ changeId: c.id })[0]!.id;
  store.event(ws.id, 'info', `nota: ${SECRET}`, c.id);
  mkdirSync(join(dir, 'runs', change), { recursive: true });
  writeFileSync(join(dir, 'runs', change, `${activity}.log`), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `hola ${SECRET}` }] } }) + '\n');
  new AdmissionDb(store).db.query("INSERT INTO adm_questions(id, activity_id, change_id, text, asked_at) VALUES ('q1',?,?,?,'2026-01-01T00:00:00Z')").run(activity, change, `¿usar ${SECRET}?`);
  new AdmissionDb(store).db.query("INSERT INTO adm_questions(id, activity_id, change_id, text, status, asked_at) VALUES ('q2',?,?,'vieja','answered','2026-01-01T00:00:00Z')").run(activity, change);
  ensureSchema(store.db);
  store.db.query(`INSERT INTO scores (id, scorer, profile_digest, scope, subject_activity_id, change_id, workstream_id, round, origin, status, label, score, rationale, created_at)
    VALUES ('s1','calidad','d','implement',?,?,?,0,'manual','done','ok',0.9,?,'2026-01-01T00:00:00Z')`).run(activity, change, ws.id, `razón ${SECRET}`);
  const a = store.getActivity(activity);
  const rate = costRateAt(dir, store.now(), null);
  for (const [id, worker, cost] of [['k1', 'implement', 0.01], ['k2', 'implement', 0.02], ['k3', 'qa', 0.04]] as const) {
    store.beginCostAttempt(a, { id, rate, remote: false, runner: null, adapter: 'fake', legacyCount: 0, worker });
    store.finishCostAttempt(id, { costUsd: cost }, 1000);
  }
  key = store.createApiKey('lector', 'read').key;
  server = startWeb(dir, 0);
});
afterEach(() => { server?.stop(true); store?.close(); rmSync(dir, { recursive: true, force: true }); });
const api = (path: string, init: RequestInit & { auth?: string | null } = {}) => {
  const { auth = key, ...rest } = init;
  return fetch(`http://127.0.0.1:${server.port}/api/v1${path}`, { ...rest, headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}) } });
};
const routes = () => [`/changes/${change}/events`, `/activities/${activity}/transcript`, `/changes/${change}/cost`, '/questions', '/scores?ws=prueba'];

test('T122: cada ruta nueva responde con clave y da 401 sin ella', async () => {
  for (const p of routes()) {
    expect((await api(p)).status).toBe(200);
    expect((await api(p, { auth: null })).status).toBe(401);
  }
});

test('T122: contenido de cada ruta', async () => {
  const j = async (p: string) => (await (await api(p)).json() as any).data;
  expect((await j(`/changes/${change}/events`)).map((e: any) => e.message)).toContain('nota: [REDACTED]');
  expect((await j(`/activities/${activity}/transcript`)).steps[0]).toMatchObject({ kind: 'message' });
  const cost = await j(`/changes/${change}/cost`);
  expect(cost.roles.map((r: any) => [r.role, r.total.total])).toEqual([["implement", 30000], ["qa", 40000]]);
  expect(cost.total.total).toBe(70000);
  expect((await j('/questions')).map((q: any) => q.id)).toEqual(['q1']);
  expect((await j('/scores?ws=prueba'))[0]).toMatchObject({ scorer: 'calidad', score: 0.9 });
});

test('T122: ningún campo redactado aparece y la explicación del score no sale', async () => {
  for (const p of routes()) {
    const t = await (await api(p)).text();
    expect(t).not.toContain(SECRET);
  }
  expect(await (await api(`/activities/${activity}/transcript`)).text()).toContain('[REDACTED]');
  expect(await (await api('/scores?ws=prueba')).text()).not.toContain('razón');
});

test('T122: sin ruta de merge ni de escritura; una clave decide lee lo mismo que una read', async () => {
  for (const m of ['POST', 'PUT', 'DELETE']) for (const p of [...routes(), `/changes/${change}/merge`, `/changes/${change}/pr`]) {
    expect([404, 405]).toContain((await api(p, { method: m })).status);
  }
  expect((await api(`/changes/${change}/merge`)).status).toBe(404);
  const decide = store.createApiKey('decide', 'decide').key;
  for (const p of routes()) expect(await (await api(p, { auth: decide })).text()).toBe(await (await api(p)).text());
});

test('T122: un viewer no recibe el texto libre de las rutas nuevas', async () => {
  const q = await (await api('/questions')).json() as any;
  expect(JSON.stringify(viewerRead('/questions', q.data))).not.toContain('usar');
  const t = await (await api(`/activities/${activity}/transcript`)).json() as any;
  expect(JSON.stringify(viewerRead(`/activities/${activity}/transcript`, t.data))).not.toContain('hola');
  const e = await (await api(`/changes/${change}/events`)).json() as any;
  expect(JSON.stringify(viewerRead(`/changes/${change}/events`, e.data))).not.toContain('REDACTED');
});

test('T122: identificadores inválidos 400 y change inexistente 404', async () => {
  expect((await api('/changes/a%2Fb/events')).status).toBe(400);
  expect((await api('/changes/nada/cost')).status).toBe(404);
  expect((await api('/scores')).status).toBe(400);
});
