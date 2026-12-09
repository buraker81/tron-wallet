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
