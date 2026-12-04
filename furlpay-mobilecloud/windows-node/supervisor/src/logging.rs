//! Structured JSON logging.
//!
//! The supervisor runs as a Windows service where stdout is not connected to
//! anything, so every operational decision is written to a rotating JSON-lines
//! file. The format is one JSON object per line so that log shipping, `jq`
//! queries and incident forensics all work without a custom parser.

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::Utc;
use serde_json::{json, Value};

/// Severity of a log event.
///
/// The variant order matters: `Ord` is derived, so the variants are declared
/// from least to most severe. Declaring `Error` first would silently invert
/// every level comparison.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Debug,
    Info,
    Warn,
    Error,
}

impl Level {
    /// Parse the textual level used in configuration.
    pub fn parse(value: &str) -> Level {
        match value.trim().to_ascii_lowercase().as_str() {
            "error" => Level::Error,
            "warn" | "warning" => Level::Warn,
            "debug" | "trace" => Level::Debug,
            _ => Level::Info,
        }
    }

    /// Numeric severity used in the JSON payload.
    pub fn as_u8(self) -> u8 {
        match self {
            Level::Error => 40,
            Level::Warn => 30,
            Level::Info => 20,
            Level::Debug => 10,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Level::Error => "ERROR",
            Level::Warn => "WARN",
            Level::Info => "INFO",
            Level::Debug => "DEBUG",
        }
    }
}

struct Sink {
    file: Option<File>,
    path: PathBuf,
    dir: PathBuf,
    bytes: u64,
    max_bytes: u64,
    keep: usize,
    console: bool,
}

/// Thread-safe structured logger.
pub struct Logger {
    sink: Mutex<Sink>,
    level: Level,
}

impl Logger {
    /// Open (or create) the log file inside `dir` and prepare the sink.
    pub fn new(dir: &Path, level: Level, max_file_mb: u64, keep_files: usize, console: bool) -> std::io::Result<Self> {
        fs::create_dir_all(dir)?;
        let path = dir.join("supervisor.log");
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let bytes = file.metadata().map(|m| m.len()).unwrap_or(0);
        Ok(Self {
            sink: Mutex::new(Sink {
                file: Some(file),
                path,
                dir: dir.to_path_buf(),
                bytes,
                max_bytes: max_file_mb.saturating_mul(1024 * 1024).max(1024 * 1024),
                keep: keep_files.max(1),
                console,
            }),
            level,
        })
    }

    /// A logger that only writes to the console — used by `mobilecloudctl`.
    pub fn console_only(level: Level) -> Self {
        Self {
            sink: Mutex::new(Sink {
                file: None,
                path: PathBuf::new(),
                dir: PathBuf::new(),
                bytes: 0,
                max_bytes: u64::MAX,
                keep: 1,
                console: true,
            }),
            level,
        }
    }

    /// Log an event with optional structured fields.
    pub fn log(&self, level: Level, event: &str, fields: &[(&str, Value)]) {
        if level < self.level {
            return;
        }
        let mut payload = json!({
            "ts": Utc::now().to_rfc3339(),
            "level": level.label(),
            "sev": level.as_u8(),
            "event": event,
            "pid": std::process::id(),
        });
        if let Some(map) = payload.as_object_mut() {
            for (key, value) in fields {
                map.insert((*key).to_string(), value.clone());
            }
        }
        let line = match serde_json::to_string(&payload) {
            Ok(text) => text,
            Err(_) => format!("{{\"event\":\"{event}\",\"error\":\"serialisation failed\"}}"),
        };

        let mut sink = match self.sink.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };

        if sink.console {
            let _ = writeln!(std::io::stdout(), "{line}");
            let _ = std::io::stdout().flush();
        }

