// Native process/local-lock primitives for claude-react-web.
//
// Replaces the host-process koffi FFI in server/win32-job.ts and
// server/file-lease.ts with an in-process N-API addon:
//   - processIdentity(pid): Win32 creation-time identity (decimal 100ns
//     FILETIME ticks), same value/format as the previous koffi binding and
//     PowerShell ToFileTime.
//   - Win32Job: kill-on-close Job Object (CreateJobObjectW +
//     JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, no breakaway), assign/terminate/close
//     all synchronous and idempotent.
//   - KernelLock: cross-process lock backend primitives. Windows named
//     semaphore name/creation/release match the previous koffi implementation;
//     POSIX opens the gate file and issues flock(LOCK_EX | LOCK_NB), closing
//     the fd on release.
//
// The TS wrappers keep all logging, gate-file state-machine behavior, the
// guarded taskkill fallback and child_process spawning. This addon is optional:
// a missing prebuild falls back to the legacy koffi/pidfile implementation.

#![allow(non_snake_case)]

use std::sync::Mutex;

use napi_derive::napi;

#[cfg(windows)]
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, FILETIME, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject, TerminateJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
#[cfg(windows)]
use windows_sys::Win32::System::Registry::{
    RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_NOEXPAND,
    RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    CreateSemaphoreW, GetProcessTimes, OpenProcess, ReleaseSemaphore, WaitForSingleObject,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
};

/// PROCESS_SET_QUOTA | PROCESS_TERMINATE: the access the target process handle
/// needs for AssignProcessToJobObject. Matches the previous koffi constant.
#[cfg(windows)]
const PROCESS_ASSIGN_JOB_ACCESS: u32 = PROCESS_SET_QUOTA | PROCESS_TERMINATE;

/// One kill-on-close Job Object. `handle` is an owned Win32 HANDLE stored as
/// isize (null = closed) so the class stays Send + Sync.
#[napi]
pub struct Win32Job {
    handle: Mutex<Option<isize>>,
}

#[napi]
impl Win32Job {
    #[napi(constructor)]
    pub fn new() -> napi::Result<Self> {
        #[cfg(windows)]
        {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Err(napi::Error::from_reason(format!(
                        "CreateJobObjectW failed (Win32 {})",
                        GetLastError()
                    )));
                }
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    windows_sys::Win32::System::JobObjects::JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    let code = GetLastError();
                    CloseHandle(job);
                    return Err(napi::Error::from_reason(format!(
                        "SetInformationJobObject failed (Win32 {code})"
                    )));
                }
                Ok(Self {
                    handle: Mutex::new(Some(job as isize)),
                })
            }
        }
        #[cfg(not(windows))]
        {
            Err(napi::Error::from_reason(
                "Win32Job is only available on Windows",
            ))
        }
    }

    #[napi]
    pub fn assign(&self, pid: u32) -> bool {
        #[cfg(windows)]
        {
            let guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
            let Some(raw) = *guard else {
                return false;
            };
            unsafe {
                let process = OpenProcess(PROCESS_ASSIGN_JOB_ACCESS, 0, pid);
                if process.is_null() {
                    return false;
                }
                let ok = AssignProcessToJobObject(raw as HANDLE, process);
                CloseHandle(process);
                ok != 0
            }
        }
        #[cfg(not(windows))]
        {
            let _ = pid;
            false
        }
    }

    #[napi]
    pub fn terminate(&self) {
        #[cfg(windows)]
        {
            let guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(raw) = *guard {
                unsafe {
                    TerminateJobObject(raw as HANDLE, 1);
                }
            }
        }
    }

    #[napi]
    pub fn close(&self) {
        let handle = {
            let mut guard = self.handle.lock().unwrap_or_else(|e| e.into_inner());
            guard.take()
        };
        if let Some(raw) = handle {
            #[cfg(windows)]
            unsafe {
                CloseHandle(raw as HANDLE);
            }
            #[cfg(not(windows))]
            let _ = raw;
        }
    }
}

