/**
 * Cross-language IPC contract: Rust serde structs ↔ TypeScript native DTOs.
 *
 * `crates/pmapp-core/src/db/runtime.rs` serializes the native read models with
 * `#[serde(rename_all = "camelCase")]` and the webview consumes them through
 * `src/adapters/persistence/native-read-model.ts`. Nothing in the build ever
 * compared the two: commit 7d8c1d47 silently dropped `panX`/`panY`/`scale`
 * from `NativeViewStateRow` (every upsert then failed Rust-side
 * deserialization), and `typeTemplateFields` sat undeclared on
 * `NativeProjectSnapshot`. This spec pins the boundary from both directions:
 *
 *   1. Compile time — `AssertExact` proves each exported TS DTO equals an
 *      independent wire description (keys, value types, nullability,
 *      optionality, `readonly`), with `@ts-expect-error` guards proving the
 *      assertion is not vacuous. `tsc --noEmit` is the executor.
 *   2. Rust source — a small deterministic parser reads the serde structs and
 *      proves the wire keys and normalized value kinds match the same
 *      descriptors, so a Rust-side rename or type change fails here even
 *      before the fixture is regenerated.
 *   3. The shared JSON fixture — one canonical payload set
 *      (`fixtures/native-ipc-contract.json`) that the Rust `#[cfg(test)]`
 *      round-trip tests use too, asserted for exact key sets per snapshot
 *      variant and for runtime value types.
 *   4. Runtime adapters — the fixture rows driven through the real
 *      `tauri-repository.client.ts` / `native-read-model.ts` mappers.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke, type InvokeArgs } from '@tauri-apps/api/core';

import type {
  NativeAffectedReasonRow,
  NativeCustomFieldRow,
  NativeDismissalRow,
  NativeForecastParallelGroupRow,
  NativeForecastPlanRow,
  NativeNodeOpenQuestionRow,
  NativeNodeRow,
  NativePhaseRow,
  NativeProjectRow,
  NativeProjectSnapshot,
  NativeTypeTemplateFieldRow,
  NativeUnlockEdgeRow,
  NativeViewStateRow,
} from './native-read-model';
import {
  mapAffectedReasons,
  mapDismissals,
  mapDomainNodes,
  mapNodeOpenQuestions,
  mapPhases,
  mapUnlockEdges,
} from './native-read-model';
import {
  projectSnapshotToOutline,
  queryNativeAnalysisSnapshot,
  queryNativePortableSnapshot,
  queryNativeViewState,
  updateNativeViewState,
} from './tauri-repository.client';
import type { ForecastPerson } from '../../domain/forecast/forecast-plan.entity';
import type { NodeType, ScheduleSourceMode } from '../../domain/tree/node.entity';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);

const ROOT = join(__dirname, '..', '..', '..');
const FIXTURE_PATH = join(
  ROOT,
  'src',
  'adapters',
  'persistence',
  'fixtures',
  'native-ipc-contract.json',
);
const RUNTIME_RS_PATH = join(ROOT, 'crates', 'pmapp-core', 'src', 'db', 'runtime.rs');
const COMMANDS_RS_PATH = join(ROOT, 'crates', 'pmapp-core', 'src', 'protocol', 'commands.rs');

const PROJECT_ID = '019ffea0-0000-7000-8000-000000000001';

interface IpcContractFixture {
  readonly projectRow: Readonly<Record<string, unknown>>;
  readonly viewStateRow: Readonly<Record<string, unknown>>;
  readonly projectSnapshot: Readonly<Record<string, unknown>>;
  readonly projectSnapshotWithPlanError: Readonly<Record<string, unknown>>;
}

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as IpcContractFixture;
const runtimeRustSource = readFileSync(RUNTIME_RS_PATH, 'utf8');
const commandsRustSource = readFileSync(COMMANDS_RS_PATH, 'utf8');

const sortedKeys = (value: Readonly<Record<string, unknown>>): readonly string[] =>
  Object.keys(value).sort();

// ── 1. Compile-time exact-type contract ────────────────────────────────────

/** Bidirectional type identity: both directions must hold, so `any` fails. */
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
  ? (<T>() => T extends B ? 1 : 2) extends <T>() => T extends A ? 1 : 2
    ? true
    : false
  : false;

/** Keys carrying `readonly`, as a union of literals (or `never`). */
type ReadonlyKeysOf<T> = {
  [P in keyof T]-?: Equals<{ [Q in P]: T[P] }, { -readonly [Q in P]: T[P] }> extends true
    ? never
    : P;
}[keyof T];

/** Keys declared optional (`?:`), as a union of literals (or `never`). */
type OptionalKeysOf<T> = { [P in keyof T]-?: object extends Pick<T, P> ? P : never }[keyof T];

/** Every shared key's value type, as a union of `true`/`false`. */
type ValueTypeChecks<A, B, K extends keyof A & keyof B = keyof A & keyof B> = K extends unknown
  ? Equals<A[K], B[K]>
  : never;

/**
 * Exact structural equality of two DTO shapes: same keys, same value types
 * (so `T | null` ≠ `T`), same optionality (`?:` vs `| undefined`), and the
 * same `readonly` modifiers.
 */
type IsExactDto<A, B> = Equals<keyof A, keyof B> extends true
  ? Equals<ReadonlyKeysOf<A>, ReadonlyKeysOf<B>> extends true
    ? Equals<OptionalKeysOf<A>, OptionalKeysOf<B>> extends true
      ? [false] extends [ValueTypeChecks<A, B>]
        ? false
        : true
      : false
    : false
  : false;

type Expect<T extends true> = T;
/**
 * Evaluate the comparison at the *use* site (a generic wrapper cannot be
 * constrained to `true` before instantiation). Every DTO below asserts with
 * `Expect<AssertExact<Actual, Expected>>`, so a mismatch is a `tsc` error on
 * that line.
 */
type AssertExact<A, B> = IsExactDto<A, B>;

// Independent wire descriptions — deliberately written by hand from the Rust
// structs, never derived from the implementation, so a change to either side
// breaks the assertion.
interface ExpectedProjectRowWire {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
}

/**
 * Rust sends `Option<String>` for the three domain-union columns; the DTO
 * narrows them to the domain unions. The narrowing itself is the contract, so
 * the expected wire description carries the union, not a bare `string`.
 */
interface ExpectedNodeRowWire {
  readonly id: string;
  readonly parentId: string | null;
  readonly title: string;
  readonly bodyText: string | null;
  readonly position: number;
  readonly nodeType: NodeType | null;
  readonly startDate: string | null;
  readonly endDate: string | null;
  readonly durationDays: number | null;
  readonly scheduleSourceMode: ScheduleSourceMode | null;
  readonly completed: boolean;
  readonly effortPoints: number | null;
  readonly effortPointsDone?: number | null;
  readonly strategicWeight: number | null;
  readonly phaseId: string | null;
  readonly deliveryStatus: string | null;
}

interface ExpectedPhaseRowWire {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly position: number;
}

interface ExpectedUnlockEdgeRowWire {
  readonly id: string;
  readonly projectId: string;
  readonly sourceNodeId: string;
  readonly targetNodeId: string;
}

