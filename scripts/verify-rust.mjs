#!/usr/bin/env node
// Rust CI gate — the local reproduction of the `rust` job in `.github/workflows/ci.yml`
// and the gate `scripts/verify-ci.mjs` invokes. Runs, in order, stopping at the first
// failure: `cargo test -p pmapp-core`, `cargo test -p pmapp-server`, `cargo check -p
// pmapp-desktop` (src-tauri). Step 3 is mandatory on every platform; a host without the
// desktop libraries must accept the `--allow-missing-webkit` (PMAPP_ALLOW_MISSING_WEBKIT=1)
// exemption explicitly, which reports `INCOMPLETE VERIFICATION`. Cargo resolution is
// tri-state — `found` / `missing` (skippable) / `broken` (never skipped).

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The `pkg-config` module the Tauri (wry) build needs on Linux. */
export const LINUX_WEBKIT_PKG_CONFIG_MODULE = 'webkit2gtk-4.1';

const CRATE_STEPS = [
  { name: 'Rust tests: crates/pmapp-core', args: ['test', '--locked', '-p', 'pmapp-core'] },
  { name: 'Rust tests: crates/pmapp-server', args: ['test', '--locked', '-p', 'pmapp-server'] },
];
const TAURI_STEP = { name: 'Rust check: src-tauri (pmapp-desktop)', args: ['check', '--locked', '-p', 'pmapp-desktop'] };

/** The `node:path` flavour for the target platform, so separators match it. */
const pathFlavourFor = (platform) => (platform === 'win32' ? win32 : posix);
const cargoExecutableName = (platform) => (platform === 'win32' ? 'cargo.exe' : 'cargo');

/** The PATH variable name; Windows environments are case-insensitive. */
function pathVariableName(env, platform) {
  if (platform !== 'win32') return 'PATH';
  return Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
}

/** A copy of `env` whose PATH starts with `binDir`, using the platform delimiter. */
function withPathPrefix(env, platform, binDir) {
  const key = pathVariableName(env, platform);
  const current = env[key] ?? '';
  const { delimiter } = pathFlavourFor(platform);
  return { ...env, [key]: current ? `${binDir}${delimiter}${current}` : binDir };
}

/** A `spawnSync` result that did not complete successfully. */
const probeFailed = (probe) => probe.error != null || probe.signal != null || probe.status !== 0;

/** Describe why a probe failed, for the log line and the returned `reason`. */
function describeProbeFailure(probe, platform) {
  if (probe.error) return `spawn error${probe.error.code ? ` (${probe.error.code})` : ''}: ${probe.error.message ?? probe.error}`;
  if (probe.signal) return `terminated by signal ${probe.signal}`;
  if (platform === 'win32' && probe.status === 9009) return 'exited with status 9009 (command not found)';
  return `exited with status ${probe.status}`;
}

/** Fallback cargo binaries in resolution order: `$CARGO_HOME/bin`, then `~/.cargo/bin`. */
function fallbackCargoCandidates({ env, platform, homeDir }) {
  const flavour = pathFlavourFor(platform);
  const name = cargoExecutableName(platform);
  const candidates = [];
  if (env.CARGO_HOME?.trim()) candidates.push(flavour.join(env.CARGO_HOME.trim(), 'bin', name));
  if (homeDir) candidates.push(flavour.join(homeDir, '.cargo', 'bin', name));
  return [...new Set(candidates)];
}

