# QueueTube Architecture

Vocabulary (player tab, entry, current entry, fresh tab, auto-queue, gather) is defined in [`CONTEXT.md`](../CONTEXT.md). Key decisions are in [`docs/adr/`](adr/).

```text
src/
├── domain/            Pure, browser-free, unit-tested
│   ├── queue.ts       The queue model: enqueue, advance, goBack, move, playerShowing…
│   └── youtube.ts     What counts as YouTube; URL → video id; oEmbed/duration lookups
├── shared/
│   ├── messages.ts    The Command protocol (UI/content → background), tagged with the sender's space
│   ├── space.ts       Normal vs private space, and which one the current page belongs to (ADR 0003)
│   └── state.ts       Storage layout + useExtensionState(), a read-only React view
├── background/        The only writer of state (ADR 0001)
│   ├── index.ts       Tab routing (fresh-tab rule, ADR 0002) and the command handler
│   ├── player.ts      Finding, electing and driving the player tab
│   └── store.ts       Serialized persistence per space, session bookkeeping, 1.0 → 1.1 migration
├── content/           Runs on www.youtube.com; mounts the panel in the player tab only
├── sidebar/           The in-page queue panel (Shadow DOM, styles inlined)
├── popup/ options/    Extension pages
└── ui/                Design system (theme.css) and shared components
```

## Data flow

1. A surface sends a `Command` (`send({ type: 'play/next' })`).
2. The background runs it inside `serial()`, applying a pure function from `domain/queue.ts`, which returns the new queue and, optionally, a video to load.
3. The background writes the queue of the command's space and, if needed, navigates that space's player tab. The normal queue goes to `storage.local`; the private queue to `storage.session`.
4. Every surface re-renders: from `storage.onChanged` for the normal queue, and from a `private/queue` message for the private one.

Tab bookkeeping (player tab id, fresh, free and reopened tabs, undo snapshot, last Gather) lives in `storage.session`, one set per space: it survives the MV3 worker sleeping but is forgotten when the browser restarts, when tab ids become meaningless. The private set is also wiped when the last private window closes.

## Releases

Pushing a `v*` tag, or pressing **Run workflow** on the *Release* workflow in the Actions tab, runs `.github/workflows/release.yml`. It tests, builds and attaches three zips to a GitHub Release: the Firefox package (web-ext), the Chrome package (the same `dist/`, zipped) and the source archive Firefox Add-ons asks for. Run from the Actions tab, it creates the `v<version>` tag and release itself; if the release already exists it adds the zips to it. Uploading to the stores is done by hand.

## Testing

- `npm test` runs the domain unit tests (Vitest). `.github/workflows/ci.yml` runs them and the build on every push and pull request.
- The panel, popup and background are exercised end-to-end by loading `dist/` into Chromium.