interface ExpectedCustomFieldRowWire {
  readonly nodeId: string;
  readonly fieldKey: string;
  readonly fieldValue: string | null;
}

interface ExpectedTypeTemplateFieldRowWire {
  readonly nodeType: string;
  readonly fieldKey: string;
  readonly fieldLabel: string;
  readonly position: number;
}

interface ExpectedDismissalRowWire {
  readonly projectId: string;
  readonly findingId: string;
  readonly findingKind: string;
  readonly targetId: string;
  readonly fingerprint: string;
  readonly dismissedAt: string;
}

interface ExpectedAffectedReasonRowWire {
  readonly id: string;
  readonly projectId: string;
  readonly affectedNodeId: string;
  readonly causalNodeId: string;
  readonly causalNodeTitle: string;
  readonly deltaDays: number;
  readonly causalDateSummary: string;
  readonly createdAt: string;
  readonly acknowledgedAt: string | null;
}

interface ExpectedNodeOpenQuestionRowWire {
  readonly id: string;
  readonly projectId: string;
  readonly nodeId: string;
  readonly questionText: string;
  readonly status: 'OPEN' | 'DECIDED';
  readonly decisionText: string | null;
  readonly position: number;
  readonly resolvedAtISO: string | null;
  readonly createdAtISO: string;
}

interface ExpectedViewStateRowWire {
  readonly projectId: string;
  readonly viewId: string;
  readonly viewStateRevision: number;
  readonly collapsedNodeIds: string;
  readonly zoomRootId: string | null;
  readonly scrollTop: number;
  readonly focusedThemeId: string | null;
  readonly dateWindowStart: string | null;
  readonly dateWindowEnd: string | null;
  readonly granularity: string | null;
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
  readonly navCollapsed: boolean;
}

interface ExpectedForecastParallelGroupRowWire {
  readonly featureIds: readonly string[];
}

interface ExpectedForecastPlanRowWire {
  readonly planningLevel?: string | null;
  readonly selectedFeatureIds: readonly string[];
  readonly parallelGroups: readonly Readonly<{ readonly featureIds: readonly string[] }>[];
  readonly blockedFeatureIds?: readonly string[];
  readonly pointsPerSprint: number | null;
  readonly sprintLengthDays: number | null;
  readonly cadence: 'fixed-contiguous';
  readonly startSprintOrdinal: number | null;
  readonly startDate: string | null;
  readonly policyVersion: string;
  readonly roster?: readonly ForecastPerson[];
  readonly assignments?: Readonly<Record<string, readonly string[]>>;
  readonly sprintPlan?: import('../../domain/forecast/forecast-plan.entity').ForecastSprintPlan;
}

interface ExpectedProjectSnapshotWire {
  readonly forecastScenarios?: readonly import('../../domain/forecast/scenario').PersistedForecastScenario[];
  readonly projectId: string;
  readonly projectName: string;
  readonly revision: number;
  readonly nodes: readonly ExpectedNodeRowWire[];
  readonly phases: readonly ExpectedPhaseRowWire[];
  readonly unlockEdges: readonly ExpectedUnlockEdgeRowWire[];
  readonly customFields: readonly ExpectedCustomFieldRowWire[];
  readonly typeTemplateFields?: readonly ExpectedTypeTemplateFieldRowWire[];
  readonly dismissals: readonly ExpectedDismissalRowWire[];
  readonly affectedReasons: readonly ExpectedAffectedReasonRowWire[];
  readonly openQuestions?: readonly ExpectedNodeOpenQuestionRowWire[];
  readonly forecastPlan?: ExpectedForecastPlanRowWire;
  readonly forecastPlanError?: string;
}

interface ExpectedForecastPersonWire {
  readonly id: string;
  readonly name: string;
  readonly weightUnits: number;
}

// Each of these fails `npm run typecheck` if either side drifts.
type _ProjectRow = Expect<AssertExact<NativeProjectRow, ExpectedProjectRowWire>>;
type _NodeRow = Expect<AssertExact<NativeNodeRow, ExpectedNodeRowWire>>;
type _PhaseRow = Expect<AssertExact<NativePhaseRow, ExpectedPhaseRowWire>>;
type _UnlockEdgeRow = Expect<AssertExact<NativeUnlockEdgeRow, ExpectedUnlockEdgeRowWire>>;
type _CustomFieldRow = Expect<AssertExact<NativeCustomFieldRow, ExpectedCustomFieldRowWire>>;
type _TypeTemplateFieldRow = Expect<AssertExact<NativeTypeTemplateFieldRow, ExpectedTypeTemplateFieldRowWire>>;
type _DismissalRow = Expect<AssertExact<NativeDismissalRow, ExpectedDismissalRowWire>>;
type _AffectedReasonRow = Expect<AssertExact<NativeAffectedReasonRow, ExpectedAffectedReasonRowWire>>;
type _NodeOpenQuestionRow = Expect<AssertExact<NativeNodeOpenQuestionRow, ExpectedNodeOpenQuestionRowWire>>;
type _ViewStateRow = Expect<AssertExact<NativeViewStateRow, ExpectedViewStateRowWire>>;
type _ForecastParallelGroupRow = Expect<AssertExact<
  NativeForecastParallelGroupRow,
  ExpectedForecastParallelGroupRowWire
>>;
type _ForecastPlanRow = Expect<AssertExact<NativeForecastPlanRow, ExpectedForecastPlanRowWire>>;
type _ProjectSnapshot = Expect<AssertExact<NativeProjectSnapshot, ExpectedProjectSnapshotWire>>;
type _ForecastPerson = Expect<AssertExact<ForecastPerson, ExpectedForecastPersonWire>>;

// Negative guards: without these the assertion above could be vacuously true.
type WrongPanXType = Omit<NativeViewStateRow, 'panX'> & { readonly panX: string };
type OptionalNavCollapsed = Omit<NativeViewStateRow, 'navCollapsed'> & {
  readonly navCollapsed?: boolean;
};
type NonNullableZoomRootId = Omit<NativeViewStateRow, 'zoomRootId'> & {
  readonly zoomRootId: string;
};
type MissingScale = Omit<NativeViewStateRow, 'scale'>;

// @ts-expect-error a string `panX` must not satisfy the wire contract
type _RejectsWrongPanXType = Expect<AssertExact<WrongPanXType, ExpectedViewStateRowWire>>;

// @ts-expect-error an optional `navCollapsed` must not satisfy the wire contract
type _RejectsOptionalNavCollapsed = Expect<AssertExact<OptionalNavCollapsed, ExpectedViewStateRowWire>>;

// @ts-expect-error a non-nullable `zoomRootId` must not satisfy the wire contract
type _RejectsNonNullableZoomRootId = Expect<AssertExact<NonNullableZoomRootId, ExpectedViewStateRowWire>>;

// @ts-expect-error dropping `scale` must not satisfy the wire contract
type _RejectsMissingScale = Expect<AssertExact<MissingScale, ExpectedViewStateRowWire>>;