/** Resolve a runnable cargo, distinguishing genuine absence from a broken executable. */
export function resolveCargoEnv({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  existsSyncFn = existsSync,
  probeCargoFn = defaultProbeCargo,
} = {}) {
  const statusOf = (probe) => (typeof probe.status === 'number' ? probe.status : null);
  const pathProbe = probeCargoFn('cargo', env);
  if (!probeFailed(pathProbe)) return { status: 'found', cargoBin: 'cargo', env, reason: null, exitCode: null };

  if (pathProbe.error?.code !== 'ENOENT') {
    // A cargo that exists but refuses to run is broken, never missing.
    const reason = `cargo --version on PATH ${describeProbeFailure(pathProbe, platform)}`;
    return { status: 'broken', cargoBin: 'cargo', env, reason, exitCode: statusOf(pathProbe) };
  }

  for (const candidate of fallbackCargoCandidates({ env, platform, homeDir })) {
    if (!existsSyncFn(candidate)) continue;
    const candidateEnv = withPathPrefix(env, platform, pathFlavourFor(platform).dirname(candidate));
    const candidateProbe = probeCargoFn(candidate, candidateEnv);
    if (!probeFailed(candidateProbe)) {
      return { status: 'found', cargoBin: candidate, env: candidateEnv, reason: null, exitCode: null };
    }
    const reason = `${candidate} --version ${describeProbeFailure(candidateProbe, platform)}`;
    return { status: 'broken', cargoBin: candidate, env: candidateEnv, reason, exitCode: statusOf(candidateProbe) };
  }

  const reason = 'cargo --version is not on PATH and no cargo binary exists in $CARGO_HOME/bin or ~/.cargo/bin';
  return { status: 'missing', cargoBin: null, env, reason, exitCode: null };
}

/** Whether this Linux host can build the Tauri (wry) shell; other platforms always can. */
export function hasLinuxWebkit2Gtk({ platform = process.platform, probePkgConfigFn = defaultProbePkgConfig } = {}) {
  if (platform !== 'linux') return true;
  return !probeFailed(probePkgConfigFn('pkg-config', ['--exists', LINUX_WEBKIT_PKG_CONFIG_MODULE]));
}

/** Human-readable opt-out instructions, shared by the failure path and the summary. */
export const MISSING_WEBKIT_HINT =
  `src-tauri (pmapp-desktop) needs ${LINUX_WEBKIT_PKG_CONFIG_MODULE} on Linux; install libwebkit2gtk-4.1-dev, ` +
  'or re-run with --allow-missing-webkit (PMAPP_ALLOW_MISSING_WEBKIT=1) to accept INCOMPLETE VERIFICATION.';

/** The Cargo steps, in order. `pmapp-desktop` is mandatory unless explicitly exempted. */
export function buildRustSteps({ platform = process.platform, hasWebkit2Gtk = true, allowMissingWebkit = false } = {}) {
  if (allowMissingWebkit === true && platform === 'linux' && hasWebkit2Gtk === false) {
    const skippedTauriReason =
      `INCOMPLETE VERIFICATION: skipped "${TAURI_STEP.name}" because ${LINUX_WEBKIT_PKG_CONFIG_MODULE} is not ` +
      'available on this Linux host (--allow-missing-webkit / PMAPP_ALLOW_MISSING_WEBKIT=1).';
    return { steps: CRATE_STEPS, skippedTauriReason };
  }
  return { steps: [...CRATE_STEPS, TAURI_STEP], skippedTauriReason: null };
}

