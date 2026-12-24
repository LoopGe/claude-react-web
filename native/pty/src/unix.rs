// POSIX PTY backend (Linux forkpty, macOS posix_spawn + helper).
//
// Mirrors node-pty's Unix semantics so server/terminal.ts can keep its
// existing PtyHandle contract: the child is a session leader (pid == pgid),
// owns a controlling terminal, receives the node-pty default termios, and the
// reader thread drains output before emitting the exit callback.

#[cfg(target_os = "macos")]
use std::ffi::CStr;
use std::ffi::CString;
use std::io;
use std::ptr::null_mut;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use napi::threadsafe_function::{
    ThreadSafeCallContext, ThreadsafeFunction, ThreadsafeFunctionCallMode,
};
use napi::{Env, JsFunction, JsString};
use napi_derive::napi;

use crate::utf8::Utf8Stream;
use crate::PtySpawnOptions;

const EXIT_DRAIN_GRACE: Duration = Duration::from_millis(200);

struct OwnedFd(libc::c_int);

impl OwnedFd {
    fn new(fd: libc::c_int) -> Option<Self> {
        if fd >= 0 {
            Some(Self(fd))
        } else {
            None
        }
    }

    fn raw(&self) -> libc::c_int {
        self.0
    }
}

impl Drop for OwnedFd {
    fn drop(&mut self) {
        if self.0 >= 0 {
            unsafe {
                libc::close(self.0);
            }
        }
    }
}

struct Shared {
    pid: libc::pid_t,
    master_ctl: Mutex<Option<OwnedFd>>,
    wake_write: OwnedFd,
    pending_write: Mutex<Vec<u8>>,
    exit_code: Mutex<Option<i32>>,
    exited: AtomicBool,
    killed: AtomicBool,
}

impl Shared {
    fn wake(&self) {
        let byte: u8 = 1;
        unsafe {
            libc::write(
                self.wake_write.raw(),
                &byte as *const u8 as *const libc::c_void,
                1,
            );
        }
    }

    fn enqueue_write(&self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        {
            let mut queue = self
                .pending_write
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            queue.extend_from_slice(bytes);
        }
        self.wake();
    }
}

#[napi]
pub struct PtySession {
    pid: u32,
    shared: Arc<Shared>,
}

#[napi]
impl PtySession {
    #[napi(getter)]
    pub fn pid(&self) -> u32 {
        self.pid
    }

    #[napi]
    pub fn write(&self, data: String) {
        if self.shared.exited.load(Ordering::SeqCst) {
            return;
        }
        self.shared.enqueue_write(data.as_bytes());
    }