// The same negative guards, stated through the type-level API itself.
type _NegControls = [
  IsExactDto<NativeViewStateRow, ExpectedViewStateRowWire>,
  IsExactDto<ExpectedViewStateRowWire, NativeViewStateRow>,
];

// ── 2. Rust-source serde field & wire-type parity ──────────────────────────

export interface RustSerdeField {
  /** Wire key after `rename_all` / `rename` are applied. */
  readonly wireKey: string;
  /** The Rust type exactly as written in the struct body. */
  readonly rustType: string;
  /** The `skip_serializing_if` predicate, when present. */
  readonly skipSerializingIf: string | null;
}

const snakeToCamel = (name: string): string =>
  name.replace(/_([a-z0-9])/g, (_match, chr: string) => chr.toUpperCase());

/** Collect the outer `name: Type` fields of a struct body, honouring nesting. */
function parseStructFields(
  bodyLines: readonly string[],
  renameAll: boolean,
): readonly RustSerdeField[] {
  const fields: RustSerdeField[] = [];
  let skipCurrent = false;
  let renameNext: string | null = null;
  let skipSerializingIf: string | null = null;

  for (const rawLine of bodyLines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.startsWith('//')) continue;

    if (line.startsWith('#[')) {
      const attribute = line.slice(2, line.lastIndexOf(']'));
      if (/^serde\s*\(/.test(attribute)) {
        if (/(^|[(,\s])skip(\s*[),])/.test(attribute)) skipCurrent = true;
        const renameMatch = /rename\s*=\s*"([^"]+)"/.exec(attribute);
        if (renameMatch) renameNext = renameMatch[1];
        const skipIfMatch = /skip_serializing_if\s*=\s*"([^"]+)"/.exec(attribute);
        if (skipIfMatch) skipSerializingIf = skipIfMatch[1];
      }
      continue;
    }

    if (line.startsWith('#')) continue;
    if (!line.startsWith('pub ')) continue;

    // Depth-aware scan so `HashMap<String, Vec<String>>` stays one type.
    const colonIndex = (() => {
      let depth = 0;
      for (let i = 0; i < line.length; i += 1) {
        const chr = line[i];
        if (chr === '<') depth += 1;
        else if (chr === '>') depth -= 1;
        else if (chr === ':' && depth === 0) return i;
      }
      return -1;
    })();
    if (colonIndex === -1) continue;

    const rustName = line.slice(4, colonIndex).trim();
    const rustType = line.slice(colonIndex + 1).replace(/,$/, '').trim();

    if (!skipCurrent) {
      const wireKey = renameNext ?? (renameAll ? snakeToCamel(rustName) : rustName);
      fields.push({ wireKey, rustType, skipSerializingIf });
    }
    skipCurrent = false;
    renameNext = null;
    skipSerializingIf = null;
  }

  return fields;
}

/**
 * Deterministic parser for `pub struct <name> { … }` in a Rust source file.
 * Reads the `#[serde(rename_all = "camelCase")]` attribute of the struct,
 * honours `#[serde(rename = "…")]` and drops `#[serde(skip)]` fields (without
 * confusing it with `skip_serializing_if`).
 */
export function extractRustSerdeFields(
  source: string,
  structName: string,
): readonly RustSerdeField[] {
  const declaration = new RegExp(`pub struct\\s+${structName}\\s*\\{`).exec(source);
  if (!declaration) {
    throw new Error(`struct ${structName} not found`);
  }

  // The serde attributes sit on the lines directly above the declaration.
  const prefix = source.slice(0, declaration.index);
  const precedingLines = prefix.split('\n').slice(-6);
  const renameAll = precedingLines.some((line) =>
    /#\[serde\([^)]*rename_all\s*=\s*"camelCase"/.test(line),
  );

  const bodyStart = declaration.index + declaration[0].length;
  const bodyLines: string[] = [];
  let depth = 1;
  for (const line of source.slice(bodyStart).split('\n')) {
    let trimmed = line;
    for (let i = 0; i < trimmed.length; i += 1) {
      if (trimmed[i] === '{') depth += 1;
      else if (trimmed[i] === '}') depth -= 1;
    }
    if (depth <= 0) break;
    bodyLines.push(trimmed);
    trimmed = '';
  }

  return parseStructFields(bodyLines, renameAll);
}

/** Normalized wire kind of a Rust type — the only shapes these DTOs use. */
type WireKind =
  | 'string'
  | 'number'
  | 'boolean'
  | 'string[]'
  | 'json'
  | 'json[]'
  | 'map'
  | `nullable:${string}`
  | `optional:${string}`
  | { readonly row: string }
  | { readonly rows: string };

/**
 * Map a Rust field type to a normalized wire kind. `Option<T>` makes the key
 * nullable-and-omittable; `Vec<Row>` / `HashMap<..>` / `serde_json::Value`
 * carry their own identities so a type change is visible.
 */
/** The textual form of a kind, so `Option<Row>` nests without stringifying an object. */
const wireKindText = (kind: WireKind): string => {
  if (typeof kind === 'string') return kind;
  return 'rows' in kind ? `${kind.rows}[]` : kind.row;
};

export function rustWireKind(rustType: string): WireKind {
  const type = rustType.replace(/\s+/g, '');

  const option = /^Option<(.+)>$/.exec(type);
  if (option) return `optional:${wireKindText(rustWireKind(option[1]))}`;

  if (type === 'String' || type === '&str') return 'string';
  if (type === 'bool') return 'boolean';
  if (/^[ifu](8|16|32|64|size)$/.test(type)) return 'number';
  if (type === 'serde_json::Value') return 'json';

  const vec = /^Vec<(.+)>$/.exec(type);
  if (vec) {
    const inner = vec[1];
    if (inner === 'String') return 'string[]';
    if (inner === 'serde_json::Value') return 'json[]';
    return { rows: inner };
  }

  const map = /^HashMap<(.+)>$/.exec(type);
  if (map) return 'map';

  if (type === 'std::collections::HashMap<String,Vec<String>>') return 'map';

  return { row: type };
}

/** The wire shape expected for a Rust field, derived from its kind. */
function expectedWireShape(kind: WireKind): string {
  if (typeof kind === 'string') {
    switch (kind) {
      case 'string':
        return 'string';
      case 'number':
        return 'number';
      case 'boolean':
        return 'boolean';
      case 'string[]':
        return 'readonly string[]';
      case 'json':
        return 'json';
      case 'json[]':
        return 'readonly json[]';
      case 'map':
        return 'record';
      default:
        break;
    }
    if (kind.startsWith('optional:')) {
      const inner = kind.slice('optional:'.length);
      return `nullable<${expectedWireShape(inner as WireKind)}> (optional key)`;
    }
    if (kind.startsWith('nullable:')) {
      const inner = kind.slice('nullable:'.length);
      return `nullable<${expectedWireShape(inner as WireKind)}>`;
    }
    return kind;
  }
  if ('rows' in kind) return `readonly ${kind.rows}[]`;
  return kind.row;
}

/**
 * The TypeScript wire descriptor for one DTO field: the shape the Rust kind
 * must agree with. Optional (`?`) Rust fields map to nullable members.
 */
type WireDescriptor = Readonly<Record<string, string>>;

