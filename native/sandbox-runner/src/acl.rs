use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Authorization::{
    GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W,
};
use windows_sys::Win32::Security::{
    ACL, AddMandatoryAce, GetLengthSid, InitializeAcl, PSID,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, GetTempPathW, LockFileEx, UnlockFileEx,
};
use windows_sys::Win32::System::IO::OVERLAPPED;

use crate::token::{create_restricted_token, explicit_access, open_current_process_token, restrict_token_integrity, set_token_default_dacl_grant};
use crate::win::{wide, LocalMem, OwnedHandle, WResult, WinError};
use crate::Mode;

const SE_FILE_OBJECT: i32 = 1;
const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
const LABEL_SECURITY_INFORMATION: u32 = 0x0000_0010;
const ACL_REVISION: u32 = 2;
const SUB_CONTAINERS_AND_OBJECTS_INHERIT: u32 = 0x3;
const CONTAINER_INHERIT_ACE: u8 = 0x2;
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
const ACCESS_DENIED_ACE_TYPE: u8 = 1;
const SYSTEM_MANDATORY_LABEL_ACE_TYPE: u8 = 0x11;
const SYSTEM_MANDATORY_LABEL_NO_WRITE_UP: u32 = 0x1;
const GRANT_ACCESS: i32 = 1;
const DENY_ACCESS: i32 = 3;
const REVOKE_ACCESS: i32 = 4;
const FILE_GENERIC_WRITE: u32 = 0x0012_0116;
const DELETE: u32 = 0x0001_0000;
const FILE_DELETE_CHILD: u32 = 0x0000_0040;
const STANDARD_RIGHTS_WRITE: u32 = 0x0002_0000;
const GRANT_MASK: u32 = (FILE_GENERIC_WRITE | DELETE | FILE_DELETE_CHILD) & !STANDARD_RIGHTS_WRITE;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const FILE_SHARE_READ: u32 = 0x1;
const FILE_SHARE_WRITE: u32 = 0x2;
const OPEN_ALWAYS: u32 = 4;
const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x2;
const ACL_HEADER_SIZE: usize = 8;
const MANDATORY_ACE_OVERHEAD: usize = 8;
const SID_MAX_SUB_AUTHORITIES: u8 = 15;
const MAX_ACL_BYTES: usize = 1_048_576;
const MAX_PATH_W: usize = 260;

#[derive(Debug)]
pub struct CleanupResult {
    pub dir: String,
    pub sid: String,
    pub cleaned: bool,
}

pub struct SandboxInit {
    pub mode: Mode,
    pub writable_dirs: Vec<String>,
    pub temp_dir: Option<String>,
    pub write_sid: Option<String>,
    pub temp_write_sid: Option<String>,
    pub manage_dacls: bool,
}

pub struct RunnerSandbox {
    manage_dacls: bool,
    token: Option<OwnedHandle>,
    _write_sid: Option<LocalMem>,
    _temp_write_sid: Option<LocalMem>,
    _low_label_sid: Option<LocalMem>,
    _world_sid: Option<LocalMem>,
    _logon_sid: Option<LocalMem>,
    granted_paths: Vec<(String, PSID)>,
}

fn io_error(op: &'static str, detail: String) -> WinError {
    WinError::plain(op, detail)
}

fn strip_namespace(value: &str) -> String {
    if let Some(rest) = value.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        value.to_string()
    }
}

pub fn canonical_sandbox_path(path: &str) -> WResult<String> {
    match std::fs::canonicalize(path) {
        Ok(resolved) => Ok(strip_namespace(&resolved.to_string_lossy())),
        Err(_) => Ok(path.to_string()),
    }
}

fn canonical_key(path: &str) -> WResult<String> {
    let resolved = std::fs::canonicalize(path)
        .map_err(|err| io_error("realpath", format!("{path}: {err}")))?;
    Ok(strip_namespace(&resolved.to_string_lossy()).to_lowercase())
}

