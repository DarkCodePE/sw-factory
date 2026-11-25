/**
 * Lecturas de §4.2 que no son listados de la API original (T119c): señales, estado, eventos, automations, puntuaciones, validadores,
 * benchmarks y experimentos. Solo leen (nunca crean esquema) y redactan el texto libre; las comparten `/api/v1` y la CLI remota (`ops/read`).
 */
import { StoreError, type Store } from './store.ts';
import { evidencePath, readEvidence, redact } from './evidence.ts';
import { summarizeSpending, type SpendAttempt } from './metrics.ts';
import { transcriptSteps } from './web-transcript.ts';
import { benchmarkSummary } from './bench.ts';
import { reportExperiment } from './improve.ts';
import { listCandidates } from './improve-auto.ts';

const rd = (s: string | null | undefined): string | null => (s == null ? null : redact(s));
const hasTable = (store: Store, name: string) => store.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
const need = (url: URL, key: string) => { const v = url.searchParams.get(key); if (!v || !/^[\w.-]{1,100}$/.test(v)) throw new StoreError('invalid_input', `falta ?${key}= o no es válido`); return v; };
const idOf = (s: string) => { if (!/^[\w-]+$/.test(s)) throw new StoreError('invalid_input', 'identificador inválido'); return s; };

/** Devuelve `undefined` si la ruta no es de este módulo. */
export function extraRoute(store: Store, url: URL, path: string): unknown {
  if (path === '/signals') return store.listSignals(need(url, 'ws')).map(s => ({ id: s.id, status: s.status, title: rd(s.title), changeId: s.changeId, createdAt: s.createdAt }));
  if (path === '/status') {
    const ws = store.getWorkstream(need(url, 'ws'));
    return { slug: ws.slug, state: ws.state, agent: ws.agent, goal: rd(ws.goal), changes: store.listChanges(ws.id).map(c => {
      const last = store.listActivities({ changeId: c.id }).at(-1);
      return { id: c.id, status: c.status, title: rd(c.title), last: last ? { kind: last.kind, status: last.status, reviewStatus: last.reviewStatus } : null };
    }) };
  }
  if (path === '/events') {
    const raw = url.searchParams.get('limit') ?? '50';
    if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > 200) throw new StoreError('invalid_input', 'limit debe ser un entero entre 1 y 200');
    const change = url.searchParams.get('change') || undefined;
    return store.listEvents(need(url, 'ws'), Number(raw), change && idOf(change)).map(e => ({ at: e.created_at, severity: e.severity, actor: e.actor ?? null, message: rd(String(e.message)) }));
  }
  if (path === '/automations') return store.listAutomations(need(url, 'ws')).map(a => ({ id: a.id, name: a.name, cron: a.cron, enabled: a.enabled, title: rd(a.title) }));
  if (path === '/scores') {
    const ws = store.getWorkstream(need(url, 'ws')), change = url.searchParams.get('change');
    if (!hasTable(store, 'scores')) return [];
    // La explicación deriva de texto no confiable: no sale.
    return store.db.query(`SELECT id, change_id AS changeId, scorer, round, status, label, score FROM scores WHERE workstream_id = ? ${change ? 'AND change_id = ?' : ''} ORDER BY created_at, id`)
      .all(...(change ? [ws.id, idOf(change)] : [ws.id]));
  }
  let m = /^\/validate\/([^/]+)$/.exec(path);
  if (m) {
    const s = store.validationSummary(idOf(m[1]!));
    return JSON.parse(redact(JSON.stringify(s)));
  }
  m = /^\/bench\/([^/]+)$/.exec(path);
  if (m) return JSON.parse(redact(JSON.stringify(benchmarkSummary(store.db, idOf(m[1]!)))));
  if (path === '/improve') return listCandidates(store.db, need(url, 'ws')).map(c => ({ id: c.id, role: c.role, status: c.status, origin: c.origin, createdAt: c.createdAt, finishedAt: c.finishedAt }));
  m = /^\/improve\/([^/]+)$/.exec(path);
  if (m) {
    if (!hasTable(store, 'experiments')) throw new StoreError('not_found', 'experimento no encontrado');
    return { report: redact(reportExperiment(store.db, idOf(m[1]!))) };
  }
  return undefined;
}

/** Lecturas por change/activity de `/api/v1` (T122). Mismas reglas: solo leen, redactan y no dan rutas de escritura. */
export function changeReads(store: Store, url: URL, path: string): unknown {
  if (path === '/scores') return extraRoute(store, url, path);
  if (path === '/questions') {
    // `ws` se valida antes de mirar la tabla: el mismo error da la misma respuesta con o sin admisión.
    const ws = url.searchParams.get('ws') ? store.getWorkstream(need(url, 'ws')).id : null;
    // adm_questions solo existe con admisión: sin la tabla no hay preguntas, y esta ruta no la crea.
    if (!hasTable(store, 'adm_questions')) return [];
    return store.db.query(`SELECT q.id, q.change_id AS changeId, q.activity_id AS activityId, q.text, q.asked_at AS askedAt FROM adm_questions q
      ${ws ? 'JOIN changes c ON c.id = q.change_id WHERE c.workstream_id = ? AND' : 'WHERE'} q.status = 'open' ORDER BY q.asked_at, q.id`)
      .all(...(ws ? [ws] : [])).map(r => { const { text, ...q } = r as { text: string }; return { ...q, question: rd(text) }; });
  }
  const m = /^\/(changes|activities)\/([^/]+)\/(events|transcript|cost)$/.exec(path);
  if (!m || (m[1] === 'activities') !== (m[3] === 'transcript')) return undefined;
  const id = idOf(m[2]!);
  if (m[3] === 'events') {
    const c = store.getChange(id);
    return store.listEvents(c.workstreamId, 200, c.id).map(e => ({ at: e.created_at, severity: e.severity, actor: e.actor ?? null, message: rd(String(e.message)) }));
  }
  if (m[3] === 'cost') {
    const c = store.getChange(id);
    // Rol atribuido al intento; sin atribución (filas anteriores) queda en «sin rol». Sin intentos todo es null: no medido, nunca 0.
    const attempts = store.listCostAttempts([c.id]).map((a): SpendAttempt => ({ ...a, inferenceMicroUsd: a.inferenceBasis === 'runner_declared' ? null : a.inferenceMicroUsd }));
    const roles = [...new Set(attempts.map(a => a.worker ?? null))].sort().map(role => ({ role, ...summarizeSpending(attempts.filter(a => (a.worker ?? null) === role)) }));
    return { changeId: c.id, roles, ...summarizeSpending(attempts) };
  }
  const a = store.getActivity(id);
  let log = null;
  try { log = store.stateDir ? readEvidence(store.stateDir, evidencePath(a.changeId, `${a.id}.log`)) : null; } catch { /* ruta insegura o ilegible: sin transcript */ }
  const { steps, incomplete } = transcriptSteps(log?.claudeFrames ?? []);
  return { activityId: a.id, available: steps.length > 0, incomplete: !!log?.claudeIncomplete || incomplete,
    steps: steps.map(s => ({ kind: s.kind, title: rd(s.title), text: rd(s.text) })) };
}
