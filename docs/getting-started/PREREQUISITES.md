# Prerequisites

Required for the web console:

| Tool | Version the repository asks for | Check |
| :--- | :--- | :--- |
| Git | any current release | `git --version` |
| Node.js | 22.13 or later (`node:sqlite`, type stripping) | `node --version` |
| npm | the npm that ships with that Node | `npm --version` |

Required to build the Rust workspace:

| Tool | Check |
| :--- | :--- |
| Rust stable, edition 2021 | `rustc --version` and `cargo --version` |
| `wasm32-unknown-unknown` | only for `cargo build -p por-verifier --target wasm32-unknown-unknown` |

Required for the Android console:

| Tool | What the Gradle file uses |
| :--- | :--- |
| JDK | 17 or 21. CI uses Temurin 17. |
| Android SDK | compile SDK 35, build-tools 35.0.0 |
| NDK | 27.1.12297006, plus CMake 3.22.1, for the native terminal bridge |
| Device | ARM64, Android 11 (API 30) or newer, to install the APK |

Optional:

| Tool | Used for |
| :--- | :--- |
| Python 3 | `audit/TESTNET_BASELINE_2026-11-21/crypto/verify_baseline.py` only |
| k6 | `benchmarks/k6-load-test.js`. The file declares thresholds. It does not store a measured result. |
| Docker | `deploy/furlpay` identity-edge image. Not required to run the console locally. |

A missing Android SDK does not block the web console. A missing Rust toolchain does not block `npm run dev`.
