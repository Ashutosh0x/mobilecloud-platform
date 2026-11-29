# Stellar execution — benchmark

**Measured:** 2026-11-30, on the development host (Windows, `x86_64-pc-windows-msvc`, debug
build — the `test` profile, not `--release`).
**Command:** `cargo test -p trading-engine --test stellar_benchmark -- --ignored --nocapture`
**What it measures:** the *local* work of the execution path — signing an
envelope, calculating the transaction hash, writing and reading the durable
row, running a full execution, and running a reconciliation pass.
**What it does not measure:** the Horizon round trip. That is a network
measurement and this benchmark makes no network call, so no network number is
claimed here.

## The numbers

| Measurement | Mean | Median | n |
| :--- | ---: | ---: | ---: |
| Sign + build the envelope | 450.093 µs | 377.700 µs | 2 000 |
| Calculate the local transaction hash | 25.784 µs | 20.400 µs | 20 000 |
| Write the durable row | 780.202 µs | 575.700 µs | 5 000 |
| Read the durable row | 316.378 µs | 278.700 µs | 20 000 |
| Execute (reserve + sign + submit + read back) | 43.539 ms | 40.487 ms | 1 000 |
| Reconciliation pass | 11.337 ms for 500 intents (22.7 µs per intent) | — | 500 intents |

The envelope is 268 base64 characters and its transaction hash is 64 hex
characters.

## What the numbers mean

**The durable path is the cost, not the cryptography.** One Ed25519 signature
plus one XDR encoding costs about 450 µs, and the hash that makes the
reconciliation safe costs about 26 µs. A single SQLite write costs about
780 µs and a read about 316 µs. An execution performs four durable writes —
`reserved`, `signed` (with the hash), `submitting`, and the result — so the
fsync-bound writes dominate: **43.5 ms per execution**, of which roughly
3 ms is signing and hashing.

That is the price of the rule that makes a duplicate payment impossible. Every
phase transition is its own committed transaction, so a crash at any point
leaves a row that says exactly what was known at that point. A deployment that
can afford fewer fsyncs could batch the transitions, at the cost of the
guarantee; the benchmark exists so that trade is a number rather than a
surprise.

**Reconciliation is cheap per intent.** A pass over 500 pending intents costs
11.3 ms in total — 22.7 µs each — because the work per intent is one indexed
row read. The network read dominates in production; the local cost does not.

**This is a debug build.** A `--release` build would sign and hash faster.
The durable-write cost would not change much, because it is the filesystem,
not the code. The numbers above are the pessimistic ones.

## Reproducing

```bash
cargo test -p trading-engine --test stellar_benchmark -- --ignored --nocapture
```

The benchmark needs no network access and no credential: every measurement is
of local work against a temporary SQLite file and an in-process transport.