    #[napi]
    pub fn resize(&self, cols: u32, rows: u32) {
        if cols == 0 || rows == 0 || cols > u16::MAX as u32 || rows > u16::MAX as u32 {
            return;
        }
        let guard = self
            .shared
            .master_ctl
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(fd) = guard.as_ref() else {
            return;
        };
        let size = libc::winsize {
            ws_row: rows as u16,
            ws_col: cols as u16,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        unsafe {
            libc::ioctl(fd.raw(), libc::TIOCSWINSZ, &size);
        }
    }

    #[napi]
    pub fn kill(&self) {
        self.shared.killed.store(true, Ordering::SeqCst);
        if !self.shared.exited.load(Ordering::SeqCst) {
            // node-pty's kill() sends SIGHUP to the direct child; terminal.ts
            // already sends SIGKILL to the process group before calling this.
            unsafe {
                libc::kill(self.shared.pid, libc::SIGHUP);
            }
        }
        self.shared
            .pending_write
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.shared.wake();
    }
}

#[napi(js_name = "spawnPty")]
pub fn spawn_pty(
    env: Env,
    file: String,
    args: Vec<String>,
    options: PtySpawnOptions,
    on_data: JsFunction,
    on_exit: JsFunction,
) -> napi::Result<PtySession> {
    if options.cols == 0
        || options.rows == 0
        || options.cols > u16::MAX as u32
        || options.rows > u16::MAX as u32
    {
        return Err(napi::Error::from_reason("invalid terminal dimensions"));
    }

    let data_tsfn: ThreadsafeFunction<String> = env.create_threadsafe_function(
        &on_data,
        0,
        |ctx: ThreadSafeCallContext<String>| -> napi::Result<Vec<JsString>> {
            let value = ctx.env.create_string(&ctx.value)?;
            Ok(vec![value])
        },
    )?;
    let exit_tsfn: ThreadsafeFunction<i32> = env.create_threadsafe_function(
        &on_exit,
        0,
        |ctx: ThreadSafeCallContext<i32>| -> napi::Result<Vec<napi::JsNumber>> {
            let value = ctx.env.create_int32(ctx.value)?;
            Ok(vec![value])
        },
    )?;

    let spawned = spawn_backend(&options, &file, &args)
        .map_err(napi::Error::from_reason)?;
    let pid = spawned.pid;
    let master = spawned.master;

    // Duplicate the master for write/ioctl from the main thread while the
    // reader thread owns the original fd. Both share file status flags.
    if let Err(err) = set_nonblocking(master) {
        unsafe {
            libc::close(master);
            libc::kill(pid, libc::SIGKILL);
        }
        return Err(napi::Error::from_reason(err));
    }
    let ctl = unsafe { libc::dup(master) };
    let Some(ctl) = OwnedFd::new(ctl) else {
        let err = io::Error::last_os_error();
        unsafe {
            libc::close(master);
            libc::kill(pid, libc::SIGKILL);
        }
        return Err(napi::Error::from_reason(format!(
            "dup(master) failed: {err}"
        )));
    };
    let _ = set_cloexec(ctl.raw());

    let (wake_read, wake_write) = match create_wake_pipe() {
        Ok(pair) => pair,
        Err(err) => {
            unsafe {
                libc::close(master);
                libc::kill(pid, libc::SIGKILL);
            }
            return Err(napi::Error::from_reason(err));
        }
    };

    let shared = Arc::new(Shared {
        pid,
        master_ctl: Mutex::new(Some(ctl)),
        wake_write,
        pending_write: Mutex::new(Vec::new()),
        exit_code: Mutex::new(None),
        exited: AtomicBool::new(false),
        killed: AtomicBool::new(false),
    });

    // Wait thread: reap the child, record the mapped exit code, wake the reader.
    let wait_shared = Arc::clone(&shared);
    thread::spawn(move || {
        let mut status: libc::c_int = 0;
        let exit_code = loop {
            let result = unsafe { libc::waitpid(pid, &mut status, 0) };
            if result == -1 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                break 1;
            }
            if result == pid {
                break if libc::WIFEXITED(status) {
                    libc::WEXITSTATUS(status)
                } else if libc::WIFSIGNALED(status) {
                    128 + libc::WTERMSIG(status)
                } else {
                    1
                };
            }
        };
        *wait_shared
            .exit_code
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(exit_code);
        wait_shared.exited.store(true, Ordering::SeqCst);
        wait_shared.wake();
    });