/** Run the Rust gate. Every collaborator is injectable so tests drive each branch. */
export function runRustVerification({
  skipIfNoCargo = false,
  requireRust = false,
  allowMissingWebkit = false,
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  cwd = process.cwd(),
  existsSyncFn = existsSync,
  probeCargoFn = defaultProbeCargo,
  probePkgConfigFn = defaultProbePkgConfig,
  runCargoFn = defaultRunCargo,
  log = (message) => console.log(message),
  error = (message) => console.error(message),
} = {}) {
  const cargo = resolveCargoEnv({ env, platform, homeDir, existsSyncFn, probeCargoFn });
  const empty = { executedSteps: [], skippedReason: null, failedStep: null, incomplete: false };
  const abort = (exitCode, failedStep) => ({ ...empty, ok: false, exitCode, failedStep, cargoStatus: cargo.status });

  if (cargo.status === 'broken') {
    error(`verify:rust: ${cargo.reason}`);
    error('verify:rust: cargo exists but cannot run: a broken toolchain, not a missing one. Repair or remove it; --skip-if-no-cargo does not apply.');
    return abort(cargo.exitCode !== null && cargo.exitCode !== 0 ? cargo.exitCode : 1, 'cargo-probe');
  }

  if (cargo.status === 'missing') {
    if (skipIfNoCargo && !requireRust) {
      log(`verify:rust: SKIPPED — ${cargo.reason}.`);
      log('verify:rust: the Rust crates were NOT verified. Install Rust from https://rustup.rs, or set PMAPP_REQUIRE_RUST=1 to fail instead of skip.');
      return { ...empty, ok: true, exitCode: 0, incomplete: true, skippedReason: cargo.reason, cargoStatus: cargo.status };
    }
    error(`verify:rust: FAILED — ${cargo.reason}.`);
    error('verify:rust: install Rust (https://rustup.rs), or pass --skip-if-no-cargo to skip when it is absent.');
    return abort(1, 'cargo-missing');
  }

  const hasWebkit2Gtk = hasLinuxWebkit2Gtk({ platform, probePkgConfigFn });
  const { steps, skippedTauriReason } = buildRustSteps({ platform, hasWebkit2Gtk, allowMissingWebkit });
  if (skippedTauriReason) log(`verify:rust: ${skippedTauriReason}`);

  const executedSteps = [];
  for (const step of steps) {
    log(`\n===== verify:rust → ${step.name} =====`);
    log(`$ ${cargo.cargoBin} ${step.args.join(' ')}`);
    const result = runCargoFn(cargo.cargoBin, step.args, { cwd, env: cargo.env });
    executedSteps.push(step.name);
    if (!probeFailed(result)) continue;

    error(`\nverify:rust FAILED at step "${step.name}" (${describeProbeFailure(result, platform)}). Stopping.`);
    if (step.args.includes('pmapp-desktop') && platform === 'linux' && !hasWebkit2Gtk) error(`verify:rust: ${MISSING_WEBKIT_HINT}`);
    const status = typeof result.status === 'number' && result.status !== 0 ? result.status : 1;
    const incomplete = skippedTauriReason != null;
    return { ok: false, exitCode: status, incomplete, executedSteps, skippedReason: skippedTauriReason, failedStep: step.name, cargoStatus: cargo.status };
  }

  if (skippedTauriReason) {
    log(`\nverify:rust: INCOMPLETE VERIFICATION — every executed Cargo step passed, but "${TAURI_STEP.name}" was skipped (${LINUX_WEBKIT_PKG_CONFIG_MODULE} unavailable, opt-in --allow-missing-webkit). The desktop shell was NOT verified.`);
    return { ok: true, exitCode: 0, incomplete: true, executedSteps, skippedReason: skippedTauriReason, failedStep: null, cargoStatus: cargo.status };
  }

  log('\nverify:rust: all Rust crate tests and the src-tauri check passed.');
  return { ...empty, ok: true, exitCode: 0, executedSteps, cargoStatus: cargo.status };
}

/** `spawnSync` probe for `cargo --version`. */
function defaultProbeCargo(bin, env) {
  return spawnSync(bin, ['--version'], { env, shell: false, encoding: 'utf8' });
}

/** `spawnSync` probe for `pkg-config --exists <module>`. */
function defaultProbePkgConfig(bin, args) {
  return spawnSync(bin, args, { shell: false, encoding: 'utf8' });
}

/** Run one Cargo command with inherited stdio, never through a shell. */
function defaultRunCargo(bin, args, { cwd, env }) {
  return spawnSync(bin, args, { cwd, env, stdio: 'inherit', shell: false });
}

/** Parse the CLI flags / env opt-ins this script understands. */
export function parseVerifyRustArgs({ argv = process.argv.slice(2), env = process.env } = {}) {
  return {
    skipIfNoCargo: argv.includes('--skip-if-no-cargo'),
    allowMissingWebkit: argv.includes('--allow-missing-webkit') || env.PMAPP_ALLOW_MISSING_WEBKIT === '1',
    requireRust: env.PMAPP_REQUIRE_RUST === '1',
  };
}

const isMain = process.argv[1] != null && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) process.exit(runRustVerification(parseVerifyRustArgs()).exitCode);
