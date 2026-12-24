// Windows metric collection for the system-stats helper. Every value is read
// through Win32 APIs, registry reads or a persistent PDH query: no PowerShell,
// WMI or child process is started per sample.

use std::collections::HashMap;
use std::ffi::c_void;
use std::mem::size_of;
use std::time::Duration;

use windows_sys::Win32::Foundation::{FILETIME, FreeLibrary, HMODULE};
use windows_sys::Win32::Storage::FileSystem::{
    GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDriveStringsW,
};
use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows_sys::Win32::System::Performance::{
    PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
    PdhOpenQueryW, PdhRemoveCounter, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER,
    PDH_HQUERY, PDH_MORE_DATA,
};
use windows_sys::Win32::System::Registry::{
    RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ,
};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::GetSystemTimes;

use crate::model::{cpu_load_percent, luid_key_from_instance, CpuStat, DiskStat, GpuStat, MemStat, Snapshot};

const DRIVE_REMOVABLE: u32 = 2;
const DRIVE_FIXED: u32 = 3;
const DRIVE_REMOTE: u32 = 4;

// PDH_FMT_NOCAP100 is not exposed by windows-sys 0.60; value from pdh.h.
const PDH_FMT_NOCAP100: u32 = 0x0000_8000;

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn filetime_to_u64(ft: &FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64
}

fn system_times() -> Option<(u64, u64, u64)> {
    unsafe {
        let mut idle: FILETIME = std::mem::zeroed();
        let mut kernel: FILETIME = std::mem::zeroed();
        let mut user: FILETIME = std::mem::zeroed();
        if GetSystemTimes(&mut idle, &mut kernel, &mut user) == 0 {
            return None;
        }
        Some((
            filetime_to_u64(&idle),
            filetime_to_u64(&kernel),
            filetime_to_u64(&user),
        ))
    }
}

fn cpu_brand() -> Option<String> {
    let subkey = wide(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0");
    let value_name = wide("ProcessorNameString");
    unsafe {
        let mut size: u32 = 0;
        let status = RegGetValueW(
            HKEY_LOCAL_MACHINE,
            subkey.as_ptr(),
            value_name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut size,
        );
        if status != 0 || size == 0 {
            return None;
        }
        let mut buf: Vec<u16> = vec![0u16; (size as usize + 1) / 2 + 1];
        let mut size2: u32 = (buf.len() * size_of::<u16>()) as u32;
        let status = RegGetValueW(
            HKEY_LOCAL_MACHINE,
            subkey.as_ptr(),
            value_name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buf.as_mut_ptr() as *mut c_void,
            &mut size2,
        );
        if status != 0 {
            return None;
        }
        let len = (size2 as usize / size_of::<u16>()).min(buf.len());
        let end = buf[..len].iter().position(|&c| c == 0).unwrap_or(len);
        let brand = String::from_utf16_lossy(&buf[..end]).trim().to_string();
        if brand.is_empty() {
            None
        } else {
            Some(brand)
        }
    }
}

fn memory() -> Option<MemStat> {
    unsafe {
        let mut status: MEMORYSTATUSEX = std::mem::zeroed();
        status.dwLength = size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut status) == 0 || status.ullTotalPhys == 0 {
            return None;
        }
        let total = status.ullTotalPhys;
        let used = total.saturating_sub(status.ullAvailPhys);
        Some(MemStat { total, used })
    }
}

fn disks() -> Vec<DiskStat> {
    let mut out = Vec::new();
    let mut buf = [0u16; 1024];
    unsafe {
        let len = GetLogicalDriveStringsW(buf.len() as u32, buf.as_mut_ptr());
        if len == 0 || len as usize >= buf.len() {
            return out;
        }
        for chunk in buf[..len as usize].split(|&c| c == 0) {
            if chunk.is_empty() {
                continue;
            }
            let root = String::from_utf16_lossy(chunk);
            let root_wide = wide(&root);
            let drive_type = GetDriveTypeW(root_wide.as_ptr());
            if !matches!(drive_type, DRIVE_REMOVABLE | DRIVE_FIXED | DRIVE_REMOTE) {
                continue;
            }
            let mut free_available: u64 = 0;
            let mut total: u64 = 0;
            let mut total_free: u64 = 0;
            if GetDiskFreeSpaceExW(
                root_wide.as_ptr(),
                &mut free_available,
                &mut total,
                &mut total_free,
            ) == 0
                || total == 0
            {
                continue;
            }
            let name = root.trim_end_matches('\\').to_string();
            if name.is_empty() {
                continue;
            }
            out.push(DiskStat {
                fs: name.clone(),
                mount: name,
                size: total,
                used: total.saturating_sub(total_free),
            });
        }
    }
    out
}

/// Persistent PDH query for `\GPU Engine(*)\Utilization Percentage`.
struct GpuPerf {
    query: PDH_HQUERY,
    counter: PDH_HCOUNTER,
    warmed: bool,
}

