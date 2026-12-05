import { expect, test } from '../support/fixtures';

const url = `${process.env.BASE_URL ?? 'http://127.0.0.1:5173'}/?demo=1`;
test.use({ serviceWorkers: 'block' });

test('startup explains both app download and demo preparation before showing real projects', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    // Routing requires disabling the service-worker cache; Playwright reports this itself.
    if (['error', 'warning'].includes(message.type()) && message.text() !== 'Service Worker registration blocked by Playwright') errors.push(message.text());
  });
  let releaseApp!: () => void;
  let releaseDemo!: () => void;
  let demoRequested!: () => void;
  const appGate = new Promise<void>(resolve => { releaseApp = resolve; });
  const demoGate = new Promise<void>(resolve => { releaseDemo = resolve; });
  const demoSeen = new Promise<void>(resolve => { demoRequested = resolve; });
  await page.route(/(?:\/assets\/index-.*\.js$|\/src\/app\/main\.tsx$)/, async route => { await appGate; await route.continue(); });
  await page.route(/(?:alpha-stock-trading-app-demo|\/demo-project\.ts)/, async route => { demoRequested(); await demoGate; await route.continue(); });
  await page.goto(url, { waitUntil: 'commit' });
  await expect(page.getByRole('status')).toHaveText('Opening your workspace…');
  await expect(page.locator('.pm-startup')).toHaveAttribute('aria-busy', 'true');
  await expect(page.getByRole('heading', { name: 'Workspace', exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('initial-loading.png') });
  releaseApp();
  await demoSeen;
  await expect(page.getByRole('status')).toHaveText('Opening your workspace…');
  await expect(page.locator('.pm-project-card')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('preparing-project.png') });
  releaseDemo();
  await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
  await expect(page.locator('.pm-startup')).toHaveCount(0);
  await expect(page.locator('.pm-project-card')).toHaveCount(1);
  await expect(page.locator('.pm-project-card')).toContainText('Alpha Stock Trading App - Demo Project');
  await page.screenshot({ path: testInfo.outputPath('ready.png') });
  await page.reload();
  await expect(page.locator('.pm-project-card')).toHaveCount(1);
  await expect(page.locator('.pm-startup')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('failed storage startup replaces loading with a retry that recovers', async ({ page }) => {
  await page.route('**/*.wasm', route => route.fulfill({ status: 200, contentType: 'application/wasm', body: 'invalid wasm for synthetic failure' }));
  await page.goto(url);
  await expect(page.getByRole('alert')).toHaveText('Your workspace couldn’t be opened');
  await expect(page.locator('.pm-startup')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('.pm-startup')).toContainText('couldn’t open local storage');
  await page.unroute('**/*.wasm');
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await page.getByRole('button', { name: 'Skip tour', exact: true }).click();
  await expect(page.locator('.pm-project-card')).toHaveCount(1);
  await expect(page.locator('.pm-startup')).toHaveCount(0);
});
