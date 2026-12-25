/**
 * Idea Pad: a free-form canvas for ideas that are not in the plan yet.
 *
 * The pad saves itself through `IdeaPadStore`, beside the plan. The only way
 * anything here reaches the plan is `onAddFeature`, which the app applies as
 * one undoable batch of ordinary plan commands.
 */

import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { IdeaPadStore } from '../../../application/idea-pad/idea-pad-store';
import {
  fitAll,
  panBy,
  screenToWorld,
  wheelDeltaScale,
  zoomTowardPointer,
  type ViewportTransform,
} from '../../../application/visual-tree/viewport-transform';
import {
  IDEA_KINDS,
  MAX_CARDS,
  SIDES,
  addCardAt,
  addCards,
  allBoxes,
  boundsOf,
  boxBetween,
  boxOf,
  canConnect,
  cardsIn,
  cardsTouching,
  connectionPoint,
  dropCards,
  featureDraft,
  featureHomes,
  flipLink,
  groupBox,
  groupCards,
  groupUnder,
  itemAt,
  keepFeatureLinks,
  linkFeature,
  moveItems,
  putLink,
  removeItems,
  route,
  routeLink,
  setCardKind,
  setCardText,
  setGroupTitle,
  snapSide,
  splitIdeas,
  tidyGroup,
  ungroup,
  type Box,
  type FeatureDraft,
  type IdeaPadDocument,
  type LinkEnd,
  type Point,
} from '../../../domain/idea-pad';
import type { Node } from '../../../domain/tree/node.entity';
import { createUuidV7 } from '../../../../spikes/phase-0-durability/src/command-receipt';
import { CardTextEditor, Handle, IdeaCardView, IdeaGroupView, LinkLayer, type DrawnLink } from './idea-pad-items';
import { IdeaPadPanel, type PanelSubject } from './idea-pad-panel';
import './idea-pad.css';

export interface IdeaPadHandle {
  readonly undo: () => void;
  readonly redo: () => void;
}

export interface IdeaPadViewProps {
  readonly projectId: string;
  readonly nodes: readonly Node[];
  readonly store: IdeaPadStore;
  /** Adds the draft to the plan; resolves to the new feature's id, or null if the plan refused it. */
  readonly onAddFeature: (request: Readonly<{ draft: FeatureDraft; parentId: string | null }>) => Promise<string | null>;
  /** Deletes the feature from the plan; resolves to false if the plan refused. */
  readonly onRemoveFeature: (nodeId: string) => Promise<boolean>;
  readonly onOpenFeature: (nodeId: string) => void;
  readonly handleRef?: React.Ref<IdeaPadHandle>;
}

type Tool = 'move' | 'group' | 'connect';

type Selection =
  | Readonly<{ kind: 'none' }>
  | Readonly<{ kind: 'cards'; ids: readonly string[] }>
  | Readonly<{ kind: 'group'; id: string }>
  | Readonly<{ kind: 'link'; id: string }>;

interface Wire {
  /** The end that stays put. */
  readonly fixed: LinkEnd;
  readonly loose: 'from' | 'to';
  readonly at: Point;
  readonly target: LinkEnd | null;
  /** Set while an existing connection is being moved. */
  readonly linkId: string | null;
}

type Gesture =
  | Readonly<{ kind: 'pan'; viewport: ViewportTransform }>
  | Readonly<{ kind: 'move'; ids: readonly string[]; base: IdeaPadDocument; clicked: string }>
  | Readonly<{ kind: 'marquee'; keep: readonly string[] }>
  | Readonly<{ kind: 'box' }>
  | Readonly<{ kind: 'wire'; wire: Wire }>;

interface PointerState {
  readonly pointerId: number;
  readonly gesture: Gesture;
  readonly client: Point;
  readonly world: Point;
  readonly additive: boolean;
  moved: boolean;
}

interface History {
  readonly pad: IdeaPadDocument;
  readonly past: readonly IdeaPadDocument[];
  readonly future: readonly IdeaPadDocument[];
}

type Editing = Readonly<{ kind: 'card'; id: string }> | Readonly<{ kind: 'new'; at: Point }>;

const NONE: Selection = Object.freeze({ kind: 'none' });
const UNDO_LIMIT = 50;
const DRAG_THRESHOLD_PX = 4;
const SNAP_PX = 24;
/** A click on a card means the card, unless it lands right on a connection point. */
const CLICK_SNAP_PX = 14;
/** Showing something too big for the canvas never shrinks it past readable. */
const MIN_REVEAL_SCALE = 0.5;
const NUDGE = 24;
/** Screen space the floating toolbar and the add box cover. */
const INSET = { top: 72, side: 24, bottom: 108 } as const;
const NEW_GROUP = 'New group';

/** The last viewport per project, so switching views does not lose your place. */
const lastViewport = new Map<string, ViewportTransform>();

function pick(ids: readonly string[]): Selection {
  return ids.length > 0 ? { kind: 'cards', ids } : NONE;
}

function isTextField(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
}

function ToolIcon({ d }: { readonly d: string }): React.ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

