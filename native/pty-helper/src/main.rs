// Minimal macOS posix_spawn helper for native/pty.
//
// posix_spawn cannot chdir or attach a controlling terminal, so node-pty (and
// this port) spawn a tiny helper instead:
//   crw-pty-spawn-helper <cwd> <program> [args...]
// It acquires the controlling tty from stdin, chdirs, then execvp's the target.

#[cfg(unix)]
fn main() {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let raw: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    if raw.len() < 2 {
        eprintln!("crw-pty-spawn-helper: usage: <cwd> <program> [args...]");
        std::process::exit(127);
    }
    let cwd = match CString::new(raw[0].as_bytes()) {
        Ok(value) => value,
        Err(_) => std::process::exit(127),
    };
    let mut cstrings: Vec<CString> = Vec::with_capacity(raw.len() - 1);
    for arg in &raw[1..] {
        match CString::new(arg.as_bytes()) {
            Ok(value) => cstrings.push(value),
            Err(_) => std::process::exit(127),
        }
    }
    let mut argv: Vec<*mut libc::c_char> = cstrings
        .iter()
        .map(|arg| arg.as_ptr() as *mut libc::c_char)
        .collect();
    argv.push(std::ptr::null_mut());

    unsafe {
        // Opening the slave tty without O_NOCTTY while we are a new session
        // leader (POSIX_SPAWN_SETSID) acquires the controlling terminal.
        let tty = libc::ttyname(libc::STDIN_FILENO);
        if !tty.is_null() {
            let fd = libc::open(tty, libc::O_RDWR);
            if fd >= 0 {
                libc::close(fd);
            }
        }
        if libc::chdir(cwd.as_ptr()) != 0 {
            libc::_exit(1);
        }
        libc::execvp(cstrings[0].as_ptr(), argv.as_ptr() as *const *const libc::c_char);
        libc::_exit(127);
    }
}

#[cfg(not(unix))]
fn main() {
    eprintln!("crw-pty-spawn-helper: only supported on Unix");
    std::process::exit(127);
}
