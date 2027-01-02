// Black-box packaging tests for scripts/build-customer-macos.sh.
// Uses only /bin/bash, fixed core tools, and private PATH stubs; no network or real signing.

import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, '..', 'scripts', 'build-customer-macos.sh');
const BASH = '/bin/bash';
const ORIGIN = 'http://127.0.0.1:30443';
const VERSION = '0.0.1';
// External non-builtin tools actually invoked by scripts/build-customer-macos.sh.
const CORE = [
  'sed', 'awk', 'cat', 'dirname', 'basename', 'mkdir', 'mktemp', 'rm', 'mv',
] as const;
type Outcome = 'success' | 'partial' | 'fail' | 'missing' | 'empty' | 'symlink';
type Config = Record<string, any>;
type Rec = { tool: string; args: string[]; [key: string]: any };
type Behavior = { outcome?: Outcome; content?: string; afterFinal?: string };
interface Paths { root: string; outDir: string; output: string; tmpDir: string; scratchDir: string; }
interface Harness extends Paths { result: SpawnSyncReturns<string>; records: Rec[]; }
interface Options { omitXcrun?: boolean; spaces?: boolean; prepare?: (p: Paths) => void; }

const STUB_SOURCE = String.raw`import fs from 'node:fs';
import path from 'node:path';
const R = fs.realpathSync(process.env.RETE_ROOT), tool = process.argv[2] || '', args = process.argv.slice(3);
const conf = JSON.parse(fs.readFileSync(process.env.RETE_CONFIG, 'utf8')), recFile = path.join(process.env.RETE_RECORDS, 'records.jsonl');
const rec = (o) => { if (!inside(recFile)) throw Error('outside records'); fs.appendFileSync(recFile, JSON.stringify({ tool, args, ...o }) + '\n'); };
const inside = (p) => { const r = path.resolve(p); if (!r.startsWith(R + path.sep)) return false; let d = path.dirname(r); while (!fs.existsSync(d)) d = path.dirname(d); const real = fs.realpathSync(d); return real === R || real.startsWith(R + path.sep); };
const write = (p, c, m) => { if (!inside(p)) throw Error('outside root: ' + p); fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 }); try { if (fs.lstatSync(p).isSymbolicLink()) throw Error('symlink dest: ' + p); } catch (e) { if (e.code !== 'ENOENT') throw e; } fs.writeFileSync(p, c, { mode: m }); fs.chmodSync(p, m); };
const opt = (n) => { for (let i = 0; i < args.length; i += 1) { if (args[i] === n) return args[i + 1]; if (args[i].startsWith(n + '=')) return args[i].slice(n.length + 1); } };
const pkgArgs = () => { const pos = [], vals = {}; for (let i = 0; i < args.length; i += 1) { const a = args[i]; if (!a.startsWith('--')) { pos.push(a); continue; } const eq = a.indexOf('='); let n = eq === -1 ? a : a.slice(0, eq), v = eq === -1 ? true : a.slice(eq + 1); if (eq === -1 && i + 1 < args.length && !args[i + 1].startsWith('--')) v = args[++i]; vals[n] = v; } return { pos, vals }; };
let code = 0;
try {
  if (tool === 'swiftc') { const out = opt('-o'); write(out, 'SWIFT_OK\n', 0o700); rec({ out, envTarget: process.env.MACOSX_DEPLOYMENT_TARGET || null }); }
  else if (tool === 'sips') { write(opt('--out'), 'SIP_OK\n', 0o600); rec({}); }
  else if (tool === 'iconutil') { write(opt('-o'), 'ICNS_OK\n', 0o600); rec({}); }
  else if (tool === 'plutil') { const failed = !!conf.plutilFail; rec({ failed }); if (failed) { process.stderr.write('plutil fail\n'); code = 1; } }
  else if (tool === 'xcrun') { const v = conf.vtool || {}, exe = args[args.length - 1] || '', out = typeof v.stdout === 'string' ? v.stdout.split('{{EXE}}').join(exe) : '', status = Number.isInteger(v.status) ? v.status : 0; rec({ status }); if (out) process.stdout.write(out); code = status; }
  else if (tool === 'codesign') {
    const mode = args.includes('--verify') ? 'verify' : 'sign', app = args.find((a) => a.endsWith('.app')) || '', failed = conf.codesignFail === mode;
    if (mode === 'sign' && !failed && app) { if (!inside(app)) throw Error('outside app'); const d = path.join(app, 'Contents', '_CodeSignature'); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); write(path.join(d, 'CodeResources'), 'SIGNED_OK\n', 0o600); }
    rec({ mode, failed, app }); if (failed) { process.stderr.write('codesign ' + mode + ' fail\n'); code = 1; }
  } else if (tool === 'pkgbuild') {
    const { pos, vals } = pkgArgs(), out = pos[pos.length - 1], comp = vals['--component'];
    const kind = vals['--compression'] === 'latest' || vals['--min-os-version'] !== undefined ? 'latest' : 'default';
    const b = (conf.pkgbuild && conf.pkgbuild[kind]) || {}, outcome = b.outcome || 'success';
    let sig = null, parentMode = null;
    if (comp && inside(comp)) { try { sig = fs.readFileSync(path.join(comp, 'Contents', '_CodeSignature', 'CodeResources'), 'utf8'); } catch {} }
    if (out) { try { parentMode = fs.statSync(path.dirname(out)).mode & 0o777; } catch {} }
    rec({ out: out || null, comp: comp || null, install: vals['--install-location'] ?? null, minOs: vals['--min-os-version'] ?? null, compression: vals['--compression'] ?? null, kind, outcome, sig, parentMode });
    if (!out || !comp) { process.stderr.write('pkgbuild bad args\n'); code = 1; }
    else if (outcome === 'success') { write(out, b.content ?? (kind === 'latest' ? 'LATEST_OK\n' : 'DEFAULT_OK\n'), 0o600); if (b.afterFinal) { if (!inside(b.afterFinal)) throw Error('outside final'); try { fs.writeFileSync(b.afterFinal, 'CONCURRENT\n', { mode: 0o600, flag: 'wx' }); fs.chmodSync(b.afterFinal, 0o600); } catch (e) { if (e.code !== 'EEXIST') throw e; } } }
    else if (outcome === 'partial') { write(out, b.content ?? 'PARTIAL\n', 0o600); code = 1; }
    else if (outcome === 'fail') { process.stderr.write('pkgbuild fail\n'); code = 1; }
    else if (outcome === 'missing') { if (!inside(out)) throw Error('outside root'); }
    else if (outcome === 'empty') write(out, '', 0o600);
    else if (outcome === 'symlink') { if (!inside(out)) throw Error('outside root'); const victim = out + '.victim'; write(victim, 'VICTIM\n', 0o600); try { fs.unlinkSync(out); } catch {} fs.symlinkSync(victim, out); }
    else { process.stderr.write('pkgbuild bad outcome\n'); code = 1; }
  } else { process.stderr.write('unknown tool ' + tool + '\n'); code = 127; }
} catch (e) { process.stderr.write(tool + ': ' + (e && e.message ? e.message : String(e)) + '\n'); code = 1; }
process.exitCode = code;
`;

