//! Process helpers: hidden child-process creation and short-lived command
//! capture.
//!
//! The supervisor runs as `LocalSystem` with no interactive desktop session, so
//! every child process is created with `CREATE_NO_WINDOW` — otherwise a
//! console window would flash on the interactive desktop at every service
//! start.

use std::collections::BTreeMap;
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use windows_sys::Win32::System::Threading::{CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW};

/// Flags used for every child process spawned by the supervisor.
pub fn child_creation_flags() -> u32 {
    CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
}

/// Spawn a child process without a console window.
///
/// `creation_flags` is `0` on non-Windows hosts so the crate still compiles and
/// can be unit-tested on Linux CI.
pub fn spawn_hidden(
    program: &str,
    args: &[String],
    cwd: Option<&str>,
    env: &BTreeMap<String, String>,
) -> std::io::Result<Child> {
    let mut command = Command::new(program);
    command.args(args);
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    for (key, value) in env {
        command.env(key, value);
    }
    command
        .creation_flags(child_creation_flags())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command.spawn()
}

/// Run a command to completion and capture its stdout.
///
/// Returns the trimmed stdout on success, or a human-readable error containing
/// stderr/exit status on failure. Used by health probes that need to shell out
/// to `docker inspect` or `sc.exe query`.
pub fn run_capture(program: &str, args: &[String], timeout: Duration) -> Result<String, String> {
    let mut command = Command::new(program);
    command.args(args);
    command
        .creation_flags(child_creation_flags())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = command
        .spawn()
        .map_err(|err| format!("failed to spawn '{program}': {err}"))?;

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child.wait_with_output().map_err(|err| format!("{err}"))?;
                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if status.success() {
                    return Ok(stdout);
                }
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let detail = if stderr.is_empty() { stdout } else { stderr };
                return Err(format!(
                    "'{program}' exited with {status}{}",
                    if detail.is_empty() {
                        String::new()
                    } else {
                        format!(": {detail}")
                    }
                ));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("'{program}' timed out after {timeout:?}"));
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(err) => return Err(format!("failed waiting for '{program}': {err}")),
        }
    }
}

/// Terminate a child and its descendants.
///
/// `TerminateProcess` only kills the direct child, so on Windows the process
/// tree is killed with `taskkill /T /F` first. Falls back to `Child::kill`
/// when `taskkill` is unavailable.
pub fn kill_tree(child: &mut Child) {
    let pid = child.id();
    let kill = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(child_creation_flags())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();

    if kill.is_err() {
        let _ = child.kill();
    }
    let _ = child.wait();
}

/// Whether a child process is still running.
pub fn is_running(child: &mut Child) -> bool {
    matches!(child.try_wait(), Ok(None))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_returns_stdout_on_success() {
        let args = vec!["/c".to_string(), "echo hello-supervisor".to_string()];
        let out = run_capture("cmd.exe", &args, Duration::from_secs(10));
        assert!(out.is_ok(), "expected success, got {out:?}");
        assert_eq!(out.unwrap(), "hello-supervisor");
    }

    #[test]
    fn capture_reports_failure_with_detail() {
        let args = vec!["/c".to_string(), "exit 3".to_string()];
        let out = run_capture("cmd.exe", &args, Duration::from_secs(10));
        assert!(out.is_err());
        assert!(out.unwrap_err().contains("exited"));
    }

    #[test]
    fn capture_times_out() {
        let args = vec!["/c".to_string(), "ping -n 30 127.0.0.1 >nul".to_string()];
        let out = run_capture("cmd.exe", &args, Duration::from_millis(800));
        assert!(out.is_err());
        assert!(out.unwrap_err().contains("timed out"));
    }

    #[test]
    fn missing_program_is_an_error_not_a_panic() {
        let out = run_capture(
            "definitely-not-a-real-program-xyz.exe",
            &[],
            Duration::from_secs(2),
        );
        assert!(out.is_err());
    }
}
