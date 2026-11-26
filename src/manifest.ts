// Evidence design reference: ext/esf/internal/factory/{model,redact}.go@d901657 (MIT).
// Reimplemented locally; evidence is scrubbed before any bytes reach disk.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { redact, redactField } from './evidence.ts';
import type { Store } from './store.ts';
import { DEFAULT_DIGEST, fabSha } from './profile.ts';
import { GIT_SAFE_FLAGS, branchFor } from './worktrees.ts';

export { redact, readEgressProbe } from './evidence.ts';

/** Un .json válido se sanea por valores y nombres de campo: una regla de texto sobre el JSON serializado lo rompería (`"tokens": 5`). */
function redactJson(text: string): string {
  try {
    const out = JSON.stringify(JSON.parse(text), (key, v) => typeof v === 'string' ? redactField(key, v) : v, text.includes('\n  ') ? 2 : 0);
    return text.endsWith('\n') ? out + '\n' : out;
  } catch { return redact(text); }
}

export function atomicEvidence(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, path.endsWith('.json') ? redactJson(text) : redact(text), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

function evidenceId(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('invalid evidence id');
  return id;
}
export function runDirectory(stateDir: string, changeId: string): string {
  return join(resolve(stateDir), 'runs', evidenceId(changeId));
}
export function activityLog(stateDir: string, changeId: string, activityId: string): string {
  return join(runDirectory(stateDir, changeId), `${evidenceId(activityId)}.log`);
}
export function gitEvidence(repo: string, ...args: string[]): string | null {
  try {
    const p = Bun.spawnSync(['git', ...GIT_SAFE_FLAGS, ...args], { cwd: repo, stdout: 'pipe', stderr: 'pipe' });
    return p.exitCode === 0 ? p.stdout.toString().trim() : null;
  } catch (error) {
    // Store also supports records for repos not mounted on this host.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
export function isolationFor(adapter: string) {
  const posture: Record<string, string> = {
    fake: 'test process; no sandbox', codex: 'CLI sandbox: read-only or workspace-write',
    claude: 'CLI tool allowlist; no fab sandbox', agy: 'CLI permissions bypassed; no fab sandbox',
    droid: 'CLI auto medium; no fab sandbox', native: 'native tool sandbox policy',
  };
  return { adapter, posture: posture[adapter] ?? 'unknown; no isolation attested' };
}


export function writeManifest(store: Store, changeId: string, stateDir = store.stateDir): void {
  if (!stateDir) return; // In-memory stores have no durable state directory.
  const c = store.getChange(changeId);
  const ws = store.getWorkstream(c.workstreamId);
  const dir = runDirectory(stateDir, changeId);
  const previous = existsSync(join(dir, 'run.json')) ? JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) : {};
  const branch = c.branch ?? branchFor(c.id);
  const head = gitEvidence(ws.repo, 'rev-parse', '--verify', branch) ?? previous.head ?? null;
  // Líneas añadidas y borradas de base..head, para el coste por tamaño de PR. Van en su propio fichero (run.json puede pasar del tope de lectura). Sin git o commit no se reescribe y queda el valor anterior.
  const linesPath = join(dir, 'diff-lines.json');
  const numstat = c.baseSha && head ? gitEvidence(ws.repo, 'diff', '--numstat', c.baseSha, head) : null;
  const diffLines = numstat === null ? null : numstat.split('\n').filter(Boolean).reduce((t, l) => {
    const [a, d] = l.split('\t'); return { added: t.added + (Number(a) || 0), removed: t.removed + (Number(d) || 0) };
  }, { added: 0, removed: 0 });
  if (diffLines) atomicEvidence(linesPath, JSON.stringify(diffLines) + '\n');
  const activities = store.listActivities({ changeId }).map(a => {
    const path = activityLog(stateDir, changeId, a.id);
    if (!existsSync(path)) atomicEvidence(path, a.result ?? a.error ?? '');
    const metaPath = join(dir, `${a.id}.json`);
    const execution = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : { isolation: isolationFor(a.kind === 'gates' ? 'gates' : ws.agent), egressProbe: null };
    return { ...a, verdict: (a.validator || a.kind === 'gates') ? ({ approved: 'pass', declined: 'fail', commented: 'needs_human' } as Record<string,string>)[a.reviewStatus ?? ''] ?? null : null,
      reason: a.error ?? a.reviewComment, log: `${a.id}.log`, ...execution,
      durationMs: execution.durationMs ?? (a.startedAt && a.completedAt ? Math.max(0, Date.parse(a.completedAt) - Date.parse(a.startedAt)) : null) };
  });
  const cleanup = { worktree: existsSync(join(stateDir, 'worktrees', c.id.slice(0, 8))) ? 'retained' : 'absent',
    branch: gitEvidence(ws.repo, 'show-ref', '--verify', `refs/heads/${branch}`) ? 'retained' : 'absent' };
  // Redact strings before JSON encoding so multiline PEMs cannot evade scrubbing.
  const scrub = (key: string, value: unknown) => typeof value === 'string' ? redactField(key, value) : value;
  atomicEvidence(join(dir, 'run.json'), JSON.stringify({ schemaVersion: 1, changeId, status: c.status,
    profile: ws.profile ?? DEFAULT_DIGEST, fabSha: fabSha(),
    baseSha: c.baseSha, branch, head, createdAt: c.createdAt, updatedAt: c.updatedAt,
    durationMs: Math.max(0, Date.parse(c.updatedAt) - Date.parse(c.createdAt)), activities, cleanup }, scrub, 2) + '\n');
}
