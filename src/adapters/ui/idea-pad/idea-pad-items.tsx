/** Idea Pad canvas pieces: cards, groups and connections. Presentation only. */

import { memo, useEffect, useRef } from 'react';
import { CARD_WIDTH, type Box, type IdeaCard, type IdeaGroup, type IdeaKind, type Point, type Route } from '../../../domain/idea-pad';

export const KIND_LABELS: Readonly<Record<IdeaKind, string>> = Object.freeze({
  idea: 'Idea',
  question: 'Question',
  must: 'Must do',
});

interface CardTextEditorProps {
  readonly initial: string;
  readonly onChange: (text: string) => void;
  readonly onDone: (outcome: 'save' | 'cancel') => void;
}

export function CardTextEditor({ initial, onChange, onDone }: CardTextEditorProps): React.ReactElement {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
    ref.current?.select();
  }, []);
  return (
    <textarea
      ref={ref}
      className="pm-idea-card__editor"
      aria-label="Card text"
      defaultValue={initial}
      rows={Math.max(3, Math.ceil(initial.length / 22))}
      onChange={(e) => onChange(e.target.value)}
      onBlur={() => onDone('save')}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          onDone('save');
        } else if (e.key === 'Escape') {
          e.preventDefault();
          onDone('cancel');
        }
      }}
    />
  );
}

interface IdeaCardViewProps {
  readonly card: IdeaCard;
  readonly selected: boolean;
  readonly inPlan: boolean;
  readonly editing: boolean;
  readonly onCycleKind: (id: string) => void;
  readonly onKeyboardFocus: (id: string) => void;
  readonly onEditChange: (text: string) => void;
  readonly onEditDone: (outcome: 'save' | 'cancel') => void;
}

export const IdeaCardView = memo(function IdeaCardView(props: IdeaCardViewProps): React.ReactElement {
  const { card, selected, inPlan, editing } = props;
  return (
    <div
      className={`pm-idea-card pm-idea-card--${card.kind}${selected ? ' is-selected' : ''}`}
      data-card={card.id}
      role="group"
      tabIndex={0}
      aria-label={`${KIND_LABELS[card.kind]}: ${card.text}${inPlan ? ', in the plan' : ''}${selected ? ', selected' : ''}`}
      style={{ transform: `translate(${card.x}px, ${card.y}px)`, width: CARD_WIDTH }}
      onFocus={(e) => {
        if (e.target === e.currentTarget && e.currentTarget.matches(':focus-visible')) props.onKeyboardFocus(card.id);
      }}
    >
      <div className="pm-idea-card__head">
        <button
          type="button"
          className="pm-idea-card__kind"
          title="Change kind"
          aria-label={`Kind: ${KIND_LABELS[card.kind]}. Change kind`}
          onClick={() => props.onCycleKind(card.id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
          }}
        >
          {KIND_LABELS[card.kind]}
        </button>
        {inPlan && <span className="pm-idea-card__plan">Feature</span>}
      </div>
      {editing
        ? <CardTextEditor initial={card.text} onChange={props.onEditChange} onDone={props.onEditDone} />
        : <div className="pm-idea-card__text">{card.text}</div>}
    </div>
  );
});

interface IdeaGroupViewProps {
  readonly group: IdeaGroup;
  readonly count: number;
  readonly selected: boolean;
  readonly inPlan: boolean;
  readonly dropTarget: boolean;
  readonly onKeyboardFocus: (id: string) => void;
}

export const IdeaGroupView = memo(function IdeaGroupView(props: IdeaGroupViewProps): React.ReactElement {
  const { group, count, selected, inPlan, dropTarget } = props;
  return (
    <div
      className={`pm-idea-group${inPlan ? ' is-in-plan' : ''}${selected ? ' is-selected' : ''}${dropTarget ? ' is-drop-target' : ''}`}
      data-group={group.id}
      role="group"
      tabIndex={0}
      aria-label={`Group: ${group.title}, ${count} ${count === 1 ? 'card' : 'cards'}, ${inPlan ? 'in the plan' : 'not in the plan'}${selected ? ', selected' : ''}`}
      style={{ transform: `translate(${group.x}px, ${group.y}px)`, width: group.w, height: group.h }}
      onFocus={(e) => {
        if (e.currentTarget.matches(':focus-visible')) props.onKeyboardFocus(group.id);
      }}
    >
      <div className="pm-idea-group__head">
        <span className="pm-idea-group__title" title={group.title}>{group.title}</span>
        <span className="pm-idea-group__tag">{inPlan ? 'Feature' : 'Not in plan'}</span>
      </div>
    </div>
  );
});

export interface DrawnLink {
  readonly id: string;
  readonly route: Route;
  readonly label: string;
}

interface LinkLayerProps {
  readonly links: readonly DrawnLink[];
  readonly selectedId: string | null;
  /** A connection being drawn or moved. */
  readonly wire: Route | null;
  readonly marquee: Box | null;
  readonly onKeyboardFocus: (id: string) => void;
}

export function LinkLayer({ links, selectedId, wire, marquee, onKeyboardFocus }: LinkLayerProps): React.ReactElement {
  return (
    <svg className="pm-idea-links" width="1" height="1">
      <defs>
        {(['rest', 'on'] as const).map((tone) => (
          <marker
            key={tone}
            id={`pm-idea-arrow-${tone}`}
            className={`pm-idea-arrow--${tone}`}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerUnits="userSpaceOnUse"
            markerWidth="11"
            markerHeight="11"
            orient="auto"
          >
            <path d="M0 0 L10 5 L0 10 z" />
          </marker>
        ))}
      </defs>
      {links.map((link) => {
        const on = link.id === selectedId;
        return (
          <g
            key={link.id}
            className={`pm-idea-link${on ? ' is-selected' : ''}`}
            data-link={link.id}
            role="button"
            tabIndex={0}
            aria-label={link.label}
            aria-pressed={on}
            onFocus={(e) => {
              if (e.currentTarget.matches(':focus-visible')) onKeyboardFocus(link.id);
            }}
          >
            <path className="pm-idea-link__line" d={link.route.path} markerEnd={`url(#pm-idea-arrow-${on ? 'on' : 'rest'})`} />
            <path className="pm-idea-link__hit" d={link.route.path} />
          </g>
        );
      })}
      {wire && <path className="pm-idea-link__wire" d={wire.path} markerEnd="url(#pm-idea-arrow-on)" />}
      {marquee && <rect className="pm-idea-marquee" x={marquee.x} y={marquee.y} width={marquee.w} height={marquee.h} rx="4" />}
    </svg>
  );
}

/** A round handle that keeps its size on screen at any zoom. */
export function Handle({ at, scale, kind, name, active }: {
  readonly at: Point;
  readonly scale: number;
  readonly kind: 'dot' | 'grip';
  /** `<item id>:<side>` for a dot, `<link id>:<end>` for a grip. */
  readonly name: string;
  readonly active?: boolean;
}): React.ReactElement {
  return (
    <div
      className={`pm-idea-handle pm-idea-handle--${kind}${active ? ' is-active' : ''}`}
      {...(kind === 'dot' ? { 'data-dot': name } : { 'data-grip': name })}
      aria-hidden="true"
      style={{ transform: `translate(${at.x}px, ${at.y}px) scale(${1 / scale})` }}
    >
      <span />
    </div>
  );
}
