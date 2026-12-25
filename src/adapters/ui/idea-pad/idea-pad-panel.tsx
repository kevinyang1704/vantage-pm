/** The Idea Pad side panel: what the selection is, and what it becomes in the plan. */

import { useEffect, useId, useState } from 'react';
import { draftProblem, type FeatureDraft, type FeatureHome } from '../../../domain/idea-pad';

export type PanelSubject =
  | Readonly<{ kind: 'none'; empty: boolean }>
  | Readonly<{ kind: 'cards'; count: number }>
  | Readonly<{ kind: 'link'; from: string; to: string }>
  | Readonly<{ kind: 'draft'; id: string; isGroup: boolean; draft: FeatureDraft; hasLinks: boolean }>
  | Readonly<{ kind: 'planned'; id: string; isGroup: boolean; nodeId: string; title: string; childCount: number }>;

export interface IdeaPadPanelProps {
  readonly subject: PanelSubject;
  readonly homes: readonly FeatureHome[];
  readonly homeId: string | null;
  readonly busy: boolean;
  readonly problem: string | null;
  readonly onChooseHome: (nodeId: string | null) => void;
  readonly onRename: (id: string, title: string) => void;
  readonly onAdd: (id: string, draft: FeatureDraft) => void;
  readonly onOpenFeature: (nodeId: string) => void;
  readonly onRemoveFeature: (id: string, nodeId: string) => void;
  readonly onGroup: () => void;
  readonly onTidy: () => void;
  readonly onUngroup: () => void;
  readonly onDelete: () => void;
  readonly onFlip: () => void;
}

function Action({ children, onClick }: { readonly children: string; readonly onClick: () => void }): React.ReactElement {
  return <button type="button" className="pm-idea-btn" onClick={onClick}>{children}</button>;
}

function DraftSection({ name, items, empty }: { readonly name: string; readonly items: readonly string[]; readonly empty: string }): React.ReactElement {
  return (
    <section className="pm-idea-panel__section">
      <h3>{name}</h3>
      {items.length === 0
        ? <p className="pm-idea-panel__none">{empty}</p>
        : <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>}
    </section>
  );
}

function DraftForm(props: IdeaPadPanelProps & { readonly subject: Extract<PanelSubject, { kind: 'draft' }> }): React.ReactElement {
  const { subject, homes, homeId, busy } = props;
  const nameId = useId();
  const homeFieldId = useId();
  const [title, setTitle] = useState(subject.draft.title);
  useEffect(() => setTitle(subject.draft.title), [subject.draft.title]);
  const draft = { ...subject.draft, title };
  const problem = draftProblem(draft);
  return (
    <form
      className="pm-idea-panel__form"
      onSubmit={(e) => {
        e.preventDefault();
        if (problem === null && !busy) props.onAdd(subject.id, draft);
      }}
    >
      <h2>Turn into a feature</h2>
      <div className="pm-idea-field">
        <label htmlFor={nameId}>Feature name</label>
        <input
          id={nameId}
          value={title}
          autoComplete="off"
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => {
            if (subject.isGroup) props.onRename(subject.id, title);
          }}
        />
      </div>
      <div className="pm-idea-field">
        <label htmlFor={homeFieldId}>Goes under</label>
        <select id={homeFieldId} value={homeId ?? ''} onChange={(e) => props.onChooseHome(e.target.value === '' ? null : e.target.value)}>
          {homes.map((home) => <option key={home.nodeId ?? ''} value={home.nodeId ?? ''}>{home.label}</option>)}
        </select>
      </div>
      {subject.isGroup && (
        <>
          <DraftSection name="Description" items={subject.draft.ideas} empty="No idea cards" />
          <DraftSection name="Acceptance criteria" items={subject.draft.criteria} empty="No must dos" />
          <DraftSection name="Open questions" items={subject.draft.questions} empty="No questions" />
          {subject.hasLinks && <p className="pm-idea-panel__none">Connections stay on the pad.</p>}
        </>
      )}
      {(problem ?? props.problem) && <p className="pm-idea-panel__problem" role="alert">{problem ?? props.problem}</p>}
      <button type="submit" className="pm-idea-btn pm-idea-btn--primary" disabled={problem !== null || busy}>
        {busy ? 'Adding' : 'Add to plan'}
      </button>
      <div className="pm-idea-panel__actions">
        {subject.isGroup && <Action onClick={props.onTidy}>Tidy up</Action>}
        {subject.isGroup && <Action onClick={props.onUngroup}>Ungroup</Action>}
        <Action onClick={props.onDelete}>{subject.isGroup ? 'Delete group' : 'Delete card'}</Action>
      </div>
    </form>
  );
}

