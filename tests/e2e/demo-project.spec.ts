import { expect, test } from '../support/fixtures';
import { readDemoProjectBackup } from '../support/helpers/demo-project';
import { seedFirstNodeTitle } from '../support/helpers/outline-navigation';

const APP = process.env.BASE_URL ?? 'http://127.0.0.1:5173';
const DEMO = `${APP}/?demo=1`;
const NAME = 'Alpha Stock Trading App - Demo Project';

test.describe('automatic fictional demo project', () => {
  test('has the complete sample selected before the first-visit tour and adds independent fresh copies', async ({ page }) => {
    await page.goto(DEMO);
    await expect(page.getByRole('dialog', { name: 'Start with the bigger picture' })).toBeVisible();
    await expect(page.locator('.pm-side-nav__current-title')).toHaveText(NAME);
    await expect(page.locator('.pm-project-card')).toHaveCount(1);
    await expect(page.locator('.pm-project-card-summary')).toContainText('78 items');
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    const first = await readDemoProjectBackup(page);
    expect(first.nodes).toHaveLength(78);
    expect(first.unlockEdges).toHaveLength(21);
    expect(first.openQuestions).toHaveLength(5);
    expect(first.phases).toHaveLength(3);
    expect(first.forecastPlan?.roster).toHaveLength(4);
    expect(first.project.id).not.toBe('019f0000-0000-7000-8000-000000000004');
    await page.getByRole('button', { name: 'Add demo project', exact: true }).click();
    await expect(page.locator('.pm-project-card')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Add demo project', exact: true })).toBeEnabled();
    const second = await readDemoProjectBackup(page);
    expect(second.project.id).not.toBe(first.project.id);
    expect(second.nodes).toHaveLength(78);
    const oldIds = new Set(first.nodes.map(n => n.id));
    expect(second.nodes.every(n => !oldIds.has(n.id))).toBe(true);
    await page.reload();
    await expect(page.locator('.pm-project-card')).toHaveCount(2);
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('adds the sample once for existing visitors without changing their work', async ({ page }) => {
    await page.goto(APP);
    await expect(page.locator('.pm-project-card')).toHaveCount(1);
    await page.locator('.pm-project-card-name').click();
    await page.getByRole('textbox', { name: 'Project name', exact: true }).fill('Existing synthetic work');
    await page.getByRole('textbox', { name: 'Project name', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await seedFirstNodeTitle(page, 'Preserve this synthetic existing idea');
    // A successful view switch waits for the authored title command to settle.
    await page.getByRole('button', { name: 'Gantt', exact: true }).click();
    await expect(page.locator('.pm-gantt-view')).toBeVisible();
    const original = await readDemoProjectBackup(page);
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await expect(page.locator('.pm-project-card')).toHaveCount(2);
    await expect(page.locator('.pm-side-nav__current-title')).toHaveText(NAME);
    await page.locator('.pm-side-nav__project').filter({ hasText: 'Existing synthetic work' }).click();
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    const preserved = await readDemoProjectBackup(page);
    expect(preserved.project.id).toBe(original.project.id);
    expect(preserved.nodes).toEqual(original.nodes);
    await page.goto(DEMO);
    await expect(page.locator('.pm-project-card')).toHaveCount(2);
  });

  test('preserves demo edits and renaming across reload without reinstalling it', async ({ page }) => {
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await page.locator('.pm-project-card-name').click();
    await page.getByRole('textbox', { name: 'Project name', exact: true }).fill('Renamed synthetic demo');
    await page.getByRole('textbox', { name: 'Project name', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    await seedFirstNodeTitle(page, 'An edited synthetic demo vision');
    await page.getByRole('button', { name: 'Gantt', exact: true }).click();
    await expect(page.locator('.pm-gantt-view')).toBeVisible();
    const edited = await readDemoProjectBackup(page);
    await page.reload();
    await expect(page.locator('.pm-project-card')).toHaveCount(1);
    await expect(page.locator('.pm-side-nav__current-title')).toHaveText('Renamed synthetic demo');
    await page.getByRole('button', { name: 'Outline', exact: true }).click();
    const restored = await readDemoProjectBackup(page);
    expect(restored.project.id).toBe(edited.project.id);
    expect(restored.nodes).toEqual(edited.nodes);
  });

  test('updates the original default demo name without replacing its contents', async ({ page }) => {
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    const original = await readDemoProjectBackup(page);
    await page.locator('.pm-project-card-name').click();
    const name = page.getByRole('textbox', { name: 'Project name', exact: true });
    await name.fill('Kestrel Trading — Fictional Showcase');
    await name.press('Enter');
    await expect(page.locator('.pm-side-nav__current-title')).toHaveText('Kestrel Trading — Fictional Showcase');
    await page.reload();
    await expect(page.locator('.pm-side-nav__current-title')).toHaveText(NAME);
    await expect(page.locator('.pm-project-card')).toHaveCount(1);
    const renamed = await readDemoProjectBackup(page);
    expect(renamed.project.id).toBe(original.project.id);
    expect(renamed.nodes).toEqual(original.nodes);
    expect(renamed.unlockEdges).toEqual(original.unlockEdges);
  });

  test('does not recreate a deleted sample until a fresh copy is explicitly requested', async ({ page }) => {
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    const original = await readDemoProjectBackup(page);
    await page.locator('.pm-project-card').getByRole('button', { name: `Delete project ${NAME}`, exact: true }).click();
    await page.getByRole('dialog').getByRole('textbox', { name: 'Type project name to confirm deletion' }).fill(NAME);
    await page.getByRole('dialog').getByRole('button', { name: 'Delete project', exact: true }).click();
    await expect(page.locator('.pm-project-card')).toHaveCount(0);
    await page.reload();
    await expect(page.locator('.pm-project-card')).toHaveCount(1);
    await expect(page.locator('.pm-side-nav__project').filter({ hasText: NAME })).toHaveCount(0);
    await page.getByRole('button', { name: 'Add demo project', exact: true }).click();
    await expect(page.locator('.pm-project-card')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Add demo project', exact: true })).toBeEnabled();
    expect((await readDemoProjectBackup(page)).project.id).not.toBe(original.project.id);
  });

  test('does not duplicate the installed sample when browser preferences are blocked', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new DOMException('Blocked', 'SecurityError'); } }));
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    const original = await readDemoProjectBackup(page);
    await page.reload();
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await expect(page.locator('.pm-project-card')).toHaveCount(1);
    expect((await readDemoProjectBackup(page)).project.id).toBe(original.project.id);
  });

  test('keeps ordinary app visits free of automatic samples and demo actions', async ({ page }) => {
    await page.goto(APP);
    await expect(page.locator('.pm-side-nav__current-title')).toHaveText('My Project');
    await expect(page.locator('.pm-project-card')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Add demo project', exact: true })).toHaveCount(0);
  });

  test('an explicit retry after failed automatic installation records the installation and avoids a duplicate on reload', async ({ page }) => {
    await page.addInitScript(() => {
      const original = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (this: Worker, message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
        const request = message as { type?: unknown; protocolVersion?: unknown; requestId?: unknown } | null;
        if (request?.type === 'EnsureDemoProject' && sessionStorage.getItem('synthetic-demo-refusal') !== '1') {
          sessionStorage.setItem('synthetic-demo-refusal', '1');
          queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: {
            type: 'DemoProjectInstallResult', protocolVersion: request.protocolVersion, requestId: request.requestId,
            result: { kind: 'failed', code: 'SYNTHETIC_INSTALL_FAILURE' },
          } })));
          return;
        }
        Reflect.apply(original, this, transfer === undefined ? [message] : [message, transfer]);
      };
    });
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await expect(page.locator('.pm-side-nav__current-title')).toHaveText('My Project');
    await expect(page.locator('.pm-workspace-status')).toContainText('Use Add demo project to try again');
    await page.getByRole('button', { name: 'Add demo project', exact: true }).click();
    await expect(page.locator('.pm-project-card')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Add demo project', exact: true })).toBeEnabled();
    const restored = await readDemoProjectBackup(page);
    expect(restored.nodes).toHaveLength(78);
    await page.reload();
    await expect(page.locator('.pm-project-card')).toHaveCount(2);
    expect((await readDemoProjectBackup(page)).project.id).toBe(restored.project.id);
  });
  test('an empty workspace offers the demo beside New project, and it adds the demo there', async ({ page }) => {
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await page.locator('.pm-side-nav__workspace-control').click();
    await page.getByRole('menuitem', { name: 'New workspace…', exact: true }).click();
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Empty demo');
    await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
    const empty = page.locator('.pm-workspace-empty');
    await expect(empty.getByRole('heading', { name: 'No projects yet' })).toBeVisible();
    await empty.getByRole('button', { name: 'Add demo project', exact: true }).click();
    await expect(page.locator('.pm-project-card')).toHaveCount(1);
    await expect(page.locator('.pm-side-nav__current-title')).toHaveText(NAME);
  });

  test('keeps the destination workspace stable while a fresh demo is loading', async ({ page }) => {
    await page.goto(DEMO);
    await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
    await page.locator('.pm-side-nav__workspace-control').click();
    await page.getByRole('menuitem', { name: 'New workspace…', exact: true }).click();
    await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Synthetic destination');
    await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
    await expect(page.locator('.pm-project-card')).toHaveCount(0);
    await page.evaluate(() => {
      const original = Worker.prototype.postMessage;
      let held = false;
      Worker.prototype.postMessage = function (this: Worker, message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
        if (!held && (message as { type?: string } | null)?.type === 'EnsureDemoProject') {
          held = true;
          (window as unknown as { __releaseSyntheticDemo: () => void }).__releaseSyntheticDemo = () => {
            Reflect.apply(original, this, transfer === undefined ? [message] : [message, transfer]);
          };
          return;
        }
        Reflect.apply(original, this, transfer === undefined ? [message] : [message, transfer]);
      };
    });
    // The side-nav action (the empty workspace also offers its own button).
    await page.getByRole('navigation', { name: 'Primary' }).getByRole('button', { name: 'Add demo project', exact: true }).click();
    await page.waitForFunction(() => typeof (window as unknown as { __releaseSyntheticDemo?: () => void }).__releaseSyntheticDemo === 'function');
    await page.locator('.pm-side-nav__workspace-control').click();
    await page.getByRole('menuitemradio').filter({ hasText: 'My Workspace' }).click();
    await expect(page.locator('.pm-workspace-status')).toContainText('The demo project is loading');
    await expect(page.locator('.pm-side-nav__workspace-control')).toHaveAttribute('aria-label', /^Workspace: Synthetic destination\./);
    await page.evaluate(() => (window as unknown as { __releaseSyntheticDemo: () => void }).__releaseSyntheticDemo());
    await expect(page.getByRole('navigation', { name: 'Primary' }).getByRole('button', { name: 'Add demo project', exact: true })).toBeEnabled();
    await expect(page.locator('.pm-project-card')).toHaveCount(1);
    await expect(page.locator('.pm-side-nav__current-title')).toHaveText(NAME);
    await page.locator('.pm-side-nav__workspace-control').click();
    await page.getByRole('menuitemradio').filter({ hasText: 'My Workspace' }).click();
    await expect(page.locator('.pm-side-nav__workspace-control')).toHaveAttribute('aria-label', /^Workspace: My Workspace\./);
    await expect(page.locator('.pm-project-card')).toHaveCount(1);
  });
});
