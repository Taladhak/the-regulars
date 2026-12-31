//! Small things every part needs: the time, the log, and finding programs.

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

/// Milliseconds since 1970.
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// A time as `2026-12-30T19:31:47.177Z`.
pub fn iso(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms).map_or_else(|_| "?".into(), |t| format!("{t:.3}"))
}

/// The milliseconds of a time written like that. None for anything else.
pub fn parse_time(text: &str) -> Option<i64> {
    text.parse::<jiff::Timestamp>().ok().map(|t| t.as_millisecond())
}

/// Prints one line, with the time in front.
pub fn log(text: impl AsRef<str>) {
    use std::io::Write;
    // A closed terminal must not end the program, so a failure is ignored.
    let _ = writeln!(std::io::stdout(), "{} {}", iso(now_ms()), text.as_ref());
}

/// Room and agent names are the same whatever their case.
pub fn lower(text: &str) -> String {
    text.to_lowercase()
}

/// A setting from the environment. An empty one counts as not set.
pub fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// The person's home folder.
pub fn home_dir() -> std::path::PathBuf {
    env("HOME").map(Into::into).or_else(std::env::home_dir).unwrap_or_else(|| "/".into())
}

/// Whether this is a file that can be run.
pub fn runnable(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(file).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// A text or a number as text, and nothing for anything else.
pub fn text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_go_both_ways() {
        assert_eq!(iso(1_798_659_107_177), "2026-12-30T19:31:47.177Z");
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(parse_time("2026-12-30T19:31:47.177Z"), Some(1_798_659_107_177));
        assert_eq!(parse_time(""), None);
        assert_eq!(parse_time("yesterday"), None);
    }
}
