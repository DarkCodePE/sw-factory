import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { processActivity, runPool } from '../src/pool.ts';
import { AdmissionDb } from '../src/admission/db.ts';
import { ThreadLinks } from '../src/admission/links.ts';
import { changeCost } from '../src/evidence.ts';
import { checkGitReady } from '../src/worktrees.ts';
import { defaultProfile, saveProfile } from '../src/profile.ts';

let dir: string, repo: string, store: Store;
const git = (...args: string[]) => {
  const p = Bun.spawnSync(['git', '-C', repo, ...args], { stdout: 'pipe', stderr: 'pipe' });
  expect(p.exitCode).toBe(0);
  return p.stdout.toString().trim();
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fab-preflight-'));
  repo = join(dir, 'repo');
  expect(Bun.spawnSync(['git', 'init', '-q', '-b', 'main', repo]).exitCode).toBe(0);
  git('config', 'user.name', 'fixture'); git('config', 'user.email', 'fixture@local');
  writeFileSync(join(repo, 'a'), 'initial'); git('add', '.'); git('commit', '-qm', 'initial');
  store = new Store(join(dir, 'fabrica.db'));
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

function setup(profile?: string) {
  const ws = store.createWorkstream({ slug: 'p', repo, goal: 'g', agent: 'fake', profile, requireChangeApproval: false, requireApproval: false });
  store.setWorkstreamState(ws.id, 'active');
  return { ws, change: store.createChange(ws.id, 'c', 'd') };
}

test('identidad inutilizable bloquea antes del reclamo y sin agente ni coste', async () => {
  git('config', 'user.email', '');
  const { ws, change } = setup();
  const logs: string[] = [];
  let checked = false;
  const claim = store.claimActivity.bind(store);
  store.claimActivity = (...args) => {
    // La previa terminó antes del primer reclamo, no a mitad de processActivity.
    checked = logs.some(s => s.includes('comprobación Git previa'));
    return claim(...args);
  };
  await runPool(store, { workstream: ws.id, stateDir: dir, untilIdle: true, log: s => logs.push(s) });
  expect(checked).toBe(true);
  expect(store.getChange(change.id).status).toBe('blocked');
  const [a] = store.listActivities({ changeId: change.id });
  expect(a!.error).toContain('GIT_IDENTITY_UNUSABLE');
  expect(a!.error).toContain('identidad Git');
  expect(a!.retryCount).toBe(0);
  expect(store.inbox(ws.id).map(a => a.id)).toContain(a!.id);
  expect(logs.some(s => s.includes(' -> fake in '))).toBe(false);
  expect(changeCost(store, dir, change.id)).toBe(0);
});

test('Git valida ambas identidades y respeta la identidad que ya aporta fab', async () => {
  expect(await checkGitReady(repo)).toEqual({});
  git('config', 'user.name', '');
  expect((await checkGitReady(repo)).identity).toContain('GIT_IDENTITY_UNUSABLE');
  git('config', 'user.email', '');
  expect((await checkGitReady(repo)).factoryIdentity).toBeUndefined();
});

test.each(['user.email', 'EMAIL'])('H2: acepta la identidad autodetectada con %s que permite un commit real', async source => {
  git('config', '--unset', 'user.name');
  if (source === 'EMAIL') git('config', '--unset', 'user.email');
  const home = join(dir, 'home'); mkdirSync(home);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) delete env[key];
  if (source === 'EMAIL') env.EMAIL = 'fixture@local';
  const script = `
    import { checkGitReady } from ${JSON.stringify(join(import.meta.dir, '../src/worktrees.ts'))};
    const commit = Bun.spawnSync(['git', 'commit', '-q', '--allow-empty', '-m', 'autodetected'], { cwd: process.argv[1] });
    if (commit.exitCode !== 0) throw new Error('commit real rechazado');
    console.log(JSON.stringify(await checkGitReady(process.argv[1])));
  `;
  const child = Bun.spawn([process.execPath, '-e', script, repo], { env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(stderr).toBe('');
  expect(code).toBe(0);
  expect(JSON.parse(stdout)).toEqual({});
});

test('H6: un bloqueo Git conserva la procedencia del perfil y de fab', async () => {
  git('config', 'user.email', '');
  const { digest } = saveProfile(dir, { ...defaultProfile(), harness: 'fake' });
  const ws = store.createWorkstream({ slug: 'provenance', repo, goal: 'g', agent: 'fake', profile: digest, requireChangeApproval: false });
  store.setWorkstreamState(ws.id, 'active');
  const change = store.createChange(ws.id, 'c', 'd');
  await runPool(store, { workstream: ws.id, stateDir: dir, untilIdle: true, log: () => {} });
  const [a] = store.listActivities({ changeId: change.id });
  expect(a!.status).toBe('blocked');
  expect(a!.error).toContain('GIT_IDENTITY_UNUSABLE');
  expect(a!.profileDigest).toBe(digest);
  expect(a!.fabSha).toBe(Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: import.meta.dir }).stdout.toString().trim());
  expect(changeCost(store, dir, change.id)).toBe(0);
});

