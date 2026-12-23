use std::ffi::c_void;
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Security::Authorization::{
    SetEntriesInAclW, EXPLICIT_ACCESS_W, TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    ACL, CreateRestrictedToken, GetLengthSid, GetTokenInformation, PSID, SetTokenInformation,
    SID_AND_ATTRIBUTES,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use crate::win::{LocalMem, OwnedHandle, WResult, WinError};

const TOKEN_QUERY: u32 = 0x0008;
const TOKEN_DUPLICATE: u32 = 0x0002;
const TOKEN_ADJUST_DEFAULT: u32 = 0x0080;
const TOKEN_ASSIGN_PRIMARY: u32 = 0x0001;
const TOKEN_DEFAULT_DACL_CLASS: i32 = 6;
const TOKEN_INTEGRITY_LEVEL_CLASS: i32 = 25;
const SE_GROUP_INTEGRITY: u32 = 0x20;
const FILE_ALL_ACCESS: u32 = 0x001F_01FF;
const GRANT_ACCESS_MODE: i32 = 1;
const DISABLE_MAX_PRIVILEGE: u32 = 0x1;
const WRITE_RESTRICTED: u32 = 0x8;
const SUB_CONTAINERS_AND_OBJECTS_INHERIT: u32 = 0x3;

/// Build one EXPLICIT_ACCESS_W record naming `sid` as the trustee.
pub fn explicit_access(sid: PSID, mode: i32, permissions: u32, inheritance: u32) -> EXPLICIT_ACCESS_W {
    EXPLICIT_ACCESS_W {
        grfAccessPermissions: permissions,
        grfAccessMode: mode,
        grfInheritance: inheritance,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: 0,
            TrusteeForm: 0,
            TrusteeType: 0,
            ptstrName: sid as *mut u16,
        },
    }
}

pub fn open_current_process_token() -> WResult<OwnedHandle> {
    let mut token: HANDLE = null_mut();
    let desired = TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ADJUST_DEFAULT | TOKEN_ASSIGN_PRIMARY;
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), desired, &mut token) };
    if ok == 0 {
        return Err(WinError::last(
            "OpenProcessToken",
            format!("pid {}", std::process::id()),
        ));
    }
    OwnedHandle::new(token, "OpenProcessToken", "null token handle")
}

/// Create the write-restricted token with the mode-selected restricting list:
/// read-only: [logon SID, Everyone]; workspace-write: [logon, Everyone, ...writeSids].
pub fn create_restricted_token(
    current_token: HANDLE,
    logon_sid: PSID,
    write_sids: &[PSID],
    world_sid: PSID,
    read_only: bool,
) -> WResult<OwnedHandle> {
    let mut restricting: Vec<SID_AND_ATTRIBUTES> = Vec::new();
    restricting.push(SID_AND_ATTRIBUTES {
        Sid: logon_sid,
        Attributes: 0,
    });
    restricting.push(SID_AND_ATTRIBUTES {
        Sid: world_sid,
        Attributes: 0,
    });
    if !read_only {
        if write_sids.is_empty() {
            return Err(WinError::plain(
                "CreateRestrictedToken",
                "workspace-write restricting list requires at least one write SID",
            ));
        }
        for sid in write_sids {
            restricting.push(SID_AND_ATTRIBUTES {
                Sid: *sid,
                Attributes: 0,
            });
        }
    }

    let mut token_out: HANDLE = null_mut();
    let ok = unsafe {
        CreateRestrictedToken(
            current_token,
            DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED,
            0,
            null_mut(),
            0,
            null_mut(),
            restricting.len() as u32,
            restricting.as_ptr(),
            &mut token_out,
        )
    };
    if ok == 0 {
        return Err(WinError::last(
            "CreateRestrictedToken",
            format!("restricting SIDs: {}", restricting.len()),
        ));
    }
    OwnedHandle::new(token_out, "CreateRestrictedToken", "null token handle")
}

/// Merge one full-access allow ACE for `sid_ptr` into the token's DEFAULT DACL.
pub fn set_token_default_dacl_grant(token: HANDLE, sid_ptr: PSID) -> WResult<()> {
    let mut needed: u32 = 0;
    unsafe {
        GetTokenInformation(
            token,
            TOKEN_DEFAULT_DACL_CLASS,
            null_mut(),
            0,
            &mut needed,
        );
    }
    if needed == 0 {
        return Err(WinError::last(
            "GetTokenInformation",
            "TokenDefaultDacl size query",
        ));
    }
    let mut buffer = vec![0u8; needed as usize];
    let mut out_len: u32 = 0;
    let ok = unsafe {
        GetTokenInformation(
            token,
            TOKEN_DEFAULT_DACL_CLASS,
            buffer.as_mut_ptr() as *mut c_void,
            needed,
            &mut out_len,
        )
    };
    if ok == 0 {
        return Err(WinError::last("GetTokenInformation", "TokenDefaultDacl"));
    }
    let mut raw = [0u8; 8];
    raw.copy_from_slice(&buffer[..8]);
    let current_dacl = usize::from_le_bytes(raw) as *const ACL;
    if current_dacl.is_null() {
        return Err(WinError::plain(
            "setTokenDefaultDaclGrant",
            "the token carries no default DACL to extend",
        ));
    }
    let entry = explicit_access(sid_ptr, GRANT_ACCESS_MODE, FILE_ALL_ACCESS, SUB_CONTAINERS_AND_OBJECTS_INHERIT);
    let mut new_dacl: *mut ACL = null_mut();
    let result = unsafe { SetEntriesInAclW(1, &entry, current_dacl, &mut new_dacl) };
    if result != 0 {
        return Err(WinError::code("SetEntriesInAclW", result, "default DACL merge"));
    }
    if new_dacl.is_null() {
        return Err(WinError::code(
            "SetEntriesInAclW",
            result,
            "null merged default DACL",
        ));
    }
    let new_dacl_mem = LocalMem::from_raw(new_dacl as *mut c_void);
    let dacl_pointer = new_dacl as *mut c_void;
    let ok = unsafe {
        SetTokenInformation(
            token,
            TOKEN_DEFAULT_DACL_CLASS,
            &dacl_pointer as *const *mut c_void as *const c_void,
            std::mem::size_of::<*mut c_void>() as u32,
        )
    };
    if ok == 0 {
        return Err(WinError::last(
            "SetTokenInformation",
            "TokenDefaultDacl",
        ));
    }
    drop(new_dacl_mem);
    Ok(())
}

/// Lower the restricted token's integrity level to Low.
pub fn restrict_token_integrity(token: HANDLE, low_label_sid: PSID) -> WResult<()> {
    let sid_length = unsafe { GetLengthSid(low_label_sid) };
    if sid_length == 0 {
        return Err(WinError::last("GetLengthSid", "Low integrity label SID"));
    }
    let mut info = vec![0u8; 16 + sid_length as usize];
    let ptr_bytes = (low_label_sid as usize).to_le_bytes();
    info[..8].copy_from_slice(&ptr_bytes);
    info[8..12].copy_from_slice(&SE_GROUP_INTEGRITY.to_le_bytes());
    let ok = unsafe {
        SetTokenInformation(
            token,
            TOKEN_INTEGRITY_LEVEL_CLASS,
            info.as_ptr() as *const c_void,
            info.len() as u32,
        )
    };
    if ok == 0 {
        return Err(WinError::last(
            "SetTokenInformation",
            "TokenIntegrityLevel (Low)",
        ));
    }
    Ok(())
}