fn contains_directory(root: &str, candidate: &str) -> WResult<bool> {
    let root_key = canonical_key(root)?;
    let candidate_key = canonical_key(candidate)?;
    if root_key == candidate_key {
        return Ok(true);
    }
    let prefix = if root_key.ends_with('\\') {
        root_key
    } else {
        format!("{root_key}\\")
    };
    Ok(candidate_key.starts_with(&prefix))
}

pub fn assert_temp_root_outside_workspace(workspace_root: &str, temp_root: &str) -> WResult<()> {
    if contains_directory(workspace_root, temp_root)? {
        return Err(WinError::plain(
            "runner",
            format!(
                "Windows ACL temp root must be outside the workspace: workspace={workspace_root}; temp={temp_root}"
            ),
        ));
    }
    Ok(())
}

fn assert_private_temp_disjoint(writable_dirs: &[String], temp_dir: &str) -> WResult<()> {
    for writable_dir in writable_dirs {
        if contains_directory(writable_dir, temp_dir)? || contains_directory(temp_dir, writable_dir)? {
            return Err(WinError::plain(
                "runner",
                format!(
                    "AclSandbox private temp directory must be disjoint from writable directories: writable={writable_dir}; temp={temp_dir}"
                ),
            ));
        }
    }
    Ok(())
}

// ── ACL merge helpers ───────────────────────────────────────────────────

struct CurrentSecurity {
    old_acl: *mut ACL,
    label_acl: *mut ACL,
    _descriptor: LocalMem,
}

fn read_current_security(path: &str) -> WResult<CurrentSecurity> {
    let path_w = wide(path);
    let mut owner: PSID = null_mut();
    let mut group: PSID = null_mut();
    let mut dacl: *mut ACL = null_mut();
    let mut sacl: *mut ACL = null_mut();
    let mut descriptor: *mut c_void = null_mut();
    let result = unsafe {
        GetNamedSecurityInfoW(
            path_w.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
            &mut owner,
            &mut group,
            &mut dacl,
            &mut sacl,
            &mut descriptor,
        )
    };
    if result != 0 {
        return Err(WinError::code("GetNamedSecurityInfoW", result, path));
    }
    Ok(CurrentSecurity {
        old_acl: dacl,
        label_acl: sacl,
        _descriptor: LocalMem::from_raw(descriptor),
    })
}

fn read_u16(base: *const u8, offset: usize) -> u16 {
    unsafe { std::ptr::read_unaligned(base.add(offset) as *const u16) }
}

fn read_u32(base: *const u8, offset: usize) -> u32 {
    unsafe { std::ptr::read_unaligned(base.add(offset) as *const u32) }
}

fn read_u8(base: *const u8, offset: usize) -> u8 {
    unsafe { *base.add(offset) }
}

fn same_sid_at(base: *const u8, left_offset: usize, acl_size: usize, right: PSID) -> bool {
    if right.is_null() {
        return false;
    }
    let right_base = right as *const u8;
    if left_offset + 8 > acl_size {
        return false;
    }
    let revision = read_u8(base, left_offset);
    let count = read_u8(base, left_offset + 1);
    if revision != read_u8(right_base, 0) || count != read_u8(right_base, 1) {
        return false;
    }
    if count > SID_MAX_SUB_AUTHORITIES {
        return false;
    }
    let subauthority_bytes = count as usize * 4;
    if left_offset + 8 + subauthority_bytes > acl_size {
        return false;
    }
    for i in 0..6 {
        if read_u8(base, left_offset + 2 + i) != read_u8(right_base, 2 + i) {
            return false;
        }
    }
    for i in 0..count as usize {
        let offset = left_offset + 8 + i * 4;
        if read_u32(base, offset) != read_u32(right_base, 8 + i * 4) {
            return false;
        }
    }
    true
}

