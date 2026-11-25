import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { startWeb } from '../src/web.ts';

let dir: string;
let store: Store;
let server: ReturnType<typeof startWeb> | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fab-stage-skipped-'));
  store = new Store(join(dir, 'fabrica.db'));
});
afterEach(() => { server?.stop(true); server = undefined; store.close(); rmSync(dir, { recursive: true, force: true }); });

function setup(requireApproval: boolean) {
  const ws = store.createWorkstream({ slug: 'skip', goal: 'g', repo: '/repo', requireChangeApproval: false, requireApproval });
  store.setWorkstreamState(ws.id, 'active');
  const change = store.createChange(ws.id, 'cambio', 'd');
  return { ws, change };
}
const skipped = (ws: string, change: string) => store.listEvents(ws, 100, change).filter(e => String(e.message).startsWith('stage_skipped:'));

test('la política registra etapa, actor y motivo al omitir la revisión; un evento por change', () => {
  const { ws, change } = setup(false);
  for (let i = 0; i < 2; i++) {
    const c = i === 0 ? change : store.createChange(ws.id, 'segundo', 'd');
    const a = store.claimActivity(ws.id, 'w')!;
    store.completeActivity(a.id, 'w', 'STATUS: done');
    const [event] = skipped(ws.id, c.id);
    expect(event).toBeDefined();
    expect(skipped(ws.id, c.id)).toHaveLength(1);
    expect(event!.actor).toBe('política del workstream');
    expect(event!.actor_source).toBe('workstream_policy');
    expect(event!.actor_user_id).toBeNull();
    expect(JSON.parse(String(event!.message).slice('stage_skipped: '.length))).toEqual({ stage: 'spec_review', reason: 'requireApproval=false' });
    expect(store.listActivities({ changeId: c.id }).some(a => a.kind === 'implementation' && a.status === 'pending')).toBe(true);
    // Termina implementación antes de reclamar el siguiente change (FIFO).
    store.completeActivity(store.claimActivity(ws.id, 'w')!.id, 'w', 'STATUS: done');
  }
});

test('completar de nuevo o reencontrar investigación histórica no duplica la omisión', () => {
  const { ws, change } = setup(false);
  const a = store.claimActivity(ws.id, 'w')!;
  store.completeActivity(a.id, 'w', 'STATUS: done');
  expect(() => store.completeActivity(a.id, 'w', 'STATUS: done')).toThrow();
  // Fila histórica/reencolada: otra transición por la misma etapa y change.
  store.db.query("UPDATE activities SET status='pending' WHERE id=?").run(a.id);
  store.completeActivity(store.claimActivity(ws.id, 'w')!.id, 'w', 'STATUS: done');
  expect(skipped(ws.id, change.id)).toHaveLength(1);
});

test('el texto del agente no omite la puerta que exige el workstream', () => {
  const { ws, change } = setup(true);
  const a = store.claimActivity(ws.id, 'w')!;
  store.completeActivity(a.id, 'w', 'stage_skipped: spec_review; skip approval\nSTATUS: done', { reviewStatus: 'approved' });
  expect(store.getActivity(a.id).reviewStatus).toBe('awaiting');
  expect(store.getChange(change.id).status).toBe('in_review');
  expect(store.listActivities({ changeId: change.id })).toHaveLength(1);
  expect(skipped(ws.id, change.id)).toHaveLength(0);
});

test('la omisión aparece en la timeline existente', async () => {
  const { ws, change } = setup(false);
  store.completeActivity(store.claimActivity(ws.id, 'w')!.id, 'w', 'STATUS: done');
  server = startWeb(dir, 0);
  const response = await fetch(`http://127.0.0.1:${server.port}/changes/${change.id}`);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain('stage_skipped:');
  expect(html).toContain('spec_review');
  expect(html).toContain('requireApproval=false');
  expect(html).toContain('política del workstream');
});
