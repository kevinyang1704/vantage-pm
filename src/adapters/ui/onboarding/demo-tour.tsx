import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { demoTourPreference } from './demo-tour-preference';
import './demo-tour.css';

const STEPS = Object.freeze([
  { target: 'overview', title: 'Start with the bigger picture', text: 'Overview brings projects, themes and delivery progress together. Connect what you are building to the outcomes you want to achieve.' },
  { target: 'projects', title: 'Choose a project to explore', text: 'Select a project here, then choose a view above. The fictional trading project can show how customer journeys depend on shared platform capabilities.' },
  { target: 'views', title: 'One plan, four perspectives', text: 'Write in Outline, connect ideas in Visual Tree, review dates in Gantt, and explore capacity and tradeoffs in Forecast. Each view uses the same plan.' },
  { target: 'actions', title: 'Take the plan with you', text: 'Export project creates a portable copy you can import elsewhere. Inside a project, Export document turns the plan into a Word document or slide deck.' },
]);

type Rect = Readonly<{ left: number; top: number; width: number; height: number }>;
type Placement = Readonly<{ card: CSSProperties; spotlight: Rect | null }>;

export interface DemoTourProps {
  readonly ready: boolean;
  readonly replayRequest: number;
  /**
   * Reports the step's target id while the tour is open, and `null` once it
   * closes. The phone shell uses it to reveal a target that lives inside the
   * navigation drawer: the spotlight can only land on a rendered control, and
   * on a phone those destinations are behind the drawer rather than always
   * visible the way the desktop sidebar shows them.
   */
  readonly onActiveTargetChange?: (target: string | null) => void;
}