fn has_exact_entry(
    acl: *mut ACL,
    ace_type: u8,
    inheritance: u8,
    mask: u32,
    sid: PSID,
) -> bool {
    if acl.is_null() {
        return false;
    }
    let base = acl as *const u8;
    let acl_size = read_u16(base, 2) as usize;
    let ace_count = read_u16(base, 4) as usize;
    if acl_size < ACL_HEADER_SIZE || acl_size > MAX_ACL_BYTES {
        return false;
    }
    let mut offset = ACL_HEADER_SIZE;
    for _ in 0..ace_count {
        if offset + 4 > acl_size {
            return false;
        }
        let ace_size = read_u16(base, offset + 2) as usize;
        if ace_size < 8 || offset + ace_size > acl_size {
            return false;
        }
        let exact = read_u8(base, offset) == ace_type
            && read_u8(base, offset + 1) == inheritance
            && read_u32(base, offset + 4) == mask
            && same_sid_at(base, offset + 8, acl_size, sid);
        if exact {
            return true;
        }
        offset += ace_size;
    }
    false
}

fn has_exact_grant(old_acl: *mut ACL, sid: PSID) -> bool {
    has_exact_entry(
        old_acl,
        ACCESS_ALLOWED_ACE_TYPE,
        SUB_CONTAINERS_AND_OBJECTS_INHERIT as u8,
        GRANT_MASK,
        sid,
    )
}

fn has_exact_deny(old_acl: *mut ACL, world: PSID) -> bool {
    has_exact_entry(
        old_acl,
        ACCESS_DENIED_ACE_TYPE,
        CONTAINER_INHERIT_ACE,
        FILE_DELETE_CHILD,
        world,
    )
}

fn has_exact_label(label_acl: *mut ACL, low_label_sid: PSID) -> bool {
    has_exact_entry(
        label_acl,
        SYSTEM_MANDATORY_LABEL_ACE_TYPE,
        SUB_CONTAINERS_AND_OBJECTS_INHERIT as u8,
        SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
        low_label_sid,
    )
}

fn has_foreign_grant(old_acl: *mut ACL, sid: PSID) -> bool {
    if old_acl.is_null() {
        return false;
    }
    let base = old_acl as *const u8;
    let acl_size = read_u16(base, 2) as usize;
    let ace_count = read_u16(base, 4) as usize;
    if acl_size < ACL_HEADER_SIZE || acl_size > MAX_ACL_BYTES {
        return false;
    }
    let mut offset = ACL_HEADER_SIZE;
    for _ in 0..ace_count {
        if offset + 4 > acl_size {
            return false;
        }
        let ace_size = read_u16(base, offset + 2) as usize;
        if ace_size < 8 || offset + ace_size > acl_size {
            return false;
        }
        let is_grant = read_u8(base, offset) == ACCESS_ALLOWED_ACE_TYPE
            && read_u32(base, offset + 4) == GRANT_MASK;
        if is_grant && !same_sid_at(base, offset + 8, acl_size, sid) {
            return true;
        }
        offset += ace_size;
    }
    false
}

fn build_low_label_acl(low_label_sid: PSID) -> WResult<LocalMem> {
    let sid_length = unsafe { GetLengthSid(low_label_sid) };
    if sid_length == 0 {
        return Err(WinError::last("GetLengthSid", "Low mandatory label SID"));
    }
    let acl_length = ACL_HEADER_SIZE + MANDATORY_ACE_OVERHEAD + sid_length as usize;
    let acl = LocalMem::new(acl_length)?;
    if unsafe { InitializeAcl(acl.raw::<ACL>(), acl_length as u32, ACL_REVISION) } == 0 {
        return Err(WinError::last("InitializeAcl", "Low mandatory label ACL"));
    }
    if unsafe {
        AddMandatoryAce(
            acl.raw::<ACL>(),
            ACL_REVISION,
            SUB_CONTAINERS_AND_OBJECTS_INHERIT,
            SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
            low_label_sid,
        )
    } == 0
    {
        return Err(WinError::last("AddMandatoryAce", "Low mandatory label ACL"));
    }
    Ok(acl)
}

enum LabelEdit {
    Apply(LocalMem),
    Clear,
    Keep,
}

