// Native Windows ConPTY backend for claude-react-web.
//
// Replaces node-pty on Windows with a direct CreatePseudoConsole +
// STARTUPINFOEX(PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE) spawn. The TS wrapper
// keeps the terminal state machine, xterm headless screen, persistence and
// the screen == seq invariant; this addon only owns the PTY and process:
//   - spawnPty(file, args, { cwd, env, cols, rows, name }, onData, onExit)
//   - PtySession { pid, write, resize, kill }
//
// Threadsafe functions follow napi-rs's CalleeHandled convention: the JS
// callbacks receive (error, value). onData delivers UTF-8 decoded chunks in
// order; onExit fires after output has drained and carries the 32-bit exit code.
//
// Non-Windows builds export an unavailable stub so `npm run build:native` can
// stay cross-platform while the TS layer falls back to node-pty.

#[cfg(windows)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(windows)]
use std::sync::{Arc, Mutex};
#[cfg(windows)]
use std::thread;
#[cfg(windows)]
use std::time::Duration;

#[cfg(windows)]
use napi::threadsafe_function::{
    ThreadSafeCallContext, ThreadsafeFunction, ThreadsafeFunctionCallMode,
};
#[cfg(windows)]
use napi::{Env, JsFunction, JsString};
use napi_derive::napi;

#[napi(object)]
pub struct PtySpawnOptions {
    pub cwd: String,
    pub env: Vec<String>,
    pub cols: u32,
    pub rows: u32,
    pub name: String,
}

#[cfg(not(windows))]
#[napi]
pub struct PtySession {
    pid: u32,
}

#[cfg(not(windows))]
#[napi]
impl PtySession {
    #[napi(getter)]
    pub fn pid(&self) -> u32 {
        self.pid
    }
    #[napi]
    pub fn write(&self, _data: String) {}
    #[napi]
    pub fn resize(&self, _cols: u32, _rows: u32) {}
    #[napi]
    pub fn kill(&self) {}
}