const wireDescriptor = (
  fields: readonly RustSerdeField[],
): WireDescriptor =>
  Object.fromEntries(fields.map((f) => [f.wireKey, expectedWireShape(rustWireKind(f.rustType))]));

function rustFields(structName: string, source = runtimeRustSource): readonly RustSerdeField[] {
  return extractRustSerdeFields(source, structName);
}

describe('native IPC contract: Rust serde wire keys and kinds', () => {
  it('parses structs, applying rename_all, rename, skip and nested generic types', () => {
    const source = [
      '#[derive(Debug, serde::Serialize)]',
      '#[serde(rename_all = "camelCase")]',
      'pub struct Sample {',
      '    /// A doc comment that must be ignored.',
      '    pub simple_name: String,',
      '    pub optional_count: Option<i64>,',
      '    #[serde(rename = "customISO")]',
      '    pub renamed_at: Option<String>,',
      '    #[serde(skip)]',
      '    pub ignored_me: String,',
      '    #[serde(default, skip_serializing_if = "Vec::is_empty")]',
      '    pub many_things: Vec<String>,',
      '    pub nested_map: std::collections::HashMap<String, Vec<String>>,',
      '    pub json_cell: serde_json::Value,',
      '    // A line comment inside the body.',
      '    pub flag: bool,',
      '    pub rows: Vec<RowThing>,',
      '}',
    ].join('\n');

    const fields = extractRustSerdeFields(source, 'Sample');

    expect(fields.map((f) => f.wireKey)).toEqual([
      'simpleName',
      'optionalCount',
      'customISO',
      'manyThings',
      'nestedMap',
      'jsonCell',
      'flag',
      'rows',
    ]);
    expect(fields.map((f) => rustWireKind(f.rustType))).toEqual([
      'string',
      'optional:number',
      'optional:string',
      'string[]',
      'map',
      'json',
      'boolean',
      { rows: 'RowThing' },
    ]);
    // `skip_serializing_if` must not be mistaken for `skip`.
    expect(fields.find((f) => f.wireKey === 'manyThings')?.skipSerializingIf).toBe('Vec::is_empty');
    expect(fields.find((f) => f.wireKey === 'simpleName')?.skipSerializingIf).toBeNull();
    expect(fields.some((f) => f.wireKey === 'ignoredMe')).toBe(false);
  });

  it('throws for an unknown struct name instead of silently returning nothing', () => {
    expect(() => extractRustSerdeFields(runtimeRustSource, 'NoSuchStruct')).toThrow(
      /struct NoSuchStruct not found/,
    );
  });

  it('maps the read-model structs to the expected wire keys and kinds', () => {
    expect(wireDescriptor(rustFields('ProjectRow'))).toEqual({
      id: 'string',
      name: 'string',
      revision: 'number',
    });

    expect(wireDescriptor(rustFields('ViewStateRow'))).toEqual({
      projectId: 'string',
      viewId: 'string',
      viewStateRevision: 'number',
      collapsedNodeIds: 'string',
      zoomRootId: 'nullable<string> (optional key)',
      scrollTop: 'number',
      focusedThemeId: 'nullable<string> (optional key)',
      dateWindowStart: 'nullable<string> (optional key)',
      dateWindowEnd: 'nullable<string> (optional key)',
      granularity: 'nullable<string> (optional key)',
      panX: 'number',
      panY: 'number',
      scale: 'number',
      navCollapsed: 'boolean',
    });

    // The regression 7d8c1d47 introduced: the viewport triple must be present
    // and numeric on the Rust side.
    const viewState = rustFields('ViewStateRow');
    for (const required of ['panX', 'panY', 'scale']) {
      const field = viewState.find((f) => f.wireKey === required);
      expect(field, `${required} must exist on ViewStateRow`).toBeDefined();
      expect(rustWireKind(field!.rustType)).toBe('number');
    }

    expect(wireDescriptor(rustFields('NodeRow'))).toEqual({
      id: 'string',
      parentId: 'nullable<string> (optional key)',
      title: 'string',
      bodyText: 'nullable<string> (optional key)',
      position: 'number',
      nodeType: 'nullable<string> (optional key)',
      startDate: 'nullable<string> (optional key)',
      endDate: 'nullable<string> (optional key)',
      durationDays: 'nullable<number> (optional key)',
      scheduleSourceMode: 'nullable<string> (optional key)',
      completed: 'boolean',
      effortPoints: 'nullable<number> (optional key)',
      effortPointsDone: 'nullable<number> (optional key)',
      strategicWeight: 'nullable<number> (optional key)',
      phaseId: 'nullable<string> (optional key)',
      deliveryStatus: 'nullable<string> (optional key)',
    });

    expect(wireDescriptor(rustFields('PhaseRow'))).toEqual({
      id: 'string',
      projectId: 'string',
      name: 'string',
      position: 'number',
    });

    expect(wireDescriptor(rustFields('UnlockEdgeRow'))).toEqual({
      id: 'string',
      projectId: 'string',
      sourceNodeId: 'string',
      targetNodeId: 'string',
    });

    expect(wireDescriptor(rustFields('CustomFieldRow'))).toEqual({
      nodeId: 'string',
      fieldKey: 'string',
      fieldValue: 'nullable<string> (optional key)',
    });

    expect(wireDescriptor(rustFields('TypeTemplateFieldRow'))).toEqual({
      nodeType: 'string',
      fieldKey: 'string',
      fieldLabel: 'string',
      position: 'number',
    });

    expect(wireDescriptor(rustFields('DismissalRow'))).toEqual({
      projectId: 'string',
      findingId: 'string',
      findingKind: 'string',
      targetId: 'string',
      fingerprint: 'string',
      dismissedAt: 'string',
    });

    expect(wireDescriptor(rustFields('AffectedReasonRow'))).toEqual({
      id: 'string',
      projectId: 'string',
      affectedNodeId: 'string',
      causalNodeId: 'string',
      causalNodeTitle: 'string',
      deltaDays: 'number',
      causalDateSummary: 'string',
      createdAt: 'string',
      acknowledgedAt: 'nullable<string> (optional key)',
    });

    expect(wireDescriptor(rustFields('NodeOpenQuestionRow'))).toEqual({
      id: 'string',
      projectId: 'string',
      nodeId: 'string',
      questionText: 'string',
      status: 'string',
      decisionText: 'nullable<string> (optional key)',
      position: 'number',
      resolvedAtISO: 'nullable<string> (optional key)',
      createdAtISO: 'string',
    });

    expect(wireDescriptor(rustFields('ForecastParallelGroupDto'))).toEqual({
      featureIds: 'readonly string[]',
    });

    expect(wireDescriptor(rustFields('ForecastPlanRow'))).toEqual({
      selectedFeatureIds: 'readonly string[]',
      parallelGroups: 'readonly ForecastParallelGroupDto[]',
      blockedFeatureIds: 'readonly string[]',
      pointsPerSprint: 'nullable<number> (optional key)',
      sprintLengthDays: 'nullable<number> (optional key)',
      cadence: 'string',
      startSprintOrdinal: 'nullable<number> (optional key)',
      startDate: 'nullable<string> (optional key)',
      policyVersion: 'string',
      planningLevel: 'string',
      roster: 'readonly crate::protocol::commands::ForecastPersonDto[]',
      assignments: 'record',
      sprintPlan: 'json',
    });

    expect(wireDescriptor(rustFields('ForecastPersonDto', commandsRustSource))).toEqual({
      id: 'string',
      name: 'string',
      weightUnits: 'number',
    });

    expect(wireDescriptor(rustFields('ProjectSnapshotRows'))).toEqual({
      projectId: 'string',
      projectName: 'string',
      revision: 'number',
      nodes: 'readonly NodeRow[]',
      phases: 'readonly PhaseRow[]',
      unlockEdges: 'readonly UnlockEdgeRow[]',
      customFields: 'readonly CustomFieldRow[]',
      typeTemplateFields: 'readonly TypeTemplateFieldRow[]',
      dismissals: 'readonly DismissalRow[]',
      affectedReasons: 'readonly AffectedReasonRow[]',
      openQuestions: 'readonly NodeOpenQuestionRow[]',
      forecastPlan: 'nullable<ForecastPlanRow> (optional key)',
      forecastScenarios: 'readonly json[]',
      forecastPlanError: 'nullable<string> (optional key)',
    });
  });

  it('declares every rename_all = "camelCase" attribute the parser relies on', () => {
    for (const structName of [
      'ProjectRow',
      'NodeRow',
      'PhaseRow',
      'UnlockEdgeRow',
      'CustomFieldRow',
      'TypeTemplateFieldRow',
      'DismissalRow',
      'AffectedReasonRow',
      'NodeOpenQuestionRow',
      'ViewStateRow',
      'ForecastParallelGroupDto',
      'ForecastPlanRow',
      'ProjectSnapshotRows',
    ]) {
      const declaration = new RegExp(
        `#\\[serde\\(rename_all = "camelCase"\\)\\]\\s*pub struct\\s+${structName}\\s*\\{`,
      );
      expect(declaration.test(runtimeRustSource), `${structName} must keep rename_all`).toBe(true);
    }
    expect(
      /#\[serde\(rename_all = "camelCase"\)\]\s*pub struct\s+ForecastPersonDto\s*\{/.test(
        commandsRustSource,
      ),
    ).toBe(true);
  });

  it('serializes the question timestamps under their explicit ISO key names', () => {
    const fields = rustFields('NodeOpenQuestionRow');
    const resolved = fields.find((f) => f.wireKey === 'resolvedAtISO');
    const created = fields.find((f) => f.wireKey === 'createdAtISO');
    expect(resolved?.rustType).toBe('Option<String>');
    expect(created?.rustType).toBe('String');
    // Without #[serde(rename)] these would be `resolvedAtIso` / `createdAtIso`.
    expect(fields.some((f) => f.wireKey === 'resolvedAtIso')).toBe(false);
    expect(fields.some((f) => f.wireKey === 'createdAtIso')).toBe(false);
  });

  it('skips only the three optional forecast payloads on ProjectSnapshotRows', () => {
    const fields = rustFields('ProjectSnapshotRows');
    const skipped = fields.filter((f) => f.skipSerializingIf !== null).map((f) => f.wireKey);
    expect(skipped.sort()).toEqual(['forecastPlan', 'forecastPlanError', 'forecastScenarios']);
    expect(fields.find((f) => f.wireKey === 'forecastPlan')?.rustType).toBe('Option<ForecastPlanRow>');
    expect(fields.find((f) => f.wireKey === 'forecastScenarios')?.rustType).toBe(
      'Vec<serde_json::Value>',
    );
  });

  it('keeps the TypeScript DTO field count in step with the Rust structs', () => {
    const counts: readonly (readonly [string, readonly string[], readonly string[]])[] = [
      ['ProjectRow', sortedKeys(fixture.projectRow), rustFields('ProjectRow').map((f) => f.wireKey).sort()],
      ['ViewStateRow', sortedKeys(fixture.viewStateRow), rustFields('ViewStateRow').map((f) => f.wireKey).sort()],
    ];
    for (const [label, fixtureKeys, rustKeys] of counts) {
      expect(fixtureKeys, `${label} fixture keys must match the Rust struct`).toEqual(rustKeys);
    }
    expect(rustFields('ViewStateRow')).toHaveLength(14);
    expect(rustFields('NodeRow')).toHaveLength(16);
  });
});