fn merge_and_apply(
    path: &str,
    entries: &[EXPLICIT_ACCESS_W],
    old_acl: *mut ACL,
    security: CurrentSecurity,
    label_edit: LabelEdit,
    label: &'static str,
) -> WResult<()> {
    let mut new_acl: *mut ACL = null_mut();
    let result = unsafe {
        SetEntriesInAclW(
            entries.len() as u32,
            entries.as_ptr(),
            old_acl as *const ACL,
            &mut new_acl,
        )
    };
    if result != 0 {
        return Err(WinError::code(
            "SetEntriesInAclW",
            result,
            format!("{label}({path})"),
        ));
    }
    if new_acl.is_null() {
        return Err(WinError::code(
            "SetEntriesInAclW",
            result,
            format!("{label}({path}): null new ACL"),
        ));
    }
    let new_acl_mem = LocalMem::from_raw(new_acl as *mut c_void);
    // The descriptor block (oldAcl included) is dead after the merge.
    drop(security);

    let (security_info, sacl_ptr) = match &label_edit {
        LabelEdit::Apply(acl) => (
            DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
            acl.raw::<ACL>() as *const ACL,
        ),
        LabelEdit::Clear => (
            DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
            null(),
        ),
        LabelEdit::Keep => (DACL_SECURITY_INFORMATION, null()),
    };
    let path_w = wide(path);
    let apply_result = unsafe {
        SetNamedSecurityInfoW(
            path_w.as_ptr(),
            SE_FILE_OBJECT,
            security_info,
            null_mut(),
            null_mut(),
            new_acl_mem.raw::<ACL>() as *const ACL,
            sacl_ptr,
        )
    };
    if apply_result != 0 {
        return Err(WinError::code(
            "SetNamedSecurityInfoW",
            apply_result,
            format!("{label}({path})"),
        ));
    }
    // LocalMem drops free the merged ACL and label ACL.
    Ok(())
}

fn temp_sha256_hex(value: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(value.as_bytes());
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{:02x}", byte));
    }
    out
}

fn get_temp_path() -> WResult<String> {
    let mut buffer = vec![0u16; MAX_PATH_W + 1];
    let length = unsafe { GetTempPathW(buffer.len() as u32, buffer.as_mut_ptr()) };
    if length == 0 {
        return Err(WinError::last("GetTempPathW", ""));
    }
    if length as usize > buffer.len() {
        return Err(WinError::code(
            "GetTempPathW",
            windows_sys::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER,
            format!("required {length} chars exceed {}", buffer.len()),
        ));
    }
    Ok(String::from_utf16_lossy(&buffer[..length as usize]))
}

fn lock_file_path(path: &str) -> WResult<PathBuf> {
    let digest = temp_sha256_hex(&path.to_lowercase());
    let name = format!("{}.lock", &digest[..16]);
    Ok(Path::new(&get_temp_path()?)
        .join("dsh-acl-locks")
        .join(name))
}

fn with_path_lock<T>(path: &str, action: impl FnOnce() -> WResult<T>) -> WResult<T> {
    let lock_path = lock_file_path(path)?;
    if let Some(parent) = lock_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|err| io_error("mkdir", format!("{}: {err}", parent.display())))?;
    }
    let lock_w = wide(&lock_path.to_string_lossy());
    let handle = unsafe {
        CreateFileW(
            lock_w.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            null(),
            OPEN_ALWAYS,
            0,
            null_mut(),
        )
    };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(WinError::last("CreateFileW", lock_path.to_string_lossy()));
    }
    let handle = OwnedHandle::from_raw(handle).expect("valid lock handle");
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    if unsafe { LockFileEx(handle.raw(), LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, &mut overlapped) } == 0 {
        return Err(WinError::last("LockFileEx", lock_path.to_string_lossy()));
    }
    let result = action();
    if result.is_err() {
        unsafe {
            UnlockFileEx(handle.raw(), 0, 1, 0, &mut overlapped);
        }
        return result;
    }
    if unsafe { UnlockFileEx(handle.raw(), 0, 1, 0, &mut overlapped) } == 0 {
        return Err(WinError::last("UnlockFileEx", lock_path.to_string_lossy()));
    }
    handle.close()?;
    result
}

