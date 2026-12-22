// Persisted state layout and a read-only React view of it for UI surfaces.
import { useEffect, useState } from 'react';
import browser from 'webextension-polyfill';
import { DEFAULT_SETTINGS, EMPTY_QUEUE, Queue, Settings } from '../domain/queue';
import { TabMessage, send } from './messages';
import { Space, currentSpace } from './space';

export const KEYS = { queue: 'queue', settings: 'settings', undo: 'undo' } as const;

export function readQueue(raw: unknown): Queue {
  const q = (raw ?? {}) as Partial<Queue>;
  return {
    entries: Array.isArray(q.entries) ? q.entries : [],
    currentId: q.currentId ?? null,
    nowPlaying: q.nowPlaying ?? null,
    history: Array.isArray(q.history) ? q.history : EMPTY_QUEUE.history,
  };
}

export function readSettings(raw: unknown): Settings {
  return { ...DEFAULT_SETTINGS, ...((raw ?? {}) as Partial<Settings>) };
}

export interface ExtensionState {
  ready: boolean;
  /** Which queue this page shows: the normal one, or its private window's in-memory one. */
  space: Space;
  queue: Queue;
  settings: Settings;
}

/** Live, read-only view of this page's queue and the shared settings. Changes go through `send()`. */
export function useExtensionState(): ExtensionState {
  const [state, setState] = useState<ExtensionState>({
    ready: false,
    space: 'normal',
    queue: EMPTY_QUEUE,
    settings: DEFAULT_SETTINGS,
  });

  useEffect(() => {
    let alive = true;
    (async () => {
      const space = await currentSpace();
      const stored = await browser.storage.local.get([KEYS.queue, KEYS.settings]);
      // The private queue is never in storage.local; only the background can read it.
      const queue = space === 'normal' ? readQueue(stored[KEYS.queue]) : readQueue((await send({ type: 'state/get' })).queue);
      if (alive) setState({ ready: true, space, queue, settings: readSettings(stored[KEYS.settings]) });
    })().catch(() => {});

    const onChanged = (changes: Record<string, browser.Storage.StorageChange>, area: string) => {
      if (area !== 'local') return;
      setState((prev) => ({
        ...prev,
        queue: prev.space === 'normal' && KEYS.queue in changes ? readQueue(changes[KEYS.queue].newValue) : prev.queue,
        settings: KEYS.settings in changes ? readSettings(changes[KEYS.settings].newValue) : prev.settings,
      }));
    };
    const onMessage = (message: unknown) => {
      const msg = message as TabMessage;
      if (msg?.type === 'private/queue') {
        setState((prev) => (prev.ready && prev.space === 'private' ? { ...prev, queue: readQueue(msg.queue) } : prev));
      }
      return undefined;
    };
    browser.storage.onChanged.addListener(onChanged);
    browser.runtime.onMessage.addListener(onMessage);
    return () => {
      alive = false;
      browser.storage.onChanged.removeListener(onChanged);
      browser.runtime.onMessage.removeListener(onMessage);
    };
  }, []);

  return state;
}