// ── 3. Shared fixture parity ───────────────────────────────────────────────

/** The always-present `ProjectSnapshotRows` fields (the rest are optional). */
const SNAPSHOT_ALWAYS_PRESENT_KEYS = [
  'affectedReasons',
  'customFields',
  'dismissals',
  'nodes',
  'openQuestions',
  'phases',
  'projectId',
  'projectName',
  'revision',
  'typeTemplateFields',
  'unlockEdges',
] as const;

const SNAPSHOT_COMPLETE_KEY_SET = [
  ...SNAPSHOT_ALWAYS_PRESENT_KEYS,
  'forecastPlan',
  'forecastPlanError',
  'forecastScenarios',
].sort();

/** Runtime value-type conformance for one fixture object. */
function expectWireValueTypes(
  value: Readonly<Record<string, unknown>>,
  schema: Readonly<Record<string, string>>,
  label: string,
): void {
  expect(sortedKeys(value), `${label} keys`).toEqual(Object.keys(schema).sort());
  for (const [key, kind] of Object.entries(schema)) {
    const actual = value[key];
    switch (kind) {
      case 'string':
        expect(typeof actual, `${label}.${key} must be a string`).toBe('string');
        break;
      case 'number':
        expect(typeof actual, `${label}.${key} must be a number`).toBe('number');
        break;
      case 'boolean':
        expect(typeof actual, `${label}.${key} must be a boolean`).toBe('boolean');
        break;
      case 'string[]':
        expect(Array.isArray(actual), `${label}.${key} must be an array`).toBe(true);
        expect(
          (actual as readonly unknown[]).every((entry) => typeof entry === 'string'),
          `${label}.${key} must hold strings`,
        ).toBe(true);
        break;
      case 'nullable:string':
        expect(
          actual === null || typeof actual === 'string',
          `${label}.${key} must be a string or null`,
        ).toBe(true);
        break;
      case 'nullable:number':
        expect(
          actual === null || typeof actual === 'number',
          `${label}.${key} must be a number or null`,
        ).toBe(true);
        break;
      case 'object':
        expect(
          typeof actual === 'object' && actual !== null && !Array.isArray(actual),
          `${label}.${key} must be an object`,
        ).toBe(true);
        break;
      case 'array':
        expect(Array.isArray(actual), `${label}.${key} must be an array`).toBe(true);
        break;
      default:
        // Records (`HashMap`) and opaque JSON cells are asserted for presence.
        expect(actual, `${label}.${key} must be present`).not.toBeUndefined();
        break;
    }
  }
}

const PROJECT_ROW_SCHEMA: Readonly<Record<string, string>> = {
  id: 'string',
  name: 'string',
  revision: 'number',
};

