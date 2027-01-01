/**
 * OutlineRow focus harness (BF-7179b27d).
 *
 * A Vite-served page that mounts the *real* `OutlineRow` under a keyboard
 * navigable filter chip strip, so a browser test can prove that restoring a
 * filtered-out row never steals DOM focus from the chip the user just
 * activated. The chip strip mirrors the Outline filter behaviour that matters
 * here: selecting a filter narrows the rows but keeps `focusedNodeId`, so the
 * hidden row remounts with `isFocused: true` when it is shown again.
 *
 * Plain `.ts` with `React.createElement` so `tsconfig.json`'s `tests/**\/*.ts`
 * project typechecks it without a JSX setting of its own.
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { OutlineRow } from '../../../src/adapters/ui/outline/outline-row';
import {
  OUTLINE_FILTERS,
  filterOutlineNodes,
  type OutlineFilter,
} from '../../../src/application/outline/outline-filter';
import { createOutlineReadModel } from '../../../src/application/outline/outline-read-model';
import { projectVisibleOutline } from '../../../src/application/outline/outline-visible.projection';

const EMPTY_RISK_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_COLLAPSED: ReadonlySet<string> = new Set<string>();

const MODEL = createOutlineReadModel('harness-project', 1, [
  {
    id: 'vision-1',
    parentId: null,
    title: 'Vision',
    position: 1n,
    nodeType: 'Vision',
  },
  {
    id: 'feature-in-progress',
    parentId: 'vision-1',
    title: 'Feature in progress',
    position: 2n,
    nodeType: 'Feature',
    deliveryStatus: 'in_progress',
    bodyText: 'Authored brief for the in-progress feature.',
  },
  {
    id: 'feature-not-started',
    parentId: 'vision-1',
    title: 'Feature not started',
    position: 3n,
    nodeType: 'Feature',
    deliveryStatus: 'not_started',
    bodyText: 'Authored brief for the not-started feature.',
  },
]);

function OutlineRowFocusHarness(): React.ReactElement {
  const [activeFilter, setActiveFilter] = useState<OutlineFilter>('all');
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
  const [editingBodyNodeId, setEditingBodyNodeId] = useState<string | null>(null);
  const chipRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const rows = useMemo(() => {
    const visibleModel = {
      ...MODEL,
      nodes: filterOutlineNodes(MODEL.nodes, activeFilter, EMPTY_RISK_SET),
    };
    return projectVisibleOutline(visibleModel, EMPTY_COLLAPSED).rows;
  }, [activeFilter]);

  const selectFilter = useCallback((filter: OutlineFilter): void => {
    // A filter is view state only: the focused node stays selected in the
    // model even while the filter hides its row.
    setActiveFilter(filter);
  }, []);

  const handleChipKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const lastIndex = OUTLINE_FILTERS.length - 1;
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') nextIndex = index === lastIndex ? 0 : index + 1;
    else if (e.key === 'ArrowLeft') nextIndex = index === 0 ? lastIndex : index - 1;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = lastIndex;
    if (nextIndex === null) return;
    e.preventDefault();
    chipRefs.current[nextIndex]?.focus();
  };

  const handleRowKeyDown = (e: React.KeyboardEvent, nodeId: string): void => {
    if (e.key === 'ArrowDown') {
      const index = rows.findIndex((row) => row.nodeId === nodeId);
      const next = rows[index + 1];
      if (!next) return;
      e.preventDefault();
      // Only the focused row moves: no pending-focus override, so the newly
      // focused row's own effect is what has to move DOM focus.
      setFocusedNodeId(next.nodeId);
      setEditingBodyNodeId(null);
    }
  };

  return React.createElement(
    'div',
    { className: 'harness' },
    React.createElement(
      'div',
      { role: 'group', 'aria-label': 'Filter outline items' },
      OUTLINE_FILTERS.map((option, index) =>
        React.createElement(
          'button',
          {
            key: option.id,
            type: 'button',
            'data-filter-id': option.id,
            'aria-pressed': option.id === activeFilter,
            ref: (element: HTMLButtonElement | null) => {
              chipRefs.current[index] = element;
            },
            onClick: () => selectFilter(option.id),
            onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => handleChipKeyDown(e, index),
          },
          option.label,
        ),
      ),
    ),
    React.createElement(
      'div',
      {
        role: 'tree',
        'aria-label': 'Outline',
      },
      rows.map((row) =>
        React.createElement(OutlineRow, {
          key: row.nodeId,
          row,
          isFocused: row.nodeId === focusedNodeId,
          isEditingBody: row.nodeId === editingBodyNodeId,
          bodyText: row.bodyText,
          onFocus: () => setFocusedNodeId(row.nodeId),
          onToggleBodyEdit: (nodeId: string) => {
            setFocusedNodeId(nodeId);
            setEditingBodyNodeId((current) => (current === nodeId ? null : nodeId));
          },
          onCloseBody: (nodeId: string) => {
            setEditingBodyNodeId((current) => (current === nodeId ? null : current));
          },
          onRowKeyDown: handleRowKeyDown,
        }),
      ),
    ),
  );
}

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(React.createElement(OutlineRowFocusHarness));
}
