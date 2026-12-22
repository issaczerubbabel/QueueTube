// Persistence for the background worker, the only writer of queue state (ADR 0001).
// Every read-modify-write runs inside `serial`, so tab events and commands never interleave.
import browser from 'webextension-polyfill';
import { DEFAULT_SETTINGS, Entry, Queue, Settings, upcoming } from '../domain/queue';
import type { TabMessage } from '../shared/messages';
import type { Space } from '../shared/space';
import { KEYS, readQueue, readSettings } from '../shared/state';

let tail: Promise<unknown> = Promise.resolve();

/** Runs jobs one at a time, in call order. A job must never await another `serial` job. */
export function serial<T>(job: () => Promise<T>): Promise<T> {
  const run = tail.then(job, job);
  tail = run.catch((err) => console.error('[QueueTube]', err));
  return run;
}

// Where each space keeps its state. The normal queue persists in storage.local; everything
// private stays in storage.session, which is held in memory and never written to disk (ADR 0003).
const STORE_KEYS = {
  normal: { queue: KEYS.queue, book: 'tabBook', undo: KEYS.undo, gather: 'gatherUndo' },
  private: { queue: 'privateQueue', book: 'privateTabBook', undo: 'privateUndo', gather: 'privateGatherUndo' },
} as const;

const queueArea = (space: Space) => (space === 'normal' ? browser.storage.local : browser.storage.session);

export async function loadQueue(space: Space): Promise<Queue> {
  const key = STORE_KEYS[space].queue;
  const stored = await queueArea(space).get(key);
  return readQueue(stored[key]);
}

export async function loadSettings(): Promise<Settings> {
  const stored = await browser.storage.local.get(KEYS.settings);
  return readSettings(stored[KEYS.settings]);
}

export async function saveQueue(space: Space, queue: Queue): Promise<void> {
  await queueArea(space).set({ [STORE_KEYS[space].queue]: queue });
  if (space === 'normal') {
    // The badge is shared by every window, so it only ever counts the normal queue.
    const count = upcoming(queue).length;
    await browser.action?.setBadgeText({ text: count > 0 ? String(count) : '' });
  } else {
    await publishPrivate(queue);
  }
}

/** Pages can't read storage.session from every context, so the private queue is pushed to them. */
async function publishPrivate(queue: Queue): Promise<void> {
  const message: TabMessage = { type: 'private/queue', queue };
  browser.runtime.sendMessage(message).catch(() => {});
  const { playerTabId } = await loadBook('private');
  if (playerTabId !== null) browser.tabs.sendMessage(playerTabId, message).catch(() => {});
}

export async function saveSettings(settings: Settings): Promise<void> {
  await browser.storage.local.set({ [KEYS.settings]: settings });
}

// ── Session state: forgotten when the browser restarts, kept while the worker sleeps ──

export interface TabBook {
  space: Space;
  playerTabId: number | null;
  /** Tabs opened while QueueTube was running that have not landed on a page yet. */
  fresh: number[];
  /** Tabs the user opened outside QueueTube on purpose; never auto-queued or gathered. */
  free: number[];
  /** Tabs "Undo gather" just reopened; they are not fresh, so they are not queued again. */
  restored: number[];
  /** When the browser started (0 if QueueTube was installed mid-session); tabs created right after are session restore. */
  bootAt: number;
}

export async function loadBook(space: Space): Promise<TabBook> {
  const key = STORE_KEYS[space].book;
  const stored = (await browser.storage.session.get(key))[key] as Partial<TabBook> | undefined;
  return { playerTabId: null, fresh: [], free: [], restored: [], bootAt: 0, ...stored, space };
}

/** Drops a tab from the fresh, free and restored lists (it closed, settled, or became the player). */
export function forgetTab(book: TabBook, tabId: number): void {
  book.fresh = book.fresh.filter((id) => id !== tabId);
  book.free = book.free.filter((id) => id !== tabId);
  book.restored = book.restored.filter((id) => id !== tabId);
}

