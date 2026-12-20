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

// H4: «sin ruta de merge» ya pasaba antes del cambio (es un negativo); esta aserción mira la tabla de rutas y no solo las respuestas.
test('T122: ninguna acción expuesta por la API casa con una ruta de merge o de PR', async () => {
  const { ACTIONS } = await import('../src/web-actions.ts');
  for (const [name, a] of Object.entries(ACTIONS)) {
    if (a.api === false) continue;
    expect(name).not.toMatch(/merge|(^|[^a-z])pr([^a-z]|$)/i); // «pr» como palabra, no dentro de «approve» o «improve»
    for (const p of [`/changes/${change}/merge`, `/changes/${change}/pr`, `/changes/${change}/merge/create`]) expect(a.path.test(p)).toBe(false);
  }
});

// H5 (m10): un workstream ajeno no entra en `?ws=`.
test('T122: /questions?ws= filtra por workstream', async () => {
  const w2 = store.createWorkstream({ slug: 'otra', goal: 'g', repo: '/tmp/otra' });
  const c2 = store.createChange(w2.id, 'Otro', 'd'), a2 = store.listActivities({ changeId: c2.id })[0]!.id;
  new AdmissionDb(store).db.query("INSERT INTO adm_questions(id, activity_id, change_id, text, asked_at) VALUES ('q3',?,?,'ajena','2026-01-02T00:00:00Z')").run(a2, c2.id);
  const ids = async (p: string) => ((await (await api(p)).json() as any).data as any[]).map(q => q.id);
  expect(await ids('/questions?ws=prueba')).toEqual(['q1']);
  expect(await ids('/questions?ws=otra')).toEqual(['q3']);
  expect(await ids('/questions')).toEqual(['q1', 'q3']);
});

// H5 (m11): los eventos de otro change del mismo workstream no entran.
test('T122: los eventos de un change no traen los de otro', async () => {
  const c2 = store.createChange(store.getChange(change).workstreamId, 'Otro', 'd');
  store.event(store.getChange(change).workstreamId, 'info', 'solo del otro', c2.id);
  const msgs = async (id: string) => ((await (await api(`/changes/${id}/events`)).json() as any).data as any[]).map(e => e.message);
  expect(await msgs(change)).not.toContain('solo del otro');
  expect(await msgs(c2.id)).toContain('solo del otro');
});

// H5 (m06): el coste de inferencia de un intento remoto lo declara el runner y no se mide: el rol queda «No medido», no con ese importe.
test('T122: un intento remoto deja el coste del rol en null', async () => {
  const a = store.getActivity(activity);
  store.beginCostAttempt(a, { id: 'k4', rate: costRateAt(dir, store.now(), null), remote: true, runner: 'r1', adapter: 'fake', legacyCount: 0, worker: 'code_review' });
  store.finishCostAttempt('k4', { costUsd: 0.5 }, 1000);
  const cost = (await (await api(`/changes/${change}/cost`)).json() as any).data;
  expect(cost.roles.find((r: any) => r.role === 'code_review').inference.total).toBeNull();
  expect(cost.total.total).toBeNull();
});

// H5 (m09) y H7: sin la tabla `adm_questions` la lista es vacía, y un `ws` inválido o inexistente falla igual con o sin admisión.
test('T122: /questions sin tabla de admisión responde [] y valida ws', async () => {
  store.db.run('DROP TABLE adm_questions');
  expect((await (await api('/questions')).json() as any).data).toEqual([]);
  expect((await api('/questions?ws=nada')).status).toBe(404);
  expect((await api('/questions?ws=a%2Fb')).status).toBe(400);
  expect((await (await api('/questions?ws=prueba')).json() as any).data).toEqual([]);
});

// H5 (m18, m19): sin log no hay transcript; con log truncado se avisa de que está incompleto.
test('T122: transcript sin log o truncado', async () => {
  const c2 = store.createChange(store.getChange(change).workstreamId, 'Otro', 'd'), a2 = store.listActivities({ changeId: c2.id })[0]!.id;
  const sin = (await (await api(`/activities/${a2}/transcript`)).json() as any).data;
  expect(sin).toMatchObject({ available: false, steps: [] });
  mkdirSync(join(dir, 'runs', c2.id), { recursive: true });
  const frame = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hola' }] } });
  writeFileSync(join(dir, 'runs', c2.id, `${a2}.log`), `${frame}\n${'x'.repeat(300_000)}\n`);
  const cortado = (await (await api(`/activities/${a2}/transcript`)).json() as any).data;
  expect(cortado).toMatchObject({ available: true, incomplete: true });
  expect((await (await api(`/activities/${activity}/transcript`)).json() as any).data.incomplete).toBe(false);
});
