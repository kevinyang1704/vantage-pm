/**
 * Phone Forecast (below the 768px shell breakpoint).
 *
 * The sprint board's columns cannot be read side by side on a phone, so the
 * phone answers "what ships when" first and lets the person drill in:
 *
 *   What ships when  — one card per milestone (phase, or theme when the
 *                      project has no phases): its date, the sprint it ships
 *                      in, and a strip of sprints that each open directly.
 *   Milestone        — its work grouped by the sprint it starts in.
 *   Sprint           — capacity and the work in it; step to the next sprint.
 *   Backlog          — work not in a sprint.
 *
 * Tapping an item opens one sheet that moves it to a sprint, checked by the
 * same placement policy as dragging on the desktop board, so a refused sprint
 * says why. "What if…" starts a preview: moves are kept unsaved, every
 * milestone date is recalculated and the old date is shown struck through,
 * until the person applies or discards them.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { BacklogItem } from './backlog-pane';
import type { ForecastSprintPlan } from '../../../domain/forecast/forecast-plan.entity';
import {
  type SprintBoardCard,
  type SprintBoardColumn,
  type SprintBoardProjection,
} from '../../../application/forecast/sprint-board-projection';
import {
  buildForecastMilestones,
  type ForecastMilestone,
  type MilestoneGroup,
} from '../../../application/forecast/forecast-milestones';
import { backlogItemPoints, useSprintPlanActions } from './use-sprint-plan-actions';
import {
  addEngineersScenario,
  buildPriorityTree,
  pointsPerEngineer,
  PRIORITY_TOP,
  reprioritizeScenario,
  type PriorityAncestor,
  type ScenarioResult,
} from '../../../application/forecast/sprint-scenarios';
import type { SprintPlanVerdict } from '../../../domain/forecast/sprint-placement.policy';
import './phone-forecast.css';

export interface PhoneForecastProps {
  readonly board: SprintBoardProjection;
  /** The board for another sprint plan (the unsaved preview). */
  readonly buildBoard: (sprintPlan: ForecastSprintPlan, teamCapacity?: number) => SprintBoardProjection | null;
  /** An item's groups, top of the tree first: what Re-prioritize reorders. */
  readonly ancestorsOf?: (id: string) => readonly PriorityAncestor[];
  /** Roster weights (hundredths of a person), to size one engineer for "Add engineers". */
  readonly rosterWeightUnits?: readonly number[];
  readonly backlogItems: readonly BacklogItem[];
  readonly deliveredIds: ReadonlySet<string>;
  readonly groupOf: (id: string) => MilestoneGroup | null;
  readonly onSetSprintPlan?: (
    sprintPlan: ForecastSprintPlan,
    addFeatureId?: string,
    options?: { readonly pointsPerSprint?: number },
  ) => Promise<boolean>;
  readonly onAnnounce: (text: string) => void;
  /** Team, capacity and planning settings, shown in the settings sheet. */
  readonly settings?: React.ReactNode;
  readonly onSwitchView?: () => void;
  /** Sprints the last schedule move touched; marked until the move is dismissed. */
  readonly affectedSprints?: ReadonlySet<number>;
  /** Open a sprint from outside (the Affected sprints strip); a new `seq` opens it again. */
  readonly openSprintRequest?: Readonly<{ sprint: number; seq: number }> | null;
  /** Called once a request has opened its sprint, so it is not replayed on a later mount. */
  readonly onOpenSprintHandled?: () => void;
}

type View =
  | Readonly<{ kind: 'home' }>
  | Readonly<{ kind: 'milestone'; key: string }>
  | Readonly<{ kind: 'sprint'; sprint: number; back: 'home' | Readonly<{ milestone: string }> }>
  | Readonly<{ kind: 'backlog' }>;

type Sheet =
  | Readonly<{ kind: 'move'; id: string }>
  | Readonly<{ kind: 'whatif' }>
  | Readonly<{ kind: 'engineers' }>
  | Readonly<{ kind: 'priority' }>
  | Readonly<{ kind: 'settings' }>
  | null;

/** An unsaved preview: a sprint plan, and the team capacity it plans with when a scenario changed it. */
type Draft = Readonly<{ sprintPlan: ForecastSprintPlan; teamCapacity: number | null }>;

/** Sprints shown in a milestone's strip: at least 8, through its ship sprint, at most 12. */
const STRIP_MIN = 8;
const STRIP_MAX = 12;