test.each(['confine', 'canal', 'local confinado', 'ssh'])('H9: selecciona la identidad de fábrica para %s', async mode => {
  let profile: string | undefined;
  if (mode === 'local confinado' || mode === 'ssh') {
    store.createRunner(mode === 'ssh' ? { name: 'target', kind: 'ssh', target: 'fixture' }
      : { name: 'target', kind: 'local', options: { confine: true } });
    profile = saveProfile(dir, { ...defaultProfile(), schemaVersion: 2, harness: 'fake', roles: { implement: { runner: 'target' } } }).digest;
  }
  const { ws, change } = setup(profile);
  if (mode === 'canal') {
    const adm = new AdmissionDb(store), thread = 'github:fixture/repo#1';
    adm.db.query('INSERT INTO adm_threads(id, source, first_seen) VALUES (?,?,?)').run(thread, 'github:fixture/repo', store.now());
    new ThreadLinks(adm).link(thread, change.id);
  }
  const activity = store.claimActivity(ws.id, 'worker')!;
  // Diagnósticos distintos: observamos qué identidad eligió sin lanzar sandbox, canal ni SSH.
  await processActivity(store, activity, 'worker', { stateDir: dir, workstream: ws.id, confine: mode === 'confine', log: () => {} },
    undefined, undefined, { identity: 'identidad usuario ausente', factoryIdentity: 'identidad fábrica ausente' });
  expect(store.getActivity(activity.id)).toMatchObject({ status: 'blocked', error: 'identidad fábrica ausente', retryCount: 0 });
  expect(changeCost(store, dir, change.id)).toBe(0);
});

test('H3: remoto inaccesible avisa y permite trabajar sin exponer su URL', async () => {
  git('remote', 'add', 'origin', join(dir, 'remote-inexistente'));
  const { ws, change } = setup();
  const logs: string[] = [];
  await runPool(store, { workstream: ws.id, stateDir: dir, untilIdle: true, log: s => logs.push(s) });
  expect(store.getChange(change.id).status).toBe('implemented');
  const warnings = store.listEvents(ws.id, 100, change.id).filter(e => e.severity === 'warning' && String(e.message).includes('GIT_REMOTE_UNREACHABLE'));
  expect(warnings.length).toBeGreaterThan(0);
  expect(warnings.every(e => !String(e.message).includes(dir))).toBe(true);
  expect(logs.some(s => s.includes(' -> fake in '))).toBe(true);
});

test('repo local sin remoto sigue funcionando', async () => {
  const { ws, change } = setup();
  await runPool(store, { workstream: ws.id, stateDir: dir, untilIdle: true, log: () => {} });
  expect(store.getChange(change.id).status).toBe('implemented');
  expect(store.listActivities({ changeId: change.id }).map(a => a.status)).toEqual(['completed', 'completed']);
});

test('remoto válido: una sola comprobación por pool, aunque ejecute varios turnos y changes', async () => {
  const remote = join(dir, 'remote.git');
  expect(Bun.spawnSync(['git', 'clone', '-q', '--bare', repo, remote]).exitCode).toBe(0);
  const count = join(dir, 'network-count');
  const upload = join(dir, 'upload-pack');
  writeFileSync(upload, `#!/bin/sh\nprintf 'probe\\n' >> '${count}'\nexec git-upload-pack "$@"\n`, { mode: 0o700 });
  git('remote', 'add', 'origin', remote); git('config', 'remote.origin.uploadpack', upload);
  const { ws, change } = setup();
  const second = store.createChange(ws.id, 'segundo', 'd');
  await runPool(store, { workstream: ws.id, stateDir: dir, untilIdle: true, log: () => {} });
  expect(store.getChange(change.id).status).toBe('implemented');
  expect(store.getChange(second.id).status).toBe('implemented');
  expect((await Bun.file(count).text()).trim().split('\n')).toHaveLength(1);
});