const TOOLS: readonly Readonly<{ id: Tool; label: string; icon: string; hint: string }>[] = [
  { id: 'move', label: 'Move', icon: 'M5 3l10 7-4.5 1L8 16z', hint: 'Drag cards to move them. Drag across empty space to select several.' },
  { id: 'group', label: 'Group', icon: 'M3 6V3h3M14 3h3v3M17 14v3h-3M6 17H3v-3M7 8h6v4H7z', hint: 'Drag a box around the cards that belong together.' },
  { id: 'connect', label: 'Connect', icon: 'M4 15a2 2 0 1 0 0-.1M12 5a2 2 0 1 0 0-.1M6 13.5l6.5-7', hint: 'Click one card, then another. Or drag from one to the other.' },
];

export function IdeaPadView(props: IdeaPadViewProps): React.ReactElement {
  const { projectId, store } = props;
  const [loaded, setLoaded] = useState<Readonly<{ kind: 'loading' }> | Readonly<{ kind: 'failed' }> | Readonly<{ kind: 'ready'; pad: IdeaPadDocument; version: number }>>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setLoaded({ kind: 'loading' });
    store.open(projectId).then(
      (pad) => { if (current) setLoaded({ kind: 'ready', pad, version: attempt }); },
      (error: unknown) => {
        console.error('[idea-pad] open failed', error);
        if (current) setLoaded({ kind: 'failed' });
      },
    );
    return () => { current = false; };
  }, [projectId, store, attempt]);

  if (loaded.kind === 'loading') return <div className="pm-idea-pad pm-idea-pad--message" role="status">Opening the Idea Pad</div>;
  if (loaded.kind === 'failed') {
    return (
      <div className="pm-idea-pad pm-idea-pad--message" role="alert">
        <p>This Idea Pad could not be read. Nothing in it was changed.</p>
        <button type="button" className="pm-idea-btn" onClick={() => setAttempt((n) => n + 1)}>Try again</button>
      </div>
    );
  }
  return <IdeaPadCanvas key={`${projectId}:${loaded.version}`} {...props} initial={loaded.pad} onReload={() => setAttempt((n) => n + 1)} />;
}