fn grant_write(
    path: &str,
    sid: PSID,
    low_label_sid: PSID,
    world_sid: PSID,
) -> WResult<()> {
    with_path_lock(path, || {
        let security = read_current_security(path)?;
        let old_acl = security.old_acl;
        let label_acl = security.label_acl;
        if !old_acl.is_null()
            && !label_acl.is_null()
            && has_exact_grant(old_acl, sid)
            && has_exact_deny(old_acl, world_sid)
            && has_exact_label(label_acl, low_label_sid)
        {
            drop(security);
            return Ok(());
        }
        let label = build_low_label_acl(low_label_sid)?;
        let entries = [
            explicit_access(world_sid, DENY_ACCESS, FILE_DELETE_CHILD, CONTAINER_INHERIT_ACE as u32),
            explicit_access(sid, GRANT_ACCESS, GRANT_MASK, SUB_CONTAINERS_AND_OBJECTS_INHERIT),
        ];
        merge_and_apply(
            path,
            &entries,
            old_acl,
            security,
            LabelEdit::Apply(label),
            "grantWrite",
        )
    })
}

fn revoke_write(path: &str, sid: PSID) -> WResult<bool> {
    with_path_lock(path, || {
        let security = read_current_security(path)?;
        let old_acl = security.old_acl;
        if old_acl.is_null() {
            drop(security);
            return Ok(false);
        }
        let keep_label = has_foreign_grant(old_acl, sid);
        let entries = [explicit_access(sid, REVOKE_ACCESS, 0, SUB_CONTAINERS_AND_OBJECTS_INHERIT)];
        let label_edit = if keep_label {
            LabelEdit::Keep
        } else {
            LabelEdit::Clear
        };
        merge_and_apply(path, &entries, old_acl, security, label_edit, "revokeWrite")?;
        Ok(true)
    })
}

// ── Sandbox lifecycle ───────────────────────────────────────────────────