test('la identidad de fab permite investigar cuando el rol de implementación usa codex', async () => {
  git('config', 'user.name', ''); git('config', 'user.email', '');
  const { digest } = saveProfile(dir, { ...defaultProfile(), schemaVersion: 2, harness: 'fake', roles: { implement: { harness: 'codex' } } });
  // Solo corre investigación fake: se detiene en revisión humana, nunca lanza Codex.
  const ws = store.createWorkstream({ slug: 'codex', repo, goal: 'g', agent: 'fake', profile: digest, requireChangeApproval: false });
  store.setWorkstreamState(ws.id, 'active');
  const change = store.createChange(ws.id, 'c', 'd');
  await runPool(store, { workstream: ws.id, stateDir: dir, untilIdle: true, log: () => {} });
  expect(store.getChange(change.id).status).toBe('in_review');
  expect(store.listActivities({ changeId: change.id }).map(a => a.status)).toEqual(['completed']);
});

test('H7: comprueba origin aunque el upstream sea accesible y no escribe refs', async () => {
  const remote = join(dir, 'upstream.git');
  expect(Bun.spawnSync(['git', 'clone', '-q', '--bare', repo, remote]).exitCode).toBe(0);
  git('remote', 'add', 'origin', join(dir, 'no-existe'));
  git('remote', 'add', 'upstream', remote);
  git('config', 'branch.main.remote', 'upstream');
  const before = git('show-ref');
  expect((await checkGitReady(repo)).remote).toContain('GIT_REMOTE_UNREACHABLE');
  expect(git('show-ref')).toBe(before);
});

test('una parada durante la previa no reclama ni lanza trabajo al terminar Git', async () => {
  const { ws, change } = setup();
  let claims = 0;
  const claim = store.claimActivity.bind(store);
  store.claimActivity = (...args) => { claims++; return claim(...args); };
  await runPool(store, { workstream: ws.id, stateDir: dir, untilIdle: true, log: message => {
    if (message === 'comprobación Git previa terminada') process.emit('SIGTERM');
  } });
  expect(claims).toBe(0);
  expect(store.getChange(change.id).status).toBe('pending');
  expect(store.listActivities({ changeId: change.id }).map(a => a.status)).toEqual(['pending']);
});


test('H4: un pool sin trabajo no consulta el remoto', async () => {
  const remote = join(dir, 'remote.git');
  expect(Bun.spawnSync(['git', 'clone', '-q', '--bare', repo, remote]).exitCode).toBe(0);
  const count = join(dir, 'count'), upload = join(dir, 'upload-pack');
  writeFileSync(upload, `#!/bin/sh\nprintf probe >> '${count}'\nexec git-upload-pack "$@"\n`, { mode: 0o700 });
  git('remote', 'add', 'origin', remote); git('config', 'remote.origin.uploadpack', upload);
  const ws = store.createWorkstream({ slug: 'empty', repo, goal: 'g', agent: 'fake' });
  store.setWorkstreamState(ws.id, 'active');
  for (let i = 0; i < 3; i++) await runPool(store, { workstream: ws.id, stateDir: dir, untilIdle: true, log: () => {} });
  expect(existsSync(count)).toBe(false);
});

test('H1: corregir identidad y reintentar recupera el mismo pool', async () => {
  git('config', 'user.email', '');
  const { ws, change } = setup();
  let retried = false;
  const block = store.blockActivity.bind(store);
  store.blockActivity = (...args) => {
    const result = block(...args);
    if (!retried) {
      retried = true;
      git('config', 'user.email', 'fixture@local');
      store.retryChange(change.id);
    }
    return result;
  };
  await runPool(store, { workstream: ws.id, stateDir: dir, untilIdle: true, log: () => {} });
  expect(retried).toBe(true);
  expect(store.getChange(change.id).status).toBe('implemented');
});

// Espera un hecho observable; el límite solo evita que un fixture roto cuelgue la suite.
function written(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { watcher.close(); reject(new Error('fixture no arrancó')); }, 5000);
    const watcher = watch(dir, () => {
      if (existsSync(path) && readFileSync(path, 'utf8').trim()) { clearTimeout(timer); watcher.close(); resolve(); }
    });
  });
}

