/**
 * Idea Pad storage contract.
 *
 * The Idea Pad is a per-project scratch space for ideas that are not in the
 * plan yet. It is stored beside the plan, never in it: no product command
 * writes it, so it cannot change the project revision, reach an export, or
 * travel with a shared copy. The adapters treat the document as opaque JSON;
 * `src/domain/idea-pad/idea-pad.document.ts` owns its shape.
 */

/** Refuse a runaway document before it reaches SQLite. */
export const IDEA_PAD_MAX_JSON_LENGTH = 2_000_000;

export interface IdeaPadRecord {
  /** 0 until the pad is first saved. */
  readonly revision: number;
  readonly documentJson: string | null;
}

/** `Stale` carries the stored record: another window saved first. */
export type IdeaPadSaveResult =
  | Readonly<{ kind: 'Saved'; revision: number }>
  | Readonly<{ kind: 'Stale'; current: IdeaPadRecord }>;

export function assertIdeaPadJson(documentJson: string): void {
  if (typeof documentJson !== 'string' || documentJson.length > IDEA_PAD_MAX_JSON_LENGTH) {
    throw new Error('IDEA_PAD_TOO_LARGE');
  }
  try {
    JSON.parse(documentJson);
  } catch {
    throw new Error('IDEA_PAD_INVALID');
  }
}
