// Background worker: routes tab events and UI commands into the queue model.
// Normal and private windows are separate spaces, each with its own queue and player (ADR 0003).
import browser from 'webextension-polyfill';
import * as Q from '../domain/queue';
import { fetchDuration, fetchVideoInfo, isNewTabPage, isYouTubeSite, parseVideoId } from '../domain/youtube';
import type { Envelope, Status } from '../shared/messages';
import { SPACES, Space, spaceOf } from '../shared/space';
import { currentPlayer, electPlayer, focusPlayer, focusTab, loadVideo, openTab, setPlayer } from './player';
import {
  GatheredTab,
  TabBook,
  forgetPrivate,
  forgetTab,
  loadBook,
  loadGather,
  loadQueue,
  loadSettings,
  loadUndo,
  migrateLegacyState,
  saveBook,
  saveGather,
  saveQueue,
  saveSettings,
  saveUndo,
  serial,
} from './store';

/** Session-restore window: tabs created this soon after start-up are not fresh (ADR 0002). */
const STARTUP_GRACE_MS = 8000;

const blankVideo = (videoId: string): Q.Video => ({ videoId, title: '', channel: '', durationSec: null });

/**
 * Applies a queue operation to one space's queue and loads whatever video it asks for.
 * Call only inside `serial`.
 */
async function apply(space: Space, op: (queue: Q.Queue, settings: Q.Settings) => Q.Step | Q.Queue): Promise<void> {
  const [queue, settings] = await Promise.all([loadQueue(space), loadSettings()]);
  const result = op(queue, settings);
  const step: Q.Step = 'play' in result ? result : { queue: result, play: null };
  if (step.queue !== queue) await saveQueue(space, step.queue);
  if (step.play) await loadVideo(await loadBook(space), step.play);
}

/**
 * Fetches details for new entries without holding up the serial queue. Titles come first
 * (cheap), durations after, a few at a time since each reads part of a watch page.
 */
function describeLater(space: Space, videoIds: string[]): void {
  const privately = space === 'private';
  for (const videoId of videoIds) {
    fetchVideoInfo(videoId, privately).then((info) => {
      if (info) serial(() => apply(space, (q) => Q.describe(q, videoId, info)));
    });
  }
  const pending = [...videoIds];
  const worker = async () => {
    if (!(await loadSettings()).lookUpDurations) return;
    for (let videoId = pending.shift(); videoId; videoId = pending.shift()) {
      const known = (await loadQueue(space)).entries.find((e) => e.videoId === videoId)?.durationSec;
      if (known) continue;
      const durationSec = await fetchDuration(videoId, privately);
      if (durationSec) await serial(() => apply(space, (q) => Q.describe(q, videoId!, { durationSec })));
    }
  };
  for (let i = 0; i < 3; i++) worker();
}

async function snapshotForUndo(space: Space): Promise<void> {
  const { entries, currentId } = await loadQueue(space);
  if (entries.length > 0) await saveUndo(space, { entries, currentId });
}

/** The space a tab belongs to. */
const spaceOfTab = (tab: browser.Tabs.Tab | undefined): Space => spaceOf(tab?.incognito);

// ── Tabs ─────────────────────────────────────────────────────────────────────

async function becomePlayer(book: TabBook, tabId: number, url: string | undefined): Promise<void> {
  await setPlayer(book, tabId);
  await apply(book.space, (q) => Q.playerShowing(q, parseVideoId(url)));
}

/** A fresh tab landed on a watch page: queue the video and close the tab (or make it the player). */
async function autoQueue(book: TabBook, tab: browser.Tabs.Tab, videoId: string): Promise<void> {
  const tabId = tab.id!;
  forgetTab(book, tabId);
  await saveBook(book);

  const playerId = await currentPlayer(book);
  if (playerId === null) {
    // Only a www.youtube.com tab can host the panel; leave m.youtube.com tabs alone.
    return isYouTubeSite(tab.url) ? becomePlayer(book, tabId, tab.url) : undefined;
  }

  const settings = await loadSettings();
  if (!settings.autoQueue) return;

  await apply(book.space, (q, s) => Q.enqueue(q, [blankVideo(videoId)], s));
  await browser.tabs.remove(tabId).catch(() => {});
  // Only pull the user to the player if they opened the video in the foreground.
  if (tab.active && settings.focusPlayerAfterQueueing) await focusTab(playerId).catch(() => {});
  describeLater(book.space, [videoId]);
}