    // Reader thread: poll master + wake pipe, drain output, flush pending input,
    // then emit onExit after EOF or the short drain grace.
    let read_shared = Arc::clone(&shared);
    thread::spawn(move || {
        let mut decoder = Utf8Stream::new();
        let mut buffer = [0u8; 8192];
        let mut drain_deadline: Option<Instant> = None;
        let master = master;
        let wake_fd = wake_read.raw();

        loop {
            let master_events = {
                let queue = read_shared
                    .pending_write
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if queue.is_empty() {
                    libc::POLLIN
                } else {
                    libc::POLLIN | libc::POLLOUT
                }
            };
            let mut poll_fds = [
                libc::pollfd {
                    fd: master,
                    events: master_events,
                    revents: 0,
                },
                libc::pollfd {
                    fd: wake_fd,
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            let timeout_ms: libc::c_int = match drain_deadline {
                Some(deadline) => {
                    let now = Instant::now();
                    if now >= deadline {
                        break;
                    }
                    (deadline - now).as_millis().clamp(1, 50) as libc::c_int
                }
                None => -1,
            };
            let ready = unsafe { libc::poll(poll_fds.as_mut_ptr(), 2, timeout_ms) };
            if ready < 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() == Some(libc::EINTR) {
                    continue;
                }
                break;
            }
            if ready == 0 {
                continue;
            }

            if poll_fds[1].revents & libc::POLLIN != 0 {
                let mut drain = [0u8; 64];
                loop {
                    let n = unsafe {
                        libc::read(
                            wake_fd,
                            drain.as_mut_ptr() as *mut libc::c_void,
                            drain.len(),
                        )
                    };
                    if n <= 0 {
                        break;
                    }
                }
                if (read_shared.exited.load(Ordering::SeqCst)
                    || read_shared.killed.load(Ordering::SeqCst))
                    && drain_deadline.is_none()
                {
                    drain_deadline = Some(Instant::now() + EXIT_DRAIN_GRACE);
                }
            }

            let master_revents = poll_fds[0].revents;
            if master_revents & libc::POLLOUT != 0 {
                flush_pending_writes(&read_shared, master);
            }
            if master_revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
                let n = unsafe {
                    libc::read(
                        master,
                        buffer.as_mut_ptr() as *mut libc::c_void,
                        buffer.len(),
                    )
                };
                if n > 0 {
                    let text = decoder.push(&buffer[..n as usize]);
                    if !text.is_empty() {
                        let _ = data_tsfn.call(Ok(text), ThreadsafeFunctionCallMode::NonBlocking);
                    }
                } else if n == 0 {
                    break;
                } else {
                    let err = io::Error::last_os_error();
                    let code = err.raw_os_error().unwrap_or(0);
                    if code == libc::EINTR || code == libc::EAGAIN || code == libc::EWOULDBLOCK {
                        continue;
                    }
                    // EIO (Linux) or another fatal PTY error = EOF.
                    break;
                }
            }
            if master_revents & libc::POLLNVAL != 0 {
                break;
            }
        }

        let tail = decoder.finish();
        if !tail.is_empty() {
            let _ = data_tsfn.call(Ok(tail), ThreadsafeFunctionCallMode::NonBlocking);
        }
        // Close the reader's master and the control duplicate.
        unsafe {
            libc::close(master);
        }
        read_shared
            .master_ctl
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();

        let mut exit_code = 0i32;
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if let Some(code) = *read_shared
                .exit_code
                .lock()
                .unwrap_or_else(|e| e.into_inner())
            {
                exit_code = code;
                break;
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(1));
        }
        let _ = exit_tsfn.call(Ok(exit_code), ThreadsafeFunctionCallMode::NonBlocking);
    });

    Ok(PtySession {
        pid: pid as u32,
        shared,
    })
}

fn flush_pending_writes(shared: &Shared, master: libc::c_int) {
    let mut queue = shared
        .pending_write
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    while !queue.is_empty() {
        let n = unsafe {
            libc::write(
                master,
                queue.as_ptr() as *const libc::c_void,
                queue.len(),
            )
        };
        if n > 0 {
            queue.drain(..n as usize);
            continue;
        }
        let err = io::Error::last_os_error();
        let code = err.raw_os_error().unwrap_or(0);
        if code == libc::EINTR {
            continue;
        }
        // EAGAIN/EWOULDBLOCK: wait for the next POLLOUT.
        break;
    }
}

fn create_wake_pipe() -> Result<(OwnedFd, OwnedFd), String> {
    #[cfg(target_os = "linux")]
    {
        let mut fds = [0i32; 2];
        let rc = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) };
        if rc != 0 {
            return Err(format!("pipe2 failed: {}", io::Error::last_os_error()));
        }
        let read = OwnedFd::new(fds[0]).ok_or_else(|| "pipe2 returned invalid read fd".to_string())?;
        let write =
            OwnedFd::new(fds[1]).ok_or_else(|| "pipe2 returned invalid write fd".to_string())?;
        return Ok((read, write));
    }
    #[cfg(not(target_os = "linux"))]
    {
        let mut fds = [0i32; 2];
        let rc = unsafe { libc::pipe(fds.as_mut_ptr()) };
        if rc != 0 {
            return Err(format!("pipe failed: {}", io::Error::last_os_error()));
        }
        let read = OwnedFd::new(fds[0]).ok_or_else(|| "pipe returned invalid read fd".to_string())?;
        let write =
            OwnedFd::new(fds[1]).ok_or_else(|| "pipe returned invalid write fd".to_string())?;
        set_cloexec(read.raw())?;
        set_cloexec(write.raw())?;
        set_nonblocking(read.raw())?;
        set_nonblocking(write.raw())?;
        Ok((read, write))
    }
}

