# Post-quantum readiness (W3)

Research notes behind the `quantum` tab. Written 2026-12-09; sources are listed at the end. Where sources disagreed
this is said explicitly. Nothing here is investment or security-certification advice.

## 1. Standards

| Standard | Algorithm | Purpose | Status |
|---|---|---|---|
| FIPS 203 | ML-KEM (Kyber); parameter sets 512 / 768 / 1024 | key encapsulation | final, published 2024-08-13 |
| FIPS 204 | ML-DSA (Dilithium); ML-DSA-44 / 65 / 87 | digital signature | final, published 2024-08-13 |
| FIPS 205 | SLH-DSA (SPHINCS+) | stateless hash-based signature | final, published 2024-08-13 |
| FN-DSA (FIPS 206) | Falcon | compact lattice signature | not final in the sources found (the noble library still ships it as "Falcon round 3") |
| HQC | code-based KEM | backup to ML-KEM, different math | selected 2025-03; NIST planned a draft in about a year and a final standard in 2027. Press and an IETF draft (Oct 2026) refer to a forthcoming "FIPS 207"; I could not confirm from NIST pages whether the draft is out |

This app uses **ML-KEM-768** (category 3, roughly AES-192) and **ML-DSA-65** (category 3). They are the usual
middle parameter sets.

### NIST IR 8547 (transition timeline)

The final NIST IR 8547 was reported as published on 2026-10-27 (I only found secondary sources, not the NIST page).
Core message, consistent across sources: quantum-vulnerable public-key algorithms (RSA, ECDSA, EdDSA, finite-field
and elliptic-curve DH) are **deprecated after 2030 and disallowed after 2035** in NIST standards. Sources disagree on
whether the final text added a stricter step for curves such as P-256 / Ed25519 in 2030 versus keeping them to 2035;
check the NIST document. AES and SHA-2 / SHA-3 stay approved. A NIST staff member reportedly said the 2035
disallowance is not meant to cover **hybrid** modes (classical + approved PQC), which is the construction used for
the backup file here.

## 2. Threat model for TRON

TRON accounts use ECDSA over **secp256k1** (same as Bitcoin / Ethereum). An address is
`0x41 || keccak256(pubkey)[12:]`, so while an account never signs, only a 160-bit hash of its public key is public.
Shor's algorithm on a sufficiently large fault-tolerant quantum computer recovers a private key from a secp256k1
**public** key. Grover against the hash only halves the exponent (80-bit preimage on the 160-bit address), a much
weaker threat.

Consequences:

- **Exposed address**: any address that ever signed a transaction (even a failed one, even as a multisig co-signer)
  has its public key recoverable from the signature + txID (ECDSA public key recovery). A future quantum adversary
  could derive the key and move funds.
- **Hash-only address**: never signed anything. A quantum adversary must first break the hash (impractical); the
  owner's first spend reveals the key and the attack becomes a race against confirmation time.
- Reuse is the problem, not the existence of a balance: the audit shows value sitting on exposed addresses.
- TRON specifics: account permissions (owner / witness / active) hold their own keys and each can be exposed
  separately; multisig signers reveal their keys when they sign. The audit only checks the address's own key.
- Ecosystem status: TRON announced a post-quantum upgrade plan in 2026 and reportedly a Nile testnet experiment, but
  press reports disagree on the algorithm (Falcon-512 vs ML-DSA-44) and I found **no official technical
  specification**. Ethereum plans signature agility via account abstraction and a post-quantum key registry
  (target around 2029, described as planning targets that may shift); estimates of ETH on key-revealed accounts are
  in the tens of millions. Resource estimates for breaking 256-bit ECC (about 1,200 logical qubits in one 2026 Google
  estimate) vary widely and are not a date.

### What this app can and cannot do

Cannot:
- Sign TRON transactions with a PQ algorithm: the protocol only accepts secp256k1 signatures.
- Make an exposed address safe. The only mitigation today is moving funds to a never-signed address (W2 sweep), not
  reusing addresses, and migrating when TRON ships PQ accounts.

