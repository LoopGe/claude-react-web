// Hidden Windows launcher for the claude-react-web daemon.
//
// Replaces the legacy WScript `run-hidden.vbs` wrapper (wscript -> cmd /c ->
// node) used by the HKCU Run autostart entry. The launcher is a GUI-subsystem
// executable (no console window is allocated) and spawns node directly with
// `CREATE_NO_WINDOW`, stdin closed and stdout/stderr appended to the daemon log
// file. It exits immediately after a successful spawn so the daemon survives
// independently of the launcher.

#![cfg_attr(windows, windows_subsystem = "windows")]

use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

#[derive(Debug, PartialEq, Eq)]
struct Config {
    node: String,
    entry: String,
    state_dir: String,
    log: String,
}

fn parse_args<I: IntoIterator<Item = String>>(args: I) -> Result<Config, String> {
    let mut node: Option<String> = None;
    let mut entry: Option<String> = None;
    let mut state_dir: Option<String> = None;
    let mut log: Option<String> = None;
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        let slot = match arg.as_str() {
            "--node" => &mut node,
            "--entry" => &mut entry,
            "--state-dir" => &mut state_dir,
            "--log" => &mut log,
            other => return Err(format!("unknown argument: {other}")),
        };
        let Some(value) = iter.next() else {
            return Err(format!("missing value for {arg}"));
        };
        if value.is_empty() {
            return Err(format!("empty value for {arg}"));
        }
        *slot = Some(value);
    }
    Ok(Config {
        node: node.ok_or_else(|| "missing --node".to_string())?,
        entry: entry.ok_or_else(|| "missing --entry".to_string())?,
        state_dir: state_dir.ok_or_else(|| "missing --state-dir".to_string())?,
        log: log.ok_or_else(|| "missing --log".to_string())?,
    })
}

fn append_error(log_path: &str, message: &str) {
    if let Some(parent) = Path::new(log_path).parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(file, "crw-daemon-launcher: {message}");
    }
}

fn launch(config: &Config) -> Result<(), String> {
    if let Some(parent) = Path::new(&config.log).parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("create log directory {}: {err}", parent.display()))?;
    }
    let log_for_stdout = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&config.log)
        .map_err(|err| format!("open log file {}: {err}", config.log))?;
    let log_for_stderr = log_for_stdout
        .try_clone()
        .map_err(|err| format!("clone log handle: {err}"))?;

    let mut command = Command::new(&config.node);
    command
        .arg(&config.entry)
        .arg("--state-dir")
        .arg(&config.state_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_for_stdout))
        .stderr(Stdio::from(log_for_stderr))
        .env_remove("CRW_DAEMON_CHILD");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
        .spawn()
        .map(|_child| ())
        .map_err(|err| format!("spawn {}: {err}", config.node))
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--version") {
        println!("crw-daemon-launcher {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let config = match parse_args(args) {
        Ok(config) => config,
        Err(err) => {
            eprintln!("crw-daemon-launcher: {err}");
            std::process::exit(2);
        }
    };
    if let Err(err) = launch(&config) {
        append_error(&config.log, &err);
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_args, Config};

    #[test]
    fn parses_all_required_flags_in_any_order() {
        let parsed = parse_args(
            [
                "--log",
                "C:\\state\\daemon.log",
                "--node",
                "C:\\Program Files\\nodejs\\node.exe",
                "--entry",
                "C:\\app\\dist\\daemon.mjs",
                "--state-dir",
                "C:\\state dir",
            ]
            .into_iter()
            .map(String::from),
        )
        .unwrap();
        assert_eq!(
            parsed,
            Config {
                node: "C:\\Program Files\\nodejs\\node.exe".into(),
                entry: "C:\\app\\dist\\daemon.mjs".into(),
                state_dir: "C:\\state dir".into(),
                log: "C:\\state\\daemon.log".into(),
            }
        );
    }

    #[test]
    fn rejects_missing_or_unknown_arguments() {
        assert!(parse_args(["--node".to_string()].into_iter()).is_err());
        assert!(parse_args(["--bogus".to_string(), "x".to_string()].into_iter()).is_err());
        assert!(parse_args(
            ["--node", "n", "--entry", "e", "--state-dir", "s"]
                .into_iter()
                .map(String::from)
        )
        .unwrap_err()
        .contains("--log"));
        assert!(parse_args(
            ["--node", "", "--entry", "e", "--state-dir", "s", "--log", "l"]
                .into_iter()
                .map(String::from)
        )
        .is_err());
    }
}
