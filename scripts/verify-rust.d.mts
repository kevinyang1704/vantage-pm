/** A `spawnSync`-shaped probe/run result, narrowed to the fields this gate reads. */
export interface ProbeResult {
  readonly status: number | null;
  readonly signal?: NodeJS.Signals | string | null;
  readonly error?: { readonly code?: string; readonly message?: string } | null;
}

/** The process environment this gate threads through cargo probes and runs. */
export type CargoEnv = Record<string, string | undefined>;

export type CargoProbeFn = (bin: string, env: CargoEnv) => ProbeResult;
export type PkgConfigProbeFn = (bin: string, args: readonly string[]) => ProbeResult;
export type CargoRunFn = (
  bin: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: CargoEnv },
) => ProbeResult;

/** Tri-state Cargo resolution: `missing` is skippable, `broken` never is. */
export type CargoResolution = { readonly env: CargoEnv } & (
  | { readonly status: 'found'; readonly cargoBin: string; readonly reason: null; readonly exitCode: null }
  | { readonly status: 'missing'; readonly cargoBin: null; readonly reason: string; readonly exitCode: null }
  | { readonly status: 'broken'; readonly cargoBin: string; readonly reason: string; readonly exitCode: number | null }
);

export function resolveCargoEnv(input?: {
  readonly env?: CargoEnv;
  readonly platform?: string;
  readonly homeDir?: string;
  readonly existsSyncFn?: (path: string) => boolean;
  readonly probeCargoFn?: CargoProbeFn;
}): CargoResolution;

export function hasLinuxWebkit2Gtk(input?: {
  readonly platform?: string;
  readonly probePkgConfigFn?: PkgConfigProbeFn;
}): boolean;

export interface RustStep {
  readonly name: string;
  readonly args: readonly string[];
}

export function buildRustSteps(input?: {
  readonly platform?: string;
  readonly hasWebkit2Gtk?: boolean;
  readonly allowMissingWebkit?: boolean;
}): { readonly steps: readonly RustStep[]; readonly skippedTauriReason: string | null };

export interface RustVerificationOutcome {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly incomplete: boolean;
  readonly executedSteps: readonly string[];
  readonly skippedReason: string | null;
  readonly failedStep: string | null;
  readonly cargoStatus: 'found' | 'missing' | 'broken';
}

export function runRustVerification(input?: {
  readonly skipIfNoCargo?: boolean;
  readonly requireRust?: boolean;
  readonly allowMissingWebkit?: boolean;
  readonly env?: CargoEnv;
  readonly platform?: string;
  readonly homeDir?: string;
  readonly cwd?: string;
  readonly existsSyncFn?: (path: string) => boolean;
  readonly probeCargoFn?: CargoProbeFn;
  readonly probePkgConfigFn?: PkgConfigProbeFn;
  readonly runCargoFn?: CargoRunFn;
  readonly log?: (message: string) => void;
  readonly error?: (message: string) => void;
}): RustVerificationOutcome;

export interface VerifyRustOptions {
  readonly skipIfNoCargo: boolean;
  readonly allowMissingWebkit: boolean;
  readonly requireRust: boolean;
}

export function parseVerifyRustArgs(input?: {
  readonly argv?: readonly string[];
  readonly env?: CargoEnv;
}): VerifyRustOptions;

export const LINUX_WEBKIT_PKG_CONFIG_MODULE: string;
export const MISSING_WEBKIT_HINT: string;