function resolveCore(): Map<string, string> {
  const map = new Map<string, string>();
  for (const tool of CORE) {
    for (const dir of ['/bin', '/usr/bin']) {
      const candidate = path.join(dir, tool);
      try { if (fs.statSync(candidate).isFile()) { fs.accessSync(candidate, fs.constants.X_OK); map.set(tool, candidate); break; } } catch { /* try next fixed dir */ }
    }
  }
  return map;
}
const CORE_PATHS = resolveCore();
let bashReady = false;
try { fs.accessSync(BASH, fs.constants.X_OK); bashReady = true; } catch { /* skip */ }
const SKIP: false | string = bashReady && CORE_PATHS.size === CORE.length ? false : 'requires POSIX /bin/bash and core tools';

const writeFile = (file: string, content: string, mode: number): void => { fs.writeFileSync(file, content, { mode }); fs.chmodSync(file, mode); };
const mkdirPrivate = (dir: string): void => { fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o700); };
const present = (file: string): boolean => { try { fs.lstatSync(file); return true; } catch { return false; } };
const within = (parent: string, child: string): boolean => { const rel = path.relative(path.resolve(parent), path.resolve(child)); return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel); };

function withRun(config: Config | ((p: Paths) => Config), opts: Options, fn: (h: Harness) => void): void {
  const prefix = opts.spaces ? 'rete mac pkg ' : 'rete-macpkg-';
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  fs.chmodSync(root, 0o700);
  const rootStat = fs.lstatSync(root);
  try {
    const dir = (name: string) => { const d = path.join(root, name); mkdirPrivate(d); return d; };
    const bin = dir('bin'), core = dir('core'), home = dir('home'), out = dir('out'), tmp = dir('tmp'), rec = dir('records'), scratch = dir('scratch');
    const p: Paths = { root, outDir: out, output: path.join(out, 'ReteCustomer.pkg'), tmpDir: tmp, scratchDir: scratch };
    const helper = path.join(root, 'stub.mjs'), configFile = path.join(root, 'config.json'), recordsFile = path.join(rec, 'records.jsonl');
    writeFile(helper, STUB_SOURCE, 0o600);
    writeFile(configFile, JSON.stringify(typeof config === 'function' ? config(p) : config), 0o600);
    writeFile(recordsFile, '', 0o600);
    for (const [tool, target] of CORE_PATHS) fs.symlinkSync(target, path.join(core, tool));
    const tools = ['swiftc', 'pkgbuild', 'plutil', 'codesign', 'sips', 'iconutil'];
    if (!opts.omitXcrun) tools.push('xcrun');
    for (const tool of tools) writeFile(path.join(bin, tool), '#!/bin/bash\nexec "$RETE_NODE" "$RETE_STUB" ' + tool + ' "$@"\n', 0o700);
    const env: Record<string, string> = { PATH: bin + path.delimiter + core, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, LANG: 'C', LC_ALL: 'C', RETE_NODE: process.execPath, RETE_STUB: helper, RETE_CONFIG: configFile, RETE_RECORDS: rec, RETE_ROOT: root };
    if (opts.prepare) opts.prepare(p);
    const result = spawnSync(BASH, [SCRIPT, ORIGIN, VERSION, p.output], { env, cwd: root, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
    const records = fs.readFileSync(recordsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Rec);
    fn({ ...p, result, records });
  } finally {
    const st = fs.lstatSync(root);
    assert.ok(st.isDirectory() && !st.isSymbolicLink(), 'temp root type changed');
    assert.ok(st.dev === rootStat.dev && st.ino === rootStat.ino && st.uid === rootStat.uid && (st.mode & 0o777) === 0o700, 'temp root owner/mode/device/inode changed');
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const configFor = (vtool: Config['vtool'], extra: Config = {}): Config => ({ vtool, ...extra });
const pkgs = (records: Rec[]): Rec[] => records.filter((r) => r.tool === 'pkgbuild');
function finished(h: Harness, ok: boolean): void {
  if (h.result.error) assert.fail('script failed to run: ' + h.result.error.message);
  assert.equal(h.result.signal, null, 'script timed out');
  if (ok) assert.equal(h.result.status, 0, 'script failed (' + String(h.result.status) + '): ' + h.result.stderr);
  else assert.notEqual(h.result.status, 0, 'script unexpectedly succeeded: ' + h.result.stdout);
}
function checkFile(file: string, content: string): void {
  const st = fs.lstatSync(file);
  assert.equal(st.isSymbolicLink(), false, 'output must not be a symlink: ' + file);
  assert.equal(st.isFile(), true, 'output must be a regular file: ' + file);
  assert.ok(st.size > 0, 'output must not be empty: ' + file);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
}
function checkFlags(r: Rec, latest: boolean): void {
  const msg = latest ? 'eligible macOS payload must use pkgbuild --min-os-version 10.15 --compression latest' : 'baseline pkgbuild must not add --min-os-version or --compression';
  assert.equal(r.minOs, latest ? '10.15' : null, msg);
  assert.equal(r.compression, latest ? 'latest' : null, msg);
}
function checkStaged(r: Rec, h: Harness): void {
  const out = String(r.out ?? '');
  assert.ok(within(h.tmpDir, out), 'pkgbuild output must be staged in private TMPDIR: ' + out);
  assert.notEqual(path.resolve(out), path.resolve(h.output), 'staged package must not be final output');
  assert.equal(r.parentMode, 0o700, 'staged package parent must be private 0700: ' + out);
  const comp = String(r.comp ?? '');
  assert.ok(comp.endsWith('/ReteCustomer.app'), 'pkgbuild component must be the app bundle: ' + comp);
  assert.ok(within(h.tmpDir, comp), 'app bundle must be staged in private TMPDIR: ' + comp);
  assert.equal(r.install, '/Applications', 'pkgbuild must install to /Applications');
}
function checkProbe(records: Rec[], required: boolean): void {
  const probes = records.filter((r) => r.tool === 'xcrun');
  if (probes.length === 0) { if (required) assert.fail('expected xcrun vtool -show-build probe on final executable'); return; }
  const swiftIndex = records.findIndex((r) => r.tool === 'swiftc'), swift = swiftIndex === -1 ? undefined : records[swiftIndex];
  const firstPkg = records.findIndex((r) => r.tool === 'pkgbuild');
  for (const p of probes) {
    const at = records.indexOf(p);
    assert.ok(p.args.includes('vtool') && p.args.includes('-show-build'), 'probe must use xcrun vtool -show-build');
    assert.equal(p.args[p.args.length - 1], swift?.out, 'vtool must inspect the final compiled executable');
    assert.ok(swiftIndex !== -1 && at > swiftIndex, 'probe must run after compiler');
    if (firstPkg !== -1) assert.ok(at < firstPkg, 'probe must run before pkgbuild');
  }
}
function checkSigned(records: Rec[]): void {
  const cs = records.filter((r) => r.tool === 'codesign'), firstPkg = records.findIndex((r) => r.tool === 'pkgbuild');
  assert.equal(cs.filter((r) => r.mode === 'sign').length, 1, 'bundle must be ad hoc signed exactly once');
  assert.equal(cs.filter((r) => r.mode === 'verify').length, 1, 'bundle must be verified exactly once');
  assert.equal(cs.length, 2, 'only sign and verify codesign calls are expected');
  assert.ok(cs.every((r) => !r.failed), 'codesign sign and verify must succeed');
  const sign = cs.find((r) => r.mode === 'sign')!, verify = cs.find((r) => r.mode === 'verify')!;
  const signAt = records.indexOf(sign), verifyAt = records.indexOf(verify);
  const swift = records.filter((r) => r.tool === 'swiftc');
  assert.equal(swift.length, 1, 'payload must be compiled exactly once');
  const swiftAt = records.indexOf(swift[0]!);
  assert.ok(swiftAt < signAt && signAt < verifyAt, 'compile, sign, and verify must run in strict order');
  if (firstPkg !== -1) assert.ok(verifyAt < firstPkg, 'compile, sign, and verify must run before any pkgbuild attempt');
  const signFlag = sign.args.findIndex((a) => a === '--sign' || a === '-s');
  const signId = sign.args.find((a) => a.startsWith('--sign='))?.slice('--sign='.length) ?? (signFlag !== -1 ? sign.args[signFlag + 1] : undefined);
  assert.equal(signId, '-', 'codesign sign must use the ad-hoc "-" identity');
  assert.ok(verify.args.some((a) => a === '--strict' || a.startsWith('--strict=')), 'codesign verify must use strict verification');
  assert.equal(swift[0]!.envTarget, null, 'swiftc must not receive a deployment target override');
  assert.equal(swift[0]!.args.some((a) => a === '-target' || a.includes('mmacosx-version-min')), false, 'swiftc must not pass an OS target override');
  assert.equal(records.filter((r) => r.tool === 'iconutil').length, 1, 'icns must be built once without extra icon manipulation');
  assert.equal(records.filter((r) => r.tool === 'sips').length, 10, 'iconset must be generated without extra icon manipulation');
  const list = pkgs(records);
  for (const pkg of list) {
    const comp = String(pkg.comp ?? '');
    assert.equal(sign.app, comp, 'codesign sign must target the packaged app bundle');
    assert.equal(verify.app, comp, 'codesign verify must target the packaged app bundle');
    assert.equal(swift[0]!.out, path.join(comp, 'Contents', 'MacOS', 'ReteCustomer'), 'swiftc output must be the bundle executable');
    assert.equal(pkg.sig, 'SIGNED_OK\n', 'pkgbuild must package the same ad hoc signed payload');
  }
}
function expectBaseline(h: Harness): void {
  finished(h, true);
  const list = pkgs(h.records); assert.equal(list.length, 1, 'ineligible or failed probe must invoke baseline pkgbuild exactly once');
  checkFlags(list[0]!, false); checkStaged(list[0]!, h); checkFile(h.output, 'DEFAULT_OK\n');
  checkProbe(h.records, false); checkSigned(h.records);
}
function expectLatest(h: Harness): void {
  finished(h, true);
  const list = pkgs(h.records); assert.equal(list.length, 1, 'eligible payload must invoke latest pkgbuild exactly once');
  checkFlags(list[0]!, true); checkStaged(list[0]!, h); checkFile(h.output, 'LATEST_OK\n');
  checkProbe(h.records, true); checkSigned(h.records);
}
function expectFallback(h: Harness): void {
  finished(h, true);
  const list = pkgs(h.records); assert.equal(list.length, 2, 'latest failure must fall back to default pkgbuild exactly once');
  checkFlags(list[0]!, true); checkFlags(list[1]!, false); checkStaged(list[0]!, h); checkStaged(list[1]!, h);
  assert.notEqual(path.resolve(String(list[0]!.out)), path.resolve(String(list[1]!.out)), 'fallback must use a different private staged path');
  checkFile(h.output, 'DEFAULT_OK\n'); checkProbe(h.records, true); checkSigned(h.records);
}

function slice(o: { arch?: string; platform?: string | number | null; minos?: string | null; extraMinos?: string; cmd?: string } = {}): string {
  const head = o.arch ? ['{{EXE}} (for architecture ' + o.arch + '):'] : [];
  const body = o.cmd === 'LC_VERSION_MIN_MACOSX' ? ['  version 10.15'] : [
    ...(o.platform === null ? [] : [' platform ' + (o.platform ?? 'MACOS')]),
    ...(o.minos === null ? [] : ['    minos ' + (o.minos ?? '10.15')]),
    ...(o.extraMinos ? ['    minos ' + o.extraMinos] : []),
  ];
  return [...head, 'Load command 10', '      cmd ' + (o.cmd ?? 'LC_BUILD_VERSION'), '  cmdsize 32', ...body, '      sdk 27.3'].join('\n') + '\n';
}

const BASELINE_CASES: Array<{ name: string; out: string; status?: number; omit?: boolean }> = [
  { name: 'older minos 10.14 with new SDK retains baseline', out: slice({ minos: '10.14' }) },
  { name: 'older minos 10.9 compares numerically and retains baseline', out: slice({ minos: '10.9' }) },
  { name: 'missing minos retains baseline even with new SDK', out: slice({ minos: null }) },
  { name: 'missing platform retains baseline', out: slice({ platform: null, minos: '10.15' }) },
  { name: 'unsupported platform retains baseline', out: slice({ platform: 2, minos: '27.0' }) },
  { name: 'LC_VERSION_MIN_MACOSX retains baseline', out: slice({ cmd: 'LC_VERSION_MIN_MACOSX' }) },
  { name: 'ambiguous repeated minos retains baseline', out: slice({ minos: '10.15', extraMinos: '10.14' }) },
  { name: 'fat slice with older minos retains baseline', out: slice({ arch: 'arm64', minos: '10.15' }) + slice({ arch: 'x86_64', minos: '10.14' }) },
  { name: 'incomplete fat slice metadata retains baseline', out: slice({ arch: 'arm64', minos: '10.15' }) + '{{EXE}} (for architecture x86_64):\n' },
  { name: 'unparseable vtool output retains baseline', out: 'vtool: unclassified build metadata\n' },
  { name: 'probe failure retains baseline', out: slice({ minos: '10.15' }), status: 1 },
  { name: 'absent xcrun retains baseline', out: slice({ minos: '10.15' }), omit: true },
];
const ELIGIBLE_CASES = [
  { name: 'real platform MACOS minos 27.0 sample uses latest', out: 'Load command 10\n      cmd LC_BUILD_VERSION\n  cmdsize 32\n platform MACOS\n    minos 27.0\n      sdk 27.3\n' },
  { name: 'numeric platform 1 minos 10.15 uses latest', out: slice({ platform: 1, minos: '10.15' }) },
  { name: 'fat slices all macOS at least 10.15 use latest', out: slice({ arch: 'arm64', platform: 1, minos: '10.15' }) + slice({ arch: 'x86_64', platform: 'MACOS', minos: '27.0' }) },
];
const FALLBACK_CASES: Array<{ name: string; latest: Behavior }> = [
  { name: 'latest nonzero exit with partial output falls back once', latest: { outcome: 'partial', content: 'LATEST_PARTIAL\n' } },
  { name: 'latest nonzero exit without output falls back once', latest: { outcome: 'fail' } },
  { name: 'latest missing target falls back once', latest: { outcome: 'missing' } },
  { name: 'latest empty target falls back once', latest: { outcome: 'empty' } },
  { name: 'latest symlink target falls back once', latest: { outcome: 'symlink' } },
];

for (const c of BASELINE_CASES) test(c.name, { skip: SKIP }, () => withRun(configFor({ stdout: c.out, status: c.status }), { omitXcrun: c.omit === true }, (h) => {
  expectBaseline(h);
  if (c.omit) assert.equal(h.records.some((r) => r.tool === 'xcrun'), false, 'absent xcrun must not be invoked');
}));
for (const c of ELIGIBLE_CASES) test(c.name, { skip: SKIP }, () => withRun(configFor({ stdout: c.out }), {}, expectLatest));
for (const c of FALLBACK_CASES) test(c.name, { skip: SKIP }, () => withRun(configFor({ stdout: slice({ minos: '10.15' }) }, { pkgbuild: { latest: c.latest, default: { outcome: 'success' } } }), {}, expectFallback));
test('both latest and default failures leave no output and fall back only once', { skip: SKIP }, () => {
  withRun(configFor({ stdout: slice({ minos: '10.15' }) }, { pkgbuild: { latest: { outcome: 'partial', content: 'PARTIAL_LATEST\n' }, default: { outcome: 'partial', content: 'PARTIAL_DEFAULT\n' } } }), {}, (h) => {
    finished(h, false); assert.equal(present(h.output), false, 'no final output on both failures');
    const list = pkgs(h.records); assert.equal(list.length, 2, 'fallback must be attempted exactly once after latest failure');
    checkFlags(list[0]!, true); checkFlags(list[1]!, false); checkStaged(list[0]!, h); checkStaged(list[1]!, h);
    assert.notEqual(path.resolve(String(list[0]!.out)), path.resolve(String(list[1]!.out)), 'fallback must not reuse failed latest staged path');
    checkProbe(h.records, true); checkSigned(h.records);
  });
});
for (const mode of ['sign', 'verify'] as const) test('codesign ' + mode + ' failure stops before packaging without fallback', { skip: SKIP }, () => {
  withRun(configFor({ stdout: slice({ minos: '10.15' }) }, { codesignFail: mode }), {}, (h) => {
    finished(h, false); assert.equal(present(h.output), false);
    const cs = h.records.filter((r) => r.tool === 'codesign');
    assert.equal(cs.some((r) => r.mode === mode && r.failed === true), true, mode + ' failure must be reached');
    if (mode === 'verify') assert.equal(cs.filter((r) => r.mode === 'sign' && !r.failed).length, 1, 'signing must precede verification');
    assert.equal(pkgs(h.records).length, 0, mode + ' failure must not invoke pkgbuild or fallback');
  });
});
for (const outcome of ['empty', 'symlink'] as const) test('default pkgbuild ' + outcome + ' output fails without publishing', { skip: SKIP }, () => {
  withRun(configFor({ stdout: slice({ minos: '10.14' }) }, { pkgbuild: { default: { outcome } } }), {}, (h) => {
    finished(h, false); assert.equal(present(h.output), false, 'no final output on invalid default package');
    const list = pkgs(h.records); assert.equal(list.length, 1, 'baseline pkgbuild must be attempted exactly once');
    checkFlags(list[0]!, false); checkStaged(list[0]!, h);
    checkProbe(h.records, false); checkSigned(h.records);
  });
});
test('fixture paths containing spaces build latest package successfully', { skip: SKIP }, () => withRun(configFor({ stdout: slice({ minos: '10.15' }) }), { spaces: true }, (h) => {
  assert.ok(h.root.includes(' '), 'fixture root must contain spaces');
  assert.ok(h.outDir.includes(' '), 'output directory must contain spaces');
  assert.ok(h.tmpDir.includes(' '), 'TMPDIR must contain spaces');
  expectLatest(h);
}));
test('plutil validation failure stops before packaging without fallback', { skip: SKIP }, () => {
  withRun(configFor({ stdout: slice({ minos: '10.15' }) }, { plutilFail: true }), {}, (h) => {
    finished(h, false); assert.equal(present(h.output), false);
    assert.equal(h.records.some((r) => r.tool === 'plutil' && r.failed === true), true, 'plutil failure must be reached');
    assert.equal(pkgs(h.records).length, 0, 'validation failure must not invoke pkgbuild or fallback');
  });
});
test('existing regular output is not clobbered and prevents packaging', { skip: SKIP }, () => withRun(configFor({ stdout: slice({ minos: '10.15' }) }), { prepare: (p) => writeFile(p.output, 'EXISTING\n', 0o600) }, (h) => {
  finished(h, false); checkFile(h.output, 'EXISTING\n'); assert.equal(pkgs(h.records).length, 0, 'existing output must prevent pkgbuild');
}));
test('existing symlink output is preserved with its target and prevents packaging', { skip: SKIP }, () => withRun(configFor({ stdout: slice({ minos: '10.15' }) }), { prepare: (p) => {
  const target = path.join(p.scratchDir, 'target'); writeFile(target, 'KEEP\n', 0o600); fs.symlinkSync(target, p.output);
} }, (h) => {
  finished(h, false);
  const st = fs.lstatSync(h.output);
  assert.equal(st.isSymbolicLink(), true, 'existing symlink must be preserved');
  assert.equal(fs.readlinkSync(h.output), path.join(h.scratchDir, 'target'), 'symlink target must be preserved');
  checkFile(path.join(h.scratchDir, 'target'), 'KEEP\n');
  assert.equal(pkgs(h.records).length, 0, 'symlink output must prevent pkgbuild');
}));
test('final output collision after latest packaging fails without fallback', { skip: SKIP }, () => {
  withRun((p) => configFor({ stdout: slice({ minos: '10.15' }) }, { pkgbuild: { latest: { outcome: 'success', afterFinal: p.output }, default: { outcome: 'success' } } }), {}, (h) => {
    const list = pkgs(h.records); assert.equal(list.length, 1, 'final output failure must not fall back');
    checkFlags(list[0]!, true); checkStaged(list[0]!, h); finished(h, false); checkFile(h.output, 'CONCURRENT\n');
    checkProbe(h.records, true); checkSigned(h.records);
  });
});