impl Drop for Win32Job {
    fn drop(&mut self) {
        self.close();
    }
}

/// Creation-time identity of one Windows process: decimal FILETIME ticks
/// (100ns since 1601-01-01 UTC), or null for dead/denied/unreadable pids.
#[napi]
pub fn process_identity(pid: u32) -> Option<String> {
    #[cfg(windows)]
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut creation: FILETIME = std::mem::zeroed();
        let mut exit: FILETIME = std::mem::zeroed();
        let mut kernel: FILETIME = std::mem::zeroed();
        let mut user: FILETIME = std::mem::zeroed();
        let ok = GetProcessTimes(
            handle,
            &mut creation,
            &mut exit,
            &mut kernel,
            &mut user,
        );
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        let ticks = ((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64;
        Some(ticks.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        None
    }
}

/// Raw default values of the two Windows `App Paths` roots for one exe name:
/// `%VAR%` references stay unexpanded (`RRF_NOEXPAND`), matching the previous
/// PowerShell reader (`DoNotExpandEnvironmentNames`). A missing key/value,
/// wrong value type or access denial yields `null` for that root; the function
/// never throws.
#[napi(object)]
pub struct AppPathValues {
    pub hkcu: Option<String>,
    pub hklm: Option<String>,
}

const APP_PATHS_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\App Paths";

#[cfg(windows)]
fn read_app_path_value(hive: HKEY, exe_name: &str) -> Option<String> {
    unsafe {
        let subkey = format!("{APP_PATHS_SUBKEY}\\{exe_name}");
        let subkey_wide: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
        let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
        // The default value name is an empty string, not null: RegGetValueW
        // treats a null lpValue like an omitted argument, which happens to be
        // the same default value, but the empty string is the documented form.
        let value_wide: [u16; 1] = [0];
        let mut size: u32 = 0;
        let status = RegGetValueW(
            hive,
            subkey_wide.as_ptr(),
            value_wide.as_ptr(),
            flags,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut size,
        );
        if status != windows_sys::Win32::Foundation::ERROR_SUCCESS || size == 0 {
            return None;
        }
        let mut buf: Vec<u16> = vec![0u16; (size as usize + 1) / 2 + 1];
        let mut size2: u32 = (buf.len() * std::mem::size_of::<u16>()) as u32;
        let status = RegGetValueW(
            hive,
            subkey_wide.as_ptr(),
            value_wide.as_ptr(),
            flags,
            std::ptr::null_mut(),
            buf.as_mut_ptr() as *mut core::ffi::c_void,
            &mut size2,
        );
        if status != windows_sys::Win32::Foundation::ERROR_SUCCESS {
            return None;
        }
        let len = (size2 as usize / std::mem::size_of::<u16>()).min(buf.len());
        decode_registry_utf16(&buf[..len])
    }
}

/// Trim at the first NUL and decode UTF-16 (lossy only for unpaired
/// surrogates, which registry paths cannot legitimately contain). Empty values
/// are treated as absent.
fn decode_registry_utf16(units: &[u16]) -> Option<String> {
    let end = units.iter().position(|&u| u == 0).unwrap_or(units.len());
    if end == 0 {
        return None;
    }
    let value = String::from_utf16_lossy(&units[..end]);
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

#[napi]
pub fn read_app_path_values(exe_name: String) -> AppPathValues {
    #[cfg(windows)]
    {
        // A NUL would truncate the wide key path; an empty name cannot name a
        // registered executable.
        if exe_name.is_empty() || exe_name.contains('\0') {
            return AppPathValues {
                hkcu: None,
                hklm: None,
            };
        }
        AppPathValues {
            hkcu: read_app_path_value(HKEY_CURRENT_USER, &exe_name),
            hklm: read_app_path_value(HKEY_LOCAL_MACHINE, &exe_name),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = exe_name;
        AppPathValues {
            hkcu: None,
            hklm: None,
        }
    }
}

enum LockInner {
    #[cfg(windows)]
    Semaphore(isize),
    #[cfg(unix)]
    PosixFd(i32),
    Contended,
    Unavailable,
}

/// One acquired kernel lock (or a status-only object for contended/unavailable).
#[napi]
pub struct KernelLock {
    inner: Mutex<LockInner>,
}

#[napi]
impl KernelLock {
    #[napi(getter)]
    pub fn status(&self) -> String {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        match &*guard {
            #[cfg(windows)]
            LockInner::Semaphore(_) => "acquired".to_string(),
            #[cfg(unix)]
            LockInner::PosixFd(_) => "acquired".to_string(),
            LockInner::Contended => "contended".to_string(),
            LockInner::Unavailable => "unavailable".to_string(),
        }
    }

    /// Best-effort, idempotent release. Windows: ReleaseSemaphore then
    /// CloseHandle. POSIX: close the fd (which drops the flock).
    #[napi]
    pub fn release(&self) {
        let inner = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::replace(&mut *guard, LockInner::Unavailable)
        };
        match inner {
            #[cfg(windows)]
            LockInner::Semaphore(raw) => unsafe {
                let handle = raw as HANDLE;
                ReleaseSemaphore(handle, 1, std::ptr::null_mut());
                CloseHandle(handle);
            },
            #[cfg(unix)]
            LockInner::PosixFd(fd) => unsafe {
                libc::close(fd);
            },
            #[allow(unreachable_patterns)]
            _ => {}
        }
    }
}

impl Drop for KernelLock {
    fn drop(&mut self) {
        self.release();
    }
}

#[napi]
fn try_acquire_win32_semaphore(name: String) -> KernelLock {
    #[cfg(windows)]
    unsafe {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let handle = CreateSemaphoreW(std::ptr::null(), 1, 1, wide.as_ptr());
        if handle.is_null() {
            return KernelLock {
                inner: Mutex::new(LockInner::Unavailable),
            };
        }
        let wait = WaitForSingleObject(handle, 0);
        if wait == WAIT_OBJECT_0 {
            return KernelLock {
                inner: Mutex::new(LockInner::Semaphore(handle as isize)),
            };
        }
        CloseHandle(handle);
        KernelLock {
            inner: Mutex::new(if wait == WAIT_TIMEOUT {
                LockInner::Contended
            } else {
                LockInner::Unavailable
            }),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = name;
        KernelLock {
            inner: Mutex::new(LockInner::Unavailable),
        }
    }
}

#[napi]
fn try_acquire_posix_flock(lock_path: String) -> KernelLock {
    #[cfg(unix)]
    unsafe {
        let path = match std::ffi::CString::new(lock_path) {
            Ok(path) => path,
            Err(_) => {
                return KernelLock {
                    inner: Mutex::new(LockInner::Unavailable),
                }
            }
        };
        let fd = libc::open(path.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC);
        if fd < 0 {
            return KernelLock {
                inner: Mutex::new(LockInner::Unavailable),
            };
        }
        if libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) != 0 {
            let err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or_default();
            libc::close(fd);
            return KernelLock {
                inner: Mutex::new(if err == libc::EWOULDBLOCK || err == libc::EAGAIN {
                    LockInner::Contended
                } else {
                    LockInner::Unavailable
                }),
            };
        }
        KernelLock {
            inner: Mutex::new(LockInner::PosixFd(fd)),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = lock_path;
        KernelLock {
            inner: Mutex::new(LockInner::Unavailable),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::decode_registry_utf16;

    #[test]
    fn decodes_utf16_until_nul() {
        let units: Vec<u16> = "D:\\软件\\Kiro.exe"
            .encode_utf16()
            .chain([0u16, b'X' as u16])
            .collect();
        assert_eq!(decode_registry_utf16(&units).as_deref(), Some("D:\\软件\\Kiro.exe"));
    }

    #[test]
    fn empty_or_nul_first_values_are_absent() {
        assert_eq!(decode_registry_utf16(&[]), None);
        assert_eq!(decode_registry_utf16(&[0u16]), None);
    }
}
