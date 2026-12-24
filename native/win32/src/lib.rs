// Native process/local-lock/registry/icon primitives for claude-react-web.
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
//   - readAppPathValues(exeName): raw HKCU/HKLM Windows App Paths default
//     values via RegGetValueW (no PowerShell child).
//   - extractFileIconPng(path): associated icon of an executable rendered as
//     RGBA PNG bytes (ExtractIconExW/SHGetFileInfoW + GetDIBits, no GDI+
//     PowerShell child).
//   - getConsoleOutputCodePage()/getOemCodePage(): console/OEM codepage for
//     shell-output decoding without spawning chcp.com/reg.exe.
//   - read/write/deleteHkcuRunValue(name[,...]): HKCU Run registry values for
//     the daemon autostart entry without reg.exe.
//   - terminateProcessTree(pid): Toolhelp32-based process-tree termination as
//     the guarded fallback when no Job Object exists (no taskkill child).
//
// The TS wrappers keep all logging, gate-file state-machine behavior, path
// expansion, caching and guards. This addon is optional: job/lock callers
// still degrade without it, while the zero-shell-out readers return no value
// instead of spawning an external tool.

#![allow(non_snake_case)]

mod png;

use std::collections::HashSet;
use std::sync::Mutex;

use napi_derive::napi;

#[cfg(windows)]
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, FILETIME, HANDLE,
    WAIT_OBJECT_0, WAIT_TIMEOUT,
};
#[cfg(windows)]
use windows_sys::Win32::Graphics::Gdi::{
    DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER,
    DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
};
#[cfg(windows)]
use windows_sys::Win32::System::Console::GetConsoleOutputCP;
#[cfg(windows)]
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject, TerminateJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
#[cfg(windows)]
use windows_sys::Win32::System::Registry::{
    RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY, HKEY_CURRENT_USER,
    HKEY_LOCAL_MACHINE, REG_SZ, RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    CreateSemaphoreW, GetProcessTimes, OpenProcess, ReleaseSemaphore, TerminateProcess,
    WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
};
#[cfg(windows)]
use windows_sys::Win32::UI::Shell::{ExtractIconExW, SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON};
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};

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

// --- Code page / Run registry / process-tree helpers ------------------------

#[cfg(windows)]
const HKCR_RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const HKLM_CODEPAGE_SUBKEY: &str = r"SYSTEM\CurrentControlSet\Control\Nls\CodePage";

#[cfg(windows)]
fn wide_z(value: &str) -> Option<Vec<u16>> {
    if value.contains('\0') {
        return None;
    }
    Some(value.encode_utf16().chain(std::iter::once(0)).collect())
}

/// Read one registry string value. `Ok(None)` means value/key absent,
/// `Err(code)` is any other Win32 error. Empty string values are preserved
/// (the caller decides whether an empty value counts as present).
#[cfg(windows)]
fn read_registry_string(
    hive: HKEY,
    subkey: &str,
    value_name: &str,
    flags: u32,
) -> Result<Option<String>, u32> {
    let Some(subkey_w) = wide_z(subkey) else {
        return Err(87); // ERROR_INVALID_PARAMETER
    };
    let Some(value_w) = wide_z(value_name) else {
        return Err(87);
    };
    unsafe {
        let mut size: u32 = 0;
        let status = RegGetValueW(
            hive,
            subkey_w.as_ptr(),
            value_w.as_ptr(),
            flags,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut size,
        );
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err(status);
        }
        if size == 0 {
            return Ok(Some(String::new()));
        }
        let units = ((size as usize) + 1) / 2;
        let mut buf: Vec<u16> = vec![0u16; units + 1];
        let mut size2: u32 = (buf.len() * std::mem::size_of::<u16>()) as u32;
        let status = RegGetValueW(
            hive,
            subkey_w.as_ptr(),
            value_w.as_ptr(),
            flags,
            std::ptr::null_mut(),
            buf.as_mut_ptr() as *mut core::ffi::c_void,
            &mut size2,
        );
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err(status);
        }
        let len = (size2 as usize / std::mem::size_of::<u16>()).min(buf.len());
        let end = buf[..len].iter().position(|&c| c == 0).unwrap_or(len);
        Ok(Some(String::from_utf16_lossy(&buf[..end])))
    }
}