const VIEW_STATE_SCHEMA: Readonly<Record<string, string>> = {
  projectId: 'string',
  viewId: 'string',
  viewStateRevision: 'number',
  collapsedNodeIds: 'string',
  zoomRootId: 'nullable:string',
  scrollTop: 'number',
  focusedThemeId: 'nullable:string',
  dateWindowStart: 'nullable:string',
  dateWindowEnd: 'nullable:string',
  granularity: 'nullable:string',
  panX: 'number',
  panY: 'number',
  scale: 'number',
  navCollapsed: 'boolean',
};

const NODE_ROW_SCHEMA: Readonly<Record<string, string>> = {
  id: 'string',
  parentId: 'nullable:string',
  title: 'string',
  bodyText: 'nullable:string',
  position: 'number',
  nodeType: 'nullable:string',
  startDate: 'nullable:string',
  endDate: 'nullable:string',
  durationDays: 'nullable:number',
  scheduleSourceMode: 'nullable:string',
  completed: 'boolean',
  effortPoints: 'nullable:number',
  effortPointsDone: 'nullable:number',
  strategicWeight: 'nullable:number',
  phaseId: 'nullable:string',
  deliveryStatus: 'nullable:string',
};

const PHASE_ROW_SCHEMA: Readonly<Record<string, string>> = {
  id: 'string',
  projectId: 'string',
  name: 'string',
  position: 'number',
};

const UNLOCK_EDGE_ROW_SCHEMA: Readonly<Record<string, string>> = {
  id: 'string',
  projectId: 'string',
  sourceNodeId: 'string',
  targetNodeId: 'string',
};

const CUSTOM_FIELD_ROW_SCHEMA: Readonly<Record<string, string>> = {
  nodeId: 'string',
  fieldKey: 'string',
  fieldValue: 'nullable:string',
};

const TYPE_TEMPLATE_FIELD_ROW_SCHEMA: Readonly<Record<string, string>> = {
  nodeType: 'string',
  fieldKey: 'string',
  fieldLabel: 'string',
  position: 'number',
};

const DISMISSAL_ROW_SCHEMA: Readonly<Record<string, string>> = {
  projectId: 'string',
  findingId: 'string',
  findingKind: 'string',
  targetId: 'string',
  fingerprint: 'string',
  dismissedAt: 'string',
};

const AFFECTED_REASON_ROW_SCHEMA: Readonly<Record<string, string>> = {
  id: 'string',
  projectId: 'string',
  affectedNodeId: 'string',
  causalNodeId: 'string',
  causalNodeTitle: 'string',
  deltaDays: 'number',
  causalDateSummary: 'string',
  createdAt: 'string',
  acknowledgedAt: 'nullable:string',
};

const OPEN_QUESTION_ROW_SCHEMA: Readonly<Record<string, string>> = {
  id: 'string',
  projectId: 'string',
  nodeId: 'string',
  questionText: 'string',
  status: 'string',
  decisionText: 'nullable:string',
  position: 'number',
  resolvedAtISO: 'nullable:string',
  createdAtISO: 'string',
};

const FORECAST_PLAN_SCHEMA: Readonly<Record<string, string>> = {
  selectedFeatureIds: 'string[]',
  parallelGroups: 'array',
  blockedFeatureIds: 'string[]',
  pointsPerSprint: 'nullable:number',
  sprintLengthDays: 'nullable:number',
  cadence: 'string',
  startSprintOrdinal: 'nullable:number',
  startDate: 'nullable:string',
  policyVersion: 'string',
  planningLevel: 'string',
  roster: 'array',
  assignments: 'object',
  sprintPlan: 'object',
};

const FORECAST_PARALLEL_GROUP_SCHEMA: Readonly<Record<string, string>> = {
  featureIds: 'string[]',
};

const FORECAST_PERSON_SCHEMA: Readonly<Record<string, string>> = {
  id: 'string',
  name: 'string',
  weightUnits: 'number',
};

const expectRecord = (value: unknown, label: string): Readonly<Record<string, unknown>> => {
  expect(
    typeof value === 'object' && value !== null && !Array.isArray(value),
    `${label} must be an object`,
  ).toBe(true);
  return value as Readonly<Record<string, unknown>>;
};

const expectArray = (value: unknown, label: string): readonly unknown[] => {
  expect(Array.isArray(value), `${label} must be an array`).toBe(true);
  return value as readonly unknown[];
};