test('H5: SIGTERM cancela la previa y mata el hijo del transporte sin reclamar', async () => {
  const remote = join(dir, 'remote.git');
  expect(Bun.spawnSync(['git', 'clone', '-q', '--bare', repo, remote]).exitCode).toBe(0);
  const pidFile = join(dir, 'transport-pid'), upload = join(dir, 'upload-pack');
  writeFileSync(upload, `#!/bin/sh\nsleep 77 &\nprintf '%s' "$!" > '${pidFile}'\nwait\n`, { mode: 0o700 });
  git('remote', 'add', 'origin', remote); git('config', 'remote.origin.uploadpack', upload);
  const { ws, change } = setup();
  const started = written(pidFile);
  const pool = runPool(store, { workstream: ws.id, stateDir: dir, untilIdle: true, log: () => {} });
  let pid: number | undefined;
  try {
    await started;
    pid = Number(readFileSync(pidFile, 'utf8'));
    process.emit('SIGTERM');
    const stopped = await Promise.race([pool.then(() => true), Bun.sleep(2000).then(() => false)]);
    expect(stopped).toBe(true);
    // Un zombi ya no ejecuta; puede esperar a que init lo recoja.
    const state = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)]).stdout.toString().trim();
    expect(state === '' || state.startsWith('Z')).toBe(true);
    expect(store.getChange(change.id).status).toBe('pending');
    expect(store.listActivities({ changeId: change.id }).every(a => a.status === 'pending')).toBe(true);
  } finally {
    process.emit('SIGTERM');
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await pool;
  }
}, 25_000);


test('H5: el límite de la previa mata también al hijo del transporte', async () => {
  const remote = join(dir, 'remote.git');
  expect(Bun.spawnSync(['git', 'clone', '-q', '--bare', repo, remote]).exitCode).toBe(0);
  const pidFile = join(dir, 'transport-pid'), upload = join(dir, 'upload-pack');
  writeFileSync(upload, `#!/bin/sh\nsleep 77 &\nprintf '%s' "$!" > '${pidFile}'\nwait\n`, { mode: 0o700 });
  git('remote', 'add', 'origin', remote); git('config', 'remote.origin.uploadpack', upload);
  const controller = new AbortController();
  const started = written(pidFile);
  const probe = checkGitReady(repo, controller.signal);
  let pid: number | undefined;
  try {
    await started;
    pid = Number(readFileSync(pidFile, 'utf8'));
    const result = await Promise.race([probe, Bun.sleep(20_000).then(() => null)]);
    expect(result?.remote).toContain('GIT_REMOTE_UNREACHABLE');
    const state = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)]).stdout.toString().trim();
    expect(state === '' || state.startsWith('Z')).toBe(true);
  } finally {
    controller.abort();
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await probe;
  }
}, 25_000);

test('H1: renovar una identidad personal ausente no repite la consulta remota cuando escribe fab', async () => {
  git('config', 'user.name', ''); git('config', 'user.email', '');
  const remote = join(dir, 'remote.git');
  expect(Bun.spawnSync(['git', 'clone', '-q', '--bare', repo, remote]).exitCode).toBe(0);
  const count = join(dir, 'count'), upload = join(dir, 'upload-pack');
  writeFileSync(upload, `#!/bin/sh\nprintf 'probe\\n' >> '${count}'\nexec git-upload-pack "$@"\n`, { mode: 0o700 });
  git('remote', 'add', 'origin', remote); git('config', 'remote.origin.uploadpack', upload);
  const { digest } = saveProfile(dir, { ...defaultProfile(), schemaVersion: 2, harness: 'fake', roles: { implement: { harness: 'codex' } } });
  // Ambas investigaciones son fake y paran en revisión; nunca se lanza Codex.
  const ws = store.createWorkstream({ slug: 'factory-cache', repo, goal: 'g', agent: 'fake', profile: digest, requireChangeApproval: false });
  store.setWorkstreamState(ws.id, 'active');
  const first = store.createChange(ws.id, 'primero', 'd'), second = store.createChange(ws.id, 'segundo', 'd');
  await runPool(store, { workstream: ws.id, stateDir: dir, untilIdle: true, log: () => {} });
  expect(store.getChange(first.id).status).toBe('in_review');
  expect(store.getChange(second.id).status).toBe('in_review');
  expect(readFileSync(count, 'utf8').trim().split('\n')).toHaveLength(1);
});