fn parse_code_page(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    trimmed.parse::<u32>().ok().filter(|&cp| cp > 0)
}

/// Active console output code page, or null when no console is attached.
#[napi]
pub fn get_console_output_code_page() -> Option<u32> {
    #[cfg(windows)]
    {
        let cp = unsafe { GetConsoleOutputCP() };
        if cp == 0 {
            None
        } else {
            Some(cp)
        }
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// System OEM code page from `HKLM\SYSTEM\CurrentControlSet\Control\Nls\CodePage\OEMCP`.
#[napi]
pub fn get_oem_code_page() -> Option<u32> {
    #[cfg(windows)]
    {
        match read_registry_string(HKEY_LOCAL_MACHINE, HKLM_CODEPAGE_SUBKEY, "OEMCP", RRF_RT_REG_SZ) {
            Ok(Some(raw)) => parse_code_page(&raw),
            _ => None,
        }
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Read one HKCU Run value as a raw string; null when absent/unreadable.
#[napi]
pub fn read_hkcu_run_value(name: String) -> Option<String> {
    #[cfg(windows)]
    {
        if name.is_empty() {
            return None;
        }
        let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
        match read_registry_string(HKEY_CURRENT_USER, HKCR_RUN_SUBKEY, &name, flags) {
            Ok(value) => value,
            Err(_) => None,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = name;
        None
    }
}

/// Write one REG_SZ HKCU Run value; throws on failure with the Win32 code.
#[napi]
pub fn write_hkcu_run_value(name: String, value: String) -> napi::Result<()> {
    #[cfg(windows)]
    {
        let Some(subkey_w) = wide_z(HKCR_RUN_SUBKEY) else {
            return Err(napi::Error::from_reason(
                "writeHkcuRunValue: invalid subkey",
            ));
        };
        let Some(name_w) = wide_z(&name) else {
            return Err(napi::Error::from_reason(
                "writeHkcuRunValue: name contains NUL",
            ));
        };
        let Some(value_w) = wide_z(&value) else {
            return Err(napi::Error::from_reason(
                "writeHkcuRunValue: value contains NUL",
            ));
        };
        let bytes = (value_w.len() * std::mem::size_of::<u16>()) as u32;
        let status = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                subkey_w.as_ptr(),
                name_w.as_ptr(),
                REG_SZ,
                value_w.as_ptr() as *const core::ffi::c_void,
                bytes,
            )
        };
        if status == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(napi::Error::from_reason(format!(
                "RegSetKeyValueW failed (Win32 {status})"
            )))
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (name, value);
        Err(napi::Error::from_reason(
            "writeHkcuRunValue is only available on Windows",
        ))
    }
}

/// Delete one HKCU Run value. Returns true when removed, false when already
/// absent; throws on any other Win32 error.
#[napi]
pub fn delete_hkcu_run_value(name: String) -> napi::Result<bool> {
    #[cfg(windows)]
    {
        if name.is_empty() {
            return Ok(false);
        }
        let Some(subkey_w) = wide_z(HKCR_RUN_SUBKEY) else {
            return Err(napi::Error::from_reason(
                "deleteHkcuRunValue: invalid subkey",
            ));
        };
        let Some(name_w) = wide_z(&name) else {
            return Err(napi::Error::from_reason(
                "deleteHkcuRunValue: name contains NUL",
            ));
        };
        let status =
            unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, subkey_w.as_ptr(), name_w.as_ptr()) };
        match status {
            ERROR_SUCCESS => Ok(true),
            ERROR_FILE_NOT_FOUND => Ok(false),
            other => Err(napi::Error::from_reason(format!(
                "RegDeleteKeyValueW failed (Win32 {other})"
            ))),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = name;
        Ok(false)
    }
}

/// Collect transitive child PIDs of `root` from `(pid, parent_pid)` pairs.
/// Root/system IDs are never returned; cycles and duplicate pairs are handled.
fn collect_descendants(pairs: &[(u32, u32)], root: u32) -> Vec<u32> {
    let mut out = Vec::new();
    let mut seen: HashSet<u32> = HashSet::new();
    let mut frontier = vec![root];
    while let Some(parent) = frontier.pop() {
        for &(pid, ppid) in pairs {
            if ppid == parent && pid != root && pid > 4 && seen.insert(pid) {
                out.push(pid);
                frontier.push(pid);
            }
        }
    }
    out
}

#[cfg(windows)]
fn terminate_pid(pid: u32) -> bool {
    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if handle.is_null() {
            return false;
        }
        let ok = TerminateProcess(handle, 1);
        CloseHandle(handle);
        ok != 0
    }
}

/// Terminate `pid` and its descendants using a Toolhelp32 process snapshot.
/// This is the non-Job fallback (Task Manager / taskkill equivalent); callers
/// still guard PID reuse via processIdentity before calling. Returns true when
/// at least one process was terminated.
#[napi]
pub fn terminate_process_tree(pid: u32) -> bool {
    #[cfg(windows)]
    {
        if pid <= 4 {
            return false;
        }
        let pairs = unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot.is_null() {
                return false;
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut pairs: Vec<(u32, u32)> = Vec::new();
            let mut ok = Process32FirstW(snapshot, &mut entry);
            while ok != 0 {
                pairs.push((entry.th32ProcessID, entry.th32ParentProcessID));
                ok = Process32NextW(snapshot, &mut entry);
            }
            CloseHandle(snapshot);
            pairs
        };
        let descendants = collect_descendants(&pairs, pid);
        let mut terminated = false;
        // Deepest descendants first so a parent cannot re-spawn while we walk.
        for child in descendants.iter().rev() {
            if terminate_pid(*child) {
                terminated = true;
            }
        }
        if terminate_pid(pid) {
            terminated = true;
        }
        terminated
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        false
    }
}

/// Owned Win32 icon handle (DestroyIcon on drop).
#[cfg(windows)]
struct OwnedIcon(HICON);

#[cfg(windows)]
impl Drop for OwnedIcon {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                DestroyIcon(self.0);
            }
        }
    }
}