browser.tabs.onCreated.addListener((tab) => {
  if (tab.id === undefined) return;
  const tabId = tab.id;
  serial(async () => {
    const { bootAt } = await loadBook('normal');
    if (Date.now() - bootAt < STARTUP_GRACE_MS) return;
    const book = await loadBook(spaceOfTab(tab));
    if (book.restored.includes(tabId)) {
      // Reopened by "Undo gather": the user wants it open, not queued again.
      book.restored = book.restored.filter((id) => id !== tabId);
      await saveBook(book);
      return;
    }
    if (book.free.includes(tabId) || book.playerTabId === tabId) return;
    book.fresh = [...book.fresh, tabId];
    await saveBook(book);
  });
});

browser.tabs.onUpdated.addListener((tabId, change, tab) => {
  const url = change.url ?? (change.status === 'complete' ? tab.url : undefined);
  if (!url) return;
  serial(async () => {
    const book = await loadBook(spaceOfTab(tab));

    if (tabId === book.playerTabId) {
      if (isYouTubeSite(url)) {
        if (change.url) await apply(book.space, (q) => Q.playerShowing(q, parseVideoId(url)));
      } else if (!isNewTabPage(url)) {
        // The player tab left YouTube; it is no longer the player.
        await setPlayer(book, null);
        await apply(book.space, (q) => Q.playerShowing(q, null));
      }
      return;
    }

    if (book.fresh.includes(tabId)) {
      if (isNewTabPage(url)) return;
      const videoId = parseVideoId(url);
      if (videoId) return autoQueue(book, tab, videoId);
      // Redirects (t.co, google.com/url…) never finish loading, so only a completed page settles the tab.
      if (change.status === 'complete') {
        forgetTab(book, tabId);
        await saveBook(book);
      } else {
        return;
      }
    }

    // Any YouTube page that finishes loading becomes its space's player when there is none.
    if (change.status === 'complete' && isYouTubeSite(url) && !book.free.includes(tabId)) {
      if ((await currentPlayer(book)) === null) await becomePlayer(book, tabId, url);
    }
  });
});

browser.tabs.onRemoved.addListener((tabId) => {
  serial(async () => {
    // A closed tab can no longer say which space it was in, so check both.
    for (const space of SPACES) {
      const book = await loadBook(space);
      const wasPlayer = book.playerTabId === tabId;
      const known = wasPlayer || book.fresh.includes(tabId) || book.free.includes(tabId) || book.restored.includes(tabId);
      if (!known) continue;
      forgetTab(book, tabId);
      if (wasPlayer) book.playerTabId = null;
      await saveBook(book);
      if (wasPlayer) await apply(space, (q) => Q.playerShowing(q, null));
    }
  });
});

browser.windows.onRemoved.addListener(() => {
  serial(async () => {
    const windows = await browser.windows.getAll();
    // The last private window closed: its queue goes with it, like the rest of private browsing.
    if (!windows.some((w) => w.incognito)) await forgetPrivate();
  });
});

// ── Commands ─────────────────────────────────────────────────────────────────

async function gather(space: Space): Promise<{ gathered: number }> {
  const book = await loadBook(space);
  let playerId = await currentPlayer(book);
  const candidates = (await browser.tabs.query({})).filter(
    (t) =>
      t.id !== undefined &&
      spaceOfTab(t) === space &&
      t.id !== playerId &&
      !t.pinned &&
      !book.free.includes(t.id) &&
      isYouTubeSite(t.url) &&
      parseVideoId(t.url)
  );
  if (candidates.length === 0) return { gathered: 0 };

  if (playerId === null) {
    // Keep the tab the user is looking at (or the first one) as the player.
    const [focused] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    const player = candidates.find((t) => t.id === focused?.id) ?? candidates[0];
    playerId = player.id!;
    candidates.splice(candidates.indexOf(player), 1);
    await becomePlayer(book, playerId, player.url);
    if (candidates.length === 0) return { gathered: 0 };
  }

  const videoIds = candidates.map((t) => parseVideoId(t.url)!);
  const [queue, settings] = await Promise.all([loadQueue(space), loadSettings()]);
  const { queue: next, entryIds } = Q.enqueueTracked(queue, videoIds.map(blankVideo), settings);
  if (next !== queue) await saveQueue(space, next);

  // Remember where each tab was, so "Undo gather" can put it back.
  const gathered: GatheredTab[] = candidates.map((t, i) => ({
    url: t.url!,
    windowId: t.windowId!,
    index: t.index,
    entryId: entryIds[i],
  }));
  await saveGather(space, gathered);

  await browser.tabs.remove(candidates.map((t) => t.id!)).catch(() => {});
  await focusTab(playerId).catch(() => {});
  describeLater(space, [...new Set(videoIds)]);
  return { gathered: candidates.length };
}