impl GpuPerf {
    fn new() -> Option<Self> {
        unsafe {
            let mut query: PDH_HQUERY = std::ptr::null_mut();
            if PdhOpenQueryW(std::ptr::null(), 0, &mut query) != 0 || query.is_null() {
                return None;
            }
            let path = wide(r"\GPU Engine(*)\Utilization Percentage");
            let mut counter: PDH_HCOUNTER = std::ptr::null_mut();
            if PdhAddEnglishCounterW(query, path.as_ptr(), 0, &mut counter) != 0 || counter.is_null() {
                PdhCloseQuery(query);
                return None;
            }
            // Establish the first raw sample so the rate counter has a
            // baseline; the first read() takes the second sample.
            PdhCollectQueryData(query);
            Some(Self {
                query,
                counter,
                warmed: false,
            })
        }
    }

    fn read(&mut self) -> Option<HashMap<(u32, u32), f64>> {
        unsafe {
            if PdhCollectQueryData(self.query) != 0 {
                return None;
            }
            if !self.warmed {
                // A rate counter needs a non-zero elapsed window. One short
                // sleep on the first request is cheaper than PowerShell/WMI
                // and makes the first UI sample meaningful.
                std::thread::sleep(Duration::from_millis(150));
                if PdhCollectQueryData(self.query) != 0 {
                    return None;
                }
                self.warmed = true;
            }
            let format = PDH_FMT_DOUBLE | PDH_FMT_NOCAP100;
            let mut buffer_size: u32 = 0;
            let mut item_count: u32 = 0;
            let mut status = PdhGetFormattedCounterArrayW(
                self.counter,
                format,
                &mut buffer_size,
                &mut item_count,
                std::ptr::null_mut(),
            );
            if status == 0 && item_count == 0 {
                return Some(HashMap::new());
            }
            let mut summed: HashMap<(u32, u32), f64> = HashMap::new();
            for _ in 0..3 {
                if status != PDH_MORE_DATA || buffer_size == 0 {
                    return None;
                }
                // u64 storage guarantees alignment for PDH_FMT_COUNTERVALUE_ITEM_W.
                let words = (buffer_size as usize).div_ceil(size_of::<u64>());
                let mut storage: Vec<u64> = vec![0; words];
                let mut size_in: u32 = (storage.len() * size_of::<u64>()) as u32;
                let mut count_in: u32 = 0;
                status = PdhGetFormattedCounterArrayW(
                    self.counter,
                    format,
                    &mut size_in,
                    &mut count_in,
                    storage.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W,
                );
                if status == PDH_MORE_DATA {
                    buffer_size = size_in;
                    continue;
                }
                if status != 0 {
                    return None;
                }
                let base = storage.as_ptr() as *const PDH_FMT_COUNTERVALUE_ITEM_W;
                summed.clear();
                for i in 0..count_in as usize {
                    let item = &*base.add(i);
                    if item.szName.is_null() {
                        continue;
                    }
                    // FmtValue.CStatus: 0 (VALID_DATA) or 1 (NEW_DATA) only.
                    let cstatus = item.FmtValue.CStatus;
                    if cstatus > 1 {
                        continue;
                    }
                    let mut len = 0usize;
                    while len < 512 && *item.szName.add(len) != 0 {
                        len += 1;
                    }
                    let name = String::from_utf16_lossy(std::slice::from_raw_parts(item.szName, len));
                    let Some(key) = luid_key_from_instance(&name) else {
                        continue;
                    };
                    let value = item.FmtValue.Anonymous.doubleValue;
                    if value.is_finite() && value >= 0.0 {
                        *summed.entry(key).or_insert(0.0) += value;
                    }
                }
                for value in summed.values_mut() {
                    *value = value.clamp(0.0, 100.0);
                }
                return Some(summed);
            }
            None
        }
    }
}

impl Drop for GpuPerf {
    fn drop(&mut self) {
        unsafe {
            if !self.counter.is_null() {
                PdhRemoveCounter(self.counter);
            }
            if !self.query.is_null() {
                PdhCloseQuery(self.query);
            }
        }
    }
}

// --- DXGI adapter enumeration (raw COM, no windows crate dependency) --------

#[repr(C)]
struct Guid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

const IID_IDXGIFACTORY1: Guid = Guid {
    data1: 0x770a_ae78,
    data2: 0xf26f,
    data3: 0x4dba,
    data4: [0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87],
};

#[repr(C)]
struct DxgiAdapterDesc1 {
    description: [u16; 128],
    vendor_id: u32,
    device_id: u32,
    sub_sys_id: u32,
    revision: u32,
    dedicated_video_memory: usize,
    dedicated_system_memory: usize,
    shared_system_memory: usize,
    luid_low: u32,
    luid_high: i32,
    flags: u32,
}

