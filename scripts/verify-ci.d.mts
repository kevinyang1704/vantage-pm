/** One reproduced CI step: the executable plus its argument vector. */
export interface VerifyStep {
  readonly name: string;
  readonly cmd: string;
  readonly args: readonly string[];
}
/** `fast-gate` steps in `.github/workflows/ci.yml` order, ending with the Rust gate. */
export const FAST_GATE_STEPS: readonly VerifyStep[];
/** The `full-ci` job's three test steps, in workflow order. */
export const FULL_CI_STEPS: readonly VerifyStep[];
export function getSteps(fullMode: boolean): readonly VerifyStep[];
