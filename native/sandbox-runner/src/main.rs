// Windows ACL confinement runner.
//
// Stable argv contract:
//   crw-sandbox-runner.exe --workspace <canonical> --temp <dir>
//     --mode <read-only|workspace-write>
//     [--write-sid <S-1-4-x-y> --temp-write-sid <S-1-4-x-y-1>]
//     -- <command> [args...]
//
// Cleanup mode:
//   crw-sandbox-runner.exe cleanup <dir>
//     -> prints JSON {"dir":...,"sid":...,"cleaned":bool}
//
// Failure contract: every runner-side failure prints `windows-acl-run: <detail>`
// to stderr and exits 127. The child is never spawned unrestricted.

#[cfg(not(windows))]
fn main() {
    eprintln!("windows-acl-run: only supported on Windows");
    std::process::exit(127);
}

#[cfg(windows)]
mod acl;
#[cfg(windows)]
mod process;
#[cfg(windows)]
mod sid;
#[cfg(windows)]
mod token;
#[cfg(windows)]
mod win;

#[cfg(windows)]
fn main() {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    match run(raw) {
        Ok(code) => std::process::exit(code),
        Err(message) => {
            if !message.is_empty() {
                eprintln!("windows-acl-run: {message}");
            }
            std::process::exit(127);
        }
    }
}

#[cfg(windows)]
fn run(raw: Vec<String>) -> Result<i32, String> {
    if raw.first().map(String::as_str) == Some("cleanup") {
        return run_cleanup(&raw[1..]);
    }
    let parsed = parse_args(&raw)?;
    run_confined(parsed).map(|code| code as i32)
}

#[cfg(windows)]
fn run_cleanup(args: &[String]) -> Result<i32, String> {
    let dir = args
        .first()
        .ok_or_else(|| "expected a workspace directory".to_string())?;
    if args.len() > 1 {
        return Err("cleanup accepts exactly one directory".to_string());
    }
    let result = acl::revoke_workspace_grant(dir).map_err(|e| e.to_string())?;
    println!(
        "{{\"dir\":{},\"sid\":{},\"cleaned\":{}}}",
        json_string(&result.dir),
        json_string(&result.sid),
        if result.cleaned { "true" } else { "false" }
    );
    Ok(0)
}

#[cfg(windows)]
fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(windows)]
struct ParsedArgs {
    workspace: String,
    temp: String,
    mode: Mode,
    write_sid: Option<String>,
    temp_write_sid: Option<String>,
    command: String,
    args: Vec<String>,
}

#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    ReadOnly,
    WorkspaceWrite,
}

#[cfg(windows)]
fn parse_args(raw: &[String]) -> Result<ParsedArgs, String> {
    let mut workspace: Option<String> = None;
    let mut temp: Option<String> = None;
    let mut mode: Option<Mode> = None;
    let mut write_sid: Option<String> = None;
    let mut temp_write_sid: Option<String> = None;
    let mut index = 0usize;
    while index < raw.len() {
        let token = &raw[index];
        if token == "--" {
            index += 1;
            break;
        }
        index += 1;
        let value = raw
            .get(index)
            .ok_or_else(|| format!("missing value after {token}"))?;
        match token.as_str() {
            "--workspace" => workspace = Some(value.clone()),
            "--temp" => temp = Some(value.clone()),
            "--mode" => {
                mode = Some(match value.as_str() {
                    "read-only" => Mode::ReadOnly,
                    "workspace-write" => Mode::WorkspaceWrite,
                    other => return Err(format!("unknown mode: {other}")),
                })
            }
            "--write-sid" => write_sid = Some(value.clone()),
            "--temp-write-sid" => temp_write_sid = Some(value.clone()),
            other => return Err(format!("unknown argument: {other}")),
        }
        index += 1;
    }
    let workspace = workspace.ok_or_else(|| "missing --workspace".to_string())?;
    let temp = temp.ok_or_else(|| "missing --temp".to_string())?;
    let mode = mode.ok_or_else(|| "unknown mode: undefined".to_string())?;
    let command = raw
        .get(index)
        .ok_or_else(|| "missing command after --".to_string())?
        .clone();
    let args = raw[index + 1..].to_vec();
    Ok(ParsedArgs {
        workspace,
        temp,
        mode,
        write_sid,
        temp_write_sid,
        command,
        args,
    })
}

#[cfg(windows)]
fn require_directory(label: &str, path: &str) -> Result<(), String> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => Ok(()),
        _ => Err(format!("{label} is not an existing directory: {path}")),
    }
}