function Planned(props: IdeaPadPanelProps & { readonly subject: Extract<PanelSubject, { kind: 'planned' }> }): React.ReactElement {
  const { subject, busy } = props;
  const [confirming, setConfirming] = useState(false);
  return (
    <>
      <h2>In the plan</h2>
      <p>“{subject.title || 'Untitled'}” is now a feature. Later changes on this pad do not change it.</p>
      <button type="button" className="pm-idea-btn pm-idea-btn--primary" onClick={() => props.onOpenFeature(subject.nodeId)}>Open in Outline</button>
      {confirming ? (
        <div className="pm-idea-panel__confirm" role="group" aria-label="Take out of plan">
          <p>
            This deletes the feature{subject.childCount > 0 ? ` and the ${subject.childCount} ${subject.childCount === 1 ? 'item' : 'items'} under it` : ''} from
            the plan. The cards stay here.
          </p>
          <div className="pm-idea-panel__actions">
            <button type="button" className="pm-idea-btn" disabled={busy} onClick={() => props.onRemoveFeature(subject.id, subject.nodeId)}>Delete feature</button>
            <Action onClick={() => setConfirming(false)}>Keep it</Action>
          </div>
        </div>
      ) : (
        <div className="pm-idea-panel__actions">
          <Action onClick={() => setConfirming(true)}>Take out of plan</Action>
          {subject.isGroup && <Action onClick={props.onTidy}>Tidy up</Action>}
          {subject.isGroup && <Action onClick={props.onUngroup}>Ungroup</Action>}
          <Action onClick={props.onDelete}>{subject.isGroup ? 'Delete group' : 'Delete card'}</Action>
        </div>
      )}
      {props.problem && <p className="pm-idea-panel__problem" role="alert">{props.problem}</p>}
    </>
  );
}

export function IdeaPadPanel(props: IdeaPadPanelProps): React.ReactElement {
  const { subject } = props;
  return (
    <section className={`pm-idea-panel${subject.kind === 'none' ? ' is-idle' : ''}`} aria-label="Selection">
      {subject.kind === 'none' && (
        <>
          <h2>{subject.empty ? 'Start with a rough idea' : 'Nothing selected'}</h2>
          <p>
            {subject.empty
              ? 'Type ideas in the box below, or paste a list to get one card per line. Then drag them around and group what belongs together.'
              : 'Select a group or a card to turn it into a feature. Drag across empty space to select several cards.'}
          </p>
          <p>Ideas are saved on this device. They stay out of the roadmap, exports and shared copies until you add them to the plan.</p>
          <dl className="pm-idea-panel__keys">
            <div><dt>Edit a card</dt><dd>Double-click or Enter</dd></div>
            <div><dt>Group selected cards</dt><dd>G</dd></div>
            <div><dt>Connect two items</dt><dd>Drag from an edge dot, or C</dd></div>
            <div><dt>Move the canvas</dt><dd>Scroll or Space + drag</dd></div>
            <div><dt>Zoom</dt><dd>Ctrl or ⌘ + scroll</dd></div>
          </dl>
        </>
      )}
      {subject.kind === 'cards' && (
        <>
          <h2>{subject.count} cards selected</h2>
          <p>Drag any one of them to move them all.</p>
          <button type="button" className="pm-idea-btn pm-idea-btn--primary" onClick={props.onGroup}>Group these cards</button>
          <div className="pm-idea-panel__actions"><Action onClick={props.onDelete}>Delete cards</Action></div>
        </>
      )}
      {subject.kind === 'link' && (
        <>
          <h2>Connection</h2>
          <p>From “{subject.from}” to “{subject.to}”</p>
          <p>Drag either end to another point, card or group.</p>
          <div className="pm-idea-panel__actions">
            <Action onClick={props.onFlip}>Flip direction</Action>
            <Action onClick={props.onDelete}>Delete connection</Action>
          </div>
        </>
      )}
      {subject.kind === 'draft' && <DraftForm key={subject.id} {...props} subject={subject} />}
      {subject.kind === 'planned' && <Planned key={subject.id} {...props} subject={subject} />}
    </section>
  );
}
