# 0039 Startup speed (W42)

Status: accepted, 2026-12-09. Roadmap: ADR 0001, phase 15. Rule: no behaviour changes.

## Goal

Measure time to first paint and first interactive in the real Electron app, then cut it. Targets from ADR 0001: first
paint < 1 s, interactive < 2 s on this Mac.

## Measurement

`npm run bench:startup` (after `npm run build`; `bench/startup.mjs`) launches the built app 5 times through Playwright
`_electron` with scratch data files (one throwaway key, Shasta) and reports the median and range of each stage in ms
since the main process was created (`process.getCreationTime()`):

- main marks (`globalThis.__startupMarks`, set in `src/main/index.ts`): `mainLoaded` (all main modules imported),
  `appReady`, `handlers` (IPC handlers registered), `windowCreated`, `readyToShow`, `didFinishLoad`;
- renderer marks (`performance.mark`): `rendererBoot` (bundle evaluated), `fcp` (first-contentful-paint),
  `interactive` (`app-mounted`: the App has committed, tab bar is in the DOM), plus the time a tab click takes to be
  handled (`tabClickMs`);
- sizes of `out/renderer` (entry chunk, total JS, CSS) and `out/main`.

The measured stages end before any balance load finishes, so the numbers don't depend on the network. The first run
after a reboot or a rebuild is slower (cold disk cache: 2.2 s here); the median of 5 hides it, the range shows it.

## Baseline (origin/main, commit 37b91fd + marks only; Apple silicon, load average ~4)

| stage | median ms | range |
|---|---:|---|
| mainLoaded | 239 | 233-2196 |
| appReady | 282 | 276-2275 |
| handlers registered | 290 | 284-2288 |
| windowCreated | 383 | 365-2365 |
| readyToShow | 478 | 462-2437 |
| didFinishLoad | 467 | 445-2437 |
| rendererBoot | 466 | 445-2436 |
| fcp | 519 | 502-2498 |
| interactive | 485 | 465-2456 |
| tab click handled | 19 | 18-22 |

Bundle: renderer entry chunk 1516 KB (everything in one file), CSS 43 KB; main process 454 KB.

Reading it: the targets are already met on a warm cache. What is left is the 1.5 MB single chunk (parse and evaluate
cost on a slower machine), the window being created visible (no `show: false`, so a white flash before the first
paint, especially in the dark theme), and work in main before the window exists (about 240 ms to import every module,
about 95 ms between the handlers and the window).

## Plan

1. Lazy-load every tab except the default (`React.lazy` + `Suspense`), so the entry chunk holds only the shell.
2. Split heavy renderer dependencies (QR, ABI tooling, charts) into their own chunks (manual chunks / dynamic imports).
3. Defer non-critical startup IPC (prices, reminders, checkup, intel labels) until after first paint.
4. Create the window hidden with the theme's background colour and show it on `ready-to-show`.
5. Move synchronous work in main that the first window does not need (big JSON reads, SQLite open) off the startup path.

Results are appended below as each step lands.

## Results

A/B on the same machine, alternating builds (`base` = origin/main plus the marks, `final` = this branch), 7 runs per
cell, two rounds, load average 6-10 (noisy; medians in ms since the main process was created):

| stage | base r1 | final r1 | base r2 | final r2 |
|---|---:|---:|---:|---:|
| readyToShow | 526 | 459 | 518 | 445 |
| first contentful paint | 584 | 497 | 569 | 500 |
| interactive (tab bar mounted) | 547 | 461 | 535 | 462 |

| size | base | final |
|---|---:|---:|
| renderer entry chunk | 1516 KB | 330 KB |
| renderer JS total (lazy chunks included) | 1516 KB in 1 file | 741 KB in 32 files |
| renderer CSS | 43 KB | 34 KB |
| main process | 454 KB | 454 KB |

First paint and interactive both moved by about 70-85 ms (15 %); the targets (< 1 s, < 2 s) were already met and stay met
with a wide margin. The first launch after a rebuild is still slow (up to 2 s of cold file cache in one baseline run),
which no change here affects.

What each step gave (single runs on the loaded machine, indicative): minifying the renderer bundle took the entry chunk
from 1516 KB to 337 KB together with lazy tabs and about 30 ms; show-on-ready and the deferred requests about
another 30 ms (they mostly move work after the first paint, not before it).

## What changed

- `electron.vite.config.ts`: renderer `build.minify: true`. electron-vite leaves it off, so the app shipped an
  unminified 1.5 MB bundle. Biggest single win (about 3 x smaller).
- `App.tsx`: every tab and modal except the default (send-trx / send-token, `Send.tsx`) loads with `React.lazy` on first
  use, inside `<Suspense>` (tab body: a muted "loading…" line; modals: nothing until loaded). The batch tab keeps its form
  state while hidden as before, but is mounted on the first visit instead of at start (`batchSeen`); a recurring
  "prepare" still lands in it because the preset is applied on mount.
- `PayRequest.tsx`: the camera scanner (`QrScanner`, pulls `jsqr`, 250 KB of source) loads when scanning starts. Before,
  the send form dragged the QR decoder into the entry chunk. The QR libraries now live in their own chunks (`ColdQr`,
  shared by sign-tx / inbox, and `Receive`).
- `idle.ts` `whenIdle` (requestIdleCallback with a 1 s deadline): the inbox badge count, the public-label and NFT
  settings sync, the first price load, the first reminders load and the active node's genesis check wait for idle, so the
  tab bar, balances and the rate-limit queue go first. Live-mode setup, alert settings, offline state, nodes / tokens /
  contacts lists and balances are unchanged (other code depends on them being there early).
- `src/main/index.ts`: the window is created with `show: false` and shown on `ready-to-show` (the page has painted with
  the saved theme by then, so no white flash in dark theme); `backgroundColor` follows the OS theme for resizes; a 5 s
  fallback shows the window if the first paint never comes. Startup marks for the benchmark.

## Not done

- Main process: nothing in it is synchronous work worth deferring. SQLite databases and the JSON files (nodes, tokens,
  contacts, vault, ...) are opened lazily on the first call already; `initOffline` stays before the window on purpose
  (a saved offline mode must hold from the first request). About 240 ms of the main-side time is Electron boot plus
  importing every module, of which `tronweb` is about 120 ms.
- Splitting `index.ts` into a light entry that creates the window and a lazily imported handlers chunk (so the renderer
  boots while `tronweb` loads) would hide up to about 100 ms, but needs a queue in front of the IPC channels (the first
  renderer calls would otherwise arrive before the handlers exist) and `key.ts` (imports the vault, so `tronweb`) off the
  entry's import path. Left for later.
- A V8 compile cache (`module.enableCompileCache`) would speed up the `tronweb` import, but the default cache folder is in
  the shared temp dir; a cache planted there would run as code in a wallet process. Rejected.
