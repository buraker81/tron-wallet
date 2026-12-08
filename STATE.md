# Work state

Single source of truth for what is done and what is in progress. Updated by the coordinating session after each
merge. Agents working in parallel do **not** edit this file (they report back; the coordinator updates it).

## Done (on origin/main)

| Item | Commit |
|---|---|
| Generic tokens: TRC20 / TRC10 list, balances, send-token, live / history / sign-tx labels | dde4feb |
| Packaging (dmg / nsis / AppImage) | b86c196 |
| Vault auto-lock 90 min (README + mock updated) | 246288b |
| G5 HD derive a specific index (vault.deriveAt, gaps shown per seed) | e2e2621 |
| G4 vitest: 57 tests (units, operations, signers, historyData, feeModel, ratelimit, hd); fee math in feeModel.ts | 2eae520, 54570b0 |
| G8 token extras: balance series per token (TRC20 + TRC10), history token filter, per-token flows | a030a1f, 052ceb0 |
| G7 node network check: genesis block per network on test / save / active node, mismatch notice | e9c0680 |
| W1 insights: anomaly rules, incoming fees (receipts), advisor | a871e39 |
| W2 key migration wizard (sweep / rotate) | 3408c49 |
| W4 contacts, recipient guards, receive QR, command palette | 18bb588 |
| G6 contract tab: read (decoded) / send via `contractCall` builder, estimate with revert reason | cfb1bf7 |

## In progress

W3 PQC readiness (`w3-pqc`), W5 batch payouts + review (`w5-batch-review`), W6 live alerts + portfolio
(`w6-alerts-portfolio`) — see `docs/decisions/0001-wallet-flows-roadmap.md`.

Previously: nothing. Last integration check on origin/main: `npm run build` green, `npm test` 84/84, Electron dev start clean.

## Open (not started)

- Contract tab extras: tuples / nested arrays, ABI fetch from chain, raw tx JSON builder.
- Integration tests against Shasta (today ad-hoc tsx scripts).

## Needs the user

- End-to-end broadcasts on Shasta with funded keys: moved owner send, 2-of-N multisig via sign-tx,
  delegate / reclaim, claim, non-USDT TRC20 + TRC10 sends, contract-tab send, HD derive-at in the real app.
- Mainnet TronGrid API key (nodes → TronGrid Mainnet → edit).