export async function saveBook(book: TabBook): Promise<void> {
  await browser.storage.session.set({ [STORE_KEYS[book.space].book]: book });
}

export type UndoSnapshot = Pick<Queue, 'entries' | 'currentId'>;

export async function saveUndo(space: Space, snapshot: UndoSnapshot | null): Promise<void> {
  const key = STORE_KEYS[space].undo;
  if (snapshot) await browser.storage.session.set({ [key]: snapshot });
  else await browser.storage.session.remove(key);
}

export async function loadUndo(space: Space): Promise<UndoSnapshot | null> {
  const key = STORE_KEYS[space].undo;
  const stored = await browser.storage.session.get(key);
  return (stored[key] as UndoSnapshot | undefined) ?? null;
}

/** One tab the last Gather closed: where it was, and the entry it became (null if it was a duplicate). */
export interface GatheredTab {
  url: string;
  windowId: number;
  index: number;
  entryId: string | null;
}

export async function saveGather(space: Space, tabs: GatheredTab[] | null): Promise<void> {
  const key = STORE_KEYS[space].gather;
  if (tabs && tabs.length > 0) await browser.storage.session.set({ [key]: tabs });
  else await browser.storage.session.remove(key);
}

export async function loadGather(space: Space): Promise<GatheredTab[]> {
  const key = STORE_KEYS[space].gather;
  const stored = await browser.storage.session.get(key);
  return (stored[key] as GatheredTab[] | undefined) ?? [];
}

/** The last private window closed: forget its queue, player, history and undo state. */
export async function forgetPrivate(): Promise<void> {
  await browser.storage.session.remove(Object.values(STORE_KEYS.private));
}

// ── Migration from the 1.0 storage layout (`queueState`) ──

interface LegacyState {
  queue?: { id: string; videoId: string; title?: string; channel?: string; addedAt?: number }[];
  currentVideoId?: string | null;
  history?: { videoId: string; title?: string; channel?: string; addedAt?: number }[];
  settings?: { autoGather?: boolean; allowDuplicates?: boolean; autoRemovePlayed?: boolean; autoFocusPlayer?: boolean; sidebarCollapsed?: boolean };
}

const cleanTitle = (title?: string) => (title && !/^(YouTube )?Video \(/.test(title) ? title : '');
const cleanChannel = (channel?: string) => (channel && channel !== 'YouTube Channel' && channel !== 'YouTube' ? channel : '');

export async function migrateLegacyState(): Promise<void> {
  const stored = await browser.storage.local.get('queueState');
  const legacy = stored.queueState as LegacyState | undefined;
  if (!legacy) return;

  const entries: Entry[] = (legacy.queue ?? []).map((item) => ({
    id: item.id,
    videoId: item.videoId,
    title: cleanTitle(item.title),
    channel: cleanChannel(item.channel),
    durationSec: null,
    addedAt: item.addedAt ?? Date.now(),
  }));
  const queue: Queue = {
    entries,
    currentId: entries.find((e) => e.videoId === legacy.currentVideoId)?.id ?? null,
    nowPlaying: null,
    history: (legacy.history ?? []).map((item) => ({
      videoId: item.videoId,
      title: cleanTitle(item.title),
      channel: cleanChannel(item.channel),
      durationSec: null,
      playedAt: item.addedAt ?? Date.now(),
    })),
  };
  const old = legacy.settings ?? {};
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    autoQueue: old.autoGather ?? DEFAULT_SETTINGS.autoQueue,
    allowDuplicates: old.allowDuplicates ?? DEFAULT_SETTINGS.allowDuplicates,
    removeAfterPlaying: old.autoRemovePlayed ?? DEFAULT_SETTINGS.removeAfterPlaying,
    focusPlayerAfterQueueing: old.autoFocusPlayer ?? DEFAULT_SETTINGS.focusPlayerAfterQueueing,
    sidebarCollapsed: old.sidebarCollapsed ?? DEFAULT_SETTINGS.sidebarCollapsed,
  };
  await saveQueue('normal', queue);
  await saveSettings(settings);
  await browser.storage.local.remove('queueState');
}