/// Owned GDI bitmap handle (DeleteObject on drop).
#[cfg(windows)]
struct OwnedBitmap(HBITMAP);

#[cfg(windows)]
impl Drop for OwnedBitmap {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                DeleteObject(self.0 as HGDIOBJ);
            }
        }
    }
}

/// Owned screen device context (ReleaseDC on drop).
#[cfg(windows)]
struct OwnedDc(HDC);

#[cfg(windows)]
impl Drop for OwnedDc {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                ReleaseDC(std::ptr::null_mut(), self.0);
            }
        }
    }
}

/// Read one bitmap through GetDIBits as top-down packed rows.
#[cfg(windows)]
unsafe fn dib_rows(hdc: HDC, bitmap: HBITMAP, width: i32, height: i32, bpp: u16) -> Option<Vec<u8>> {
    if bitmap.is_null() || width <= 0 || height <= 0 {
        return None;
    }
    let row_bits = width as usize * bpp as usize;
    let stride = row_bits.div_ceil(32) * 4;
    let size = stride.checked_mul(height as usize)?;
    let mut bits = vec![0u8; size];
    let mut info: BITMAPINFO = std::mem::zeroed();
    info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
    info.bmiHeader.biWidth = width;
    info.bmiHeader.biHeight = -height; // top-down rows
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = bpp;
    info.bmiHeader.biCompression = 0; // BI_RGB
    let rows = GetDIBits(
        hdc,
        bitmap,
        0,
        height as u32,
        bits.as_mut_ptr() as *mut core::ffi::c_void,
        &mut info,
        DIB_RGB_COLORS,
    );
    if rows == 0 {
        None
    } else {
        Some(bits)
    }
}