/**
 * Reopens the tabs the last Gather closed, each in the window it came from (or a new window of
 * the same kind if that one has closed since), and takes their entries back out of the queue.
 */
async function undoGather(space: Space): Promise<{ reopened: number }> {
  const gathered = await loadGather(space);
  if (gathered.length === 0) return { reopened: 0 };
  await saveGather(space, null);

  const entryIds = gathered.map((t) => t.entryId).filter((id): id is string => id !== null);
  await apply(space, (q) => Q.undoGather(q, entryIds));

  const openWindows = new Set(
    (await browser.windows.getAll({ windowTypes: ['normal'] }))
      .filter((w) => spaceOf(w.incognito) === space)
      .map((w) => w.id)
  );
  const reopened: number[] = [];
  const orphans = new Map<number, string[]>();
  // In window and position order, so each index lands where the tab used to be.
  const ordered = [...gathered].sort((a, b) => a.windowId - b.windowId || a.index - b.index);
  for (const t of ordered) {
    if (!openWindows.has(t.windowId)) {
      orphans.set(t.windowId, [...(orphans.get(t.windowId) ?? []), t.url]);
      continue;
    }
    const tab = await browser.tabs.create({ windowId: t.windowId, url: t.url, index: t.index, active: false }).catch(() => null);
    if (tab?.id !== undefined) reopened.push(tab.id);
  }
  for (const urls of orphans.values()) {
    const window = await browser.windows.create({ url: urls, incognito: space === 'private' }).catch(() => null);
    for (const tab of window?.tabs ?? []) if (tab.id !== undefined) reopened.push(tab.id);
  }

  // The onCreated events for these tabs run after this job; mark them so they are not auto-queued.
  const book = await loadBook(space);
  book.restored = [...book.restored, ...reopened];
  await saveBook(book);
  return { reopened: reopened.length };
}

async function status(space: Space): Promise<Status> {
  const book = await loadBook(space);
  const playerTabId = await currentPlayer(book);
  const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  const claimable =
    active?.id !== undefined && active.id !== playerTabId && spaceOfTab(active) === space && isYouTubeSite(active.url);
  return {
    playerTabId,
    claimableTabId: claimable ? active.id! : null,
    canUndo: (await loadUndo(space)) !== null,
    space,
    gatheredTabs: (await loadGather(space)).length,
  };
}

/**
 * Which space a command is for. A content script or options tab is told by its own tab; the
 * popup has no tab, so it says which window kind it opened in.
 */
function spaceOfSender(command: Envelope, sender: browser.Runtime.MessageSender): Space {
  if (sender.tab) return spaceOfTab(sender.tab);
  return command.space === 'private' ? 'private' : 'normal';
}

