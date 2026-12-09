# ADR 0022: message signing, account name, explicit activation (W22)

Status: accepted (2026-12-09)

## Context
Proving ownership of an address (exchange / dapp login, support requests) needs a signed message, not a transaction.
Two small account operations are also missing: naming an account and activating a new address without sending it
TRX or a token (`AccountCreateContract`).

## Decision
- **Standard**: TIP-191 (TRON's counterpart of EIP-191 / `personal_sign`). The signed digest is
  `keccak256("\x19TRON Signed Message:\n" + len(message) + message)`, `len` = byte length of the UTF-8 message in
  decimal; the signature is 65 bytes `r || s || v` (hex, v = 27 / 28). TronWeb 6: `TronWeb.Trx.signMessageV2` /
  `verifyMessageV2` (static, so neither needs a node and both work in offline mode).
  Reference: https://github.com/tronprotocol/tips/blob/master/tip-191.md
- **Signing** happens in the main process (`src/main/messages.ts`): the key comes from `getKey(id)`, so a locked vault
  or a watch-only address fails with a clear error, and the private key never reaches the renderer. Empty messages
  and messages above 100 000 characters are refused. The message text is signed byte for byte (no trimming).
- **Output** is JSON `{address, message, signature, standard: "TIP-191"}`. **Verify** accepts that JSON pasted, or the
  three fields typed; it returns the recovered address and a verdict: `match` (recovered equals the claimed / expected
  address), `mismatch` (valid signature of another address), `invalid` (not parseable / not recoverable). Verifying
  trusts only the signature math: a match with an address from a watch-only entry is shown as is, nothing implies the
  wallet owns it.
- A signature is **not** a transaction and cannot be broadcast, but a signed message can be replayed wherever the same
  text is accepted. The tab warns to sign only text you read, and to include a domain / nonce / date in challenges.
- **Account name**: builder `setAccountName` (`updateAccount`). TRON accepts it **once per account** (java-tron
  `UpdateAccount` fails when `account_name` is already set), so the form reads the account on chain and disables the
  button when a name exists; the review also flags it and warns that the name is permanent. Limit: 200 bytes UTF-8,
  non-empty (java-tron `validAccountName`).
- **Activation**: builder `activateAccount` (`createAccount(newAddress, from)`): the selected key pays the fee
  (1 TRX `getCreateNewAccountFeeInSystemContract` plus bandwidth) to create a new, empty account. The form checks the
  target on chain: already activated is blocked in the UI and flagged in the review. Recipient checks (checksum,
  lookalike, watch-only, self) use the existing guard with kind `call`; activation facts come from `accountInfo`.
- Both builders sit in `BUILDERS`, so fee estimate, review rows, multisig (`permissionId` / signers) come for free.
  They are not offered in cold-signing export (`EXPORTABLE` stays `sendTrx`, `sendToken`).
- Pure parsing / validation in `src/shared/messages.ts` (unit tested). Ledger message signing waits for W21.

## Not covered
- TIP-712 typed data, signing arbitrary hex / raw transactions (sign-tx tab does the latter).
- Verifying that a signer is a multisig member (a message signature proves one key, not a permission).