Can:
1. **Audit**: tell which keys are exposed and how much value sits on them (`quantum` tab).
2. **PQ backup**: an offline, long-term copy of vault secrets (mnemonics, private keys). A backup stored for years
   is exposed to harvest-now-decrypt-later, so the encryption is hybrid X25519 + ML-KEM-768 (an attacker must break
   both); the file is signed with ML-DSA-65 so tampering is detected.
3. **PQ commitment**: bind a TRON address to an ML-DSA-65 public key, signed by both keys, optionally anchored in a
   tx memo. If TRON later supports PQ accounts, a pre-quantum, timestamped statement is evidence that the secp256k1
   owner chose this PQ key. It only helps if a future migration scheme accepts such a proof; nothing guarantees that.

### Library notes (`@noble/post-quantum`)

- Version 0.8.0 (published 2026-12-08), ESM only, Node >= 20.19, depends on `@noble/curves` and `@noble/hashes`.
  Pure JS. Electron 45 ships Node 24, so `require(esm)` works for the main process.
- API: `ml_kem768.keygen()`, `.encapsulate(pk)` -> `{cipherText, sharedSecret}`, `.decapsulate(ct, sk)` (does **not**
  throw on a wrong key: it returns a different secret, so AES-GCM authentication is the real check);
  `ml_dsa65.keygen()`, `.sign(msg, sk, {context})`, `.verify(sig, msg, pk, {context})` (note the argument order).
- **Audit status: not independently audited.** The project reports a self-audit of 0.6.1 (April 2026), notes that the
  ML-DSA code uses floating point internally (deviation from FIPS 204 section 3.6.4) and does not claim
  constant-time execution. Hence the backup is hybrid (X25519 + AES-256-GCM from node:crypto still protect it if the
  PQ code had a flaw) and nothing here claims FIPS validation. Treat the feature as experimental.

## 3. Sources

- NIST FIPS 203 (ML-KEM): https://csrc.nist.gov/pubs/fips/203/final
- NIST FIPS 204 (ML-DSA): https://csrc.nist.gov/pubs/fips/204/final
- NIST FIPS 205 (SLH-DSA): https://csrc.nist.gov/pubs/fips/205/final
- NIST, HQC selected as fifth algorithm (2025-03): https://www.nist.gov/news-events/news/2025/03/nist-selects-hqc-fifth-algorithm-post-quantum-encryption
- NIST IR 8545 (4th round report): https://nvlpubs.nist.gov/nistpubs/ir/2025/NIST.IR.8545.pdf
- NIST IR 8547 final coverage: https://www.helpnetsecurity.com/2026/10/28/nist-post-quantum-cryptography-migration-roadmap/ ,
  https://postquantum.com/security-pqc/nist-ir-8547-final/ ,
  https://labs.cloudsecurityalliance.org/research/csa-research-note-nist-ir8547-pqc-transition-20261030-csa-st/
- noble-post-quantum: https://github.com/paulmillr/noble-post-quantum , https://www.npmjs.com/package/@noble/post-quantum
- Ethereum quantum resistance: https://ethereum.org/roadmap/security/quantum-resistance/ , https://pq.ethereum.org/ ,
  https://www.coindesk.com/tech/2026/03/25/ethereum-foundation-prepares-for-quantum-threat-with-new-cryptography-roadmap ,
  https://www.eweek.com/news/ethereum-quantum-exposed-public-keys-42-million-ether/
- TRON post-quantum news (press, not a spec): https://www.theblock.co/amp/post/397572/justin-sun-says-tron-launching-post-quantum-upgrade-plan ,
  https://ambcrypto.com/can-tron-go-quantum-resistant-safely-expert-calls-for-rigorous-reviews/ ,
  https://www.kucoin.com/news/flash/tron-tests-quantum-resistant-security-on-nile-testnet