#[cfg(not(windows))]
#[napi(js_name = "spawnPty")]
pub fn spawn_pty(
    _file: String,
    _args: Vec<String>,
    _options: PtySpawnOptions,
    _on_data: JsFunction,
    _on_exit: JsFunction,
) -> napi::Result<PtySession> {
    Err(napi::Error::from_reason("native ConPTY is only available on Windows"))
}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{ReadFile, WriteFile};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject, TerminateJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JobObjectExtendedLimitInformation,
    };
    use windows_sys::Win32::System::Pipes::CreatePipe;
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
        InitializeProcThreadAttributeList, UpdateProcThreadAttribute, WaitForSingleObject,
        CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, INFINITE,
        PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, PROCESS_INFORMATION, STARTUPINFOEXW,
    };

    #[derive(Debug)]
    pub struct WinError {
        pub op: &'static str,
        pub code: u32,
        pub detail: String,
    }

    impl WinError {
        pub fn code(op: &'static str, code: u32, detail: impl Into<String>) -> Self {
            Self {
                op,
                code,
                detail: detail.into(),
            }
        }
        pub fn last(op: &'static str, detail: impl Into<String>) -> Self {
            Self::code(op, unsafe { GetLastError() }, detail)
        }
        pub fn plain(op: &'static str, detail: impl Into<String>) -> Self {
            Self::code(op, 0, detail)
        }
    }

    impl std::fmt::Display for WinError {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            if self.code == 0 {
                write!(f, "{}: {}", self.op, self.detail)
            } else {
                write!(f, "{} failed (Win32 {}): {}", self.op, self.code, self.detail)
            }
        }
    }

    pub type WResult<T> = Result<T, WinError>;

    pub fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// Owned kernel handle; kernel handles are usable from any thread.
    pub struct OwnedHandle(HANDLE);
    // SAFETY: kernel HANDLEs are thread-safe; access is synchronized by the
    // surrounding Mutex or by unique ownership moved into a worker thread.
    unsafe impl Send for OwnedHandle {}
    unsafe impl Sync for OwnedHandle {}

    impl OwnedHandle {
        pub fn from_raw(handle: HANDLE) -> Option<Self> {
            if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                None
            } else {
                Some(Self(handle))
            }
        }
        pub fn raw(&self) -> HANDLE {
            self.0
        }
    }

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    pub fn create_pipe() -> WResult<(OwnedHandle, OwnedHandle)> {
        let mut read: HANDLE = null_mut();
        let mut write: HANDLE = null_mut();
        let ok = unsafe { CreatePipe(&mut read, &mut write, null(), 0) };
        if ok == 0 {
            return Err(WinError::last("CreatePipe", ""));
        }
        let read = OwnedHandle::from_raw(read);
        let write = OwnedHandle::from_raw(write);
        match (read, write) {
            (Some(r), Some(w)) => Ok((r, w)),
            _ => Err(WinError::last("CreatePipe", "null pipe handle")),
        }
    }

    pub fn create_kill_on_close_job() -> WResult<OwnedHandle> {
        let job = unsafe { CreateJobObjectW(null(), null()) };
        let job = OwnedHandle::from_raw(job)
            .ok_or_else(|| WinError::last("CreateJobObjectW", ""))?;
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = unsafe {
            SetInformationJobObject(
                job.raw(),
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            return Err(WinError::last("SetInformationJobObject", ""));
        }
        Ok(job)
    }

    pub fn terminate_job(job: &OwnedHandle) {
        unsafe {
            TerminateJobObject(job.raw(), 1);
        }
    }

    pub fn assign_job(job: &OwnedHandle, process: HANDLE) -> bool {
        unsafe { AssignProcessToJobObject(job.raw(), process) != 0 }
    }

    pub struct ProcessHandles {
        pub pid: u32,
        pub process: OwnedHandle,
    }

    pub fn create_process_in_console(
        command: &str,
        args: &[String],
        cwd: &str,
        env_entries: &[String],
        conpty: isize,
    ) -> WResult<ProcessHandles> {
        let mut attrs_size: usize = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut attrs_size);
        }
        let mut attrs_buf = vec![0u8; attrs_size.max(1)];
        let attrs_ptr = attrs_buf.as_mut_ptr() as *mut c_void;
        let init_ok = unsafe {
            InitializeProcThreadAttributeList(attrs_ptr as _, 1, 0, &mut attrs_size)
        };
        if init_ok == 0 {
            return Err(WinError::last("InitializeProcThreadAttributeList", ""));
        }
        // PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE takes the HPCON handle value
        // itself as lpValue (not a pointer to a stack slot holding it).
        let update_ok = unsafe {
            UpdateProcThreadAttribute(
                attrs_ptr as _,
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                conpty as usize as *const c_void,
                std::mem::size_of::<isize>(),
                null_mut(),
                null(),
            )
        };
        if update_ok == 0 {
            let err = WinError::last("UpdateProcThreadAttribute", "PSEUDOCONSOLE");
            unsafe {
                DeleteProcThreadAttributeList(attrs_ptr as _);
            }
            return Err(err);
        }

        let mut env_entries_owned: Vec<String> = env_entries.to_vec();
        env_entries_owned.sort_by(|a, b| {
            let left = a.split('=').next().unwrap_or("").to_uppercase();
            let right = b.split('=').next().unwrap_or("").to_uppercase();
            left.cmp(&right)
        });
        let mut env_block: Vec<u16> = Vec::new();
        for entry in &env_entries_owned {
            env_block.extend(entry.encode_utf16());
            env_block.push(0);
        }
        env_block.push(0);

        let mut command_line = wide(&build_command_line(command, args));
        let cwd_w = wide(cwd);
        let mut startup: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
        startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = 0x0000_0100; // STARTF_USESTDHANDLES (handles stay null; ConPTY supplies them)
        startup.lpAttributeList = attrs_ptr as _;
        let mut info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let created = unsafe {
            CreateProcessW(
                null(),
                command_line.as_mut_ptr(),
                null(),
                null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                env_block.as_ptr() as *const c_void,
                cwd_w.as_ptr(),
                &startup.StartupInfo,
                &mut info,
            )
        };
        let error = if created == 0 {
            Some(WinError::last(
                "CreateProcessW",
                format!("command: {command}, cwd: {cwd}"),
            ))
        } else {
            None
        };
        unsafe {
            DeleteProcThreadAttributeList(attrs_ptr as _);
        }
        if let Some(err) = error {
            return Err(err);
        }
        let process = OwnedHandle::from_raw(info.hProcess)
            .ok_or_else(|| WinError::plain("CreateProcessW", "null process handle"))?;
        if !info.hThread.is_null() && info.hThread != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(info.hThread);
            }
        }
        Ok(ProcessHandles {
            pid: info.dwProcessId,
            process,
        })
    }

    pub fn wait_process(process: &OwnedHandle) -> i32 {
        let wait = unsafe { WaitForSingleObject(process.raw(), INFINITE) };
        let mut code: u32 = 0;
        let ok = wait != 0xFFFF_FFFF && unsafe { GetExitCodeProcess(process.raw(), &mut code) } != 0;
        if ok {
            code as i32
        } else {
            -1
        }
    }

    pub fn read_chunk(handle: HANDLE, buffer: &mut [u8]) -> Option<usize> {
        let mut read: u32 = 0;
        let ok = unsafe {
            ReadFile(
                handle,
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                &mut read,
                null_mut(),
            )
        };
        if ok == 0 || read == 0 {
            None
        } else {
            Some(read as usize)
        }
    }

    pub fn write_bytes(handle: HANDLE, bytes: &[u8]) -> bool {
        let mut written: u32 = 0;
        let ok = unsafe {
            WriteFile(
                handle,
                bytes.as_ptr(),
                bytes.len() as u32,
                &mut written,
                null_mut(),
            )
        };
        ok != 0 && written as usize == bytes.len()
    }

    pub fn quote_arg(argument: &str) -> String {
        if argument.is_empty() {
            return "\"\"".to_string();
        }
        if !argument.chars().any(|c| c == '"' || c.is_whitespace()) {
            return argument.to_string();
        }
        let chars: Vec<char> = argument.chars().collect();
        let mut quoted = String::from("\"");
        let mut index = 0usize;
        while index < chars.len() {
            let mut backslashes = 0usize;
            while index < chars.len() && chars[index] == '\\' {
                backslashes += 1;
                index += 1;
            }
            if index == chars.len() {
                quoted.push_str(&"\\".repeat(backslashes * 2));
            } else if chars[index] == '"' {
                quoted.push_str(&"\\".repeat(backslashes * 2 + 1));
                quoted.push('"');
                index += 1;
            } else {
                quoted.push_str(&"\\".repeat(backslashes));
                quoted.push(chars[index]);
                index += 1;
            }
        }
        quoted.push('"');
        quoted
    }

    pub fn build_command_line(program: &str, args: &[String]) -> String {
        let mut out = String::from(&quote_arg(program));
        for arg in args {
            out.push(' ');
            out.push_str(&quote_arg(arg));
        }
        out
    }
}