/// Extract the associated large icon of `path` as RGBA bytes; None on any
/// failure (no icon resource, unsupported bitmap, GDI failure).
#[cfg(windows)]
fn extract_icon_rgba(path: &str) -> Option<(u32, u32, Vec<u8>)> {
    if path.is_empty() {
        return None;
    }
    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let mut large: HICON = std::ptr::null_mut();
        let extracted = ExtractIconExW(wide.as_ptr(), 0, &mut large, std::ptr::null_mut(), 1);
        let icon = if extracted > 0 && !large.is_null() {
            OwnedIcon(large)
        } else {
            if !large.is_null() {
                DestroyIcon(large);
            }
            let mut info: SHFILEINFOW = std::mem::zeroed();
            let ok = SHGetFileInfoW(
                wide.as_ptr(),
                0,
                &mut info,
                std::mem::size_of::<SHFILEINFOW>() as u32,
                SHGFI_ICON | SHGFI_LARGEICON,
            );
            if ok == 0 || info.hIcon.is_null() {
                return None;
            }
            OwnedIcon(info.hIcon)
        };

        let mut icon_info: ICONINFO = std::mem::zeroed();
        if GetIconInfo(icon.0, &mut icon_info) == 0 {
            return None;
        }
        // GetIconInfo creates fresh bitmaps we own; the mask is always
        // present, the color bitmap is NULL only for monochrome icons.
        let color = OwnedBitmap(icon_info.hbmColor);
        let mask = OwnedBitmap(icon_info.hbmMask);
        if color.0.is_null() {
            return None;
        }

        let mut bmp: BITMAP = std::mem::zeroed();
        if GetObjectW(
            color.0 as HGDIOBJ,
            std::mem::size_of::<BITMAP>() as i32,
            &mut bmp as *mut BITMAP as *mut core::ffi::c_void,
        ) == 0
        {
            return None;
        }
        let width = bmp.bmWidth;
        let height = bmp.bmHeight;
        // Defensive cap: real shell icons are ≤256px; a bogus bitmap must not
        // allocate unbounded memory.
        if !(1..=1024).contains(&width) || !(1..=1024).contains(&height) {
            return None;
        }

        let screen = OwnedDc(GetDC(std::ptr::null_mut()));
        if screen.0.is_null() {
            return None;
        }
        let bgra = dib_rows(screen.0, color.0, width, height, 32)?;
        let has_alpha = bgra.chunks_exact(4).any(|px| px[3] != 0);
        let mask_bits = if has_alpha {
            None
        } else {
            dib_rows(screen.0, mask.0, width, height, 1)
        };
        let mask_stride = ((width as usize).div_ceil(32)) * 4;

        let count = width as usize * height as usize;
        let mut rgba = Vec::with_capacity(count * 4);
        for (i, px) in bgra.chunks_exact(4).enumerate() {
            let alpha = if has_alpha {
                px[3]
            } else {
                let transparent = match &mask_bits {
                    Some(bits) => {
                        let x = i % width as usize;
                        let y = i / width as usize;
                        let byte = bits.get(y * mask_stride + x / 8).copied().unwrap_or(0);
                        (byte >> (7 - (x % 8))) & 1 == 1
                    }
                    // No readable mask: keep the color bitmap opaque.
                    None => false,
                };
                if transparent {
                    0
                } else {
                    255
                }
            };
            rgba.extend_from_slice(&[px[2], px[1], px[0], alpha]);
        }
        Some((width as u32, height as u32, rgba))
    }
}

/// Associated icon of an executable as PNG bytes (RGBA, 8-bit, non-interlaced),
/// or null for a missing file / icon / failed GDI call. Synchronous; the TS
/// caller caches per target and never passes untrusted huge inputs.
#[napi]
pub fn extract_file_icon_png(path: String) -> Option<napi::bindgen_prelude::Buffer> {
    #[cfg(windows)]
    {
        if path.contains('\0') {
            return None;
        }
        let (width, height, rgba) = extract_icon_rgba(&path)?;
        Some(napi::bindgen_prelude::Buffer::from(png::encode_rgba(
            width, height, &rgba,
        )))
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        None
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
    use super::{collect_descendants, decode_registry_utf16, parse_code_page};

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

    #[test]
    fn parses_oem_codepage_strings() {
        assert_eq!(parse_code_page("936"), Some(936));
        assert_eq!(parse_code_page(" 65001 "), Some(65001));
        assert_eq!(parse_code_page(""), None);
        assert_eq!(parse_code_page("not-a-number"), None);
        assert_eq!(parse_code_page("0"), None);
    }

    #[test]
    fn collects_transitive_descendants_without_cycles() {
        let pairs = [
            (10, 1),
            (20, 10),
            (30, 20),
            (40, 10),
            (50, 30),
            (60, 60), // self cycle ignored
            (4, 20),  // system pid ignored
            (70, 99),
        ];
        let mut found = collect_descendants(&pairs, 10);
        found.sort_unstable();
        assert_eq!(found, vec![20, 30, 40, 50]);
        assert!(collect_descendants(&pairs, 70).is_empty());
    }
}
