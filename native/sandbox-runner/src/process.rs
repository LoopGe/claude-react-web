use std::ffi::c_void;
use std::ptr::null;

use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JobObjectExtendedLimitInformation,
};
use windows_sys::Win32::System::Console::GetStdHandle;
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, GetExitCodeProcess, ResumeThread, TerminateProcess,
    WaitForSingleObject, PROCESS_INFORMATION, STARTUPINFOW,
};

use crate::win::{wide, OwnedHandle, WResult, WinError};

const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
const STARTF_USESHOWWINDOW: u32 = 0x0000_0001;
const HANDLE_FLAG_INHERIT: u32 = 0x1;
const INFINITE: u32 = 0xFFFF_FFFF;
const CREATE_SUSPENDED: u32 = 0x4;
const STD_INPUT_HANDLE: u32 = (-10i32) as u32;
const STD_OUTPUT_HANDLE: u32 = (-11i32) as u32;
const STD_ERROR_HANDLE: u32 = (-12i32) as u32;
const WAIT_FAILED: u32 = 0xFFFF_FFFF;

/// Quote one argument according to CommandLineToArgvW parsing.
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
    let mut parts: Vec<String> = Vec::with_capacity(args.len() + 1);
    parts.push(quote_arg(program));
    for arg in args {
        parts.push(quote_arg(arg));
    }
    parts.join(" ")
}

fn create_kill_on_close_job() -> WResult<OwnedHandle> {
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() || job == INVALID_HANDLE_VALUE {
        return Err(WinError::last("CreateJobObjectW", ""));
    }
    let job = OwnedHandle::from_raw(job).expect("valid job handle");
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

fn get_std_handle(selector: u32, label: &str) -> WResult<HANDLE> {
    let handle = unsafe { GetStdHandle(selector) };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        Err(WinError::last("GetStdHandle", format!("null {label} handle")))
    } else {
        Ok(handle)
    }
}

struct InheritReset(Vec<HANDLE>);

impl InheritReset {
    fn restore(&mut self) {
        for handle in self.0.drain(..) {
            unsafe {
                windows_sys::Win32::Foundation::SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}

impl Drop for InheritReset {
    fn drop(&mut self) {
        self.restore();
    }
}

/// Spawn the command under the restricted token with inherited stdio and a
/// kill-on-close Job, then wait for its exit code. Mirrors spawnInheritedJobProcess.
pub fn spawn_inherited_child(token: HANDLE, command: &str, args: &[String]) -> WResult<u32> {
    let job = create_kill_on_close_job()?;
    let stdin = get_std_handle(STD_INPUT_HANDLE, "stdin")?;
    let stdout = get_std_handle(STD_OUTPUT_HANDLE, "stdout")?;
    let stderr = get_std_handle(STD_ERROR_HANDLE, "stderr")?;
    let mut reset = InheritReset(Vec::new());
    for (handle, label) in [(stdin, "stdin"), (stdout, "stdout"), (stderr, "stderr")] {
        if unsafe {
            windows_sys::Win32::Foundation::SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)
        } == 0
        {
            return Err(WinError::last(
                "SetHandleInformation",
                format!("{label} (enable inherit)"),
            ));
        }
        reset.0.push(handle);
    }

    let cwd = std::env::current_dir()
        .map_err(|err| WinError::plain("current_dir", err.to_string()))?;
    let cwd_string = cwd.to_string_lossy().into_owned();
    let cwd_w = wide(&cwd_string);
    let mut command_line = wide(&build_command_line(command, args));
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    startup.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    startup.wShowWindow = 0;
    startup.hStdInput = stdin;
    startup.hStdOutput = stdout;
    startup.hStdError = stderr;
    let mut process_info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };

    let created = unsafe {
        CreateProcessAsUserW(
            token,
            null(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_SUSPENDED,
            null(),
            cwd_w.as_ptr(),
            &startup,
            &mut process_info,
        )
    };
    let create_error = if created == 0 {
        Some(WinError::last(
            "CreateProcessAsUserW",
            format!("command: {command}, cwd: {cwd_string}"),
        ))
    } else {
        None
    };
    reset.restore();
    if let Some(err) = create_error {
        return Err(err);
    }

    if process_info.hProcess.is_null() || process_info.hThread.is_null() {
        if !process_info.hProcess.is_null() {
            unsafe {
                TerminateProcess(process_info.hProcess, 1);
            }
        }
        if !process_info.hProcess.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(process_info.hProcess);
            }
        }
        if !process_info.hThread.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(process_info.hThread);
            }
        }
        return Err(WinError::plain(
            "CreateProcessAsUserW",
            format!(
                "succeeded but returned null process/thread handles (pid {})",
                process_info.dwProcessId
            ),
        ));
    }
    let process = OwnedHandle::from_raw(process_info.hProcess).expect("valid process handle");
    let thread = OwnedHandle::from_raw(process_info.hThread).expect("valid thread handle");

    if unsafe { AssignProcessToJobObject(job.raw(), process.raw()) } == 0 {
        let err = WinError::last(
            "AssignProcessToJobObject",
            format!("pid {}", process_info.dwProcessId),
        );
        unsafe {
            TerminateProcess(process.raw(), 1);
        }
        return Err(err);
    }
    if unsafe { ResumeThread(thread.raw()) } == WAIT_FAILED {
        let err = WinError::last("ResumeThread", format!("pid {}", process_info.dwProcessId));
        unsafe {
            TerminateProcess(process.raw(), 1);
        }
        return Err(err);
    }
    drop(thread);

    let wait_result = unsafe { WaitForSingleObject(process.raw(), INFINITE) };
    if wait_result == WAIT_FAILED {
        return Err(WinError::last("WaitForSingleObject", ""));
    }
    let mut exit_code: u32 = 0;
    if unsafe { GetExitCodeProcess(process.raw(), &mut exit_code) } == 0 {
        return Err(WinError::last("GetExitCodeProcess", ""));
    }
    drop(process);
    // Closing the kill-on-close job terminates any leftover descendants once
    // the direct child has exited (strict settle).
    job.close()?;
    Ok(exit_code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quote_arg_matches_command_line_to_argv_rules() {
        assert_eq!(quote_arg(""), "\"\"");
        assert_eq!(quote_arg("plain"), "plain");
        assert_eq!(quote_arg("hello world"), "\"hello world\"");
        assert_eq!(quote_arg("a\"b"), "\"a\\\"b\"");
        assert_eq!(quote_arg("a b\\"), "\"a b\\\\\"");
        assert_eq!(quote_arg("a\\b"), "a\\b");
        assert_eq!(quote_arg("a\\\\\"b c"), "\"a\\\\\\\\\\\"b c\"");
    }

    #[test]
    fn build_command_line_joins_quoted_program_and_args() {
        let args = vec!["-NoProfile".to_string(), "Write-Output 'hi there'".to_string()];
        assert_eq!(
            build_command_line("powershell.exe", &args),
            "powershell.exe -NoProfile \"Write-Output 'hi there'\""
        );
    }
}