fn set_nonblocking(fd: libc::c_int) -> Result<(), String> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(format!("fcntl(F_GETFL) failed: {}", io::Error::last_os_error()));
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(format!("fcntl(F_SETFL) failed: {}", io::Error::last_os_error()));
    }
    Ok(())
}

fn set_cloexec(fd: libc::c_int) -> Result<(), String> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(format!("fcntl(F_GETFD) failed: {}", io::Error::last_os_error()));
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
        return Err(format!("fcntl(F_SETFD) failed: {}", io::Error::last_os_error()));
    }
    Ok(())
}

struct SpawnedProcess {
    pid: libc::pid_t,
    master: libc::c_int,
}

fn default_termios(utf8: bool) -> libc::termios {
    let mut term: libc::termios = unsafe { std::mem::zeroed() };
    let mut iflag = libc::ICRNL | libc::IXON | libc::IXANY | libc::IMAXBEL | libc::BRKINT;
    if utf8 {
        iflag |= libc::IUTF8;
    }
    term.c_iflag = iflag;
    term.c_oflag = libc::OPOST | libc::ONLCR;
    term.c_cflag = libc::CREAD | libc::CS8 | libc::HUPCL;
    term.c_lflag = libc::ICANON
        | libc::ISIG
        | libc::IEXTEN
        | libc::ECHO
        | libc::ECHOE
        | libc::ECHOK
        | libc::ECHOKE
        | libc::ECHOCTL;
    let cc = &mut term.c_cc;
    cc[libc::VEOF as usize] = 4;
    cc[libc::VEOL as usize] = 0xff;
    cc[libc::VEOL2 as usize] = 0xff;
    cc[libc::VERASE as usize] = 0x7f;
    cc[libc::VWERASE as usize] = 23;
    cc[libc::VKILL as usize] = 21;
    cc[libc::VREPRINT as usize] = 18;
    cc[libc::VINTR as usize] = 3;
    cc[libc::VQUIT as usize] = 0x1c;
    cc[libc::VSUSP as usize] = 26;
    cc[libc::VSTART as usize] = 17;
    cc[libc::VSTOP as usize] = 19;
    cc[libc::VLNEXT as usize] = 22;
    cc[libc::VDISCARD as usize] = 15;
    cc[libc::VMIN as usize] = 1;
    cc[libc::VTIME as usize] = 0;
    #[cfg(target_os = "macos")]
    {
        cc[libc::VDSUSP as usize] = 25;
        cc[libc::VSTATUS as usize] = 20;
    }
    unsafe {
        libc::cfsetispeed(&mut term, libc::B38400);
        libc::cfsetospeed(&mut term, libc::B38400);
    }
    term
}

fn build_env(options: &PtySpawnOptions) -> Result<(Vec<CString>, Vec<*mut libc::c_char>), String> {
    let mut entries: Vec<(String, String)> = Vec::new();
    for entry in &options.env {
        if let Some((key, value)) = entry.split_once('=') {
            if key == "PWD" || key == "TERM" {
                continue;
            }
            entries.push((key.to_string(), value.to_string()));
        }
    }
    entries.push(("PWD".to_string(), options.cwd.clone()));
    let term_name = if options.name.is_empty() {
        options
            .env
            .iter()
            .find_map(|e| e.strip_prefix("TERM="))
            .filter(|v| !v.is_empty())
            .unwrap_or("xterm")
            .to_string()
    } else {
        options.name.clone()
    };
    entries.push(("TERM".to_string(), term_name));

    let mut cstrings = Vec::with_capacity(entries.len());
    for (key, value) in entries {
        let line = format!("{key}={value}");
        if line.as_bytes().contains(&0) {
            return Err("environment entry contains NUL".to_string());
        }
        cstrings.push(CString::new(line.as_bytes()).map_err(|e| e.to_string())?);
    }
    let mut ptrs: Vec<*mut libc::c_char> = cstrings.iter().map(|c| c.as_ptr() as *mut _).collect();
    ptrs.push(null_mut());
    Ok((cstrings, ptrs))
}

