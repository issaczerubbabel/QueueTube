// The protocol between UI surfaces / content script and the background worker.
// UI surfaces never write queue state themselves; they send a Command (ADR 0001).
import browser from 'webextension-polyfill';
import type { Queue, Settings } from '../domain/queue';
import { Space, currentSpace } from './space';

export type Command =
  | { type: 'queue/add'; videoIds: string[] }
  | { type: 'queue/remove'; entryId: string }
  | { type: 'queue/move'; entryId: string; toIndex: number }
  | { type: 'queue/playNextInLine'; entryId: string }
  | { type: 'queue/clear' }
  | { type: 'queue/undo' }
  | { type: 'history/clear' }
  | { type: 'play/entry'; entryId: string }
  | { type: 'play/video'; videoId: string }
  | { type: 'play/next' }
  | { type: 'play/previous' }
  | { type: 'player/ended'; videoId: string | null }
  | { type: 'player/describe'; videoId: string; title: string; channel: string; durationSec: number | null }
  | { type: 'player/focus' }
  | { type: 'player/claimActiveTab' }
  | { type: 'tabs/gather' }
  | { type: 'tabs/undoGather' }
  | { type: 'state/get' }
  | { type: 'tabs/openFree'; url: string }
  | { type: 'settings/update'; patch: Partial<Settings> }
  | { type: 'options/open' }
  | { type: 'status' };

export interface Status {
  playerTabId: number | null;
  /** The active tab in the focused window, when it is a YouTube tab other than the player. */
  claimableTabId: number | null;
  canUndo: boolean;
  /** Which queue the asking page belongs to. */
  space: Space;
  /** How many tabs "Undo gather" would reopen; 0 when there is nothing to undo. */
  gatheredTabs: number;
}

export interface Replies {
  'tabs/gather': { gathered: number };
  'tabs/undoGather': { reopened: number };
  'queue/add': { added: number };
  'state/get': { queue: Queue };
  status: Status;
}

export type Reply<C extends Command> = C['type'] extends keyof Replies ? Replies[C['type']] : void;

/** A command as it travels: tagged with the sender's space, since the popup has no tab to tell by. */
export type Envelope = (Command | RoleQuery) & { space?: Space };

export async function send<C extends Command>(command: C): Promise<Reply<C>> {
  const space = await currentSpace();
  return browser.runtime.sendMessage({ ...command, space }) as Promise<Reply<C>>;
}

/** Messages the background sends to a content script. */
export type TabMessage =
  | { type: 'role'; isPlayer: boolean }
  | { type: 'ping' }
  /** The private queue changed. It lives in memory only, so pages are told instead of reading storage. */
  | { type: 'private/queue'; queue: Queue };

/** Content script asks whether its tab is the player tab. */
export type RoleQuery = { type: 'tab/role' };
