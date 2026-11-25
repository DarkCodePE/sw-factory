import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { costRateAt } from '../src/attempt-cost.ts';
import { calculateMetrics, prSize } from '../src/metrics.ts';
import { metricsPage } from '../src/web-metrics.ts';
import { handleKey, newTuiState, render, stripAnsi } from '../src/tui.ts';

let dir: string, store: Store, ws: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fab-t123-'));
  store = new Store(join(dir, 'fabrica.db'));
  ws = store.createWorkstream({ slug: 'demo', goal: 'g', repo: '/tmp/demo' }).id;
  store.setWorkstreamState(ws, 'active');
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const diff = (lines: number) => `diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1,${lines} @@\n${Array.from({ length: lines }, (_, i) => `+l${i}`).join('\n')}\n`;
function change(title: string, lines: number | null, costUsd: number | null): string {
  const c = store.createChange(ws, title, 'd');
  if (lines !== null) { mkdirSync(join(dir, 'runs', c.id), { recursive: true }); writeFileSync(join(dir, 'runs', c.id, 'diff.patch'), diff(lines)); }
  if (costUsd !== null) {
    const a = store.listActivities({ changeId: c.id })[0]!, id = `k-${c.id}`;
    store.beginCostAttempt(a, { id, rate: costRateAt(dir, store.now(), null), remote: false, runner: null, adapter: 'fake', legacyCount: 0 });
    store.finishCostAttempt(id, { costUsd }, 1000);
  }
  return c.id;
}

test('T123: umbrales en un solo sitio; 80 líneas es S y 1 200 es XL', () => {
  expect([0, 80, 100, 101, 300, 301, 1000, 1001, 1200].map(prSize)).toEqual(['S', 'S', 'S', 'M', 'M', 'L', 'L', 'XL', 'XL']);
});

test('T123: Métricas agrupa el coste por tamaño y la suma por tamaños es el total', () => {
  change('pequeño', 80, 0.01); change('grande', 1200, 0.04); change('otro grande', 1500, 0.02); change('sin diff', null, 0.03);
  const m = calculateMetrics(store, dir);
  const by = Object.fromEntries(m.spending.sizes.map(g => [g.name, g.total.measured]));
  expect(by).toEqual({ S: 10_000, XL: 60_000, 'Sin dato': 30_000 });
  expect(m.spending.sizes.reduce((n, g) => n + g.total.measured!, 0)).toBe(m.spending.total.measured!);
  expect(m.spending.sizes.map(g => g.name)).toEqual(['S', 'XL', 'Sin dato']);
  const page = metricsPage(store, dir, new URL('http://x/metricas?tab=gasto&range=all')).body;
  expect(page).toContain('Coste por tamaño de PR');
});

test('T123: la TUI muestra el coste del change seleccionado; sin coste medido dice «No medido», no 0', () => {
  change('con coste', null, 0.0123); 
  const state = newTuiState();
  handleKey(store, ws, state, '\r');
  expect(render(store, ws, state, 100, 20).map(stripAnsi).join('\n')).toContain('coste: 0.0123 USD');
  const sin = new Store(':memory:');
  try {
    const w = sin.createWorkstream({ slug: 's', goal: 'g', repo: '/tmp/s' }).id; sin.createChange(w, 'sin coste', 'd');
    const st = newTuiState(); handleKey(sin, w, st, '\r');
    const out = render(sin, w, st, 100, 20).map(stripAnsi).join('\n');
    expect(out).toContain('coste: No medido'); expect(out).not.toContain('0.00');
  } finally { sin.close(); }
});

// H5: huecos que dejaban sobrevivir mutaciones (m23, m24, m25, m26, m29, m30).
const sizesOf = () => Object.fromEntries(calculateMetrics(store, dir).spending.sizes.map(g => [g.name, g.total.measured]));
function withPatch(title: string, patch: string | 'dir'): void {
  const id = change(title, null, 0.01);
  mkdirSync(join(dir, 'runs', id), { recursive: true });
  if (patch === 'dir') mkdirSync(join(dir, 'runs', id, 'diff.patch'));
  else writeFileSync(join(dir, 'runs', id, 'diff.patch'), patch);
}

test('T123: se cuentan líneas borradas y no las cabeceras', () => {
  withPatch('borra 101', `diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,101 +0,0 @@\n${Array.from({ length: 101 }, (_, i) => `-l${i}`).join('\n')}\n`);
  expect(sizesOf()).toEqual({ M: 10_000 });
  // 100 añadidas más las dos cabeceras: si las cabeceras contaran, serían 102 (M).
  store.db.run('DELETE FROM cost_attempts');
  rmSync(join(dir, 'runs'), { recursive: true });
  withPatch('añade 100', diff(100));
  expect(sizesOf()).toEqual({ S: 10_000 });
});

test('T123: un diff truncado o ilegible cae en «Sin dato» y no rompe Métricas', () => {
  withPatch('truncado', diff(2000).replace(/\+l/g, `+${'x'.repeat(200)}`));
  withPatch('ilegible', 'dir');
  expect(sizesOf()).toEqual({ 'Sin dato': 20_000 });
});

test('T123: las filas salen en el orden S, M, L, XL, Sin dato aunque se creen al revés', () => {
  change('sin diff', null, 0.01); change('xl', 1200, 0.01); change('l', 500, 0.01); change('m', 200, 0.01); change('s', 10, 0.01);
  expect(calculateMetrics(store, dir).spending.sizes.map(g => g.name)).toEqual(['S', 'M', 'L', 'XL', 'Sin dato']);
});

test('T123: la TUI no da un coste parcial como total cuando un intento sigue abierto', () => {
  const id = change('parcial', null, 0.01);
  store.beginCostAttempt(store.listActivities({ changeId: id })[0]!, { id: 'abierto', rate: costRateAt(dir, store.now(), null), remote: false, runner: null, adapter: 'fake', legacyCount: 0 });
  const state = newTuiState(); handleKey(store, ws, state, '\r');
  const out = render(store, ws, state, 100, 20).map(stripAnsi).join('\n');
  expect(out).toContain('coste: No medido'); expect(out).not.toContain('0.0100');
});