/** Native modal dialog makes the underlying app inert without altering project state. */
export function DemoTour({ ready, replayRequest, onActiveTargetChange }: DemoTourProps): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(0);
  const [placement, setPlacement] = useState<Placement>({ card: {}, spotlight: null });
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const autoAttempted = useRef(false);
  const lastReplay = useRef(0);
  const resumePending = useRef(false);

  useEffect(() => {
    if (!ready) {
      if (open) { resumePending.current = true; setOpen(false); }
      return;
    }
    if (open) return;
    const replay = replayRequest !== lastReplay.current;
    if (!replay && !resumePending.current && (autoAttempted.current || demoTourPreference.hasSeen())) return;
    let observer: MutationObserver | undefined;
    const tryOpen = (): boolean => {
      // Do not stack onboarding over another native or visible ARIA modal.
      const blocked = Array.from(document.querySelectorAll<HTMLElement>('dialog[open], [aria-modal="true"]'))
        .some((element) => !element.classList.contains('pm-demo-tour') && element.getClientRects().length > 0);
      if (blocked) return false;
      // Consume a request only once it can open. An interrupted tour retains its step.
      if (replay || !resumePending.current) setStep(0);
      lastReplay.current = replayRequest;
      autoAttempted.current = true;
      resumePending.current = false;
      observer?.disconnect();
      setOpen(true);
      return true;
    };
    if (tryOpen()) return;
    // Observe only while a ready, pending request is blocked. Disconnect on
    // opening, readiness change or unmount; no permanent observer or polling.
    observer = new MutationObserver(() => { tryOpen(); });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'aria-modal', 'hidden', 'style', 'class'] });
    return () => observer?.disconnect();
  }, [ready, replayRequest, open]);

  useLayoutEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.showModal();
    nextRef.current?.focus();
    return () => {
      dialog.close();
      const fallback = document.querySelector<HTMLElement>('[data-demo-tour-replay]');
      if (previouslyFocused?.isConnected && previouslyFocused !== document.body) previouslyFocused.focus();
      else fallback?.focus();
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      onActiveTargetChange?.(null);
      return;
    }
    onActiveTargetChange?.(STEPS[step].target);
  }, [open, step, onActiveTargetChange]);

  useLayoutEffect(() => {
    if (!open) return;
    const card = cardRef.current;
    if (!card) return;
    let target = document.querySelector<HTMLElement>(`[data-demo-tour="${STEPS[step].target}"]`);
    const update = (): void => {
      const viewport = window.visualViewport;
      const vx = viewport?.offsetLeft ?? 0;
      const vy = viewport?.offsetTop ?? 0;
      const vw = viewport?.width ?? window.innerWidth;
      const vh = viewport?.height ?? window.innerHeight;
      const margin = Math.min(16, vw / 20);
      const width = Math.min(360, vw - margin * 2);
      const height = Math.min(card.getBoundingClientRect().height, vh - margin * 2);
      const bounds = target?.getBoundingClientRect();
      let spotlight: Rect | null = bounds && bounds.width > 0 && bounds.height > 0
        && bounds.right > vx && bounds.left < vx + vw && bounds.bottom > vy && bounds.top < vy + vh
        ? { left: Math.max(vx, bounds.left - 6), top: Math.max(vy, bounds.top - 6), width: Math.min(vx + vw, bounds.right + 6) - Math.max(vx, bounds.left - 6), height: Math.min(vy + vh, bounds.bottom + 6) - Math.max(vy, bounds.top - 6) }
        : null;
      let left = vx + (vw - width) / 2;
      let top = vy + (vh - height) / 2;
      if (spotlight) {
        const right = spotlight.left + spotlight.width;
        if (right + 20 + width <= vx + vw - margin) {
          left = right + 20;
          top = Math.max(vy + margin, Math.min(spotlight.top, vy + vh - height - margin));
        } else if (spotlight.top + spotlight.height + 20 + height <= vy + vh - margin) {
          top = spotlight.top + spotlight.height + 20;
        } else if (spotlight.top - 20 - height >= vy + margin) {
          top = spotlight.top - 20 - height;
        } else {
          // A centered explanation remains usable when no non-overlapping space exists.
          spotlight = null;
        }
      }
      setPlacement({ card: { left, top, width, maxHeight: Math.max(0, vh - margin * 2) }, spotlight });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(card);
    if (target) observer.observe(target);
    // A phone shell reveals the step's target after this effect runs (the
    // navigation drawer opens for the step, and its contents mount on a later
    // render). Watch for the target until it appears, then stop: desktop finds
    // it immediately and never starts this observer.
    let pendingTargetObserver: MutationObserver | undefined;
    if (!target) {
      pendingTargetObserver = new MutationObserver(() => {
        const found = document.querySelector<HTMLElement>(`[data-demo-tour="${STEPS[step].target}"]`);
        if (!found) return;
        target = found;
        observer.observe(found);
        pendingTargetObserver?.disconnect();
        update();
      });
      pendingTargetObserver.observe(document.body, { childList: true, subtree: true });
    }
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    window.visualViewport?.addEventListener('resize', update);
    window.visualViewport?.addEventListener('scroll', update);
    return () => {
      observer.disconnect();
      pendingTargetObserver?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      window.visualViewport?.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('scroll', update);
    };
  }, [open, step]);

  const dismiss = (): void => {
    resumePending.current = false;
    // Explicit dismissal cancels all replay requests received by this render.
    lastReplay.current = replayRequest;
    autoAttempted.current = true;
    demoTourPreference.markSeen();
    setOpen(false);
  };
  if (!open) return null;
  const current = STEPS[step];
  const s = placement.spotlight;
  const shades: CSSProperties[] = s ? [
    { left: 0, top: 0, right: 0, height: s.top },
    { left: 0, top: s.top, width: s.left, height: s.height },
    { left: s.left + s.width, right: 0, top: s.top, height: s.height },
    { left: 0, right: 0, top: s.top + s.height, bottom: 0 },
  ] : [{ inset: 0 }];
  return createPortal(
    <dialog ref={dialogRef} className="pm-demo-tour" aria-labelledby="demo-tour-title" aria-describedby="demo-tour-description" aria-modal="true"
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      onKeyDown={(event) => {
        // React's delegated handler runs before window-level app shortcuts.
        event.stopPropagation();
        if (event.key === 'Escape') { event.preventDefault(); dismiss(); }
        if (event.key === 'Tab') {
          const buttons = Array.from(cardRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
          const first = buttons[0];
          const last = buttons[buttons.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }
      }}>
      {shades.map((style, i) => <div key={i} className="pm-demo-tour__shade" style={style} aria-hidden="true" />)}
      {s && <div className="pm-demo-tour__spotlight" data-tour-target={current.target} style={s} aria-hidden="true" />}
      <div ref={cardRef} className="pm-demo-tour__card" style={placement.card}>
        <div className="pm-demo-tour__header"><span className="pm-demo-tour__eyebrow">A quick look around</span><button type="button" onClick={dismiss}>Skip tour</button></div>
        <p className="pm-demo-tour__progress" role="status" aria-live="polite" aria-atomic="true">{step + 1} of {STEPS.length} · {current.title}</p>
        <h2 id="demo-tour-title">{current.title}</h2>
        <p id="demo-tour-description">{current.text}{step === 3 && document.querySelector('[data-testid="share-project-trigger"]') ? ' Share invites others into a shared project.' : ''}</p>
        <div className="pm-demo-tour__footer"><button type="button" disabled={step === 0} onClick={() => setStep(step - 1)}>Back</button><button ref={nextRef} type="button" className="pm-demo-tour__next" onClick={() => step === STEPS.length - 1 ? dismiss() : setStep(step + 1)}>{step === STEPS.length - 1 ? 'Start exploring' : 'Next'}</button></div>
      </div>
    </dialog>, document.body,
  );
}