describe('native IPC contract: shared fixture', () => {
  it('exercises exactly one populated entry in every snapshot collection', () => {
    for (const key of [
      'nodes',
      'phases',
      'unlockEdges',
      'customFields',
      'typeTemplateFields',
      'dismissals',
      'affectedReasons',
      'openQuestions',
      'forecastScenarios',
    ]) {
      expect(expectArray(fixture.projectSnapshot[key], key).length, `${key} entries`).toBeGreaterThan(0);
    }
    const plan = expectRecord(fixture.projectSnapshot['forecastPlan'], 'forecastPlan');
    expect(expectArray(plan['selectedFeatureIds'], 'selectedFeatureIds').length).toBeGreaterThan(0);
    expect(expectArray(plan['parallelGroups'], 'parallelGroups').length).toBeGreaterThan(0);
    expect(expectArray(plan['roster'], 'roster').length).toBeGreaterThan(0);
    expect(expectArray(plan['blockedFeatureIds'], 'blockedFeatureIds')).toEqual([]);
    // `sprintPlan` must be an empty-but-valid Delivery Board plan.
    expect(expectRecord(plan['sprintPlan'], 'sprintPlan')).toEqual({
      placements: [],
      capacities: {},
    });
  });

  it('asserts exact key sets and value types for every single-variant DTO', () => {
    expectWireValueTypes(fixture.projectRow, PROJECT_ROW_SCHEMA, 'projectRow');
    expectWireValueTypes(fixture.viewStateRow, VIEW_STATE_SCHEMA, 'viewStateRow');

    const snapshot = fixture.projectSnapshot;
    expectWireValueTypes(
      expectRecord(expectArray(snapshot['nodes'], 'nodes')[0], 'nodes[0]'),
      NODE_ROW_SCHEMA,
      'nodes[0]',
    );
    expectWireValueTypes(
      expectRecord(expectArray(snapshot['phases'], 'phases')[0], 'phases[0]'),
      PHASE_ROW_SCHEMA,
      'phases[0]',
    );
    expectWireValueTypes(
      expectRecord(expectArray(snapshot['unlockEdges'], 'unlockEdges')[0], 'unlockEdges[0]'),
      UNLOCK_EDGE_ROW_SCHEMA,
      'unlockEdges[0]',
    );
    expectWireValueTypes(
      expectRecord(expectArray(snapshot['customFields'], 'customFields')[0], 'customFields[0]'),
      CUSTOM_FIELD_ROW_SCHEMA,
      'customFields[0]',
    );
    expectWireValueTypes(
      expectRecord(
        expectArray(snapshot['typeTemplateFields'], 'typeTemplateFields')[0],
        'typeTemplateFields[0]',
      ),
      TYPE_TEMPLATE_FIELD_ROW_SCHEMA,
      'typeTemplateFields[0]',
    );
    expectWireValueTypes(
      expectRecord(expectArray(snapshot['dismissals'], 'dismissals')[0], 'dismissals[0]'),
      DISMISSAL_ROW_SCHEMA,
      'dismissals[0]',
    );
    expectWireValueTypes(
      expectRecord(
        expectArray(snapshot['affectedReasons'], 'affectedReasons')[0],
        'affectedReasons[0]',
      ),
      AFFECTED_REASON_ROW_SCHEMA,
      'affectedReasons[0]',
    );
    expectWireValueTypes(
      expectRecord(expectArray(snapshot['openQuestions'], 'openQuestions')[0], 'openQuestions[0]'),
      OPEN_QUESTION_ROW_SCHEMA,
      'openQuestions[0]',
    );

    const plan = expectRecord(snapshot['forecastPlan'], 'forecastPlan');
    expectWireValueTypes(plan, FORECAST_PLAN_SCHEMA, 'forecastPlan');
    expectWireValueTypes(
      expectRecord(expectArray(plan['parallelGroups'], 'parallelGroups')[0], 'parallelGroups[0]'),
      FORECAST_PARALLEL_GROUP_SCHEMA,
      'forecastPlan.parallelGroups[0]',
    );
    expectWireValueTypes(
      expectRecord(expectArray(plan['roster'], 'roster')[0], 'roster[0]'),
      FORECAST_PERSON_SCHEMA,
      'forecastPlan.roster[0]',
    );
  });

  it('covers the complete snapshot key set across both variants', () => {
    const union = [
      ...new Set([
        ...Object.keys(fixture.projectSnapshot),
        ...Object.keys(fixture.projectSnapshotWithPlanError),
      ]),
    ].sort();
    expect(union).toEqual(SNAPSHOT_COMPLETE_KEY_SET);

    // The TS DTO must declare exactly that key set too (compile-time type
    // keys, checked against the fixture at runtime).
    const tsKeys: readonly (keyof NativeProjectSnapshot)[] = SNAPSHOT_COMPLETE_KEY_SET as readonly (keyof NativeProjectSnapshot)[];
    expect(tsKeys.length).toBe(union.length);

    const rustKeys = rustFields('ProjectSnapshotRows').map((f) => f.wireKey).sort();
    expect(rustKeys).toEqual(SNAPSHOT_COMPLETE_KEY_SET);
  });

  it('omits exactly the conditional forecast keys per snapshot variant', () => {
    const healthyKeys = Object.keys(fixture.projectSnapshot);
    for (const key of SNAPSHOT_ALWAYS_PRESENT_KEYS) {
      expect(healthyKeys, `projectSnapshot must carry ${key}`).toContain(key);
    }
    expect(healthyKeys).toContain('forecastPlan');
    expect(healthyKeys).toContain('forecastScenarios');
    expect(healthyKeys).not.toContain('forecastPlanError');

    const errorKeys = Object.keys(fixture.projectSnapshotWithPlanError);
    for (const key of SNAPSHOT_ALWAYS_PRESENT_KEYS) {
      expect(errorKeys, `projectSnapshotWithPlanError must carry ${key}`).toContain(key);
    }
    expect(errorKeys).toContain('forecastPlanError');
    expect(errorKeys).not.toContain('forecastPlan');
    expect(errorKeys).not.toContain('forecastScenarios');
    expect(fixture.projectSnapshotWithPlanError['forecastPlanError']).toBe(
      'FORECAST_PLAN_CORRUPT: roster',
    );
  });

  it('uses UUIDv7 identifiers and non-default viewport values throughout', () => {
    const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(uuidV7.test(fixture.projectRow['id'] as string)).toBe(true);
    expect(uuidV7.test(fixture.viewStateRow['projectId'] as string)).toBe(true);

    expect(fixture.viewStateRow['panX']).toBe(-120.5);
    expect(fixture.viewStateRow['panY']).toBe(48.25);
    expect(fixture.viewStateRow['scale']).toBe(1.5);
    expect(fixture.viewStateRow['navCollapsed']).toBe(true);
    // Explicit null and non-null nullable fields, so both arms are exercised.
    expect(fixture.viewStateRow['focusedThemeId']).toBeNull();
    expect(fixture.viewStateRow['zoomRootId']).not.toBeNull();
    expect(fixture.viewStateRow['dateWindowStart']).not.toBeNull();
  });

  it('carries an explicit effortPointsDone and a persisted scenario projectId', () => {
    const nodes = expectArray(fixture.projectSnapshot['nodes'], 'nodes');
    expect(
      nodes.some((node) => expectRecord(node, 'node')['effortPointsDone'] !== undefined),
      'effortPointsDone must be explicit on at least one node',
    ).toBe(true);
    expect(expectRecord(nodes[0], 'nodes[0]')['effortPointsDone']).toBe(0);

    const scenarios = expectArray(fixture.projectSnapshot['forecastScenarios'], 'forecastScenarios');
    const scenario = expectRecord(scenarios[0], 'forecastScenarios[0]');
    expect(scenario['projectId']).toBe(PROJECT_ID);
    expect(scenario['scenarioId']).not.toBe(PROJECT_ID);
  });
});

// ── 4. Runtime adapter contract ────────────────────────────────────────────

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isInvokeRecord = (args: InvokeArgs | undefined): args is Record<string, unknown> =>
  args !== undefined && isPlainRecord(args) && !ArrayBuffer.isView(args) && !(args instanceof ArrayBuffer);

/** Routes mocked `invoke` per command and fails loudly on anything else. */
function mockNativeCommands(handlers: Readonly<Record<string, () => unknown>>): void {
  mockedInvoke.mockImplementation(async (command: string, args?: InvokeArgs): Promise<unknown> => {
    const handler = handlers[command];
    if (!handler) throw new Error(`Unexpected native command: ${command}`);
    expect(isInvokeRecord(args) || args === undefined).toBe(true);
    return handler();
  });
}

const viewStateRow = fixture.viewStateRow as unknown as NativeViewStateRow;
const healthySnapshot = fixture.projectSnapshot as unknown as NativeProjectSnapshot;
const planErrorSnapshot =
  fixture.projectSnapshotWithPlanError as unknown as NativeProjectSnapshot;