        if let Some(file) = sink.file.as_mut() {
            if let Err(err) = writeln!(file, "{line}") {
                eprintln!("failed to write log line: {err}");
                return;
            }
            let _ = file.flush();
            sink.bytes += line.len() as u64 + 1;
            if sink.bytes >= sink.max_bytes {
                rotate(&mut sink);
            }
        }
    }

    /// Convenience wrapper for `ERROR`.
    pub fn error(&self, event: &str, fields: &[(&str, Value)]) {
        self.log(Level::Error, event, fields);
    }

    /// Convenience wrapper for `WARN`.
    pub fn warn(&self, event: &str, fields: &[(&str, Value)]) {
        self.log(Level::Warn, event, fields);
    }

    /// Convenience wrapper for `INFO`.
    pub fn info(&self, event: &str, fields: &[(&str, Value)]) {
        self.log(Level::Info, event, fields);
    }

    /// Convenience wrapper for `DEBUG`.
    pub fn debug(&self, event: &str, fields: &[(&str, Value)]) {
        self.log(Level::Debug, event, fields);
    }

    /// Path of the active log file, if any.
    pub fn active_log_path(&self) -> Option<PathBuf> {
        let sink = self.sink.lock().ok()?;
        if sink.file.is_some() {
            Some(sink.path.clone())
        } else {
            None
        }
    }
}

/// Rotate `supervisor.log` into `supervisor.N.log`, dropping the oldest.
fn rotate(sink: &mut Sink) {
    // Close the handle so the file can be renamed on Windows.
    sink.file = None;

    for index in (1..sink.keep).rev() {
        let from = sink.dir.join(format!("supervisor.{index}.log"));
        let to = sink.dir.join(format!("supervisor.{}.log", index + 1));
        if from.exists() {
            let _ = fs::remove_file(&to);
            let _ = fs::rename(&from, &to);
        }
    }

    let first = sink.dir.join("supervisor.1.log");
    if sink.path.exists() {
        let _ = fs::remove_file(&first);
        let _ = fs::rename(&sink.path, &first);
    }

    // Drop anything beyond the retention window.
    let overflow = sink.dir.join(format!("supervisor.{}.log", sink.keep + 1));
    let _ = fs::remove_file(&overflow);

    match OpenOptions::new().create(true).append(true).open(&sink.path) {
        Ok(file) => {
            sink.file = Some(file);
            sink.bytes = 0;
        }
        Err(err) => {
            eprintln!("failed to reopen log file after rotation: {err}");
            sink.bytes = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn level_parsing_defaults_to_info() {
        assert_eq!(Level::parse("error"), Level::Error);
        assert_eq!(Level::parse("WARN"), Level::Warn);
        assert_eq!(Level::parse("debug"), Level::Debug);
        assert_eq!(Level::parse("nonsense"), Level::Info);
    }

    #[test]
    fn writes_json_lines_to_disk() {
        let dir = tempfile::tempdir().unwrap();
        let logger = Logger::new(dir.path(), Level::Info, 1, 2, false).unwrap();
        logger.info("component_started", &[("component", json!("engine"))]);
        logger.error("component_failed", &[("component", json!("engine"))]);

        let contents = fs::read_to_string(dir.path().join("supervisor.log")).unwrap();
        let lines: Vec<&str> = contents.lines().collect();
        assert_eq!(lines.len(), 2);
        let parsed: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(parsed["event"], "component_started");
        assert_eq!(parsed["component"], "engine");
        assert_eq!(parsed["level"], "INFO");
        assert!(parsed["ts"].as_str().unwrap().contains('T'));
    }

    #[test]
    fn debug_events_are_filtered_at_info_level() {
        let dir = tempfile::tempdir().unwrap();
        let logger = Logger::new(dir.path(), Level::Info, 1, 2, false).unwrap();
        logger.debug("noisy", &[]);
        logger.info("kept", &[]);
        let contents = fs::read_to_string(dir.path().join("supervisor.log")).unwrap();
        assert_eq!(contents.lines().count(), 1);
        assert!(contents.contains("kept"));
    }

    #[test]
    fn rotation_keeps_the_configured_number_of_files() {
        let dir = tempfile::tempdir().unwrap();
        // 1 MiB minimum size, so force rotation by writing large payloads.
        let logger = Logger::new(dir.path(), Level::Info, 1, 2, false).unwrap();
        let blob = "x".repeat(600 * 1024);
        for _ in 0..6 {
            logger.info("bulk", &[("blob", json!(blob))]);
        }
        let rotated: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("supervisor."))
            .collect();
        assert!(rotated.len() <= 3, "too many rotated files: {rotated:?}");
        assert!(dir.path().join("supervisor.log").exists());
    }
}
