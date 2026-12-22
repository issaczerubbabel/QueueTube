# Private windows are a separate space

QueueTube 1.1 had one queue for every window. With the extension allowed in private windows, Gather swept private YouTube tabs into the normal window's player, auto-queue added a new private tab's video to the normal queue, a private tab could become the player, and every private video was written to `storage.local`, so it stayed on disk after the private session ended.

Now normal windows and private windows are two **spaces**. Each space has its own **Queue** (with its own history), **Player tab**, fresh, free and reopened tabs, undo snapshot and last-Gather record. Gather, auto-queue and player election only ever look at tabs of their own space, and a tab QueueTube opens for a space (a new player, a free tab, a reopened tab) opens in a window of that kind, or a new one if none is open.

- The normal space keeps its queue in `storage.local`, as before.
- The private space keeps everything in `storage.session`, which both browsers hold in memory and never write to disk. It is wiped when the last private window closes, and lost on browser restart or extension update, like the rest of private browsing.
- Content scripts cannot read `storage.session` in every browser, so the background pushes each private queue change (`private/queue`) to extension pages and to the private player tab. Pages ask for the starting state with `state/get`.
- The popup has no tab, so `send()` tags every command with the space of the page it came from (`windows.getCurrent()` in extension pages, `extension.inIncognitoContext` in content scripts). The background trusts the sender's tab over that tag when there is one.
- Title and duration lookups for private videos are fetched without cookies and with `cache: 'no-store'`, so they do not land in the normal HTTP cache.
- **Settings** are shared by both spaces: they say how QueueTube behaves, not what the user watched.
- The toolbar badge is shared by every window, so it only counts the normal queue.

**Considered:** ignoring private windows completely (`"incognito": "not_allowed"`). Rejected: people who allow QueueTube in private windows want it to work there, just not to mix the two.

**Considered:** Chrome's `"incognito": "split"`, which runs a second background for incognito. Rejected: Firefox does not support split mode, and one code path for both browsers is easier to keep right.

**Consequence:** QueueTube works in private windows only once the user allows it there (Firefox: *Run in Private Windows*; Chrome: *Allow in Incognito*). A queue that 1.1 already mixed cannot be split, because nothing recorded which entries came from private tabs.
