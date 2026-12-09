# Main-process benchmark (W25)

`npm run bench` measures every IPC-facing function that touches the history cache on a synthetic account of about
100k rows: total ms (median of 3 runs) and the longest event-loop block (max lateness of a 5 ms interval timer;
`perf_hooks.monitorEventLoopDelay` did not report a 200 ms synchronous block on Node 24, so a plain sampler is used).
Target: no block above 100 ms. Not part of `npm test`.

- First run builds `bench/.data/` (ignored by version control, ~300 MB): the Shasta genesis account is synced once
  (network), then inflated to 100k rows (50 % tx feed, 30 % TRC20, 20 % USDT) by copying real rows with new
  txids, times (3 years, with bursts), amounts and counterparties (12k addresses, some lookalikes), plus receipts.
- `npm run bench -- --rebuild` rebuilds the data, `--reps=5` changes the repetitions, `--json` prints raw numbers.
- All files are scratch (`bench/env.mts`): the real keys / cache are never touched. Delete `bench/.data/` when done.
