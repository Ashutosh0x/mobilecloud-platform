# Stellar execution

Native XLM payments in `trading-engine`. This is not a swap, a DEX, or the
proof-of-reserve contract. It is also not Solana paper trading, not a credit
asset, and not Soroban — those are separate paths and stay separate.

| Network | Behavior |
| :--- | :--- |
| Unset or `paper` | Default. The intent is recorded. Nothing is signed or submitted. |
| `testnet` | Requires `MOBILECLOUD_STELLAR_AUTHORIZE=1` and an authorized intent. Submits a native XLM payment to Stellar testnet Horizon. |
| `mainnet` | Rejected, including when the authorize flag is `1`. |

## Environment variables

None of these are secrets except the one marked as such, and none of them are
written to a log line, an error, a store row or the console.

| Variable | Required | Meaning |
| :--- | :--- | :--- |
| `MOBILECLOUD_STELLAR_NETWORK` | no | `paper` (default) or `testnet`. `mainnet` is refused. |
| `MOBILECLOUD_STELLAR_AUTHORIZE` | for testnet | `1` permits a testnet submission. Without it, `testnet` is refused. |
| `MOBILECLOUD_STELLAR_SECRET` | for testnet | **Secret.** The testnet account seed (`S…`, 56 characters). Read by the engine only. It is never sent to a client, never logged and never stored. A development signer, not a production key manager. |
| `MOBILECLOUD_STELLAR_DESTINATION` | for the live test | The testnet account that receives the payment. Used by the ignored integration test only. |
| `MOBILECLOUD_STELLAR_HORIZON` | no | Horizon base URL. Only `horizon-testnet.stellar.org`, `127.0.0.1` and `localhost` are accepted; anything else is refused. Defaults to `https://horizon-testnet.stellar.org`. |
| `MOBILECLOUD_STELLAR_DB` | for reconciliation | Path to the SQLite file the engine records intents in. The console reads this file (read-only) to show the execution status, and the engine uses it to reconcile a submission whose outcome is unknown. |
| `MOBILECLOUD_STELLAR_RECONCILE_MAX_ATTEMPTS` | no | How many times one intent is read back before the engine stops polling. Default `120`. |

The seed is funded separately — from the
[Stellar testnet friendbot](https://friendbot.stellar.org/) or from an account
that already holds testnet XLM. A payment of 100 stroops costs a base fee, so
the source account needs a little more than dust.

## The lifecycle

The phases exist to answer one question: **may this transaction already be in
a ledger?**

| Phase | What it means | May it be submitted again? |
| :--- | :--- | :--- |
| `created` … `validated` | The intent was checked; nothing was signed. | n/a |
| `signed` | The envelope is signed and its **hash is stored**. No submission was attempted. | Yes — the *same* envelope, same hash, same sequence. Nothing is signed again. |
| `submitting` | A submission was in flight. The outcome is unknown. | **Never.** It may only be read. |
| `unknown` | The transport failed without saying whether the request arrived. | **Never.** It may only be read. |
| `submitted` | The network accepted the transaction. | **Never.** |
| `pending` | Submitted, and not yet in a ledger. | **Never.** |
| `confirmed` | An independent read showed the transaction in a ledger. | Terminal. |
| `unconfirmed` | Polling stopped at the bound. The transaction may still land. | **Never.** |
| `needs-resign` | The network *definitely* rejected the transaction (`tx_bad_seq`). Nothing reached a ledger. | Yes — once, with a refreshed sequence. |
| `failed` | The payment did not happen. | Only with a new intent id. |
| `paper` | A paper record. Nothing was signed or submitted. | n/a |

## The rules that keep a payment from happening twice

1. **The transaction hash is calculated locally and stored before the envelope
   is sent.** The hash of a classic Stellar transaction is the SHA-256 of its
   envelope XDR, which is what Horizon computes too. So when a submission
   times out, the engine already knows the hash it is looking for.
2. **A submission is marked in flight before it is sent.** A crash between the
   send and the response therefore leaves a row that says the outcome is
   unknown, not one that says it failed.
3. **An ambiguous outcome is never signed or submitted again.** It is read
   back by its hash, and only read back.
4. **A definite rejection may be signed again exactly once**, with a
   refreshed sequence number. The bound is two signings per intent.
5. **The intent id is the idempotency key.** A duplicate request, a replayed
   request and a restart all return the stored row.

## Reconciliation

`stellar_reconciler` runs on a timer inside the engine. It reads every intent
whose outcome is unknown and asks Horizon what became of its hash. It does not
sign and it does not submit — that is a compile-time property, not a
convention: the worker holds a `ConfirmOnly` handle, and `ConfirmOnly` has one
method.

The worker stops polling an intent after `MOBILECLOUD_STELLAR_RECONCILE_MAX_ATTEMPTS`
reads and marks it `unconfirmed`. That is not a failure: the transaction may
still reach a ledger. It is never submitted again either way.

## The clients

The web console and the Android app read the engine's database through the
authenticated control-plane API (`GET trading/executions`). Neither client
holds a seed, neither can submit a payment, and neither can change the
engine's network. The console shows the phase, not just the hash: a hash is
not a confirmation.

## The live test

The integration test is ignored:

```bash
cargo test -p trading-engine --test stellar_testnet -- --ignored --nocapture
```

It runs only when `MOBILECLOUD_STELLAR_SECRET` and
`MOBILECLOUD_STELLAR_DESTINATION` are set to funded testnet accounts. It
prints the transaction hash it verified.

**No transaction hash is published in this document**, because that test has
not been run against funded testnet credentials from this checkout. An
unverified hash would be worse than no hash.

## The benchmark

```bash
cargo test -p trading-engine --test stellar_benchmark -- --ignored --nocapture
```

It measures the local work only — signing, hashing, the durable writes and a
reconciliation pass — and makes no network call. See
[`docs/STELLAR-BENCHMARK.md`](STELLAR-BENCHMARK.md) for the recorded numbers.
