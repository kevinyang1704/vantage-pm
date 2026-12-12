/**
 * BF-a6189eaf: a brief saved in the inspector appears in both Word exports.
 *
 * Authors a brief on a Feature through the real inspector, then exports the
 * Feature 1-Pager (inspector "Export .docx") and the Project Word Document
 * (toolbar export, Word format) and reads each file's word/document.xml.
 * Each export is started in the same script turn as the brief's Save click,
 * so it runs while the save is still in flight and must wait for it.
 * Before the fix both files were generated from nodes with every brief
 * stripped, so neither contained the authored text.
 */

import JSZip from 'jszip';
import type { Download, Page } from '@playwright/test';
import { expect, test } from '../support/fixtures';
import { openFirstProjectOutline, seedFirstNodeTitle } from '../support/helpers/outline-navigation';

const FEATURE_TITLE = 'Brief export feature';
const BRIEF_TEXT = 'Synthetic brief that must reach the Word export';
const BRIEF_TEXT_V2 = 'Second synthetic brief saved just before the project export';

async function documentXml(download: Download): Promise<string> {
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const zip = await JSZip.loadAsync(Buffer.concat(chunks));
  const xml = await zip.file('word/document.xml')?.async('string');
  expect(xml, 'word/document.xml is in the package').toBeDefined();
  return xml ?? '';
}

async function forceDownloadSave(page: Page): Promise<void> {
  // Headless Chromium can't open the File System Access picker, so take the
  // download fallback (saveGeneratedFile probes at call time).
  await page.evaluate(() => {
    delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
}

test('a saved brief appears in the Feature 1-Pager and Project Word exports (BF-a6189eaf)', async ({ page }) => {
  await openFirstProjectOutline(page);
  await seedFirstNodeTitle(page, FEATURE_TITLE);

  const typeBtn = page.locator('.pm-outline-row__type-tag').first();
  await typeBtn.click();
  await page.locator('.pm-outline-row__type-dropdown button:has-text("Feature")').click();
  await expect(typeBtn).toHaveText('Feature');

  await page.getByRole('button', { name: `Open brief for ${FEATURE_TITLE}`, exact: true }).click();
  await forceDownloadSave(page);

  const briefBox = page.getByRole('textbox', { name: 'Node brief', exact: true });
  const editBrief = async (text: string): Promise<void> => {
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await briefBox.fill(text);
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible();
  };
  // Click Save and then an export in one script turn, so the export starts
  // while the brief save is still in flight. The export must wait for it.
  const saveThenClick = async (exportSelector: string): Promise<void> => {
    await page.evaluate((selector) => {
      const save = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Save');
      const exportButton = document.querySelector<HTMLButtonElement>(selector);
      if (!save || !exportButton) throw new Error('Save or export button not found');
      save.click();
      exportButton.click();
    }, exportSelector);
  };

  // Feature 1-Pager, exported while its brief save is pending.
  await editBrief(BRIEF_TEXT);
  const onePagerDownload = page.waitForEvent('download');
  await saveThenClick('button[aria-label="Export .docx"]');
  expect(await documentXml(await onePagerDownload)).toContain(BRIEF_TEXT);
  await expect(briefBox).toHaveCount(0);

  // Project Word Document, previewed while a second brief save is pending.
  await editBrief(BRIEF_TEXT_V2);
  await saveThenClick('[data-testid="export-trigger"]');
  await expect(page.getByTestId('export-preview-sentence')).toBeVisible();
  await page.getByTestId('export-format-docx').click();
  const projectDownload = page.waitForEvent('download');
  await page.getByTestId('export-confirm').click();
  const projectXml = await documentXml(await projectDownload);
  expect(projectXml).toContain(BRIEF_TEXT_V2);
  expect(projectXml).not.toContain(BRIEF_TEXT);
});