fn build_argv(file: &str, args: &[String]) -> Result<(Vec<CString>, Vec<*mut libc::c_char>), String> {
    if file.as_bytes().contains(&0) {
        return Err("program path contains NUL".to_string());
    }
    let mut cstrings = Vec::with_capacity(args.len() + 1);
    cstrings.push(CString::new(file.as_bytes()).map_err(|e| e.to_string())?);
    for arg in args {
        if arg.as_bytes().contains(&0) {
            return Err("argument contains NUL".to_string());
        }
        cstrings.push(CString::new(arg.as_bytes()).map_err(|e| e.to_string())?);
    }
    let mut ptrs: Vec<*mut libc::c_char> = cstrings.iter().map(|c| c.as_ptr() as *mut _).collect();
    ptrs.push(null_mut());
    Ok((cstrings, ptrs))
}

fn spawn_backend(
    options: &PtySpawnOptions,
    file: &str,
    args: &[String],
) -> Result<SpawnedProcess, String> {
    if file.as_bytes().contains(&0) || options.cwd.as_bytes().contains(&0) {
        return Err("path contains NUL".to_string());
    }
    let cwd = CString::new(options.cwd.as_bytes()).map_err(|e| e.to_string())?;
    let (_env_cstrings, env_ptrs) = build_env(options)?;
    let (_argv_cstrings, _argv_ptrs) = build_argv(file, args)?;
    let termios = default_termios(true);
    let winsize = libc::winsize {
        ws_row: options.rows as u16,
        ws_col: options.cols as u16,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };

    #[cfg(target_os = "linux")]
    {
        spawn_linux(&cwd, &_argv_ptrs, &env_ptrs, &termios, &winsize)
    }
    #[cfg(target_os = "macos")]
    {
        spawn_macos(options, &cwd, file, args, &env_ptrs, &termios, &winsize)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (cwd, env_ptrs, argv_ptrs, termios, winsize);
        Err("native PTY is only supported on Linux and macOS".to_string())
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;

    extern "C" {
        static mut environ: *mut *mut libc::c_char;
    }

    unsafe fn reset_signal_handlers() {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = libc::SIG_DFL;
        action.sa_flags = 0;
        libc::sigemptyset(&mut action.sa_mask);
        for sig in 1..65 {
            libc::sigaction(sig, &action, std::ptr::null_mut());
        }
    }

    unsafe fn close_inherited_fds() {
        #[cfg(target_env = "gnu")]
        {
            let result = libc::syscall(
                libc::SYS_close_range,
                3 as libc::c_long,
                u32::MAX as libc::c_long,
                2 as libc::c_long,
            );
            if result == 0 {
                return;
            }
        }
        let mut fd = 3;
        loop {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            if flags == -1 {
                if fd > 15 {
                    break;
                }
            } else {
                libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
            }
            fd += 1;
            if fd > 65_536 {
                break;
            }
        }
    }

    unsafe fn child_exec(
        cwd: *const libc::c_char,
        file: *const libc::c_char,
        argv: *const *mut libc::c_char,
        envp: *mut *mut libc::c_char,
    ) -> ! {
        if libc::chdir(cwd) != 0 {
            libc::_exit(1);
        }
        close_inherited_fds();
        let old_environ = environ;
        environ = envp;
        libc::execvp(file, argv as *const *const libc::c_char);
        environ = old_environ;
        libc::_exit(127);
    }

    pub fn spawn_linux(
        cwd: &CString,
        argv: &[*mut libc::c_char],
        envp: &[*mut libc::c_char],
        termios: &libc::termios,
        winsize: &libc::winsize,
    ) -> Result<SpawnedProcess, String> {
        let mut master: libc::c_int = -1;
        let mut newmask: libc::sigset_t = unsafe { std::mem::zeroed() };
        let mut oldmask: libc::sigset_t = unsafe { std::mem::zeroed() };
        unsafe {
            libc::sigfillset(&mut newmask);
            libc::pthread_sigmask(libc::SIG_SETMASK, &newmask, &mut oldmask);
            let pid = libc::forkpty(
                &mut master,
                std::ptr::null_mut(),
                termios as *const libc::termios as *mut libc::termios,
                winsize as *const libc::winsize as *mut libc::winsize,
            );
            if pid == 0 {
                reset_signal_handlers();
            }
            libc::pthread_sigmask(libc::SIG_SETMASK, &oldmask, std::ptr::null_mut());
            if pid < 0 {
                return Err(format!("forkpty failed: {}", io::Error::last_os_error()));
            }
            if pid == 0 {
                child_exec(cwd.as_ptr(), argv[0], argv.as_ptr(), envp.as_ptr() as *mut _);
            }
            Ok(SpawnedProcess { pid, master })
        }
    }
}

#[cfg(target_os = "linux")]
use linux::spawn_linux;

#[cfg(target_os = "macos")]
mod macos {
    use super::*;

    static PTSNAME_LOCK: Mutex<()> = Mutex::new(());

    const POSIX_SPAWN_SETSID_FLAG: libc::c_int = 0x0400;

    pub fn spawn_macos(
        options: &PtySpawnOptions,
        cwd: &CString,
        file: &str,
        args: &[String],
        envp: &[*mut libc::c_char],
        termios: &libc::termios,
        winsize: &libc::winsize,
    ) -> Result<SpawnedProcess, String> {
        let helper = options
            .helperPath
            .as_deref()
            .filter(|p| !p.is_empty())
            .ok_or_else(|| "native pty macOS helperPath is missing".to_string())?;
        if helper.as_bytes().contains(&0) {
            return Err("helperPath contains NUL".to_string());
        }
        if file.as_bytes().contains(&0) {
            return Err("program path contains NUL".to_string());
        }
        let helper_c = CString::new(helper.as_bytes()).map_err(|e| e.to_string())?;

        // Helper argv: helper, cwd, file, args..., NULL.
        let mut helper_cstrings: Vec<CString> = Vec::with_capacity(args.len() + 3);
        helper_cstrings.push(CString::new(helper.as_bytes()).map_err(|e| e.to_string())?);
        helper_cstrings.push(cwd.clone());
        helper_cstrings.push(CString::new(file.as_bytes()).map_err(|e| e.to_string())?);
        for arg in args {
            if arg.as_bytes().contains(&0) {
                return Err("argument contains NUL".to_string());
            }
            helper_cstrings.push(CString::new(arg.as_bytes()).map_err(|e| e.to_string())?);
        }
        let mut helper_argv: Vec<*mut libc::c_char> =
            helper_cstrings.iter().map(|c| c.as_ptr() as *mut _).collect();
        helper_argv.push(null_mut());

        let master = unsafe { libc::posix_openpt(libc::O_RDWR) };
        let Some(master_fd) = OwnedFd::new(master) else {
            return Err(format!("posix_openpt failed: {}", io::Error::last_os_error()));
        };
        if unsafe { libc::grantpt(master_fd.raw()) } != 0 {
            return Err(format!("grantpt failed: {}", io::Error::last_os_error()));
        }
        if unsafe { libc::unlockpt(master_fd.raw()) } != 0 {
            return Err(format!("unlockpt failed: {}", io::Error::last_os_error()));
        }
        let slave_path = {
            let _guard = PTSNAME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let ptr = unsafe { libc::ptsname(master_fd.raw()) };
            if ptr.is_null() {
                return Err(format!("ptsname failed: {}", io::Error::last_os_error()));
            }
            unsafe { CStr::from_ptr(ptr) }.to_owned()
        };
        let slave = unsafe {
            libc::open(
                slave_path.as_ptr(),
                libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC,
            )
        };
        let Some(slave_fd) = OwnedFd::new(slave) else {
            return Err(format!("open slave pty failed: {}", io::Error::last_os_error()));
        };
        if unsafe { libc::tcsetattr(slave_fd.raw(), libc::TCSANOW, termios) } != 0 {
            return Err(format!("tcsetattr failed: {}", io::Error::last_os_error()));
        }
        if unsafe {
            libc::ioctl(
                slave_fd.raw(),
                libc::TIOCSWINSZ,
                winsize as *const libc::winsize,
            )
        } != 0
        {
            return Err(format!("ioctl(TIOCSWINSZ) failed: {}", io::Error::last_os_error()));
        }

        let mut actions: libc::posix_spawn_file_actions_t = null_mut();
        let mut attrs: libc::posix_spawnattr_t = null_mut();
        let mut pid: libc::pid_t = 0;

        let result: Result<(), String> = (|| {
            let mut rc = unsafe { libc::posix_spawn_file_actions_init(&mut actions) };
            if rc != 0 {
                return Err(format!(
                    "posix_spawn_file_actions_init failed: {}",
                    io::Error::from_raw_os_error(rc)
                ));
            }
            for target in [libc::STDIN_FILENO, libc::STDOUT_FILENO, libc::STDERR_FILENO] {
                rc = unsafe {
                    libc::posix_spawn_file_actions_adddup2(&mut actions, slave_fd.raw(), target)
                };
                if rc != 0 {
                    return Err(format!(
                        "posix_spawn_file_actions_adddup2 failed: {}",
                        io::Error::from_raw_os_error(rc)
                    ));
                }
            }
            rc = unsafe {
                libc::posix_spawn_file_actions_addclose(&mut actions, slave_fd.raw())
            };
            if rc != 0 {
                return Err(format!(
                    "posix_spawn_file_actions_addclose failed: {}",
                    io::Error::from_raw_os_error(rc)
                ));
            }
            rc = unsafe {
                libc::posix_spawn_file_actions_addclose(&mut actions, master_fd.raw())
            };
            if rc != 0 {
                return Err(format!(
                    "posix_spawn_file_actions_addclose(master) failed: {}",
                    io::Error::from_raw_os_error(rc)
                ));
            }

            rc = unsafe { libc::posix_spawnattr_init(&mut attrs) };
            if rc != 0 {
                return Err(format!(
                    "posix_spawnattr_init failed: {}",
                    io::Error::from_raw_os_error(rc)
                ));
            }
            let flags: libc::c_int = libc::POSIX_SPAWN_CLOEXEC_DEFAULT
                | libc::POSIX_SPAWN_SETSIGDEF
                | libc::POSIX_SPAWN_SETSIGMASK
                | POSIX_SPAWN_SETSID_FLAG;
            rc = unsafe { libc::posix_spawnattr_setflags(&mut attrs, flags as libc::c_short) };
            if rc != 0 {
                return Err(format!(
                    "posix_spawnattr_setflags failed: {}",
                    io::Error::from_raw_os_error(rc)
                ));
            }
            let mut sigdefault: libc::sigset_t = unsafe { std::mem::zeroed() };
            unsafe { libc::sigfillset(&mut sigdefault) };
            rc = unsafe { libc::posix_spawnattr_setsigdefault(&mut attrs, &sigdefault) };
            if rc != 0 {
                return Err(format!(
                    "posix_spawnattr_setsigdefault failed: {}",
                    io::Error::from_raw_os_error(rc)
                ));
            }
            let mut sigmask: libc::sigset_t = unsafe { std::mem::zeroed() };
            unsafe { libc::sigemptyset(&mut sigmask) };
            rc = unsafe { libc::posix_spawnattr_setsigmask(&mut attrs, &sigmask) };
            if rc != 0 {
                return Err(format!(
                    "posix_spawnattr_setsigmask failed: {}",
                    io::Error::from_raw_os_error(rc)
                ));
            }

            let rc = unsafe {
                libc::posix_spawn(
                    &mut pid,
                    helper_c.as_ptr(),
                    &actions,
                    &attrs,
                    helper_argv.as_ptr(),
                    envp.as_ptr(),
                )
            };
            if rc != 0 {
                return Err(format!(
                    "posix_spawn failed: {}",
                    io::Error::from_raw_os_error(rc)
                ));
            }
            Ok(())
        })();

        if !attrs.is_null() {
            unsafe {
                libc::posix_spawnattr_destroy(&mut attrs);
            }
        }
        if !actions.is_null() {
            unsafe {
                libc::posix_spawn_file_actions_destroy(&mut actions);
            }
        }
        if let Err(err) = result {
            // OwnedFd drops close master/slave.
            return Err(err);
        }
        let master_raw = master_fd.raw();
        std::mem::forget(master_fd);
        drop(slave_fd);
        Ok(SpawnedProcess {
            pid,
            master: master_raw,
        })
    }
}

#[cfg(target_os = "macos")]
use macos::spawn_macos;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_termios_has_expected_echo_and_control_chars() {
        let term = default_termios(true);
        assert!(term.c_lflag & libc::ECHO != 0);
        assert!(term.c_lflag & libc::ICANON != 0);
        assert!(term.c_lflag & libc::ISIG != 0);
        assert_eq!(term.c_cc[libc::VEOF as usize], 4);
        assert_eq!(term.c_cc[libc::VERASE as usize], 0x7f);
        assert_eq!(term.c_cc[libc::VINTR as usize], 3);
    }
}