type CreateDxgiFactory1 =
    unsafe extern "system" fn(riid: *const Guid, pp_factory: *mut *mut c_void) -> i32;

struct GpuAdapter {
    model: Option<String>,
    luid_low: u32,
    luid_high: u32,
}

unsafe fn com_slot(object: *mut c_void, slot: usize) -> *const c_void {
    let table = *(object as *const *const *const c_void);
    *table.add(slot)
}

unsafe fn com_release(object: *mut c_void) {
    if object.is_null() {
        return;
    }
    let release: unsafe extern "system" fn(*mut c_void) -> u32 =
        std::mem::transmute(com_slot(object, 2));
    release(object);
}

unsafe fn enumerate_gpu_adapters() -> Vec<GpuAdapter> {
    let mut out = Vec::new();
    let dxgi = wide("dxgi.dll");
    let module: HMODULE = LoadLibraryW(dxgi.as_ptr());
    if module.is_null() {
        return out;
    }
    let proc = GetProcAddress(module, b"CreateDXGIFactory1\0".as_ptr() as *const u8);
    let Some(proc) = proc else {
        FreeLibrary(module);
        return out;
    };
    let create: CreateDxgiFactory1 = std::mem::transmute(proc);
    let mut factory: *mut c_void = std::ptr::null_mut();
    let hr = create(&IID_IDXGIFACTORY1, &mut factory);
    if hr < 0 || factory.is_null() {
        FreeLibrary(module);
        return out;
    }
    let enum_adapters: unsafe extern "system" fn(*mut c_void, u32, *mut *mut c_void) -> i32 =
        std::mem::transmute(com_slot(factory, 12)); // IDXGIFactory1::EnumAdapters1
    for index in 0..64u32 {
        let mut adapter: *mut c_void = std::ptr::null_mut();
        let hr = enum_adapters(factory, index, &mut adapter);
        if hr < 0 || adapter.is_null() {
            break;
        }
        let get_desc: unsafe extern "system" fn(*mut c_void, *mut DxgiAdapterDesc1) -> i32 =
            std::mem::transmute(com_slot(adapter, 10)); // IDXGIAdapter1::GetDesc1
        let mut desc: DxgiAdapterDesc1 = std::mem::zeroed();
        let hr = get_desc(adapter, &mut desc);
        com_release(adapter);
        if hr < 0 {
            continue;
        }
        // Skip software adapters (DXGI_ADAPTER_FLAG_SOFTWARE = 2).
        if desc.flags & 0x2 != 0 {
            continue;
        }
        let end = desc
            .description
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(desc.description.len());
        let model = String::from_utf16_lossy(&desc.description[..end])
            .trim()
            .to_string();
        out.push(GpuAdapter {
            model: if model.is_empty() { None } else { Some(model) },
            luid_low: desc.luid_low,
            luid_high: desc.luid_high as u32,
        });
    }
    com_release(factory);
    FreeLibrary(module);
    out
}

pub struct Collector {
    prev_times: Option<(u64, u64, u64)>,
    brand: Option<String>,
    gpu_perf: Option<GpuPerf>,
}

impl Collector {
    pub fn new() -> Self {
        Self {
            prev_times: None,
            brand: cpu_brand(),
            gpu_perf: GpuPerf::new(),
        }
    }

    fn sample_cpu(&mut self) -> Option<CpuStat> {
        let current = system_times()?;
        let load = match self.prev_times {
            Some(prev) => {
                self.prev_times = Some(current);
                cpu_load_percent(prev.0, prev.1, prev.2, current.0, current.1, current.2)
            }
            None => {
                // First request: take a short baseline so the UI gets a real
                // load figure instead of a 0% placeholder.
                self.prev_times = Some(current);
                std::thread::sleep(Duration::from_millis(100));
                let next = system_times()?;
                self.prev_times = Some(next);
                cpu_load_percent(current.0, current.1, current.2, next.0, next.1, next.2)
            }
        };
        Some(CpuStat {
            current_load: load,
            brand: self.brand.clone(),
        })
    }

    pub fn sample(&mut self) -> Snapshot {
        let cpu = self.sample_cpu();
        let mem = memory();
        let disks = disks();
        let gpu_by_luid = self.gpu_perf.as_mut().and_then(|p| p.read());
        let gpus = unsafe {
            enumerate_gpu_adapters()
                .into_iter()
                .map(|adapter| {
                    let utilization = gpu_by_luid.as_ref().and_then(|map| {
                        map.get(&(adapter.luid_low, adapter.luid_high))
                            .or_else(|| map.get(&(adapter.luid_high, adapter.luid_low)))
                            .copied()
                    });
                    GpuStat {
                        model: adapter.model,
                        utilization: utilization.map(|v| v.clamp(0.0, 100.0)),
                    }
                })
                .collect()
        };
        Snapshot {
            cpu,
            mem,
            disks,
            gpus,
            cpu_temp: None,
        }
    }
}