impl RunnerSandbox {
    pub fn init(init: SandboxInit) -> WResult<Self> {
        for dir in &init.writable_dirs {
            match std::fs::metadata(dir) {
                Ok(meta) if meta.is_dir() => {}
                _ => {
                    return Err(WinError::plain(
                        "AclSandbox",
                        format!("writable dir does not exist or is not a directory: {dir}"),
                    ))
                }
            }
        }
        if init.mode == Mode::WorkspaceWrite && init.write_sid.is_none() {
            return Err(WinError::plain(
                "AclSandbox",
                "workspace-write requires a write SID",
            ));
        }
        if init.mode == Mode::ReadOnly
            && (init.write_sid.is_some() || init.temp_write_sid.is_some())
        {
            return Err(WinError::plain(
                "AclSandbox",
                "read-only does not accept write SIDs",
            ));
        }
        if init.mode == Mode::WorkspaceWrite && init.temp_dir.is_some() && init.temp_write_sid.is_none() {
            return Err(WinError::plain(
                "AclSandbox",
                "workspace-write with temp requires a temp write SID",
            ));
        }
        if init.mode == Mode::ReadOnly && init.temp_dir.is_some() {
            return Err(WinError::plain(
                "AclSandbox",
                "read-only does not accept a temp directory",
            ));
        }
        if init.write_sid.is_some() && init.write_sid == init.temp_write_sid {
            return Err(WinError::plain(
                "AclSandbox",
                "workspace and temp write SIDs must be distinct",
            ));
        }
        let temp_dir = init
            .mode
            .eq(&Mode::WorkspaceWrite)
            .then(|| init.temp_dir.clone())
            .flatten();
        if let Some(temp) = &temp_dir {
            match std::fs::metadata(temp) {
                Ok(meta) if meta.is_dir() => {}
                _ => {
                    return Err(WinError::plain(
                        "AclSandbox",
                        format!("temp dir does not exist or is not a directory: {temp}"),
                    ))
                }
            }
            assert_private_temp_disjoint(&init.writable_dirs, temp)?;
        }

        let write_sid_mem = match &init.write_sid {
            Some(sid_string) => Some(crate::sid::parse_string_sid(sid_string)?),
            None => None,
        };
        let temp_write_sid_mem = match &init.temp_write_sid {
            Some(sid_string) => Some(crate::sid::parse_string_sid(sid_string)?),
            None => None,
        };
        let low_label_sid = crate::sid::make_well_known_sid(crate::sid::WIN_LOW_LABEL_SID)?;
        let world_sid = crate::sid::make_well_known_sid(crate::sid::WIN_WORLD_SID)?;

        let write_sid_ptr = write_sid_mem.as_ref().map(|m| m.as_psid());
        let temp_write_sid_ptr = temp_write_sid_mem.as_ref().map(|m| m.as_psid());

        let mut temp_grant: Option<(String, PSID)> = None;
        let init_result: WResult<RunnerSandbox> = (|| {
            if init.manage_dacls {
                if let Some(write_ptr) = write_sid_ptr {
                    for dir in &init.writable_dirs {
                        grant_write(dir, write_ptr, low_label_sid.as_psid(), world_sid.as_psid())?;
                    }
                    if let (Some(temp), Some(temp_ptr)) = (&temp_dir, temp_write_sid_ptr) {
                        temp_grant = Some((temp.clone(), temp_ptr));
                        grant_write(temp, temp_ptr, low_label_sid.as_psid(), world_sid.as_psid())?;
                    }
                }
            }
            let current_token = open_current_process_token()?;
            let logon_sid = crate::sid::find_logon_sid(current_token.raw())?;
            let mut write_sids: Vec<PSID> = Vec::new();
            if let Some(ptr) = write_sid_ptr {
                write_sids.push(ptr);
            }
            if let Some(ptr) = temp_write_sid_ptr {
                write_sids.push(ptr);
            }
            let restricted = create_restricted_token(
                current_token.raw(),
                logon_sid.as_psid(),
                &write_sids,
                world_sid.as_psid(),
                init.mode == Mode::ReadOnly,
            )?;
            restrict_token_integrity(restricted.raw(), low_label_sid.as_psid())?;
            let default_grant_sid = temp_write_sid_ptr
                .or(write_sid_ptr)
                .unwrap_or_else(|| world_sid.as_psid());
            set_token_default_dacl_grant(restricted.raw(), default_grant_sid)?;
            drop(current_token);
            Ok(RunnerSandbox {
                manage_dacls: init.manage_dacls,
                token: Some(restricted),
                _write_sid: write_sid_mem,
                _temp_write_sid: temp_write_sid_mem,
                _low_label_sid: Some(low_label_sid),
                _world_sid: Some(world_sid),
                _logon_sid: Some(logon_sid),
                granted_paths: temp_grant.iter().cloned().collect(),
            })
        })();
        if init_result.is_err() && init.manage_dacls {
            if let Some((temp, temp_ptr)) = &temp_grant {
                let _ = revoke_write(temp, *temp_ptr);
            }
        }
        init_result
    }

    pub fn restricted_token(&self) -> WResult<HANDLE> {
        self.token
            .as_ref()
            .map(|token| token.raw())
            .ok_or_else(|| WinError::plain("AclSandbox", "not initialized: missing restricted token"))
    }

    pub fn dispose(&mut self) -> Result<(), String> {
        let mut failures: Vec<String> = Vec::new();
        if self.manage_dacls {
            for (path, sid) in self.granted_paths.drain(..) {
                if let Err(err) = revoke_write(&path, sid) {
                    failures.push(err.to_string());
                }
            }
        }
        self.token = None;
        if failures.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "dispose completed with {} cleanup failure(s): {}",
                failures.len(),
                failures.join("; ")
            ))
        }
    }
}

/// Revoke every ACE for the workspace write SID on `dir`.
pub fn revoke_workspace_grant(dir: &str) -> WResult<CleanupResult> {
    let canonical = canonical_sandbox_path(dir)?;
    let sid = crate::sid::workspace_write_sid(&canonical);
    let sid_mem = crate::sid::parse_string_sid(&sid)?;
    let cleaned = revoke_write(&canonical, sid_mem.as_psid())?;
    Ok(CleanupResult {
        dir: canonical,
        sid,
        cleaned,
    })
}
