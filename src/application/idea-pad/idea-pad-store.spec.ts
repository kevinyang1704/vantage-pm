import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdeaPadRecord, IdeaPadSaveResult } from '../../contracts/idea-pad';
import { EMPTY_IDEA_PAD, addCards, parseIdeaPad, type IdeaPadDocument } from '../../domain/idea-pad';
import { IdeaPadStore, type IdeaPadPort } from './idea-pad-store';

const pad = (text: string): IdeaPadDocument => addCards(EMPTY_IDEA_PAD, [{ id: text, text }], { x: 0, y: 0, w: 400, h: 400 }, new Map());
const texts = (json: string | null): string[] => parseIdeaPad(json).cards.map((c) => c.text);

/** Stored pads with the same base-revision rule as SQLite. */
class FakePort implements IdeaPadPort {
  record: IdeaPadRecord = { revision: 0, documentJson: null };
  saves = 0;
  fail = false;
  gate: Promise<void> | null = null;
  query = async (): Promise<IdeaPadRecord> => this.record;
  save = async (_id: string, base: number, documentJson: string): Promise<IdeaPadSaveResult> => {
    this.saves += 1;
    await this.gate;
    if (this.fail) throw new Error('disk');
    if (base !== this.record.revision) return { kind: 'Stale', current: this.record };
    this.record = { revision: base + 1, documentJson };
    return { kind: 'Saved', revision: base + 1 };
  };
}

describe('IdeaPadStore', () => {
  let port: FakePort;
  let store: IdeaPadStore;
  beforeEach(() => {
    vi.useFakeTimers();
    port = new FakePort();
    store = new IdeaPadStore(port, 300);
  });
  afterEach(() => vi.useRealTimers());

  it('saves a burst of edits once, with the last one', async () => {
    await store.open('p');
    ['a', 'b', 'c'].forEach((t) => store.save('p', pad(t)));
    expect(store.status('p')).toBe('saving');
    await vi.advanceTimersByTimeAsync(300);
    expect(port.saves).toBe(1);
    expect(texts(port.record.documentJson)).toEqual(['c']);
    expect(store.status('p')).toBe('saved');
    expect(store.hasPending()).toBe(false);
  });

  it('writes an edit made during a save after it, in order', async () => {
    await store.open('p');
    let release!: () => void;
    port.gate = new Promise((resolve) => { release = resolve; });
    store.save('p', pad('a'));
    const flushed = store.flush('p');
    store.save('p', pad('b'));
    release();
    await flushed;
    expect(texts(port.record.documentJson)).toEqual(['b']);
    expect(port.record.revision).toBe(2);
  });

  it('finishes unsaved edits before reading the pad again', async () => {
    await store.open('p');
    store.save('p', pad('a'));
    expect((await store.open('p')).cards.map((c) => c.text)).toEqual(['a']);
    expect(port.record.revision).toBe(1);
  });

  it('keeps a failed edit and saves it on the next try', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await store.open('p');
    port.fail = true;
    store.save('p', pad('a'));
    await store.flush('p');
    expect(store.status('p')).toBe('failed');
    expect((await store.open('p')).cards.map((c) => c.text)).toEqual(['a']);
    port.fail = false;
    await store.flush('p');
    expect(texts(port.record.documentJson)).toEqual(['a']);
    expect(store.status('p')).toBe('saved');
  });

  it.each([['keepMine', 'mine'], ['takeTheirs', 'theirs']] as const)('never overwrites another window until %s', async (choice, expected) => {
    await store.open('p');
    const other = new IdeaPadStore(port, 0);
    await other.open('p');
    other.save('p', pad('theirs'));
    await other.flush('p');

    store.save('p', pad('mine'));
    await store.flush('p');
    expect(store.status('p')).toBe('conflict');
    expect(texts(port.record.documentJson)).toEqual(['theirs']);

    await store[choice]('p');
    expect(texts(port.record.documentJson)).toEqual([expected]);
    expect(store.status('p')).toBe('saved');
  });

  it('refuses to save a pad that could not be read', async () => {
    port.record = { revision: 4, documentJson: '{"version":9}' };
    await expect(store.open('p')).rejects.toThrow('IDEA_PAD_UNREADABLE');
    expect(() => store.save('p', pad('a'))).toThrow('IDEA_PAD_NOT_OPEN');
  });
});