function ChevronRight(): React.ReactElement {
  return (
    <svg className="pm-phone-forecast__chevron" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

function ChevronLeft(): React.ReactElement {
  return (
    <svg className="pm-phone-forecast__chevron" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M15 18l-6-6 6-6" />
    </svg>
  );
}

function pts(points: number | null): string {
  return points === null ? 'No estimate' : `${points} pt${points === 1 ? '' : 's'}`;
}

function statusLabel(card: SprintBoardCard): string {
  if (card.deliveryStatus === 'delivered') return 'Delivered';
  if (card.blocked) return 'Blocked';
  if (card.deliveryStatus === 'in_progress') return 'In progress';
  return 'Not started';
}

function dotClass(card: SprintBoardCard | null): string {
  const base = 'pm-phone-forecast__dot';
  if (!card) return `${base} ${base}--none`;
  const status = card.deliveryStatus === 'delivered' ? 'done' : card.deliveryStatus === 'in_progress' ? 'doing' : 'todo';
  return `${base} ${base}--${status}${card.blocked || card.held ? ` ${base}--attention` : ''}`;
}

/** A short reason for a sprint the item cannot move to. */
function shortReason(verdict: Extract<SprintPlanVerdict, { ok: false }>): string {
  if (verdict.displaced.length > 0) return 'Would bump other work';
  switch (verdict.reason.kind) {
    case 'full':
    case 'overflow':
      return 'Full';
    case 'waiting':
      return 'Before its dependency';
    case 'blocked':
      return 'Blocked';
    case 'unestimated':
      return 'Needs an estimate';
    case 'past':
      return 'In the past';
    case 'delivered':
      return 'Delivered';
    case 'outside':
      return 'Dependency not in plan';
    default:
      return 'Not possible';
  }
}

export function PhoneForecast(props: PhoneForecastProps): React.ReactElement {
  const { board: savedBoard, buildBoard, backlogItems, deliveredIds, groupOf, onSetSprintPlan, onAnnounce, settings, onSwitchView, rosterWeightUnits, ancestorsOf, affectedSprints, openSprintRequest, onOpenSprintHandled } = props;

  const [view, setView] = useState<View>({ kind: 'home' });
  const [sheet, setSheet] = useState<Sheet>(null);
  const [error, setError] = useState<string | null>(null);
  /** The unsaved preview: on while trying changes, with the plan once something moved. */
  const [trying, setTrying] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  /** What the preview is, in words, when it came from a preset scenario. */
  const [scenarioLabel, setScenarioLabel] = useState<string | null>(null);

  const board = useMemo(
    () =>
      trying && draft ? (buildBoard(draft.sprintPlan, draft.teamCapacity ?? undefined) ?? savedBoard) : savedBoard,
    [trying, draft, buildBoard, savedBoard],
  );

  const actions = useSprintPlanActions({
    board,
    backlogItems,
    deliveredIds,
    onSetSprintPlan,
    onAnnounce,
    onError: setError,
    commit: trying
      ? (sprintPlan, success, addFeatureId) => {
          if (addFeatureId) {
            setError('Apply or discard your preview before adding new work to the plan.');
            return;
          }
          setDraft((prev) => ({ sprintPlan, teamCapacity: prev?.teamCapacity ?? null }));
          onAnnounce(`${success} Preview only, not saved.`);
        }
      : undefined,
  });

  const savedMilestones = useMemo(() => buildForecastMilestones(savedBoard, groupOf), [savedBoard, groupOf]);
  const milestones = useMemo(() => buildForecastMilestones(board, groupOf), [board, groupOf]);
  const savedByKey = useMemo(() => new Map(savedMilestones.map((m) => [m.key, m] as const)), [savedMilestones]);
  const columnOf = useMemo(() => new Map(board.columns.map((column) => [column.sprint, column] as const)), [board]);
  const currentSprint = board.firstSprint;

  // ── "Add engineers" scenario: its inputs and a live result ────────────
  const defaultPointsPerEngineer =
    pointsPerEngineer(savedBoard.teamCapacity, rosterWeightUnits ?? []) ?? Math.max(1, Math.round(savedBoard.teamCapacity / 4));
  const [engineers, setEngineers] = useState(1);
  const [engineerPoints, setEngineerPoints] = useState<number | null>(null);
  const [engineersFrom, setEngineersFrom] = useState<number | null>(null);
  const perEngineer = engineerPoints ?? defaultPointsPerEngineer;
  const startSprint =
    engineersFrom !== null && savedBoard.columns.some((column) => column.sprint === engineersFrom)
      ? engineersFrom
      : (savedBoard.columns[1]?.sprint ?? savedBoard.firstSprint);
  const engineersResult = useMemo(() => {
    if (sheet?.kind !== 'engineers') return null;
    const result = addEngineersScenario(savedBoard, { engineers, pointsPerEngineer: perEngineer, fromSprint: startSprint });
    if (!result) return { result: null, changes: [] as { name: string; from: string; to: string; earlier: boolean }[] };
    const preview = buildBoard(result.sprintPlan, result.teamCapacity);
    const after = preview ? buildForecastMilestones(preview, groupOf) : [];
    const changes = after
      .map((m) => {
        const before = savedByKey.get(m.key);
        if (!before || before.shipSprint === m.shipSprint || !m.shipDateLabel || !before.shipDateLabel) return null;
        return {
          name: m.name,
          from: before.shipDateLabel,
          to: m.shipDateLabel,
          earlier: (m.shipSprint ?? 0) < (before.shipSprint ?? 0),
        };
      })
      .filter((change): change is { name: string; from: string; to: string; earlier: boolean } => change !== null);
    return { result, changes };
  }, [sheet, savedBoard, engineers, perEngineer, startSprint, buildBoard, groupOf, savedByKey]);

  /** Milestone dates a scenario would change, against the saved plan. */
  const changesFor = (result: ScenarioResult): { name: string; from: string; to: string; earlier: boolean }[] => {
    const preview = buildBoard(result.sprintPlan, result.teamCapacity);
    const after = preview ? buildForecastMilestones(preview, groupOf) : [];
    return after
      .map((m) => {
        const before = savedByKey.get(m.key);
        if (!before || before.shipSprint === m.shipSprint || !m.shipDateLabel || !before.shipDateLabel) return null;
        return { name: m.name, from: before.shipDateLabel, to: m.shipDateLabel, earlier: (m.shipSprint ?? 0) < (before.shipSprint ?? 0) };
      })
      .filter((change): change is { name: string; from: string; to: string; earlier: boolean } => change !== null);
  };

  // ── "Re-prioritize" scenario: groups reordered level by level ─────────
  const priorityTree = useMemo(
    () => (ancestorsOf ? buildPriorityTree(savedBoard, ancestorsOf) : null),
    [savedBoard, ancestorsOf],
  );
  const [priorityOrder, setPriorityOrder] = useState<ReadonlyMap<string, readonly string[]>>(new Map());
  const [priorityLevel, setPriorityLevel] = useState<string>(PRIORITY_TOP);
  const orderAt = (level: string): readonly string[] =>
    priorityOrder.get(level) ??
    (level === PRIORITY_TOP ? (priorityTree?.roots ?? []) : (priorityTree?.nodes.get(level)?.children ?? []));
  const moveGroup = (level: string, index: number, delta: -1 | 1): void => {
    const list = [...orderAt(level)];
    const target = index + delta;
    if (target < 0 || target >= list.length) return;
    [list[index], list[target]] = [list[target], list[index]];
    setPriorityOrder((prev) => new Map(prev).set(level, list));
  };
  const openPriority = (): void => {
    setPriorityOrder(new Map());
    // One vision: start on its themes.
    const roots = priorityTree?.roots ?? [];
    setPriorityLevel(roots.length === 1 ? roots[0] : PRIORITY_TOP);
    setSheet({ kind: 'priority' });
  };
  const priorityResult = useMemo(() => {
    if (sheet?.kind !== 'priority' || !ancestorsOf || priorityOrder.size === 0) return null;
    return reprioritizeScenario(savedBoard, ancestorsOf, priorityOrder);
  }, [sheet, ancestorsOf, priorityOrder, savedBoard]);

  // ── Sheet focus: the sheet takes focus and gives it back on close ──────
  const sheetRef = useRef<HTMLElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const openSheet = (next: Exclude<Sheet, null>): void => {
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setError(null);
    setSheet(next);
  };
  const closeSheet = (): void => {
    setSheet(null);
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    if (target && target.isConnected) window.setTimeout(() => target.focus(), 0);
  };
  useEffect(() => {
    if (sheet) sheetRef.current?.focus();
  }, [sheet]);

  const go = (next: View): void => {
    setError(null);
    setView(next);
  };

  // The Affected sprints strip asks for a sprint: open it.
  const openSprintSeq = openSprintRequest?.seq ?? null;
  useEffect(() => {
    if (!openSprintRequest) return;
    setError(null);
    setView({ kind: 'sprint', sprint: openSprintRequest.sprint, back: 'home' });
    onOpenSprintHandled?.();
    // Only a new request opens a sprint; the sprint number rides along with it.
  }, [openSprintSeq]);

  // ── Preview ("What if…") ───────────────────────────────────────────────
  const startTrying = (): void => {
    setTrying(true);
    setDraft(null);
    setScenarioLabel(null);
    closeSheet();
    onAnnounce('Trying changes. Moves are a preview until you apply them.');
  };
  const discard = (): void => {
    setTrying(false);
    setDraft(null);
    setScenarioLabel(null);
    setError(null);
    onAnnounce('Preview discarded. Nothing was changed.');
  };
  const apply = async (): Promise<void> => {
    if (!draft) return;
    const capacityChange =
      draft.teamCapacity !== null && draft.teamCapacity !== savedBoard.teamCapacity
        ? { pointsPerSprint: draft.teamCapacity }
        : undefined;
    const ok = await actions.save(
      draft.sprintPlan,
      capacityChange ? `Applied: team capacity is now ${draft.teamCapacity} points per sprint.` : 'Applied your sprint changes.',
      undefined,
      capacityChange,
    );
    if (!ok) return;
    setTrying(false);
    setDraft(null);
    setScenarioLabel(null);
  };
  const previewScenario = (result: ScenarioResult, label: string): void => {
    setTrying(true);
    setDraft({ sprintPlan: result.sprintPlan, teamCapacity: result.teamCapacity });
    setScenarioLabel(label);
    closeSheet();
    go({ kind: 'home' });
    onAnnounce(`Previewing ${label}. Nothing is saved until you apply it.`);
  };
  const changedCount = useMemo(() => {
    if (!draft) return 0;
    const before = new Map(savedBoard.input.placements.map((p) => [p.itemId, p.sprint] as const));
    const after = new Map(draft.sprintPlan.placements.map((p) => [p.itemId, p.sprint] as const));
    let count = 0;
    for (const id of new Set([...before.keys(), ...after.keys()])) if (before.get(id) !== after.get(id)) count += 1;
    return count;
  }, [draft, savedBoard]);

  // ── Helpers ────────────────────────────────────────────────────────────
  const backlogRows = useMemo(() => {
    const inPlan = [...board.unscheduled, ...board.held].sort((a, b) => a.rank - b.rank);
    const notInPlan = backlogItems.filter((item) => !item.inPlan && !item.blockedBy && !item.overlap && !board.cards.has(item.id));
    return { inPlan, notInPlan };
  }, [board, backlogItems]);

  const itemRow = (card: SprintBoardCard, meta: string, back?: string): React.ReactElement => {
    const delivered = card.deliveryStatus === 'delivered';
    const content = (
      <>
        <span className={dotClass(card)} role="img" aria-label={`${statusLabel(card)}${card.held ? ', held back' : ''}`} />
        <span className="pm-phone-forecast__item-text">
          <span className={`pm-phone-forecast__item-title${delivered ? ' is-delivered' : ''}`}>{card.title}</span>
          <span className={`pm-phone-forecast__item-meta${card.blocked || card.held ? ' is-attention' : ''}`}>{meta}</span>
        </span>
        <span className="pm-phone-forecast__item-points">{pts(card.remainingPoints ?? card.effortPoints)}</span>
      </>
    );
    if (delivered) {
      return (
        <div key={`${card.id}${back ?? ''}`} className="pm-phone-forecast__item" role="listitem">
          {content}
        </div>
      );
    }
    return (
      <div key={`${card.id}${back ?? ''}`} role="listitem">
        <button
          type="button"
          className="pm-phone-forecast__item"
          aria-label={`${card.title}. ${meta}. Move to a sprint`}
          onClick={() => openSheet({ kind: 'move', id: card.id })}
        >
          {content}
        </button>
      </div>
    );
  };

  const metaFor = (card: SprintBoardCard): string => {
    if (card.blocked) return 'Blocked';
    if (card.held) return card.held;
    if (card.startSprint !== null && card.finishSprint !== null && card.finishSprint !== card.startSprint) {
      return `${statusLabel(card)} · Sprints ${card.startSprint}–${card.finishSprint}`;
    }
    return statusLabel(card);
  };

  // ── Banner, shown on every screen while previewing ─────────────────────
  const banner = trying ? (
    <div className="pm-phone-forecast__banner" role="status">
      <span className="pm-phone-forecast__banner-text">
        <span className="pm-phone-forecast__kicker">Preview · not saved</span>
        <span>
          {scenarioLabel
            ? `${scenarioLabel}${changedCount > 0 ? ` · ${changedCount} moved` : ''}`
            : changedCount === 0
              ? 'Move work between sprints to see the dates change.'
              : `${changedCount} change${changedCount === 1 ? '' : 's'}`}
        </span>
      </span>
      <button
        type="button"
        className="pm-phone-forecast__primary"
        disabled={
          !draft ||
          (changedCount === 0 && (draft.teamCapacity ?? savedBoard.teamCapacity) === savedBoard.teamCapacity) ||
          actions.busy ||
          !onSetSprintPlan
        }
        onClick={() => void apply()}
      >
        Apply
      </button>
      <button type="button" className="pm-phone-forecast__ghost" onClick={discard}>
        Discard
      </button>
    </div>
  ) : null;

  const errorLine = error && !sheet ? (
    <div className="pm-phone-forecast__error" role="alert">
      <span>{error}</span>
      <button type="button" className="pm-phone-forecast__ghost" onClick={() => setError(null)}>
        Dismiss
      </button>
    </div>
  ) : null;

  // ── Screens ────────────────────────────────────────────────────────────
  const milestoneCard = (m: ForecastMilestone): React.ReactElement => {
    const saved = savedByKey.get(m.key);
    const moved = trying && saved && saved.shipSprint !== m.shipSprint;
    const later = moved && saved?.shipSprint !== null && m.shipSprint !== null && m.shipSprint > (saved?.shipSprint ?? 0);
    const stripEnd = Math.min(
      board.columns.length,
      Math.max(STRIP_MIN, m.shipSprint !== null ? m.shipSprint - currentSprint + 1 : 0),
      STRIP_MAX,
    );
    const strip = board.columns.slice(0, stripEnd);
    const worked = new Set(m.sprints);
    const badge =
      m.state === 'delivered'
        ? 'Delivered'
        : m.state === 'unscheduled'
          ? 'Not scheduled'
          : m.attention > 0
            ? 'Needs attention'
            : m.shipSprint === currentSprint
              ? 'This sprint'
              : 'Planned';
    return (
      <li key={m.key} className="pm-phone-forecast__milestone">
        <button
          type="button"
          className="pm-phone-forecast__milestone-main"
          onClick={() => go({ kind: 'milestone', key: m.key })}
        >
          <span className="pm-phone-forecast__milestone-head">
            <span className="pm-phone-forecast__milestone-name">{m.name}</span>
            <span className={`pm-phone-forecast__badge pm-phone-forecast__badge--${m.state}${m.attention > 0 ? ' is-attention' : ''}`}>{badge}</span>
            <ChevronRight />
          </span>
          <span className="pm-phone-forecast__milestone-date">
            {moved && saved?.shipDateLabel && <s className="pm-phone-forecast__was">{saved.shipDateLabel}</s>}
            <span className={`pm-phone-forecast__date${moved ? (later ? ' is-later' : ' is-earlier') : ''}`}>
              {m.state === 'delivered' ? 'Delivered' : m.shipDateLabel ?? 'No date yet'}
            </span>
            {m.shipSprint !== null && <span className="pm-phone-forecast__muted">end of Sprint {m.shipSprint}</span>}
          </span>
        </button>
        {m.shipSprint !== null && (
          <button
            type="button"
            className="pm-phone-forecast__ships"
            onClick={() => go({ kind: 'sprint', sprint: m.shipSprint as number, back: 'home' })}
          >
            <span className="pm-phone-forecast__ships-label">Ships in Sprint {m.shipSprint}</span>
            <span className="pm-phone-forecast__muted">{columnOf.get(m.shipSprint)?.dateRange ?? ''}</span>
            <ChevronRight />
          </button>
        )}
        {strip.length > 0 && m.state !== 'delivered' && (
          <div className="pm-phone-forecast__strip" role="group" aria-label={`Sprints for ${m.name}`} style={{ gridTemplateColumns: `repeat(${strip.length}, minmax(0, 1fr))` }}>
            {strip.map((column) => {
              const has = worked.has(column.sprint);
              const ship = column.sprint === m.shipSprint;
              return (
                <button
                  key={column.sprint}
                  type="button"
                  className={`pm-phone-forecast__cell${has ? ' has-work' : ''}${ship ? ' is-ship' : ''}${column.sprint === currentSprint ? ' is-now' : ''}${affectedSprints?.has(column.sprint) ? ' is-affected' : ''}`}
                  aria-label={`Open Sprint ${column.sprint}${ship ? `, ${m.name} ships here` : has ? `, has ${m.name} work` : ''}${affectedSprints?.has(column.sprint) ? ', changed by the last schedule move' : ''}`}
                  onClick={() => go({ kind: 'sprint', sprint: column.sprint, back: 'home' })}
                >
                  <span className="pm-phone-forecast__cell-label">S{column.sprint}</span>
                  <span className="pm-phone-forecast__cell-bar" />
                </button>
              );
            })}
          </div>
        )}
        <span className="pm-phone-forecast__counts">
          <span>
            {m.items.length} item{m.items.length === 1 ? '' : 's'} · {m.delivered} delivered
          </span>
          {m.unscheduled > 0 && <span className="is-attention">{m.unscheduled} not in a sprint</span>}
        </span>
      </li>
    );
  };

  let screen: React.ReactElement;
  if (view.kind === 'milestone') {
    const m = milestones.find((candidate) => candidate.key === view.key) ?? null;
    if (!m) {
      screen = <p className="pm-phone-forecast__note">This milestone has no work in the plan any more.</p>;
    } else {
      const bySprint = new Map<number, SprintBoardCard[]>();
      const unscheduled: SprintBoardCard[] = [];
      const delivered: SprintBoardCard[] = [];
      for (const card of m.items) {
        if (card.deliveryStatus === 'delivered') delivered.push(card);
        else if (card.startSprint === null) unscheduled.push(card);
        else bySprint.set(card.startSprint, [...(bySprint.get(card.startSprint) ?? []), card]);
      }
      screen = (
        <>
          <section className="pm-phone-forecast__current">
            <span className="pm-phone-forecast__kicker">Milestone</span>
            <h2 className="pm-phone-forecast__title">{m.name}</h2>
            <span className="pm-phone-forecast__muted">
              {m.state === 'delivered'
                ? 'Delivered'
                : m.shipDateLabel
                  ? `Ready ${m.shipDateLabel} · end of Sprint ${m.shipSprint}`
                  : 'No sprint holds its work yet'}
            </span>
          </section>
          {[...bySprint.entries()]
            .sort(([a], [b]) => a - b)
            .map(([sprint, cards]) => {
              const column = columnOf.get(sprint);
              return (
                <section key={sprint} className="pm-phone-forecast__group">
                  <button
                    type="button"
                    className="pm-phone-forecast__group-head"
                    onClick={() => go({ kind: 'sprint', sprint, back: { milestone: m.key } })}
                  >
                    <span className="pm-phone-forecast__group-title">Sprint {sprint}</span>
                    <span className="pm-phone-forecast__muted">{column?.dateRange ?? ''}</span>
                    <span className="pm-phone-forecast__muted pm-phone-forecast__push">
                      {column ? `${column.placedPoints}/${column.capacity} pts` : ''}
                    </span>
                    <ChevronRight />
                  </button>
                  <div role="list">{cards.map((card) => itemRow(card, metaFor(card), `s${sprint}`))}</div>
                </section>
              );
            })}
          {unscheduled.length > 0 && (
            <section className="pm-phone-forecast__group">
              <h3 className="pm-phone-forecast__group-head is-static">
                <span className="pm-phone-forecast__group-title">Not in a sprint</span>
                <span className="pm-phone-forecast__muted">Not counted in the date</span>
              </h3>
              <div role="list">{unscheduled.map((card) => itemRow(card, metaFor(card), 'u'))}</div>
            </section>
          )}
          {delivered.length > 0 && (
            <p className="pm-phone-forecast__note">
              {delivered.length} already delivered.
            </p>
          )}
        </>
      );
    }
  } else if (view.kind === 'sprint') {
    const index = board.columns.findIndex((column) => column.sprint === view.sprint);
    const column: SprintBoardColumn | null = board.columns[index] ?? null;
    if (!column) {
      screen = <p className="pm-phone-forecast__note">Sprint {view.sprint} is not on the plan.</p>;
    } else {
      const free = column.capacity - column.placedPoints;
      const fill = column.capacity > 0 ? Math.min(100, Math.round((column.placedPoints / column.capacity) * 100)) : 100;
      screen = (
        <>
          <section className="pm-phone-forecast__current">
            <div className="pm-phone-forecast__sprint-nav">
              <button
                type="button"
                className="pm-phone-forecast__icon-button"
                aria-label="Previous sprint"
                disabled={index <= 0}
                onClick={() => go({ ...view, sprint: board.columns[index - 1].sprint })}
              >
                <ChevronLeft />
              </button>
              <span className="pm-phone-forecast__sprint-name">
                <h2 className="pm-phone-forecast__title">Sprint {column.sprint}</h2>
                <span className="pm-phone-forecast__muted">
                  {column.dateRange}
                  {column.sprint === currentSprint ? ' · now' : ''}
                </span>
                {affectedSprints?.has(column.sprint) && (
                  <span className="pm-phone-forecast__affected">Changed by the last schedule move</span>
                )}
              </span>
              <button
                type="button"
                className="pm-phone-forecast__icon-button"
                aria-label="Next sprint"
                disabled={index >= board.columns.length - 1}
                onClick={() => go({ ...view, sprint: board.columns[index + 1].sprint })}
              >
                <ChevronRight />
              </button>
            </div>
            <div
              className={`pm-phone-forecast__meter${free <= 0 ? ' is-full' : ''}`}
              role="img"
              aria-label={`${column.placedPoints} of ${column.capacity} points planned`}
            >
              <span style={{ width: `${fill}%` }} />
            </div>
            <span className="pm-phone-forecast__meter-text">
              <span>
                <b>{column.placedPoints}</b> of {column.capacity} pts{column.overridden ? ' (this sprint)' : ''}
              </span>
              <span>{free <= 0 ? 'Full' : `${free} pts free`}</span>
            </span>
          </section>
          <div role="list" aria-label={`Work in Sprint ${column.sprint}`}>
            {column.cards.map((card) => itemRow(card, metaFor(card), 'c'))}
            {column.continuing.map(({ card, points }) =>
              itemRow(card, `Continues from Sprint ${card.startSprint} · ${points} pts here`, 'k'),
            )}
          </div>
          {column.cards.length === 0 && column.continuing.length === 0 && (
            <p className="pm-phone-forecast__note">Nothing in this sprint yet.</p>
          )}
          <button type="button" className="pm-phone-forecast__add" onClick={() => go({ kind: 'backlog' })}>
            Add from the Backlog
          </button>
        </>
      );
    }
  } else if (view.kind === 'backlog') {
    screen = (
      <>
        <section className="pm-phone-forecast__current">
          <h2 className="pm-phone-forecast__title">Backlog</h2>
          <span className="pm-phone-forecast__muted">Not in a sprint, so not in any milestone date. Tap an item to put it in a sprint.</span>
        </section>
        {backlogRows.inPlan.length > 0 && (
          <section className="pm-phone-forecast__group">
            <h3 className="pm-phone-forecast__group-head is-static">
              <span className="pm-phone-forecast__group-title">In the plan</span>
            </h3>
            <div role="list">{backlogRows.inPlan.map((card) => itemRow(card, metaFor(card), 'b'))}</div>
          </section>
        )}
        {backlogRows.notInPlan.length > 0 && (
          <section className="pm-phone-forecast__group">
            <h3 className="pm-phone-forecast__group-head is-static">
              <span className="pm-phone-forecast__group-title">Not in the plan yet</span>
            </h3>
            <div role="list">
              {backlogRows.notInPlan.map((item) => (
                <div key={item.id} role="listitem">
                <button
                  type="button"
                  className="pm-phone-forecast__item"
                  disabled={trying}
                  aria-label={`${item.title || 'Untitled work'}. Not in the plan. Put in a sprint`}
                  onClick={() => openSheet({ kind: 'move', id: item.id })}
                >
                  <span className={dotClass(null)} aria-hidden="true" />
                  <span className="pm-phone-forecast__item-text">
                    <span className="pm-phone-forecast__item-title">{item.title || 'Untitled work'}</span>
                    <span className="pm-phone-forecast__item-meta">
                      {trying ? 'Apply or discard the preview to add it' : 'Not in the plan'}
                    </span>
                  </span>
                  <span className="pm-phone-forecast__item-points">{pts(backlogItemPoints(item))}</span>
                </button>
                </div>
              ))}
            </div>
          </section>
        )}
        {backlogRows.inPlan.length === 0 && backlogRows.notInPlan.length === 0 && (
          <p className="pm-phone-forecast__note">Everything is in a sprint.</p>
        )}
      </>
    );
  } else {
    const backlogCount = backlogRows.inPlan.length + backlogRows.notInPlan.length;
    screen = (
      <>
        <div className="pm-phone-forecast__home-head">
          <h2 className="pm-phone-forecast__title">What ships when</h2>
          <span className="pm-phone-forecast__muted">{board.teamCapacity} pts / sprint</span>
        </div>
        <p className="pm-phone-forecast__hint">Tap a milestone for its plan. Tap a sprint to open it.</p>
        {milestones.length > 0 ? (
          <ul className="pm-phone-forecast__milestones" aria-label="Milestones">
            {milestones.map(milestoneCard)}
          </ul>
        ) : (
          <p className="pm-phone-forecast__note">Nothing is in the plan yet. Add work from the Backlog to see what ships when.</p>
        )}
        <div className="pm-phone-forecast__tiles">
          <button type="button" className="pm-phone-forecast__tile" onClick={() => go({ kind: 'backlog' })}>
            <span className="pm-phone-forecast__muted">Backlog</span>
            <span className="pm-phone-forecast__tile-value">
              {backlogCount === 0 ? 'All in sprints' : `${backlogCount} not in a sprint`}
            </span>
          </button>
          <button
            type="button"
            className="pm-phone-forecast__tile is-accent"
            disabled={trying}
            onClick={() => openSheet({ kind: 'whatif' })}
          >
            <span className="pm-phone-forecast__tile-kicker">What if…</span>
            <span className="pm-phone-forecast__tile-value">{trying ? 'Previewing' : 'Try changes'}</span>
          </button>
        </div>
      </>
    );
  }

  const backTarget: { label: string; to: View } | null =
    view.kind === 'home'
      ? null
      : view.kind === 'sprint' && view.back !== 'home'
        ? {
            label: milestones.find((m) => m.key === (view.back as { milestone: string }).milestone)?.name ?? 'Milestone',
            to: { kind: 'milestone', key: (view.back as { milestone: string }).milestone },
          }
        : { label: 'What ships when', to: { kind: 'home' } };

  // ── Move sheet content ─────────────────────────────────────────────────
  let sheetBody: React.ReactElement | null = null;
  if (sheet?.kind === 'move') {
    const card = board.cards.get(sheet.id) ?? null;
    const item = card ? null : (backlogItems.find((candidate) => candidate.id === sheet.id) ?? null);
    const title = actions.titleOf(sheet.id);
    // Weigh what is left of an unplanned item, like a placed card.
    const points = card ? (card.remainingPoints ?? card.effortPoints) : backlogItemPoints(item);
    const note = card?.blocked
      ? 'Blocked. Clear the blocker before putting it in a sprint.'
      : card && card.dependsOn.length > 0
        ? `Waits for ${card.dependsOn.join(', ')}.`
        : card
          ? 'No dependencies.'
          : 'Not in the plan yet: choosing a sprint adds it.';
    sheetBody = (
      <>
        <div className="pm-phone-forecast__sheet-head">
          <span className="pm-phone-forecast__kicker">
            {groupOf(sheet.id)?.name ?? 'Work item'} · {pts(points)}
          </span>
          <h2 className="pm-phone-forecast__sheet-title">{title}</h2>
          <span className={`pm-phone-forecast__muted${card?.blocked ? ' is-attention' : ''}`}>{note}</span>
        </div>
        {error && (
          <p className="pm-phone-forecast__sheet-error" role="alert">
            {error}
          </p>
        )}
        <div className="pm-phone-forecast__sheet-label">
          <span>Move to sprint</span>
          {points !== null && <span className="pm-phone-forecast__muted">needs {pts(points)}</span>}
        </div>
        <div className="pm-phone-forecast__options" role="radiogroup" aria-label="Sprint">
          {board.columns.map((column) => {
            const here = card?.source === 'placed' && card.startSprint === column.sprint;
            const verdict = actions.verdictFor(sheet.id, column.sprint);
            const free = column.capacity - column.placedPoints - (points ?? 0);
            const label = here ? 'Current' : verdict.ok ? `Fits · ${Math.max(free, 0)} left` : shortReason(verdict);
            const tone = here ? 'is-current' : verdict.ok ? 'is-ok' : 'is-off';
            return (
              <button
                key={column.sprint}
                type="button"
                role="radio"
                aria-checked={here}
                aria-disabled={!here && !verdict.ok}
                className={`pm-phone-forecast__option ${tone}`}
                disabled={actions.busy}
                onClick={() => {
                  if (here) return;
                  if (!verdict.ok) {
                    setError(actions.refusal(verdict, title, column.sprint));
                    return;
                  }
                  if (actions.placeInto(sheet.id, column.sprint)) closeSheet();
                }}
              >
                <span className="pm-phone-forecast__radio" aria-hidden="true" />
                <span className="pm-phone-forecast__option-text">
                  <span>Sprint {column.sprint}</span>
                  <span className="pm-phone-forecast__muted">
                    {column.dateRange}
                    {column.sprint === currentSprint ? ' · now' : ''}
                  </span>
                </span>
                <span className="pm-phone-forecast__option-note">{label}</span>
              </button>
            );
          })}
        </div>
        <div className="pm-phone-forecast__sheet-actions">
          {card?.source === 'placed' && (
            <button
              type="button"
              className="pm-phone-forecast__secondary"
              disabled={actions.busy}
              onClick={() => {
                if (actions.unplace(sheet.id)) closeSheet();
              }}
            >
              Move to Backlog
            </button>
          )}
          <button type="button" className="pm-phone-forecast__secondary" onClick={closeSheet}>
            Done
          </button>
        </div>
      </>
    );
  } else if (sheet?.kind === 'whatif') {
    sheetBody = (
      <>
        <div className="pm-phone-forecast__sheet-head">
          <h2 className="pm-phone-forecast__sheet-title">What if…</h2>
          <span className="pm-phone-forecast__muted">
            Preview a change. Every milestone date updates, with the old date shown, and nothing is saved until you apply.
          </span>
        </div>
        <div className="pm-phone-forecast__scenarios">
          <button type="button" className="pm-phone-forecast__scenario" onClick={() => setSheet({ kind: 'engineers' })}>
            <span className="pm-phone-forecast__scenario-name">Add engineers</span>
            <span className="pm-phone-forecast__muted">More people from a sprint on, and see what ships sooner.</span>
          </button>
          {priorityTree && priorityTree.roots.length > 0 && (
            <button type="button" className="pm-phone-forecast__scenario" onClick={openPriority}>
              <span className="pm-phone-forecast__scenario-name">Re-prioritize</span>
              <span className="pm-phone-forecast__muted">Reorder visions, themes or components and see what ships first.</span>
            </button>
          )}
          <button type="button" className="pm-phone-forecast__scenario" onClick={startTrying}>
            <span className="pm-phone-forecast__scenario-name">Move work yourself</span>
            <span className="pm-phone-forecast__muted">Move items between sprints as a preview.</span>
          </button>
        </div>
        <div className="pm-phone-forecast__sheet-actions is-stacked">
          {onSwitchView && (
            <button
              type="button"
              className="pm-phone-forecast__secondary"
              onClick={() => {
                closeSheet();
                onSwitchView();
              }}
            >
              Compare saved scenarios in List view
            </button>
          )}
          <button type="button" className="pm-phone-forecast__secondary" onClick={closeSheet}>
            Cancel
          </button>
        </div>
      </>
    );
  } else if (sheet?.kind === 'engineers') {
    const added = engineers * perEngineer;
    const label = `+${engineers} engineer${engineers === 1 ? '' : 's'} from Sprint ${startSprint}`;
    sheetBody = (
      <>
        <div className="pm-phone-forecast__sheet-head">
          <h2 className="pm-phone-forecast__sheet-title">Add engineers</h2>
          <span className="pm-phone-forecast__muted">
            Raises the team capacity from the sprint they start, then moves planned work into the room that opens up.
          </span>
        </div>
        <div className="pm-phone-forecast__field">
          <span className="pm-phone-forecast__field-label" id="pm-phone-forecast-engineers">
            Engineers
          </span>
          <div className="pm-phone-forecast__segmented" role="radiogroup" aria-labelledby="pm-phone-forecast-engineers">
            {[1, 2, 3, 4, 5].map((count) => (
              <button
                key={count}
                type="button"
                role="radio"
                aria-checked={engineers === count}
                className="pm-phone-forecast__segment"
                onClick={() => setEngineers(count)}
              >
                +{count}
              </button>
            ))}
          </div>
        </div>
        <div className="pm-phone-forecast__field">
          <span className="pm-phone-forecast__field-label" id="pm-phone-forecast-per-engineer">
            Points per engineer per sprint
          </span>
          <div className="pm-phone-forecast__stepper" role="group" aria-labelledby="pm-phone-forecast-per-engineer">
            <button
              type="button"
              className="pm-phone-forecast__icon-button"
              aria-label="Fewer points per engineer"
              disabled={perEngineer <= 1}
              onClick={() => setEngineerPoints(Math.max(1, perEngineer - 1))}
            >
              −
            </button>
            <output className="pm-phone-forecast__stepper-value" aria-live="polite">
              {perEngineer} pts
            </output>
            <button
              type="button"
              className="pm-phone-forecast__icon-button"
              aria-label="More points per engineer"
              onClick={() => setEngineerPoints(perEngineer + 1)}
            >
              +
            </button>
          </div>
          {engineerPoints === null && (rosterWeightUnits?.length ?? 0) > 0 && (
            <span className="pm-phone-forecast__muted">Your team's average, from the people on the plan.</span>
          )}
        </div>
        <label className="pm-phone-forecast__field">
          <span className="pm-phone-forecast__field-label">They start in</span>
          <select
            className="pm-phone-forecast__select"
            value={String(startSprint)}
            onChange={(event) => setEngineersFrom(Number(event.target.value))}
          >
            {savedBoard.columns.map((column) => (
              <option key={column.sprint} value={String(column.sprint)}>
                {`Sprint ${column.sprint} · ${column.dateRange}${column.sprint === currentSprint ? ' (now)' : ''}`}
              </option>
            ))}
          </select>
        </label>
        <div className="pm-phone-forecast__effect" role="status">
          <span>
            Team capacity {savedBoard.teamCapacity} → <b>{savedBoard.teamCapacity + added}</b> pts per sprint from Sprint {startSprint}
          </span>
          {engineersResult?.result === null ? (
            <span className="is-attention">This plan can't be re-packed as a preview.</span>
          ) : engineersResult && engineersResult.changes.length > 0 ? (
            engineersResult.changes.map((change) => (
              <span key={change.name}>
                {change.name}: {change.from} → <b className={change.earlier ? 'is-earlier' : 'is-later'}>{change.to}</b>
              </span>
            ))
          ) : (
            <span className="pm-phone-forecast__muted">No milestone date changes.</span>
          )}
        </div>
        <div className="pm-phone-forecast__sheet-actions is-stacked">
          <button
            type="button"
            className="pm-phone-forecast__primary is-wide"
            disabled={!engineersResult?.result}
            onClick={() => engineersResult?.result && previewScenario(engineersResult.result, label)}
          >
            Preview on the plan
          </button>
          <button type="button" className="pm-phone-forecast__secondary" onClick={() => setSheet({ kind: 'whatif' })}>
            Back
          </button>
        </div>
      </>
    );
  } else if (sheet?.kind === 'priority' && priorityTree) {
    const level = priorityLevel;
    const list = orderAt(level);
    const levelNode = level === PRIORITY_TOP ? null : (priorityTree.nodes.get(level) ?? null);
    const trail: { id: string; title: string }[] = [];
    for (let cursor = levelNode; cursor; cursor = cursor.parentId ? (priorityTree.nodes.get(cursor.parentId) ?? null) : null) {
      trail.unshift({ id: cursor.id, title: cursor.title || 'Untitled' });
    }
    const childType = list.length > 0 ? priorityTree.nodes.get(list[0])?.nodeType : null;
    const noun = childType ? `${childType.toLowerCase()}s` : 'groups';
    const changes = priorityResult ? changesFor(priorityResult) : [];
    const touched = priorityOrder.size > 0;
    sheetBody = (
      <>
        <div className="pm-phone-forecast__sheet-head">
          <h2 className="pm-phone-forecast__sheet-title">Re-prioritize</h2>
          <span className="pm-phone-forecast__muted">
            Put what matters most first. Planned work is packed in this order; started work stays put and dependencies still come
            first.
          </span>
        </div>
        <nav className="pm-phone-forecast__priority-path" aria-label="Level">
          {priorityTree.roots.length > 1 || level === PRIORITY_TOP ? (
            <button type="button" className="pm-phone-forecast__crumb" onClick={() => setPriorityLevel(PRIORITY_TOP)}>
              All visions
            </button>
          ) : null}
          {trail.map((crumb, index) => (
            <span key={crumb.id} className="pm-phone-forecast__crumb-item">
              {(index > 0 || priorityTree.roots.length > 1) && <span aria-hidden="true">/</span>}
              <button
                type="button"
                className="pm-phone-forecast__crumb"
                aria-current={crumb.id === level ? 'true' : undefined}
                onClick={() => setPriorityLevel(crumb.id)}
              >
                {crumb.title}
              </button>
            </span>
          ))}
        </nav>
        <ol className="pm-phone-forecast__priority" aria-label={`Order of ${noun}`}>
          {list.map((id, index) => {
            const node = priorityTree.nodes.get(id);
            if (!node) return null;
            const title = node.title || 'Untitled';
            return (
              <li key={id} className="pm-phone-forecast__priority-row">
                <span className="pm-phone-forecast__priority-rank" aria-hidden="true">
                  {index + 1}
                </span>
                <span className="pm-phone-forecast__priority-text">
                  <span className="pm-phone-forecast__priority-title">{title}</span>
                  <span className="pm-phone-forecast__muted">
                    {node.nodeType ?? 'Group'} · {node.itemCount} planned item{node.itemCount === 1 ? '' : 's'}
                  </span>
                </span>
                <button
                  type="button"
                  className="pm-phone-forecast__icon-button"
                  aria-label={`Move ${title} up`}
                  disabled={index === 0}
                  onClick={() => moveGroup(level, index, -1)}
                >
                  <svg className="pm-phone-forecast__chevron is-up" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M6 15l6-6 6 6" />
                  </svg>
                </button>
                <button
                  type="button"
                  className="pm-phone-forecast__icon-button"
                  aria-label={`Move ${title} down`}
                  disabled={index === list.length - 1}
                  onClick={() => moveGroup(level, index, 1)}
                >
                  <svg className="pm-phone-forecast__chevron is-up" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M6 9l6 6 6-6" />
                  </svg>
                </button>
                {node.children.length > 0 ? (
                  <button
                    type="button"
                    className="pm-phone-forecast__icon-button"
                    aria-label={`Reorder inside ${title}`}
                    onClick={() => setPriorityLevel(id)}
                  >
                    <ChevronRight />
                  </button>
                ) : (
                  <span className="pm-phone-forecast__icon-spacer" aria-hidden="true" />
                )}
              </li>
            );
          })}
        </ol>
        <div className="pm-phone-forecast__effect" role="status">
          {!touched ? (
            <span className="pm-phone-forecast__muted">Move something up or down to see the dates change.</span>
          ) : priorityResult === null ? (
            <span className="is-attention">This order can't be planned as a preview.</span>
          ) : changes.length > 0 ? (
            changes.map((change) => (
              <span key={change.name}>
                {change.name}: {change.from} → <b className={change.earlier ? 'is-earlier' : 'is-later'}>{change.to}</b>
              </span>
            ))
          ) : (
            <span className="pm-phone-forecast__muted">
              {priorityResult.moved.length === 0
                ? "Same as today's plan."
                : `${priorityResult.moved.length} item${priorityResult.moved.length === 1 ? ' moves' : 's move'}, but no milestone date changes.`}
            </span>
          )}
        </div>
        <div className="pm-phone-forecast__sheet-actions is-stacked">
          <button
            type="button"
            className="pm-phone-forecast__primary is-wide"
            disabled={!priorityResult}
            onClick={() => priorityResult && previewScenario(priorityResult, 'New priority order')}
          >
            Preview on the plan
          </button>
          {touched && (
            <button type="button" className="pm-phone-forecast__secondary" onClick={() => setPriorityOrder(new Map())}>
              Reset to today's order
            </button>
          )}
          <button type="button" className="pm-phone-forecast__secondary" onClick={() => setSheet({ kind: 'whatif' })}>
            Back
          </button>
        </div>
      </>
    );
  } else if (sheet?.kind === 'settings') {
    sheetBody = (
      <>
        <div className="pm-phone-forecast__sheet-head">
          <h2 className="pm-phone-forecast__sheet-title">Plan settings</h2>
        </div>
        <div className="pm-phone-forecast__settings">{settings}</div>
        <div className="pm-phone-forecast__sheet-actions is-stacked">
          {onSwitchView && (
            <button
              type="button"
              className="pm-phone-forecast__secondary"
              onClick={() => {
                closeSheet();
                onSwitchView();
              }}
            >
              Open List view
            </button>
          )}
          <button type="button" className="pm-phone-forecast__secondary" onClick={closeSheet}>
            Done
          </button>
        </div>
      </>
    );
  }

  return (
    <div className="pm-phone-forecast">
      {banner}
      <nav className="pm-phone-forecast__bar" aria-label="Forecast">
        {backTarget ? (
          <button type="button" className="pm-phone-forecast__back" onClick={() => go(backTarget.to)}>
            <ChevronLeft />
            {backTarget.label}
          </button>
        ) : (
          <span className="pm-phone-forecast__bar-title">Forecast</span>
        )}
        {(settings || onSwitchView) && (
          <button
            type="button"
            className="pm-phone-forecast__icon-button pm-phone-forecast__push"
            aria-label="Plan settings"
            onClick={() => openSheet({ kind: 'settings' })}
          >
            <svg className="pm-phone-forecast__dots" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="5" cy="12" r="1.8" />
              <circle cx="12" cy="12" r="1.8" />
              <circle cx="19" cy="12" r="1.8" />
            </svg>
          </button>
        )}
      </nav>
      {errorLine}
      <div className="pm-phone-forecast__screen">{screen}</div>

      {sheet && sheetBody && (
        <div className="pm-phone-forecast__sheet-layer">
          <button type="button" className="pm-phone-forecast__scrim" aria-label="Close" tabIndex={-1} onClick={closeSheet} />
          <section
            ref={sheetRef}
            className="pm-phone-forecast__sheet"
            role="dialog"
            aria-modal="true"
            aria-label={
              sheet.kind === 'move'
                ? actions.titleOf(sheet.id)
                : sheet.kind === 'whatif'
                  ? 'What if'
                  : sheet.kind === 'engineers'
                    ? 'Add engineers'
                    : sheet.kind === 'priority'
                      ? 'Re-prioritize'
                      : 'Plan settings'
            }
            tabIndex={-1}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                closeSheet();
              }
            }}
          >
            <span className="pm-phone-forecast__grabber" aria-hidden="true" />
            {sheetBody}
          </section>
        </div>
      )}
    </div>
  );
}

