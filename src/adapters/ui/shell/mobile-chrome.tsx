/**
 * Mobile chrome (mobile browser release) — the compact header and the
 * navigation drawer that together replace the persistent `SideNav` below the
 * 768px breakpoint.
 *
 * Presentation only, exactly like `SideNav`: state and callbacks come from
 * props (E15-AR1). The header shows where you are and which peer view you are
 * in; every destination it can reach is the same one `SideNav` exposes, so the
 * desktop and phone shells cannot drift apart.
 *
 * The drawer hosts the *same* `SideNav` element the desktop shell renders — it
 * is not a second navigation component. Below the breakpoint the sidebar is
 * unmounted from the layout and only mounted inside an open drawer, which
 * keeps one primary navigation landmark in the document at any time.
 */

import { useEffect, useRef } from 'react';
import type { SideNavViewId } from './side-nav';
import { focusableWithin } from './responsive';
import './mobile-chrome.css';

const ICON_PROPS = {
  width: 20,
  height: 20,
  viewBox: '0 0 20 20',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round',
  'aria-hidden': true,
} as const;

/** Every peer view, in the same order and with the same labels as `SideNav`. */
export const PHONE_VIEW_ENTRIES: readonly { id: SideNavViewId; label: string }[] = [
  { id: 'outline', label: 'Outline' },
  { id: 'visual', label: 'Visual Tree' },
  { id: 'gantt', label: 'Gantt' },
  { id: 'forecast', label: 'Forecast' },
  { id: 'ideas', label: 'Idea Pad' },
];

export interface MobileHeaderProps {
  /** Workspace name, or the open project's name. Always the current place. */
  readonly title: string;
  /** True while a project is open; only then is there a view switcher. */
  readonly inProject: boolean;
  readonly activeViewId: SideNavViewId | null;
  readonly onSelectView: (viewId: SideNavViewId) => void;
  readonly onOpenMenu: () => void;
  readonly menuOpen: boolean;
  /** Ref to the menu button so the drawer can return focus here on close. */
  readonly menuButtonRef: React.RefObject<HTMLButtonElement | null>;
  /** Names the drawer for assistive technology ("Menu" by default). */
  readonly menuLabel?: string;
}

export function MobileHeader({
  title,
  inProject,
  activeViewId,
  onSelectView,
  onOpenMenu,
  menuOpen,
  menuButtonRef,
  menuLabel = 'Menu',
}: MobileHeaderProps): React.ReactElement {
  return (
    <header className="pm-mobile-header">
      <div className="pm-mobile-header__bar">
        <button
          ref={menuButtonRef}
          type="button"
          className="pm-mobile-header__menu"
          aria-label={menuLabel}
          aria-haspopup="dialog"
          aria-expanded={menuOpen}
          aria-controls="pm-nav-drawer"
          onClick={onOpenMenu}
        >
          <svg {...ICON_PROPS}>
            <path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h13" />
          </svg>
        </button>
        <span className="pm-mobile-header__title" title={title}>
          {title}
        </span>
      </div>
      {/* Same onboarding hook the desktop sidebar carries on its Current
          Project card, so the first-visit tour can spotlight the phone's view
          switcher instead of falling back to a centred card. */}
      {inProject && (
        <nav className="pm-mobile-header__views" aria-label="Project views" data-demo-tour="views">
          {PHONE_VIEW_ENTRIES.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className="pm-mobile-header__view"
              aria-current={activeViewId === entry.id ? 'page' : undefined}
              data-mobile-view={entry.id}
              onClick={() => onSelectView(entry.id)}
            >
              {entry.label}
            </button>
          ))}
        </nav>
      )}
    </header>
  );
}

export interface NavDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** The control that opened the drawer; focus returns here when it closes. */
  readonly trigger: React.RefObject<HTMLElement | null>;
  /** The navigation itself — the same `SideNav` element the desktop uses. */
  readonly children: React.ReactNode;
}

/**
 * The phone navigation drawer. A modal surface: it covers the app, traps Tab,
 * closes on Escape and on a scrim tap, and returns focus to the control that
 * opened it. It renders nothing while closed, so no second copy of the
 * navigation landmark exists in the document.
 */
export function NavDrawer({ open, onClose, trigger, children }: NavDrawerProps): React.ReactElement | null {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      // A native modal dialog owns the keyboard while it is open — the
      // first-visit tour reveals this drawer behind its own top-layer dialog,
      // and Escape there must close the tour, not the drawer underneath it.
      if (document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const panel = panelRef.current;
      const focusable = focusableWithin(panel);
      if (focusable.length === 0 || !panel) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (active instanceof Node && !panel.contains(active)) {
        event.preventDefault();
        first.focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      // The trigger lives in the always-mounted header, so it is still
      // connected while this cleanup runs during the drawer's unmount.
      if (trigger.current?.isConnected) trigger.current.focus();
    };
  }, [open, onClose, trigger]);

  if (!open) return null;

  return (
    <div className="pm-nav-drawer-layer">
      <button
        type="button"
        className="pm-nav-drawer__scrim"
        tabIndex={-1}
        aria-hidden="true"
        data-testid="nav-drawer-scrim"
        onClick={onClose}
      />
      <div
        id="pm-nav-drawer"
        ref={panelRef}
        className="pm-nav-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Menu"
      >
        <div className="pm-nav-drawer__head">
          <button
            ref={closeRef}
            type="button"
            className="pm-nav-drawer__close"
            aria-label="Close menu"
            onClick={onClose}
          >
            <svg {...ICON_PROPS}>
              <path d="M5 5l10 10M15 5L5 15" />
            </svg>
          </button>
        </div>
        <div className="pm-nav-drawer__body">{children}</div>
      </div>
    </div>
  );
}
