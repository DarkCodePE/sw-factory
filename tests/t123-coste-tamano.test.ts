import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { writeManifest } from '../src/manifest.ts';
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

const runJson = (id: string, body: unknown, file = 'diff-lines.json') => { mkdirSync(join(dir, 'runs', id), { recursive: true }); writeFileSync(join(dir, 'runs', id, file), typeof body === 'string' ? body : JSON.stringify(body)); };
function change(title: string, lines: number | null, costUsd: number | null): string {
  const c = store.createChange(ws, title, 'd');
  if (lines !== null) runJson(c.id, { added: lines, removed: 0 });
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

// H5/D-1: el recuento viene de run.json, no de leer diff.patch.
const sizesOf = () => Object.fromEntries(calculateMetrics(store, dir).spending.sizes.map(g => [g.name, g.total.measured]));

test('T123: se suman líneas añadidas y borradas', () => {
  const id = change('mixto', null, 0.01);
  runJson(id, { added: 50, removed: 51 });
  expect(sizesOf()).toEqual({ M: 10_000 });
});

test('T123: un diff.patch ya no cuenta; sin recuento en run.json, o ilegible, es «Sin dato» y no rompe Métricas', () => {
  const a = change('solo diff.patch', null, 0.01);
  mkdirSync(join(dir, 'runs', a), { recursive: true }); writeFileSync(join(dir, 'runs', a, 'diff.patch'), '+x\n');
  runJson(change('json roto', null, 0.01), '{no es json');
  runJson(change('recuento inválido', null, 0.01), { added: 'x', removed: 1 });
  mkdirSync(join(dir, 'runs', change('es un dir', null, 0.01), 'diff-lines.json'), { recursive: true });
  runJson(change('negativo', null, 0.01), { added: -500, removed: 0 });
  runJson(change('removed negativo', null, 0.01), { added: 500, removed: -500 });
  runJson(change('removed inválido', null, 0.01), { added: 1, removed: 'x' });
  expect(sizesOf()).toEqual({ 'Sin dato': 70_000 });
});

test('T123 (N1): un run.json de más de 256 KiB no hace perder el recuento', () => {
  const id = change('run grande', 500, 0.01);
  runJson(id, { result: 'x'.repeat(300 * 1024) }, 'run.json');
  expect(sizesOf()).toEqual({ L: 10_000 });
});

test('T123 (H1-H3): run.json real guarda el recuento de git; un diff grande o con «-- » no se pierde', () => {
  const repo = join(dir, 'repo'); mkdirSync(repo);
  const git = (...a: string[]) => { const p = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo }); expect(p.exitCode).toBe(0); return p.stdout.toString().trim(); };
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.sql'), Array.from({ length: 101 }, (_, i) => `-- c${i}`).join('\n') + '\n');
  git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
  git('rm', '-q', 'a.sql'); writeFileSync(join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 255, 0])); writeFileSync(join(repo, 'big.txt'), Array.from({ length: 2000 }, () => 'x'.repeat(200)).join('\n') + '\n');
  git('add', '.'); git('commit', '-qm', 'cambio');
  const w = store.createWorkstream({ slug: 'real', goal: 'g', repo }).id;
  const c = store.createChange(w, 'real', 'd');
  store.db.run('UPDATE changes SET base_sha = ?, branch = ? WHERE id = ?', [base, 'main', c.id]);
  writeManifest(store, c.id, dir);
  const run = JSON.parse(readFileSync(join(dir, 'runs', c.id, 'diff-lines.json'), 'utf8'));
  expect(run).toEqual({ added: 2000, removed: 101 }); // el binario (numstat «-») cuenta 0 y no anula el recuento
  const a = store.listActivities({ changeId: c.id })[0]!;
  store.beginCostAttempt(a, { id: 'k', rate: costRateAt(dir, store.now(), null), remote: false, runner: null, adapter: 'fake', legacyCount: 0 });
  store.finishCostAttempt('k', { costUsd: 0.01 }, 1000);
  expect(sizesOf()).toEqual({ XL: 10_000 });
  // Sin el repo no hay git ni commits: se conserva el recuento anterior.
  rmSync(repo, { recursive: true, force: true }); writeManifest(store, c.id, dir);
  expect(sizesOf()).toEqual({ XL: 10_000 });
});

test('T123 (N2): un diff de 0 líneas (rama sin commits, solo binarios, `* -diff`) es «Sin dato», no S', () => {
  const repo = join(dir, 'repo0'); mkdirSync(repo);
  const git = (...a: string[]) => { const p = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo }); expect(p.exitCode).toBe(0); return p.stdout.toString().trim(); };
  git('init', '-q', '-b', 'main'); writeFileSync(join(repo, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD'), w = store.createWorkstream({ slug: 'cero', goal: 'g', repo }).id;
  const medir = (branch: string) => {
    const c = store.createChange(w, branch, 'd');
    store.db.run('UPDATE changes SET base_sha = ?, branch = ? WHERE id = ?', [base, branch, c.id]);
    writeManifest(store, c.id, dir);
    expect(JSON.parse(readFileSync(join(dir, 'runs', c.id, 'diff-lines.json'), 'utf8'))).toEqual({ added: 0, removed: 0 });
    const a = store.listActivities({ changeId: c.id })[0]!;
    store.beginCostAttempt(a, { id: `k-${c.id}`, rate: costRateAt(dir, store.now(), null), remote: false, runner: null, adapter: 'fake', legacyCount: 0 });
    store.finishCostAttempt(`k-${c.id}`, { costUsd: 0.01 }, 1000);
  };
  git('branch', 'vacia'); medir('vacia'); // sin commits
  git('checkout', '-qb', 'bin'); writeFileSync(join(repo, 'b.bin'), Buffer.from([0, 1, 2, 255, 0])); git('add', '.'); git('commit', '-qm', 'bin');
  git('checkout', '-q', 'main'); // solo binarios: numstat «-»
  medir('bin');
  git('checkout', '-qb', 'nodiff', base); writeFileSync(join(repo, '.gitattributes'), '* -diff\n'); writeFileSync(join(repo, 'a.txt'), Array.from({ length: 1200 }, (_, i) => `l${i}`).join('\n') + '\n');
  git('add', '.'); git('commit', '-qm', 'nodiff'); medir('nodiff');
  expect(sizesOf()).toEqual({ 'Sin dato': 30_000 });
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