#[cfg(windows)]
fn run_confined(parsed: ParsedArgs) -> Result<u32, String> {
    require_directory("--workspace", &parsed.workspace)?;
    require_directory("--temp", &parsed.temp)?;

    let seam_managed = parsed.write_sid.is_some() || parsed.temp_write_sid.is_some();
    if parsed.mode == Mode::ReadOnly && seam_managed {
        return Err("read-only does not accept --write-sid or --temp-write-sid".to_string());
    }
    if parsed.mode == Mode::WorkspaceWrite
        && parsed.write_sid.is_some() != parsed.temp_write_sid.is_some()
    {
        return Err(
            "workspace-write requires --write-sid and --temp-write-sid together".to_string(),
        );
    }
    if parsed.mode == Mode::WorkspaceWrite {
        acl::assert_temp_root_outside_workspace(&parsed.workspace, &parsed.temp)
            .map_err(|e| e.to_string())?;
    }

    // Ignore our own Ctrl+C: the child shares the console and handles its own;
    // the runner must survive to revoke grants and mirror the exit code.
    if !win::ignore_ctrl_c().map_err(|e| e.to_string())? {
        return Err("SetConsoleCtrlHandler failed".to_string());
    }

    let mut owned_temp_dir: Option<String> = None;
    let mut sandbox: Option<acl::RunnerSandbox> = None;
    let mut initialized = false;
    let result = (|| -> Result<u32, String> {
        let (write_sid, temp_write_sid, private_temp_dir, manage_dacls, extra_write_sids) =
            match parsed.mode {
                Mode::ReadOnly => (None, None, None, true, Vec::new()),
                Mode::WorkspaceWrite => {
                    let workspace_sid = sid::workspace_write_sid(&parsed.workspace);
                    if seam_managed {
                        let provided_write = parsed.write_sid.clone().unwrap();
                        let provided_temp = parsed.temp_write_sid.clone().unwrap();
                        if provided_write != workspace_sid {
                            return Err("--write-sid does not match --workspace".to_string());
                        }
                        let temp_sid = sid::temp_write_sid(&parsed.temp);
                        if provided_temp != temp_sid {
                            return Err("--temp-write-sid does not match --temp".to_string());
                        }
                        (
                            Some(workspace_sid),
                            Some(provided_temp),
                            Some(parsed.temp.clone()),
                            false,
                            Vec::new(),
                        )
                    } else {
                        let owned = create_private_temp_dir(&parsed.temp)?;
                        let temp_sid = sid::temp_write_sid(&owned);
                        let dir = owned.clone();
                        owned_temp_dir = Some(owned);
                        (
                            Some(workspace_sid),
                            Some(temp_sid),
                            Some(dir),
                            true,
                            vec![parsed.workspace.clone()],
                        )
                    }
                }
            };

        let created = acl::RunnerSandbox::init(acl::SandboxInit {
            mode: parsed.mode,
            writable_dirs: extra_write_sids,
            temp_dir: private_temp_dir.clone(),
            write_sid,
            temp_write_sid,
            manage_dacls,
        })
        .map_err(|e| e.to_string())?;

        let token_result = created.restricted_token();
        // Hand the sandbox to the cleanup owner before env/spawn work so a
        // failure below still revokes the revocable temp grant.
        sandbox = Some(created);
        initialized = true;
        let token = token_result.map_err(|e| e.to_string())?;

        if let Some(temp_dir) = private_temp_dir.as_deref() {
            win::set_env_var("TMP", temp_dir).map_err(|e| e.to_string())?;
            win::set_env_var("TEMP", temp_dir).map_err(|e| e.to_string())?;
        }

        let exit_code = process::spawn_inherited_child(token, &parsed.command, &parsed.args)
            .map_err(|e| e.to_string())?;
        Ok(exit_code)
    })();

    // Cleanup failures must not mask the child's exit code; report them after.
    if initialized {
        if let Some(mut sb) = sandbox.take() {
            if let Err(err) = sb.dispose() {
                eprintln!("windows-acl-run: cleanup: {err}");
            }
        }
    }
    if let Some(dir) = owned_temp_dir {
        if let Err(err) = std::fs::remove_dir_all(&dir) {
            eprintln!("windows-acl-run: cleanup: {err}");
        }
    }

    result
}

#[cfg(windows)]
fn create_private_temp_dir(temp_root: &str) -> Result<String, String> {
    use std::io::ErrorKind;
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    for attempt in 0..100u32 {
        let seed = nanos
            .wrapping_add((attempt as u128) << 32)
            .wrapping_add(std::process::id() as u128);
        let suffix = format!(
            "{:08x}{:08x}",
            (seed & 0xffff_ffff) as u32,
            ((seed >> 32) & 0xffff_ffff) as u32
        );
        let candidate = std::path::Path::new(temp_root).join(format!("dsh-{suffix}"));
        match std::fs::create_dir(&candidate) {
            Ok(()) => return Ok(candidate.to_string_lossy().into_owned()),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => {
                return Err(format!(
                    "could not create private temp directory under {temp_root}: {err}"
                ))
            }
        }
    }
    Err(format!(
        "could not create a unique private temp directory under {temp_root}"
    ))
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn parse_args_reads_contract_and_child_argv() {
        let raw = [
            "--workspace", r"C:\ws", "--temp", r"C:\tmp", "--mode", "workspace-write", "--",
            "cmd.exe", "/d", "/c", "echo hi",
        ]
        .into_iter()
        .map(String::from)
        .collect::<Vec<_>>();
        let parsed = parse_args(&raw).expect("parsed");
        assert_eq!(parsed.workspace, r"C:\ws");
        assert_eq!(parsed.temp, r"C:\tmp");
        assert_eq!(parsed.mode, Mode::WorkspaceWrite);
        assert_eq!(parsed.command, "cmd.exe");
        assert_eq!(parsed.args, vec!["/d", "/c", "echo hi"]);
    }

    #[test]
    fn parse_args_rejects_missing_parts() {
        let raw = vec!["--workspace".to_string(), r"C:\ws".to_string()];
        assert!(parse_args(&raw).is_err());
        let raw = [
            "--workspace", r"C:\ws", "--temp", r"C:\tmp", "--mode", "bogus", "--", "cmd.exe",
        ]
        .into_iter()
        .map(String::from)
        .collect::<Vec<_>>();
        assert!(parse_args(&raw).is_err());
    }
}
