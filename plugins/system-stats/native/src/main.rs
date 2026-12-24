// Persistent Windows helper for the system-stats plugin: newline-delimited
// JSON over stdio, one `{"cmd":"sample"}` request answered with a snapshot
// read from Win32 APIs/registry/PDH (no PowerShell/WMI per sample).
//
// Protocol:
//   -> {"cmd":"sample","id":1}
//   <- {"id":1,"ok":true,"snapshot":{...}}
//   -> {"cmd":"hello","id":2}
//   <- {"id":2,"ok":true,"result":{"protocol":1,"name":...,"version":...,"pid":...}}
//   -> {"cmd":"quit","id":3}
//   <- {"id":3,"ok":true}              (then exit)
//
// `--self-test` prints one snapshot JSON object and exits; `--version` prints
// the helper version. The process exits on stdin EOF so a crashed parent never
// leaves an orphan helper behind.

mod model;

#[cfg(windows)]
mod win;

use std::io::{self, BufRead, Write};

use model::{json_string_field, json_u64_field, snapshot_json, Snapshot};

struct Backend {
    #[cfg(windows)]
    collector: win::Collector,
}

impl Backend {
    fn new() -> Self {
        Self {
            #[cfg(windows)]
            collector: win::Collector::new(),
        }
    }

    fn sample(&mut self) -> Snapshot {
        #[cfg(windows)]
        {
            self.collector.sample()
        }
        #[cfg(not(windows))]
        {
            Snapshot::default()
        }
    }
}

fn response_ok(id: u64, snapshot: &Snapshot) -> String {
    format!(
        "{{\"id\":{},\"ok\":true,\"snapshot\":{}}}",
        id,
        snapshot_json(snapshot)
    )
}

fn handle_line(line: &str, backend: &mut Backend) -> (Option<String>, bool) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return (None, false);
    }
    let id = json_u64_field(trimmed, "id").unwrap_or(0);
    let Some(cmd) = json_string_field(trimmed, "cmd") else {
        return (
            Some(format!(
                "{{\"id\":{},\"ok\":false,\"error\":\"missing cmd\"}}",
                id
            )),
            false,
        );
    };
    match cmd.as_str() {
        "sample" => {
            let snapshot = backend.sample();
            (Some(response_ok(id, &snapshot)), false)
        }
        "hello" => (
            Some(format!(
                "{{\"id\":{},\"ok\":true,\"result\":{{\"protocol\":1,\"name\":\"crw-system-stats-helper\",\"version\":\"{}\",\"pid\":{}}}}}",
                id,
                env!("CARGO_PKG_VERSION"),
                std::process::id()
            )),
            false,
        ),
        "quit" => (Some(format!("{{\"id\":{},\"ok\":true}}", id)), true),
        _ => (
            Some(format!(
                "{{\"id\":{},\"ok\":false,\"error\":\"unknown cmd\"}}",
                id
            )),
            false,
        ),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version") {
        println!("crw-system-stats-helper {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let mut backend = Backend::new();
    if args.iter().any(|a| a == "--self-test") {
        let snapshot = backend.sample();
        println!(
            "{{\"ok\":true,\"snapshot\":{}}}",
            snapshot_json(&snapshot)
        );
        return;
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        let (response, quit) = handle_line(&line, &mut backend);
        if let Some(response) = response {
            if writeln!(out, "{response}").is_err() || out.flush().is_err() {
                break;
            }
        }
        if quit {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_samples_and_quit_shapes() {
        let mut backend = Backend::new();
        let (hello, quit) = handle_line(r#"{"cmd":"hello","id":5}"#, &mut backend);
        let hello = hello.unwrap();
        assert!(hello.contains("\"id\":5"));
        assert!(hello.contains("\"protocol\":1"));
        assert!(hello.contains("\"name\":\"crw-system-stats-helper\""));
        assert!(!quit);

        let (sample, quit) = handle_line(r#"{"cmd":"sample","id":7}"#, &mut backend);
        let sample = sample.unwrap();
        assert!(sample.starts_with("{\"id\":7,\"ok\":true,\"snapshot\":{"));
        assert!(!quit);

        let (quit_resp, quit) = handle_line(r#"{"cmd":"quit","id":9}"#, &mut backend);
        assert_eq!(quit_resp.as_deref(), Some("{\"id\":9,\"ok\":true}"));
        assert!(quit);
    }

    #[test]
    fn invalid_and_unknown_commands_return_errors() {
        let mut backend = Backend::new();
        let (resp, _) = handle_line("not json", &mut backend);
        assert_eq!(
            resp.as_deref(),
            Some("{\"id\":0,\"ok\":false,\"error\":\"missing cmd\"}")
        );
        let (resp, _) = handle_line(r#"{"cmd":"bogus","id":3}"#, &mut backend);
        assert_eq!(
            resp.as_deref(),
            Some("{\"id\":3,\"ok\":false,\"error\":\"unknown cmd\"}")
        );
        let (resp, quit) = handle_line("   ", &mut backend);
        assert!(resp.is_none());
        assert!(!quit);
    }
}
