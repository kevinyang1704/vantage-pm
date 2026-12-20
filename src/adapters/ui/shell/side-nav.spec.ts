/**
 * SideNav export-trigger visibility.
 *
 * The document export is available from the Portfolio Overview as well as from a
 * project view, but `Jump to item` stays a project-view affordance. These specs
 * render the real component and assert which footer controls appear.
 */

import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { SideNav, type SideNavProps } from './side-nav';

function props(overrides: Partial<SideNavProps> = {}): SideNavProps {
  return {
    collapsed: false,
    onToggleCollapsed: () => {},
    inProject: false,
    activeViewId: null,
    onSelectView: () => {},
    projects: [
      { id: '019ffe40-0000-7000-8000-000000000001', name: 'Project A' },
      { id: '019ffe40-0000-7000-8000-000000000002', name: 'Project B' },
    ],
    selectedProjectId: '019ffe40-0000-7000-8000-000000000001',
    onSwitchProject: () => {},
    onOpenWorkspace: () => {},
    onCreateProject: () => {},
    workspaces: [],
    activeWorkspaceId: null,
    onSwitchWorkspace: () => {},
    onCreateWorkspace: () => {},
    onRenameWorkspace: () => {},
    onDeleteWorkspace: () => {},
    onOpenJump: () => {},
    onOpenExport: () => {},
    onBackUpProject: () => {},
    backupBusy: false,
    importEnabled: false,
    onImportProject: () => {},
    ...overrides,
  };
}

const render = (overrides: Partial<SideNavProps> = {}): string =>
  renderToString(createElement(SideNav, props(overrides)));

describe('SideNav export trigger', () => {
  it('Portfolio Overview with a selected project offers the export and hides Jump to item', () => {
    const html = render({ inProject: false, selectedProjectId: '019ffe40-0000-7000-8000-000000000001' });
    expect(html).toContain('data-testid="export-trigger"');
    expect(html).toContain('Export document…');
    expect(html).not.toContain('Jump to item');
  });

  it('Portfolio Overview with no selected project offers no export', () => {
    const html = render({ inProject: false, selectedProjectId: null });
    expect(html).not.toContain('data-testid="export-trigger"');
    expect(html).not.toContain('Jump to item');
  });

  it('a project view offers both Jump to item and the export', () => {
    const html = render({ inProject: true, selectedProjectId: '019ffe40-0000-7000-8000-000000000001' });
    expect(html).toContain('Jump to item');
    expect(html).toContain('data-testid="export-trigger"');
  });
});
