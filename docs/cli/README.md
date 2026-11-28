# CLI

[COMMAND-REFERENCE.md](COMMAND-REFERENCE.md) is the flag list taken from `cli/src/main.rs`.

Sign-in from a machine that can reach the console:

```bash
cargo build -p mobilecloud-cli --release
./target/release/mobilecloud login --server https://console.example.com
```

On Windows the binary is `target\release\mobilecloud.exe`.