function IdeaPadCanvas(props: IdeaPadViewProps & { readonly initial: IdeaPadDocument; readonly onReload: () => void }): React.ReactElement {
  const { projectId, nodes, store, initial, onReload } = props;

  // ── Document, undo and saving ─────────────────────────────────────
  const history = useRef<History>({ pad: initial, past: [], future: [] });
  const [, render] = useState(0);
  const replaceHistory = useCallback((next: History): void => {
    const changed = next.pad !== history.current.pad;
    history.current = next;
    if (changed) store.save(projectId, next.pad);
    render((n) => n + 1);
  }, [projectId, store]);
  const commit = useCallback((next: IdeaPadDocument, undoable = true): void => {
    const now = history.current;
    if (next === now.pad) return;
    replaceHistory(undoable
      ? { pad: next, past: [...now.past, now.pad].slice(-UNDO_LIMIT), future: [] }
      : { ...now, pad: next });
  }, [replaceHistory]);
  const pad = history.current.pad;
  const status = useSyncExternalStore(store.subscribe, () => store.status(projectId));

  // ── Interaction state ─────────────────────────────────────────────
  const [tool, setTool] = useState<Tool>('move');
  const [selection, setSelection] = useState<Selection>(NONE);
  const [editing, setEditing] = useState<Editing | null>(null);
  const editText = useRef('');
  const [draftText, setDraftText] = useState('');
  const [notice, setNotice] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [homeChoice, setHomeChoice] = useState<string | null | undefined>(undefined);
  const [hover, setHover] = useState<string | null>(null);
  /** The pad as it looks mid-drag; saved only on release. */
  const [dragged, setDragged] = useState<IdeaPadDocument | null>(null);
  const [dropGroup, setDropGroup] = useState<string | null>(null);
  const [marquee, setMarquee] = useState<Box | null>(null);
  const [wire, setWire] = useState<Wire | null>(null);
  const pointer = useRef<PointerState | null>(null);
  const spaceHeld = useRef(false);
  const [panning, setPanning] = useState(false);

  const canvasRef = useRef<HTMLDivElement>(null);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [viewport, setViewportState] = useState<ViewportTransform>(() => lastViewport.get(projectId) ?? { panX: 0, panY: 0, scale: 1 });
  const viewportRef = useRef(viewport);
  const setViewport = useCallback((next: ViewportTransform): void => {
    viewportRef.current = next;
    lastViewport.set(projectId, next);
    setViewportState(next);
  }, [projectId]);

  const shown = dragged ?? pad;

  // Cards are as tall as their text, so geometry uses measured heights.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measured = new Map<string, number>();
    canvas.querySelectorAll<HTMLElement>('[data-card]').forEach((el) => measured.set(el.dataset.card as string, el.offsetHeight));
    const same = measured.size === heights.size && [...measured].every(([id, h]) => heights.get(id) === h);
    if (!same) setHeights(measured);
  });

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const plannedNode = (featureNodeId: string | null): Node | null => (featureNodeId === null ? null : nodeById.get(featureNodeId) ?? null);
  const homes = useMemo(() => featureHomes(nodes), [nodes]);
  const homeId = homeChoice !== undefined && homes.some((h) => h.nodeId === homeChoice) ? homeChoice : homes[0].nodeId;

  const localPoint = (client: Point): Point => {
    const rect = canvasRef.current?.getBoundingClientRect();
    return { x: client.x - (rect?.left ?? 0), y: client.y - (rect?.top ?? 0) };
  };
  const worldPoint = (client: Point): Point => screenToWorld(localPoint(client), viewportRef.current);

  /** The part of the canvas not covered by the toolbar and add box, in world units. */
  const clearArea = (): Box => {
    const canvas = canvasRef.current;
    const view = viewportRef.current;
    const topLeft = screenToWorld({ x: INSET.side, y: INSET.top }, view);
    return {
      ...topLeft,
      w: Math.max(1, (canvas?.clientWidth ?? 0) - INSET.side * 2) / view.scale,
      h: Math.max(1, (canvas?.clientHeight ?? 0) - INSET.top - INSET.bottom) / view.scale,
    };
  };

  const frame = useCallback((bounds: Box | null, minScale = 0): void => {
    const canvas = canvasRef.current;
    if (!canvas || !bounds) return;
    const size = { width: canvas.clientWidth - INSET.side * 2, height: canvas.clientHeight - INSET.top - INSET.bottom };
    const fit = fitAll({ width: bounds.w, height: bounds.h }, size);
    if (!fit) return;
    const scale = Math.max(fit.scale, minScale);
    const spare = (room: number, length: number): number => Math.max(0, (room - length * scale) / 2);
    setViewport({
      scale,
      panX: INSET.side + spare(size.width, bounds.w) - bounds.x * scale,
      panY: INSET.top + Math.min(24, spare(size.height, bounds.h)) - bounds.y * scale,
    });
  }, [setViewport]);
  const fitView = useCallback((target: IdeaPadDocument): void => frame(boundsOf(allBoxes(target, heights))), [frame, heights]);

  /** Brings items into the clear part of the canvas, moving as little as possible. */
  const reveal = (target: IdeaPadDocument, ids: readonly string[]): void => {
    const box = boundsOf(ids.map((id) => boxOf(target, id, heights)).filter((b) => b !== null));
    if (!box) return;
    const area = clearArea();
    if (box.w > area.w || box.h > area.h) {
      frame(box, MIN_REVEAL_SCALE);
      return;
    }
    const shift = (from: number, size: number, start: number, room: number): number =>
      from < start ? start - from : from + size > start + room ? start + room - from - size : 0;
    const dx = shift(box.x, box.w, area.x, area.w);
    const dy = shift(box.y, box.h, area.y, area.h);
    const { scale: k } = viewportRef.current;
    if (dx !== 0 || dy !== 0) setViewport(panBy({ x: dx * k, y: dy * k }, viewportRef.current));
  };

  // Fit once on first open, after card heights are known.
  const fitted = useRef(lastViewport.has(projectId));
  useLayoutEffect(() => {
    if (fitted.current || (pad.cards.length > 0 && heights.size === 0)) return;
    fitted.current = true;
    fitView(pad);
  }, [fitView, heights, pad]);

  // ── Leaving ───────────────────────────────────────────────────────
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const applyEdit = (base: IdeaPadDocument, edit: Editing | null, text: string): IdeaPadDocument => {
    if (edit?.kind === 'card') return setCardText(base, edit.id, text);
    if (edit?.kind === 'new' && text.trim() !== '') return addCardAt(base, createUuidV7(), text.trim(), edit.at, heights);
    return base;
  };
  const applyEditRef = useRef(applyEdit);
  applyEditRef.current = applyEdit;
  useEffect(() => {
    const flush = (): void => void store.flush(projectId);
    const onHide = (): void => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onHide);
      // A card still being typed when the view closes keeps its text.
      const now = history.current;
      const next = applyEditRef.current(now.pad, editingRef.current, editText.current);
      if (next !== now.pad) {
        history.current = { ...now, pad: next };
        store.save(projectId, next);
      }
      flush();
    };
  }, [projectId, store]);

  // ── Edits ─────────────────────────────────────────────────────────
  const clearLive = useCallback((): void => {
    pointer.current = null;
    setDragged(null);
    setDropGroup(null);
    setMarquee(null);
    setWire(null);
    setPanning(false);
  }, []);

  const step = useCallback((direction: 'undo' | 'redo'): void => {
    const { pad: now, past, future } = history.current;
    const target = direction === 'undo' ? past[past.length - 1] : future[0];
    if (!target) return;
    const next = keepFeatureLinks(target, now);
    replaceHistory(direction === 'undo'
      ? { pad: next, past: past.slice(0, -1), future: [now, ...future] }
      : { pad: next, past: [...past, now], future: future.slice(1) });
    setSelection(NONE);
    setEditing(null);
    clearLive();
    setNotice(direction === 'undo' ? 'Undone.' : 'Redone.');
  }, [clearLive, replaceHistory]);
  useImperativeHandle(props.handleRef, () => ({ undo: () => step('undo'), redo: () => step('redo') }), [step]);

  const focusCanvas = (): void => canvasRef.current?.focus({ preventScroll: true });

  const beginEdit = (next: Editing): void => {
    editText.current = next.kind === 'card' ? pad.cards.find((c) => c.id === next.id)?.text ?? '' : '';
    setEditing(next);
  };
  const editRef = useRef<(outcome: 'save' | 'cancel') => void>(() => undefined);
  editRef.current = (outcome) => {
    const now = editingRef.current;
    if (!now) return;
    // Enter and the blur it causes both arrive here; the first one wins.
    editingRef.current = null;
    setEditing(null);
    if (outcome === 'save') commit(applyEdit(history.current.pad, now, editText.current));
    focusCanvas();
  };
  const onEditDone = useCallback((outcome: 'save' | 'cancel'): void => editRef.current(outcome), []);
  const onEditChange = useCallback((text: string): void => { editText.current = text; }, []);

  const addIdeas = (texts: readonly string[]): void => {
    if (texts.length === 0) return;
    const now = history.current.pad;
    const ideas = texts.map((text) => ({ id: createUuidV7(), text }));
    const area = clearArea();
    const next = addCards(now, ideas, area, heights);
    const added = next.cards.slice(now.cards.length);
    commit(next);
    setNotice(added.length < texts.length
      ? `Added ${added.length} of ${texts.length}. A pad holds up to ${MAX_CARDS} cards.`
      : added.length === 1 ? 'Card added.' : `${added.length} cards added.`);
    if (added.length > 1) setSelection(pick(added.map((c) => c.id)));
    reveal(next, added.map((c) => c.id));
  };

  const makeGroup = (ids: readonly string[]): void => {
    if (ids.length === 0) return;
    const id = createUuidV7();
    const next = groupCards(history.current.pad, id, NEW_GROUP, ids, heights);
    commit(next);
    reveal(next, [id]);
    setSelection({ kind: 'group', id });
    setNotice('Grouped. Name it in the panel.');
  };

  const selectedIds: readonly string[] =
    selection.kind === 'cards' ? selection.ids : selection.kind === 'none' ? [] : [selection.id];
  const deleteSelected = (): void => {
    if (selectedIds.length === 0) return;
    commit(removeItems(history.current.pad, selectedIds));
    setSelection(NONE);
    setNotice('Deleted. Undo brings it back.');
    focusCanvas();
  };

  const connect = (done: Wire, target: LinkEnd): void => {
    const [from, to] = done.loose === 'to' ? [done.fixed, target] : [target, done.fixed];
    const now = history.current.pad;
    const id = done.linkId ?? createUuidV7();
    const next = putLink(now, id, from, to);
    if (next === now) {
      setNotice('A card cannot connect to itself or to the group it is in.');
    } else {
      commit(next);
      setSelection({ kind: 'link', id });
      setNotice('Connected.');
      setTool('move');
    }
    setWire(null);
  };

  const wireTarget = (now: IdeaPadDocument, fixed: LinkEnd, at: Point, reach = SNAP_PX): LinkEnd | null => {
    const scale = viewportRef.current.scale;
    const id = itemAt(now, at, heights, 16 / scale);
    if (id === null || !canConnect(now, fixed.id, id)) return null;
    return { id, side: snapSide(boxOf(now, id, heights) as Box, at, reach / scale) };
  };

  const selectItem = useCallback((id: string): void => {
    const now = history.current.pad;
    if (now.cards.some((c) => c.id === id)) setSelection({ kind: 'cards', ids: [id] });
    else if (now.groups.some((g) => g.id === id)) setSelection({ kind: 'group', id });
    else setSelection({ kind: 'link', id });
  }, []);

  const connecting = tool === 'connect' || wire !== null;
  const connectingRef = useRef(connecting);
  connectingRef.current = connecting;
  const onCycleKind = useCallback((id: string): void => {
    if (connectingRef.current) return;
    const card = history.current.pad.cards.find((c) => c.id === id);
    if (card) commit(setCardKind(history.current.pad, id, IDEA_KINDS[(IDEA_KINDS.indexOf(card.kind) + 1) % IDEA_KINDS.length]));
  }, [commit]);

  // ── Pointer ───────────────────────────────────────────────────────
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    const target = e.target as Element;
    if (pointer.current || target.closest('[data-chrome]') || isTextField(target) || e.button > 1) return;
    // The blur that saves an open edit comes after this event, so save it first:
    // a drag started from the pad without it would put the old text back.
    onEditDone('save');
    const { pad } = history.current;
    const client = { x: e.clientX, y: e.clientY };
    const world = worldPoint(client);
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    const start = (gesture: Gesture): void => {
      pointer.current = { pointerId: e.pointerId, gesture, client, world, additive, moved: false };
    };
    setNotice('');
    setProblem(null);

    const dot = target.closest<HTMLElement>('[data-dot]')?.dataset.dot;
    const grip = target.closest<HTMLElement>('[data-grip]')?.dataset.grip;
    const cardId = target.closest<HTMLElement>('[data-card]')?.dataset.card;
    const groupId = target.closest<HTMLElement>('[data-group]')?.dataset.group;
    const linkId = target.closest<SVGGElement>('[data-link]')?.dataset.link;

    if (e.button === 1 || spaceHeld.current) {
      e.preventDefault();
      start({ kind: 'pan', viewport: viewportRef.current });
      return;
    }
    if (grip) {
      const [id, end] = grip.split(':');
      const link = pad.links.find((l) => l.id === id);
      if (!link) return;
      const loose = end === 'from' ? 'from' : 'to';
      start({ kind: 'wire', wire: { fixed: loose === 'from' ? link.to : link.from, loose, at: world, target: null, linkId: id } });
      return;
    }
    // A connection already started by a click or the C key ends on the next click.
    if (wire && !wire.linkId) {
      const end = wireTarget(pad, wire.fixed, world, CLICK_SNAP_PX);
      if (end) connect(wire, end);
      else setWire(null);
      return;
    }
    if (dot) {
      const [id, side] = dot.split(':');
      const fixed: LinkEnd = { id, side: SIDES.find((s) => s === side) ?? null };
      start({ kind: 'wire', wire: { fixed, loose: 'to', at: world, target: null, linkId: null } });
      return;
    }
    if (tool === 'connect' && !linkId) {
      const id = itemAt(pad, world, heights, 12 / viewportRef.current.scale);
      if (id) start({ kind: 'wire', wire: { fixed: { id, side: null }, loose: 'to', at: world, target: null, linkId: null } });
      return;
    }
    if (tool === 'group') {
      start({ kind: 'box' });
      return;
    }
    if (cardId) {
      const chosen = selection.kind === 'cards' ? selection.ids : [];
      const ids = additive ? [...new Set([...chosen, cardId])] : chosen.includes(cardId) ? chosen : [cardId];
      if (!additive && !chosen.includes(cardId)) setSelection(pick(ids));
      start({ kind: 'move', ids, base: pad, clicked: cardId });
      return;
    }
    if (linkId) {
      setSelection({ kind: 'link', id: linkId });
      return;
    }
    if (groupId) {
      setSelection({ kind: 'group', id: groupId });
      start({ kind: 'move', ids: [groupId], base: pad, clicked: groupId });
      return;
    }
    // Empty canvas: a finger pans, a mouse or pen selects.
    if (e.pointerType === 'touch') start({ kind: 'pan', viewport: viewportRef.current });
    else start({ kind: 'marquee', keep: additive && selection.kind === 'cards' ? selection.ids : [] });
    if (!additive) setSelection(NONE);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const client = { x: e.clientX, y: e.clientY };
    const world = worldPoint(client);
    const state = pointer.current;
    if (!state) {
      if (wire) setWire({ ...wire, at: world, target: wireTarget(pad, wire.fixed, world, CLICK_SNAP_PX) });
      const over = (e.target as Element).closest('[data-chrome]') ? null : itemAt(pad, world, heights, 14 / viewportRef.current.scale);
      if (over !== hover) setHover(over);
      return;
    }
    if (e.pointerId !== state.pointerId) return;
    if (!state.moved) {
      if (Math.hypot(client.x - state.client.x, client.y - state.client.y) < DRAG_THRESHOLD_PX) return;
      state.moved = true;
      // Captured only once a drag starts, so plain clicks still reach the buttons on a card.
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    const { gesture } = state;
    if (gesture.kind === 'pan') {
      setPanning(true);
      setViewport(panBy({ x: client.x - state.client.x, y: client.y - state.client.y }, gesture.viewport));
    } else if (gesture.kind === 'move') {
      const next = moveItems(gesture.base, gesture.ids, Math.round(world.x - state.world.x), Math.round(world.y - state.world.y));
      setDragged(next);
      const card = next.cards.find((c) => c.id === gesture.clicked);
      setDropGroup(card ? groupUnder(next, card, heights)?.id ?? null : null);
    } else if (gesture.kind === 'marquee') {
      const box = boxBetween(state.world, world);
      setMarquee(box);
      setSelection(pick([...new Set([...gesture.keep, ...cardsTouching(pad, box, heights)])]));
    } else if (gesture.kind === 'box') {
      setMarquee(boxBetween(state.world, world));
    } else {
      setWire({ ...gesture.wire, at: world, target: wireTarget(pad, gesture.wire.fixed, world) });
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    const state = pointer.current;
    if (!state || e.pointerId !== state.pointerId) return;
    const { gesture } = state;
    const world = worldPoint({ x: e.clientX, y: e.clientY });
    clearLive();
    if (gesture.kind === 'move') {
      if (state.moved) {
        const moved = moveItems(gesture.base, gesture.ids, Math.round(world.x - state.world.x), Math.round(world.y - state.world.y));
        const cardIds = gesture.ids.filter((id) => moved.cards.some((c) => c.id === id));
        commit(cardIds.length > 0 ? dropCards(moved, cardIds, heights) : moved);
        if (cardIds.length > 0) setSelection(pick(cardIds));
      } else if (state.additive && selection.kind === 'cards' && selection.ids.includes(gesture.clicked)) {
        setSelection(pick(selection.ids.filter((id) => id !== gesture.clicked)));
      } else {
        selectOrAdd(gesture, state.additive);
      }
    } else if (gesture.kind === 'box') {
      if (state.moved) {
        const id = createUuidV7();
        commit(groupBox(pad, id, NEW_GROUP, boxBetween(state.world, world), heights));
        setSelection({ kind: 'group', id });
        setNotice('Grouped. Name it in the panel.');
      }
      setTool('move');
    } else if (gesture.kind === 'wire') {
      if (state.moved) {
        const end = wireTarget(pad, gesture.wire.fixed, world);
        if (end) connect(gesture.wire, end);
      } else if (!gesture.wire.linkId) {
        // A click starts the connection; the next click finishes it.
        setWire({ ...gesture.wire, at: world });
        setNotice('Now click the card or group to connect to. Esc cancels.');
      }
    }
  };

  const selectOrAdd = (gesture: Extract<Gesture, { kind: 'move' }>, additive: boolean): void => {
    if (!pad.cards.some((c) => c.id === gesture.clicked)) return;
    setSelection(pick(additive ? gesture.ids : [gesture.clicked]));
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    const target = e.target as Element;
    if (target.closest('[data-chrome],[data-dot],[data-grip],[data-link],button') || isTextField(target) || tool !== 'move') return;
    const cardId = target.closest<HTMLElement>('[data-card]')?.dataset.card;
    if (cardId) {
      beginEdit({ kind: 'card', id: cardId });
      return;
    }
    const at = worldPoint({ x: e.clientX, y: e.clientY });
    beginEdit({ kind: 'new', at: { x: Math.round(at.x - 24), y: Math.round(at.y - 24) } });
  };

  // React's wheel listener is passive, and this one must keep the page still.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : 1;
      if (e.ctrlKey || e.metaKey) {
        const rect = canvas.getBoundingClientRect();
        const anchor = { x: e.clientX - rect.left, y: e.clientY - rect.top };
        setViewport(zoomTowardPointer(anchor, wheelDeltaScale(e.deltaY * unit * 2), viewportRef.current));
      } else {
        const sideways = e.shiftKey && e.deltaX === 0;
        setViewport(panBy({ x: -(sideways ? e.deltaY : e.deltaX) * unit, y: sideways ? 0 : -e.deltaY * unit }, viewportRef.current));
      }
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [setViewport]);

  const zoomBy = (factor: number): void => {
    const canvas = canvasRef.current;
    if (canvas) setViewport(zoomTowardPointer({ x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 }, factor, viewportRef.current));
  };

  // ── Keyboard ──────────────────────────────────────────────────────
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (isTextField(e.target) || (e.target as Element).closest('[data-chrome]')) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    const arrows: Readonly<Record<string, readonly [number, number]>> = {
      arrowup: [0, -1], arrowdown: [0, 1], arrowleft: [-1, 0], arrowright: [1, 0],
    };
    const handled = (): void => e.preventDefault();
    if (mod && key === 'a') {
      handled();
      setSelection(pick(pad.cards.map((c) => c.id)));
      return;
    }
    if (mod || e.altKey) return;
    const focusedItem = (e.target as Element).closest<HTMLElement>('[data-card],[data-group]');
    const focusedId = focusedItem?.dataset.card ?? focusedItem?.dataset.group ?? null;
    if (e.key === ' ') {
      handled();
      spaceHeld.current = true;
      setPanning(true);
    } else if (e.key === 'Escape') {
      handled();
      if (wire || pointer.current) clearLive();
      else if (tool !== 'move') setTool('move');
      else setSelection(NONE);
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      handled();
      deleteSelected();
    } else if (e.key === 'Enter') {
      handled();
      if (wire && !wire.linkId && focusedId) connect(wire, { id: focusedId, side: null });
      else if (selection.kind === 'cards' && selection.ids.length === 1) beginEdit({ kind: 'card', id: selection.ids[0] });
    } else if (key === 'g') {
      if (selection.kind !== 'cards') return;
      handled();
      makeGroup(selection.ids);
    } else if (key === 'c') {
      const id = selection.kind === 'group' ? selection.id : selection.kind === 'cards' && selection.ids.length === 1 ? selection.ids[0] : null;
      if (!id) return;
      handled();
      const box = boxOf(pad, id, heights) as Box;
      setWire({ fixed: { id, side: null }, loose: 'to', at: connectionPoint(box, 'right'), target: null, linkId: null });
      setNotice('Now click the card or group to connect to, or move to it with Tab and press Enter. Esc cancels.');
    } else if (arrows[key]) {
      const [dx, dy] = arrows[key];
      handled();
      if (selection.kind === 'cards' || selection.kind === 'group') {
        const moved = moveItems(pad, selectedIds, dx * NUDGE, dy * NUDGE);
        commit(selection.kind === 'cards' ? dropCards(moved, selectedIds, heights) : moved);
      } else {
        setViewport(panBy({ x: -dx * 48, y: -dy * 48 }, viewportRef.current));
      }
    }
  };
  const releaseSpace = (): void => {
    if (!spaceHeld.current) return;
    spaceHeld.current = false;
    if (!pointer.current) setPanning(false);
  };

  // ── Plan ──────────────────────────────────────────────────────────
  const runPlanChange = async (change: () => Promise<string | null>): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      setProblem(await change());
    } catch (error) {
      console.error('[idea-pad] plan change failed', error);
      setProblem('The plan could not be changed. Check the Outline before trying again.');
    } finally {
      setBusy(false);
    }
  };
  const addToPlan = (id: string, draft: FeatureDraft): void => void runPlanChange(async () => {
    const named = setGroupTitle(history.current.pad, id, draft.title);
    commit(named);
    const nodeId = await props.onAddFeature({ draft, parentId: homeId });
    if (nodeId === null) return 'The plan did not take this feature. Nothing was added.';
    commit(linkFeature(history.current.pad, id, nodeId), false);
    setNotice('Added to the plan.');
    return null;
  });
  const takeOutOfPlan = (id: string, nodeId: string): void => void runPlanChange(async () => {
    if (!(await props.onRemoveFeature(nodeId))) return 'The feature could not be deleted. It is still in the plan.';
    commit(linkFeature(history.current.pad, id, null), false);
    setNotice('Taken out of the plan.');
    return null;
  });

  const nameOf = (id: string): string =>
    pad.cards.find((c) => c.id === id)?.text ?? pad.groups.find((g) => g.id === id)?.title ?? '';
  const subject = ((): PanelSubject => {
    if (selection.kind === 'link') {
      const link = pad.links.find((l) => l.id === selection.id);
      if (link) return { kind: 'link', from: nameOf(link.from.id), to: nameOf(link.to.id) };
    }
    if (selection.kind === 'cards' && selection.ids.length > 1) return { kind: 'cards', count: selection.ids.length };
    const id = selection.kind === 'group' ? selection.id : selection.kind === 'cards' ? selection.ids[0] : null;
    const item = id === null ? undefined : pad.cards.find((c) => c.id === id) ?? pad.groups.find((g) => g.id === id);
    const draft = item && featureDraft(pad, item.id);
    if (!item || !draft) return { kind: 'none', empty: pad.cards.length === 0 };
    const isGroup = selection.kind === 'group';
    const node = plannedNode(item.featureNodeId);
    if (node) {
      const childCount = nodes.filter((n) => n.parentId === node.id).length;
      return { kind: 'planned', id: item.id, isGroup, nodeId: node.id, title: node.title, childCount };
    }
    const inside = new Set(cardsIn(pad, item.id).map((c) => c.id));
    const hasLinks = pad.links.some((l) => inside.has(l.from.id) || inside.has(l.to.id));
    return { kind: 'draft', id: item.id, isGroup, draft, hasLinks };
  })();

  // ── Drawing ───────────────────────────────────────────────────────
  const drawnLinks = shown.links.flatMap((link): DrawnLink[] => {
    if (wire?.linkId === link.id) return [];
    const drawn = routeLink(shown, link.from, link.to, heights);
    return drawn ? [{ id: link.id, route: drawn, label: `Connection from ${nameOf(link.from.id)} to ${nameOf(link.to.id)}` }] : [];
  });
  const wireRoute = ((): DrawnLink['route'] | null => {
    if (!wire) return null;
    const fixed = boxOf(shown, wire.fixed.id, heights);
    if (!fixed) return null;
    const free: Box = (wire.target && boxOf(shown, wire.target.id, heights)) ?? { ...wire.at, w: 0, h: 0 };
    const freeSide = wire.target?.side ?? null;
    return wire.loose === 'to' ? route(fixed, wire.fixed.side, free, freeSide) : route(free, freeSide, fixed, wire.fixed.side);
  })();
  const selectedLink = selection.kind === 'link' && !wire ? drawnLinks.find((l) => l.id === selection.id) ?? null : null;
  /** Beside the connection's middle, or under both items when it is too short to leave room. */
  const linkBarAt = ((): Point | null => {
    const link = selectedLink && shown.links.find((l) => l.id === selectedLink.id);
    if (!link || !selectedLink) return null;
    const { start, end, middle } = selectedLink.route;
    if (Math.hypot(end.x - start.x, end.y - start.y) * viewport.scale > 140) return middle;
    const ends = boundsOf([link.from.id, link.to.id].map((id) => boxOf(shown, id, heights)).filter((b) => b !== null));
    return ends ? { x: middle.x, y: ends.y + ends.h } : middle;
  })();
  const dotItem = pointer.current && pointer.current.gesture.kind !== 'wire'
    ? null
    : wire ? wire.target?.id ?? null : hover ?? (selection.kind === 'group' ? selection.id : selection.kind === 'cards' && selection.ids.length === 1 ? selection.ids[0] : null);
  const dotBox = dotItem && tool !== 'group' && !editing ? boxOf(shown, dotItem, heights) : null;
  const { panX, panY, scale } = viewport;
  const chosenCards = new Set(selection.kind === 'cards' ? selection.ids : []);
  const hint = notice || TOOLS.find((t) => t.id === tool)?.hint;

  return (
    <div className="pm-idea-pad">
      <div
        ref={canvasRef}
        className={`pm-idea-canvas${panning ? ' is-panning' : ''}${tool !== 'move' || wire ? ' is-targeting' : ''}`}
        role="application"
        aria-label="Idea Pad canvas"
        aria-roledescription="canvas"
        tabIndex={-1}
        style={{ backgroundPosition: `${panX}px ${panY}px`, backgroundSize: `${24 * scale}px ${24 * scale}px` }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={clearLive}
        onPointerLeave={() => { if (!pointer.current) setHover(null); }}
        onDoubleClick={onDoubleClick}
        onKeyDown={onKeyDown}
        onKeyUp={(e) => { if (e.key === ' ') releaseSpace(); }}
        onBlur={releaseSpace}
      >
        <div className="pm-idea-world" style={{ transform: `translate(${panX}px, ${panY}px) scale(${scale})` }}>
          {shown.groups.map((group) => (
            <IdeaGroupView
              key={group.id}
              group={group}
              count={cardsIn(shown, group.id).length}
              selected={selection.kind === 'group' && selection.id === group.id}
              inPlan={plannedNode(group.featureNodeId) !== null}
              dropTarget={dropGroup === group.id || wire?.target?.id === group.id}
              onKeyboardFocus={selectItem}
            />
          ))}
          <LinkLayer
            links={drawnLinks}
            selectedId={selectedLink?.id ?? null}
            wire={wireRoute}
            marquee={marquee}
            onKeyboardFocus={selectItem}
          />
          {shown.cards.map((card) => (
            <IdeaCardView
              key={card.id}
              card={card}
              selected={chosenCards.has(card.id)}
              inPlan={plannedNode(card.featureNodeId) !== null}
              editing={editing?.kind === 'card' && editing.id === card.id}
              onCycleKind={onCycleKind}
              onKeyboardFocus={selectItem}
              onEditChange={onEditChange}
              onEditDone={onEditDone}
            />
          ))}
          {editing?.kind === 'new' && (
            <div className="pm-idea-card pm-idea-card--idea is-selected" style={{ transform: `translate(${editing.at.x}px, ${editing.at.y}px)`, width: 196 }}>
              <CardTextEditor initial="" onChange={onEditChange} onDone={onEditDone} />
            </div>
          )}
          {dotBox && SIDES.map((side) => (
            <Handle
              key={side}
              kind="dot"
              name={`${dotItem}:${side}`}
              at={connectionPoint(dotBox, side)}
              scale={scale}
              active={wire?.target?.id === dotItem && wire?.target?.side === side}
            />
          ))}
          {selectedLink && (
            <>
              <Handle kind="grip" name={`${selectedLink.id}:from`} at={selectedLink.route.start} scale={scale} />
              <Handle kind="grip" name={`${selectedLink.id}:to`} at={selectedLink.route.end} scale={scale} />
            </>
          )}
        </div>

        {selectedLink && linkBarAt && (
          <div
            className="pm-idea-bar pm-idea-bar--link"
            data-chrome
            role="toolbar"
            aria-label="Connection"
            style={{ transform: `translate(${panX + linkBarAt.x * scale}px, ${panY + linkBarAt.y * scale}px) translate(-50%, 14px)` }}
          >
            <button type="button" onClick={() => commit(flipLink(history.current.pad, selectedLink.id))}>Flip</button>
            <button type="button" onClick={deleteSelected}>Delete</button>
          </div>
        )}

        <div className="pm-idea-bar pm-idea-bar--tools" data-chrome role="toolbar" aria-label="Canvas tools">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              type="button"
              aria-pressed={tool === t.id}
              title={t.hint}
              onClick={() => { setTool(t.id); setWire(null); setNotice(''); }}
            >
              <ToolIcon d={t.icon} />
              <span>{t.label}</span>
            </button>
          ))}
        </div>

        <div className="pm-idea-bar pm-idea-bar--view" data-chrome role="toolbar" aria-label="Undo and zoom">
          <button type="button" aria-label="Undo" title="Undo" disabled={history.current.past.length === 0} onClick={() => step('undo')}>
            <ToolIcon d="M7 4L3 8l4 4M3 8h9a4.5 4.5 0 0 1 0 9H8" />
          </button>
          <button type="button" aria-label="Redo" title="Redo" disabled={history.current.future.length === 0} onClick={() => step('redo')}>
            <ToolIcon d="M13 4l4 4-4 4M17 8H8a4.5 4.5 0 0 0 0 9h4" />
          </button>
          <button type="button" aria-label="Zoom out" title="Zoom out" onClick={() => zoomBy(1 / 1.2)}><ToolIcon d="M4 10h12" /></button>
          <button type="button" className="pm-fig" aria-label={`Zoom ${Math.round(scale * 100)}%. Fit everything in view`} title="Fit everything in view" onClick={() => fitView(pad)}>
            {Math.round(scale * 100)}%
          </button>
          <button type="button" aria-label="Zoom in" title="Zoom in" onClick={() => zoomBy(1.2)}><ToolIcon d="M4 10h12M10 4v12" /></button>
        </div>

        <div className="pm-idea-foot" data-chrome>
          {status === 'conflict' && (
            <div className="pm-idea-alert" role="alert">
              <p>This pad was changed in another window.</p>
              <button type="button" className="pm-idea-btn" onClick={() => void store.takeTheirs(projectId).then(onReload, onReload)}>Use that version</button>
              <button type="button" className="pm-idea-btn" onClick={() => void store.keepMine(projectId)}>Keep this version</button>
            </div>
          )}
          {status === 'failed' && (
            <div className="pm-idea-alert" role="alert">
              <p>Your last changes are not saved.</p>
              <button type="button" className="pm-idea-btn" onClick={() => void store.flush(projectId)}>Try again</button>
            </div>
          )}
          <p className="pm-idea-hint" role="status">{hint}</p>
          <form
            className="pm-idea-add"
            onSubmit={(e) => {
              e.preventDefault();
              addIdeas(splitIdeas(draftText));
              setDraftText('');
            }}
          >
            <input
              aria-label="New idea"
              autoComplete="off"
              autoFocus={pad.cards.length === 0}
              placeholder="Type an idea and press Enter, or paste a list"
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              onPaste={(e) => {
                const lines = splitIdeas(e.clipboardData.getData('text/plain'));
                if (lines.length < 2) return;
                e.preventDefault();
                addIdeas(lines);
              }}
            />
            <button type="submit" className="pm-idea-btn">Add</button>
          </form>
        </div>
      </div>

      <IdeaPadPanel
        subject={subject}
        homes={homes}
        homeId={homeId}
        busy={busy}
        problem={problem}
        onChooseHome={setHomeChoice}
        onRename={(id, title) => commit(setGroupTitle(history.current.pad, id, title))}
        onAdd={addToPlan}
        onOpenFeature={props.onOpenFeature}
        onRemoveFeature={takeOutOfPlan}
        onGroup={() => makeGroup(selectedIds)}
        onTidy={() => { if (selection.kind === 'group') commit(tidyGroup(history.current.pad, selection.id, heights)); }}
        onUngroup={() => {
          if (selection.kind !== 'group') return;
          const ids = cardsIn(pad, selection.id).map((c) => c.id);
          commit(ungroup(history.current.pad, selection.id));
          setSelection(pick(ids));
        }}
        onDelete={deleteSelected}
        onFlip={() => { if (selection.kind === 'link') commit(flipLink(history.current.pad, selection.id)); }}
      />
    </div>
  );
}