#[cfg(windows)]
use windows_sys::Win32::System::Console::{
    ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON,
};
#[cfg(windows)]
use win::{
    assign_job, create_kill_on_close_job, create_pipe, create_process_in_console, read_chunk,
    terminate_job, wait_process, write_bytes, OwnedHandle,
};

/// Incremental UTF-8 decoder preserving multibyte sequences split across reads.
#[cfg(windows)]
struct Utf8Stream {
    pending: Vec<u8>,
}

#[cfg(windows)]
impl Utf8Stream {
    fn new() -> Self {
        Self { pending: Vec::new() }
    }

    fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(text) => {
                    out.push_str(text);
                    self.pending.clear();
                    break;
                }
                Err(err) => {
                    let valid = err.valid_up_to();
                    if valid > 0 {
                        out.push_str(std::str::from_utf8(&self.pending[..valid]).unwrap_or(""));
                    }
                    match err.error_len() {
                        Some(invalid) => {
                            out.push('\u{FFFD}');
                            self.pending.drain(..valid + invalid);
                        }
                        None => {
                            // Incomplete trailing sequence: keep it for the next read.
                            self.pending.drain(..valid);
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    fn finish(&mut self) -> String {
        let text = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        text
    }
}

#[cfg(windows)]
struct Shared {
    conpty: Mutex<Option<HPCON>>,
    input: Mutex<Option<OwnedHandle>>,
    job: Mutex<Option<OwnedHandle>>,
    exit_code: Mutex<Option<i32>>,
    killed: AtomicBool,
}

#[cfg(windows)]
#[napi]
pub struct PtySession {
    pid: u32,
    shared: Arc<Shared>,
}

#[cfg(windows)]
#[napi]
impl PtySession {
    #[napi(getter)]
    pub fn pid(&self) -> u32 {
        self.pid
    }

    #[napi]
    pub fn write(&self, data: String) {
        let guard = self.shared.input.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = guard.as_ref() {
            let _ = write_bytes(handle.raw(), data.as_bytes());
        }
    }

    #[napi]
    pub fn resize(&self, cols: u32, rows: u32) {
        if cols == 0 || rows == 0 || cols > i16::MAX as u32 || rows > i16::MAX as u32 {
            return;
        }
        let guard = self.shared.conpty.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hpc) = *guard {
            let size = COORD {
                X: cols as i16,
                Y: rows as i16,
            };
            unsafe {
                ResizePseudoConsole(hpc, size);
            }
        }
    }

    #[napi]
    pub fn kill(&self) {
        self.shared.killed.store(true, Ordering::SeqCst);
        if let Some(job) = self
            .shared
            .job
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            terminate_job(&job);
            // Dropping the job closes the kill-on-close handle (no-op after terminate).
        }
        let hpc = self
            .shared
            .conpty
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(hpc) = hpc {
            unsafe {
                ClosePseudoConsole(hpc);
            }
        }
        // Close the input write end so ConPTY sees EOF.
        self.shared.input.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
}

#[cfg(windows)]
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
        || options.cols > i16::MAX as u32
        || options.rows > i16::MAX as u32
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

    // Input pipe: ConPTY reads from input_read, we write to input_write.
    let (input_read, input_write) = create_pipe().map_err(|e| napi::Error::from_reason(e.to_string()))?;
    // Output pipe: ConPTY writes to output_write, the reader thread reads output_read.
    let (output_read, output_write) = create_pipe().map_err(|e| napi::Error::from_reason(e.to_string()))?;

    let mut hpc: HPCON = 0;
    let size = COORD {
        X: options.cols as i16,
        Y: options.rows as i16,
    };
    let hr = unsafe { CreatePseudoConsole(size, input_read.raw(), output_write.raw(), 0, &mut hpc) };
    // The implementation closes its copies of the input-read and output-write
    // handles so EOF propagates through the remaining ends.
    drop(input_read);
    drop(output_write);
    if hr < 0 || hpc == 0 {
        return Err(napi::Error::from_reason(format!(
            "CreatePseudoConsole failed (HRESULT 0x{:08x})",
            hr as u32
        )));
    }

    let process = match create_process_in_console(
        &file,
        &args,
        &options.cwd,
        &options.env,
        hpc,
    ) {
        Ok(process) => process,
        Err(err) => {
            unsafe {
                ClosePseudoConsole(hpc);
            }
            return Err(napi::Error::from_reason(err.to_string()));
        }
    };

    let mut job_slot: Option<OwnedHandle> = None;
    if let Ok(job) = create_kill_on_close_job() {
        if assign_job(&job, process.process.raw()) {
            job_slot = Some(job);
        }
    }

    let shared = Arc::new(Shared {
        conpty: Mutex::new(Some(hpc)),
        input: Mutex::new(Some(input_write)),
        job: Mutex::new(job_slot),
        exit_code: Mutex::new(None),
        killed: AtomicBool::new(false),
    });

    // Wait thread: collect the exit code, publish it, then close ConPTY so the
    // output side drains to EOF (the reader thread sends the exit callback).
    let wait_shared = Arc::clone(&shared);
    let process_handle = process.process;
    thread::spawn(move || {
        let exit_code = wait_process(&process_handle);
        *wait_shared
            .exit_code
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(exit_code);
        let hpc = wait_shared
            .conpty
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(hpc) = hpc {
            unsafe {
                ClosePseudoConsole(hpc);
            }
        }
        wait_shared
            .input
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        drop(process_handle);
    });

    // Reader thread: drain ConPTY output, decode UTF-8 incrementally, then
    // emit the exit callback after EOF.
    let read_shared = Arc::clone(&shared);
    thread::spawn(move || {
        let mut decoder = Utf8Stream::new();
        let mut buffer = [0u8; 8192];
        loop {
            match read_chunk(output_read.raw(), &mut buffer) {
                Some(count) => {
                    let text = decoder.push(&buffer[..count]);
                    if !text.is_empty() {
                        let _ = data_tsfn.call(Ok(text), ThreadsafeFunctionCallMode::NonBlocking);
                    }
                }
                None => break,
            }
        }
        let tail = decoder.finish();
        if !tail.is_empty() {
            let _ = data_tsfn.call(Ok(tail), ThreadsafeFunctionCallMode::NonBlocking);
        }
        drop(output_read);
        // The wait thread stores the exit code before closing ConPTY (which
        // lets the reader reach EOF), so it is present or arrives imminently.
        let mut exit_code = 0i32;
        for _ in 0..1000 {
            if let Some(code) = *read_shared
                .exit_code
                .lock()
                .unwrap_or_else(|e| e.into_inner())
            {
                exit_code = code;
                break;
            }
            thread::sleep(Duration::from_millis(1));
        }
        let _ = exit_tsfn.call(Ok(exit_code), ThreadsafeFunctionCallMode::NonBlocking);
    });

    Ok(PtySession {
        pid: process.pid,
        shared,
    })
}

#[cfg(windows)]
#[cfg(test)]
mod tests {
    use super::win::{build_command_line, quote_arg};

    #[test]
    fn quote_arg_matches_command_line_rules() {
        assert_eq!(quote_arg(""), "\"\"");
        assert_eq!(quote_arg("plain"), "plain");
        assert_eq!(quote_arg("a b"), "\"a b\"");
        assert_eq!(quote_arg("a\"b"), "\"a\\\"b\"");
    }

    #[test]
    fn command_line_quotes_program_and_args() {
        assert_eq!(
            build_command_line("cmd.exe", &["/k".to_string(), "echo hi".to_string()]),
            "cmd.exe /k \"echo hi\""
        );
    }
}
