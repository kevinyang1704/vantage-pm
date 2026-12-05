import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { parsePortableFile, PORTABLE_FILE_SCHEMA_VERSION } from '../../../src/contracts/portable-file.schema';

/** Read the real UI's portable backup; never reach into repository internals. */
export async function readDemoProjectBackup(page: Page) {
  // Use the browser's supported download path rather than an OS save dialog
  // in headless checks, matching the existing portable-export scenarios.
  await page.evaluate(() => {
    delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export project', exact: true }).click();
  const file = await (await downloadPromise).path();
  if (!file) throw new Error('Portable download did not produce a file');
  const parsed = parsePortableFile(await readFile(file, 'utf8'));
  if (!parsed.ok || parsed.value.schemaVersion !== PORTABLE_FILE_SCHEMA_VERSION) throw new Error('Expected a valid current portable project backup');
  return parsed.value;
}