async function handle(command: Envelope, sender: browser.Runtime.MessageSender): Promise<unknown> {
  const space = spaceOfSender(command, sender);
  switch (command.type) {
    case 'tab/role': {
      const book = await loadBook(space);
      return { isPlayer: sender.tab?.id !== undefined && sender.tab.id === book.playerTabId };
    }
    case 'status':
      return status(space);
    case 'state/get':
      return { queue: await loadQueue(space) };
    case 'tabs/gather':
      return gather(space);
    case 'tabs/undoGather':
      return undoGather(space);

    case 'queue/add': {
      const before = (await loadQueue(space)).entries.length;
      await apply(space, (q, s) => Q.enqueue(q, command.videoIds.map(blankVideo), s));
      describeLater(space, command.videoIds);
      return { added: (await loadQueue(space)).entries.length - before };
    }
    case 'queue/remove':
      if (!(await loadQueue(space)).entries.some((e) => e.id === command.entryId)) return;
      await snapshotForUndo(space);
      return apply(space, (q) => Q.remove(q, command.entryId));
    case 'queue/clear':
      await snapshotForUndo(space);
      return apply(space, (q) => Q.clear(q));
    case 'queue/undo': {
      const snapshot = await loadUndo(space);
      if (!snapshot) return;
      await saveUndo(space, null);
      return apply(space, (q) => Q.restore(q, snapshot));
    }
    case 'queue/move':
      return apply(space, (q) => Q.move(q, command.entryId, command.toIndex));
    case 'queue/playNextInLine':
      return apply(space, (q) => Q.playNextInLine(q, command.entryId));
    case 'history/clear':
      return apply(space, (q) => Q.clearHistory(q));

    case 'play/entry':
      return apply(space, (q) => Q.jumpTo(q, command.entryId));
    case 'play/video':
      return loadVideo(await loadBook(space), command.videoId);
    case 'play/next':
      return apply(space, (q, s) => Q.advance(q, s));
    case 'play/previous':
      return apply(space, (q, s) => Q.goBack(q, s));

    case 'player/ended': {
      const book = await loadBook(space);
      if (sender.tab?.id !== book.playerTabId) return;
      const settings = await loadSettings();
      if (!settings.autoAdvance) return;
      return apply(space, (q, s) => (q.nowPlaying === command.videoId ? Q.advance(q, s) : q));
    }
    case 'player/describe': {
      const { videoId, title, channel, durationSec } = command;
      return apply(space, (q) => Q.describe(q, videoId, { title, channel, durationSec }));
    }
    case 'player/focus':
      return focusPlayer(await loadBook(space));
    case 'player/claimActiveTab': {
      const book = await loadBook(space);
      const { claimableTabId } = await status(space);
      if (claimableTabId === null) return;
      const tab = await browser.tabs.get(claimableTabId);
      return becomePlayer(book, claimableTabId, tab.url);
    }
    case 'tabs/openFree': {
      const tab = await openTab(space, command.url);
      if (tab?.id !== undefined) {
        const book = await loadBook(space);
        book.free = [...book.free, tab.id];
        await saveBook(book);
      }
      return;
    }

    case 'options/open':
      return browser.runtime.openOptionsPage();
    case 'settings/update': {
      const settings = await loadSettings();
      return saveSettings({ ...settings, ...command.patch });
    }
  }
}

browser.runtime.onMessage.addListener((message: unknown, sender) => {
  const command = message as Envelope;
  if (!command || typeof command.type !== 'string') return undefined;
  return serial(() => handle(command, sender));
});

/** A keyboard shortcut acts on the space of the tab it was pressed in. */
async function spaceOfShortcut(tab: browser.Tabs.Tab | undefined): Promise<Space> {
  if (tab) return spaceOfTab(tab);
  const window = await browser.windows.getLastFocused().catch(() => null);
  return spaceOf(window?.incognito);
}

browser.commands?.onCommand.addListener((name: string, tab?: browser.Tabs.Tab) => {
  serial(async () => {
    const space = await spaceOfShortcut(tab);
    if (name === 'gather-tabs') await gather(space);
    else if (name === 'next-video') await apply(space, (q, s) => Q.advance(q, s));
    else if (name === 'previous-video') await apply(space, (q, s) => Q.goBack(q, s));
    else if (name === 'toggle-queue') {
      const settings = await loadSettings();
      await saveSettings({ ...settings, sidebarCollapsed: !settings.sidebarCollapsed });
    }
  });
});

// ── Start-up ─────────────────────────────────────────────────────────────────

/** Once per browser launch or install: adopt an open YouTube tab and fill in missing details. */
function onLaunch(isBrowserStart: boolean) {
  serial(async () => {
    await migrateLegacyState();
    const normal = await loadBook('normal');
    if (isBrowserStart) {
      normal.bootAt = Date.now();
      await saveBook(normal);
    }
    await browser.action?.setBadgeBackgroundColor({ color: '#d70015' });
    await saveQueue('normal', await loadQueue('normal')); // refreshes the badge

    const hasPrivateWindow = (await browser.windows.getAll()).some((w) => w.incognito);
    for (const space of SPACES) {
      if (space === 'private' && !hasPrivateWindow) continue;
      const book = await loadBook(space);
      if ((await currentPlayer(book)) === null) {
        const elected = await electPlayer(book);
        if (elected) await apply(space, (q) => Q.playerShowing(q, elected.videoId));
      }
      const queue = await loadQueue(space);
      describeLater(space, [...new Set([...queue.entries, ...queue.history].filter((v) => !v.title).map((v) => v.videoId))]);
    }
  });
}

browser.runtime.onStartup.addListener(() => onLaunch(true));
browser.runtime.onInstalled.addListener(() => onLaunch(false));
