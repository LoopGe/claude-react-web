use std::ffi::c_void;
use std::fmt;

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::System::Memory::{LocalAlloc, LPTR};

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
        let code = unsafe { GetLastError() };
        Self::code(op, code, detail)
    }

    pub fn plain(op: &'static str, detail: impl Into<String>) -> Self {
        Self::code(op, 0, detail)
    }
}

impl fmt::Display for WinError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.code == 0 {
            write!(f, "{}: {}", self.op, self.detail)
        } else if self.detail.is_empty() {
            write!(f, "{} failed (Win32 {})", self.op, self.code)
        } else {
            write!(f, "{} failed (Win32 {}): {}", self.op, self.code, self.detail)
        }
    }
}

impl std::error::Error for WinError {}

pub type WResult<T> = Result<T, WinError>;

/// UTF-16 NUL-terminated string for Win32 wide APIs.
pub fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Owned allocation released with LocalFree.
pub struct LocalMem {
    ptr: *mut c_void,
}

impl LocalMem {
    pub fn new(bytes: usize) -> WResult<Self> {
        let ptr = unsafe { LocalAlloc(LPTR, bytes) };
        if ptr.is_null() {
            Err(WinError::last("LocalAlloc", format!("{bytes} bytes")))
        } else {
            Ok(Self { ptr })
        }
    }

    pub fn from_raw(ptr: *mut c_void) -> Self {
        Self { ptr }
    }

    pub fn raw<T>(&self) -> *mut T {
        self.ptr as *mut T
    }

    pub fn as_psid(&self) -> windows_sys::Win32::Security::PSID {
        self.ptr as windows_sys::Win32::Security::PSID
    }
}

impl Drop for LocalMem {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            unsafe {
                LocalFree(self.ptr as HLOCAL);
            }
        }
    }
}

/// Owned kernel HANDLE; idempotent close.
pub struct OwnedHandle(HANDLE);

impl OwnedHandle {
    pub fn from_raw(handle: HANDLE) -> Option<Self> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self(handle))
        }
    }

    pub fn new(handle: HANDLE, op: &'static str, detail: impl Into<String>) -> WResult<Self> {
        Self::from_raw(handle).ok_or_else(|| WinError::last(op, detail))
    }

    pub fn raw(&self) -> HANDLE {
        self.0
    }

    pub fn close(mut self) -> WResult<()> {
        let handle = std::mem::replace(&mut self.0, std::ptr::null_mut());
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Ok(());
        }
        if unsafe { CloseHandle(handle) } == 0 {
            Err(WinError::last("CloseHandle", "handle"))
        } else {
            Ok(())
        }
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

pub fn ignore_ctrl_c() -> WResult<bool> {
    Ok(unsafe { windows_sys::Win32::System::Console::SetConsoleCtrlHandler(None, 1) } != 0)
}

pub fn set_env_var(name: &str, value: &str) -> WResult<()> {
    let name_w = wide(name);
    let value_w = wide(value);
    let ok = unsafe {
        windows_sys::Win32::System::Environment::SetEnvironmentVariableW(
            name_w.as_ptr(),
            value_w.as_ptr(),
        )
    };
    if ok == 0 {
        Err(WinError::last("SetEnvironmentVariableW", format!("{name}={value}")))
    } else {
        Ok(())
    }
}