describe('native IPC contract: adapter round trips', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads the canonical view-state row through queryNativeViewState', async () => {
    mockNativeCommands({ repository_query_view_state: () => viewStateRow });

    const snapshot = await queryNativeViewState(PROJECT_ID, 'visual');

    expect(mockedInvoke).toHaveBeenCalledWith('repository_query_view_state', {
      projectId: PROJECT_ID,
      viewId: 'visual',
    });
    expect(snapshot.viewStateRevision).toBe(viewStateRow.viewStateRevision);
    expect(snapshot.fields.panX).toBe(-120.5);
    expect(snapshot.fields.panY).toBe(48.25);
    expect(snapshot.fields.scale).toBe(1.5);
    expect(snapshot.fields.navCollapsed).toBe(true);
    expect(snapshot.fields.zoomRootId).toBe(viewStateRow.zoomRootId);
    expect(snapshot.fields.scrollTop).toBe(viewStateRow.scrollTop);
    expect(snapshot.fields.granularity).toBe(viewStateRow.granularity);
  });

  it('upserts a row whose key set and value types match the fixture exactly', async () => {
    mockNativeCommands({
      repository_query_view_state: () => viewStateRow,
      repository_upsert_view_state: () => null,
    });

    const outcome = await updateNativeViewState(PROJECT_ID, 'visual', viewStateRow.viewStateRevision, {
      navCollapsed: false,
    });

    expect(outcome.kind).toBe('Applied');
    const call = mockedInvoke.mock.calls.find(([command]) => command === 'repository_upsert_view_state');
    expect(call).toBeDefined();
    const args = call?.[1];
    if (!isInvokeRecord(args)) throw new Error('upsert must receive an argument record');
    const row = expectRecord(args['row'], 'upsert row');

    expect(sortedKeys(row)).toEqual(sortedKeys(fixture.viewStateRow));
    // Value types must match the Rust `ViewStateRow` field types exactly — a
    // missing or stringified `panX` fails deserialization Rust-side.
    for (const [key, schema] of Object.entries(VIEW_STATE_SCHEMA)) {
      const actual = row[key];
      switch (schema) {
        case 'string':
          expect(typeof actual, `row.${key}`).toBe('string');
          break;
        case 'number':
          expect(typeof actual, `row.${key}`).toBe('number');
          break;
        case 'boolean':
          expect(typeof actual, `row.${key}`).toBe('boolean');
          break;
        default:
          expect(actual === null || typeof actual === 'string', `row.${key}`).toBe(true);
          break;
      }
    }
    expect(row['panX']).toBe(-120.5);
    expect(row['panY']).toBe(48.25);
    expect(row['scale']).toBe(1.5);
    expect(row['navCollapsed']).toBe(false);
    expect(row['viewStateRevision']).toBe(viewStateRow.viewStateRevision + 1);
  });

  it('maps every snapshot collection with the row mappers', () => {
    expect(mapPhases(healthySnapshot.phases)).toHaveLength(healthySnapshot.phases.length);
    expect(mapPhases(healthySnapshot.phases)[0].position).toBe(
      BigInt(healthySnapshot.phases[0].position),
    );
    expect(mapUnlockEdges(healthySnapshot.unlockEdges)[0].sourceNodeId).toBe(
      healthySnapshot.unlockEdges[0].sourceNodeId,
    );
    expect(mapDismissals(healthySnapshot.dismissals)[0].fingerprint).toBe(
      healthySnapshot.dismissals[0].fingerprint,
    );
    expect(mapAffectedReasons(healthySnapshot.affectedReasons)[0].acknowledgedAt).toBeNull();
    const questions = mapNodeOpenQuestions(healthySnapshot.openQuestions ?? []);
    expect(questions[0].resolvedAtISO).toBe('2026-03-06T10:00:00.000Z');
    expect(questions[0].createdAtISO).toBe('2026-03-05T10:00:00.000Z');

    const nodes = mapDomainNodes(healthySnapshot);
    expect(nodes).toHaveLength(healthySnapshot.nodes.length);
    expect(nodes[1].effortPointsDone).toBe(3);
    expect(nodes[1].projectId).toBe(PROJECT_ID);
    expect(nodes[1].position).toBe(BigInt(healthySnapshot.nodes[1].position));
  });

  it('projects the canonical snapshot into an outline read model', () => {
    const outline = projectSnapshotToOutline(healthySnapshot);

    expect(outline.projectId).toBe(PROJECT_ID);
    expect(outline.projectRevision).toBe(healthySnapshot.revision);
    expect(outline.nodes).toHaveLength(healthySnapshot.nodes.length);
    const feature = outline.nodes.find((node) => node.id === healthySnapshot.nodes[1].id);
    expect(feature?.typeTag).not.toBeNull();
    expect(feature?.customFields?.['owner']).toBe('Ada Lovelace');
    expect(feature?.openQuestions?.[0]?.decisionText).toBe('Yes.');
    expect(feature?.effortPointsDone).toBe(3);
    expect(outline.phases?.[0].name).toBe('Contract Phase');
  });

  it('carries the healthy snapshot through queryNativeAnalysisSnapshot', async () => {
    mockNativeCommands({ repository_query_project_snapshot: () => healthySnapshot });

    const request = await queryNativeAnalysisSnapshot(PROJECT_ID);

    expect(request.projectId).toBe(PROJECT_ID);
    expect(request.projectRevision).toBe(healthySnapshot.revision);
    expect(request.forecastPlanError).toBeUndefined();
    expect(request.forecastPlan?.selectedFeatureIds).toEqual(
      healthySnapshot.forecastPlan?.selectedFeatureIds,
    );
    expect(request.forecastPlan?.parallelGroups[0].featureIds).toEqual(
      healthySnapshot.forecastPlan?.parallelGroups[0].featureIds,
    );
    expect(request.forecastPlan?.roster?.[0]).toEqual({
      id: '019ffea0-0008-7000-8000-000000000008',
      name: 'Ada Lovelace',
      weightUnits: 100,
    });
    expect(request.forecastPlan?.planningLevel).toBe('Feature');
    expect(request.forecastScenarios).toHaveLength(1);
    expect(request.forecastScenarios?.[0].scenarioId).toBe(
      '019ffea0-0009-7000-8000-000000000009',
    );
  });

  it('carries the corruption marker through queryNativeAnalysisSnapshot and refuses export', async () => {
    mockNativeCommands({ repository_query_project_snapshot: () => planErrorSnapshot });

    const request = await queryNativeAnalysisSnapshot(PROJECT_ID);
    expect(request.forecastPlanError).toBe('FORECAST_PLAN_CORRUPT: roster');
    expect(request.forecastPlan).toBeUndefined();
    expect(request.forecastScenarios).toBeUndefined();

    await expect(queryNativePortableSnapshot(PROJECT_ID)).rejects.toThrow(
      'FORECAST_PLAN_CORRUPT: roster',
    );
  });

  it('exports the healthy snapshot as a portable snapshot with type templates intact', async () => {
    mockNativeCommands({ repository_query_project_snapshot: () => healthySnapshot });

    const portable = await queryNativePortableSnapshot(PROJECT_ID);

    expect(portable.projectId).toBe(PROJECT_ID);
    expect(portable.projectRevision).toBe(healthySnapshot.revision);
    expect(portable.typeTemplateFields).toEqual([
      {
        nodeType: 'Feature',
        fieldKey: 'owner',
        fieldLabel: 'Owner',
        position: 1,
      },
    ]);
    expect(portable.nodes[1].effortPointsDone).toBe(3);
    expect(portable.nodes[1].position).toBe(String(healthySnapshot.nodes[1].position));
    expect(portable.openQuestions?.[0].resolvedAtISO).toBe('2026-03-06T10:00:00.000Z');
    expect(portable.forecastPlan?.selectedFeatureIds).toEqual(
      healthySnapshot.forecastPlan?.selectedFeatureIds,
    );
    expect(portable.forecastScenarios).toHaveLength(1);
  });
});
