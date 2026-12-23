use std::ptr::null_mut;

use sha2::{Digest, Sha256};
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Security::Authorization::ConvertStringSidToSidW;
use windows_sys::Win32::Security::{
    CopySid, CreateWellKnownSid, GetLengthSid, GetTokenInformation, IsValidSid, PSID,
};

use crate::win::{wide, LocalMem, WResult, WinError};

pub const WIN_WORLD_SID: i32 = 1;
pub const WIN_LOW_LABEL_SID: i32 = 66;

const SECURITY_MAX_SID_SIZE: usize = 68;
const SE_GROUP_LOGON_ID: u32 = 0xC000_0000;
const TOKEN_GROUPS_CLASS: i32 = 2;
const TOKEN_GROUPS_OFFSET: usize = 8;
const SID_AND_ATTRIBUTES_SIZE: usize = 16;

fn sid_from_digest(digest: &[u8]) -> (u32, u32) {
    let first = u32::from_le_bytes([digest[0], digest[1], digest[2], digest[3]]);
    let second = u32::from_le_bytes([digest[4], digest[5], digest[6], digest[7]]);
    const MOD: u64 = (1u64 << 30) - 1;
    (
        ((first as u64 % MOD) + 1) as u32,
        ((second as u64 % MOD) + 1) as u32,
    )
}

/// Deterministic workspace write SID (`S-1-4-x-y`), matching workspace-sid.ts.
pub fn workspace_write_sid(workspace_root: &str) -> String {
    let digest = Sha256::digest(workspace_root.as_bytes());
    let (first, second) = sid_from_digest(&digest);
    format!("S-1-4-{first}-{second}")
}

/// Domain-separated private temp directory write SID (`S-1-4-x-y-1`).
pub fn temp_write_sid(temp_dir: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"temp\0");
    hasher.update(temp_dir.as_bytes());
    let digest = hasher.finalize();
    let (first, second) = sid_from_digest(&digest);
    format!("S-1-4-{first}-{second}-1")
}

pub fn parse_string_sid(sid: &str) -> WResult<LocalMem> {
    let symbolic = wide(sid);
    let mut ptr: PSID = null_mut();
    let ok = unsafe { ConvertStringSidToSidW(symbolic.as_ptr(), &mut ptr) };
    if ok == 0 {
        return Err(WinError::last("ConvertStringSidToSidW", sid));
    }
    if ptr.is_null() {
        return Err(WinError::last(
            "ConvertStringSidToSidW",
            format!("null SID for {sid}"),
        ));
    }
    Ok(LocalMem::from_raw(ptr as *mut _))
}

pub fn make_well_known_sid(kind: i32) -> WResult<LocalMem> {
    let sid = LocalMem::new(SECURITY_MAX_SID_SIZE)?;
    let mut size = SECURITY_MAX_SID_SIZE as u32;
    let ok = unsafe { CreateWellKnownSid(kind, null_mut(), sid.as_psid(), &mut size) };
    if ok == 0 {
        return Err(WinError::last("CreateWellKnownSid", format!("type {kind}")));
    }
    if unsafe { IsValidSid(sid.as_psid()) } == 0 {
        return Err(WinError::last("IsValidSid", format!("type {kind}")));
    }
    Ok(sid)
}

/// Copy the token's logon session SID (`SE_GROUP_LOGON_ID`).
pub fn find_logon_sid(token: HANDLE) -> WResult<LocalMem> {
    let mut needed: u32 = 0;
    unsafe {
        GetTokenInformation(
            token,
            TOKEN_GROUPS_CLASS,
            null_mut(),
            0,
            &mut needed,
        );
    }
    if needed == 0 {
        return Err(WinError::last("GetTokenInformation", "TokenGroups size query"));
    }
    if (needed as usize) < TOKEN_GROUPS_OFFSET {
        return Err(WinError::code(
            "GetTokenInformation",
            unsafe { windows_sys::Win32::Foundation::GetLastError() },
            format!("implausible TokenGroups size {needed}"),
        ));
    }
    let mut buffer = vec![0u8; needed as usize];
    let mut out_len: u32 = 0;
    let ok = unsafe {
        GetTokenInformation(
            token,
            TOKEN_GROUPS_CLASS,
            buffer.as_mut_ptr() as *mut _,
            needed,
            &mut out_len,
        )
    };
    if ok == 0 {
        return Err(WinError::last("GetTokenInformation", "TokenGroups"));
    }
    let count = u32::from_le_bytes([buffer[0], buffer[1], buffer[2], buffer[3]]) as usize;
    for index in 0..count {
        let offset = TOKEN_GROUPS_OFFSET + index * SID_AND_ATTRIBUTES_SIZE;
        if offset + SID_AND_ATTRIBUTES_SIZE > buffer.len() {
            break;
        }
        let sid_ptr = usize::from_le_bytes([
            buffer[offset],
            buffer[offset + 1],
            buffer[offset + 2],
            buffer[offset + 3],
            buffer[offset + 4],
            buffer[offset + 5],
            buffer[offset + 6],
            buffer[offset + 7],
        ]) as PSID;
        let attributes = u32::from_le_bytes([
            buffer[offset + 8],
            buffer[offset + 9],
            buffer[offset + 10],
            buffer[offset + 11],
        ]);
        let is_logon = (attributes & SE_GROUP_LOGON_ID) == SE_GROUP_LOGON_ID;
        if sid_ptr.is_null() || !is_logon {
            continue;
        }
        let length = unsafe { GetLengthSid(sid_ptr) };
        if length == 0 {
            return Err(WinError::last("GetLengthSid", format!("logon SID group {index}")));
        }
        let copied = LocalMem::new(length as usize)?;
        if unsafe { CopySid(length, copied.as_psid(), sid_ptr) } == 0 {
            return Err(WinError::last("CopySid", format!("logon SID group {index}")));
        }
        return Ok(copied);
    }
    Err(WinError::plain(
        "findLogonSid",
        format!("no logon SID found among {count} token groups"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_and_temp_sids_match_ts_golden_vectors() {
        assert_eq!(
            workspace_write_sid(r"C:\work\project"),
            "S-1-4-334745515-710448474"
        );
        assert_eq!(
            temp_write_sid(r"C:\work\project"),
            "S-1-4-794750246-730664130-1"
        );
        assert_eq!(
            workspace_write_sid(r"C:\temp\dsh-abc"),
            "S-1-4-103691727-584245282"
        );
        assert_eq!(
            temp_write_sid(r"C:\temp\dsh-abc"),
            "S-1-4-575696554-248699617-1"
        );
    }

    #[test]
    fn temp_sid_is_domain_separated_from_workspace_sid() {
        let workspace = workspace_write_sid(r"C:\x");
        let temp = temp_write_sid(r"C:\x");
        assert_ne!(workspace, temp);
        assert!(temp.ends_with("-1"));
    }
}
