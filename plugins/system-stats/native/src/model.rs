// Pure data shapes, CPU delta math, PDH instance-name parsing and JSON
// serialization/parsing for the system-stats helper protocol. Kept free of
// Windows APIs so unit tests run on every platform.

#[derive(Clone, Debug, PartialEq, Default)]
pub struct CpuStat {
    pub current_load: f64,
    pub brand: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct MemStat {
    pub total: u64,
    pub used: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DiskStat {
    pub fs: String,
    pub mount: String,
    pub size: u64,
    pub used: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct GpuStat {
    pub model: Option<String>,
    pub utilization: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct Snapshot {
    pub cpu: Option<CpuStat>,
    pub mem: Option<MemStat>,
    pub disks: Vec<DiskStat>,
    pub gpus: Vec<GpuStat>,
    pub cpu_temp: Option<f64>,
}

/// CPU busy percentage from two GetSystemTimes readings. Kernel time includes
/// idle time, so total = kernel + user and busy = total - idle, matching the
/// standard Windows Task Manager load definition.
pub fn cpu_load_percent(
    prev_idle: u64,
    prev_kernel: u64,
    prev_user: u64,
    idle: u64,
    kernel: u64,
    user: u64,
) -> f64 {
    let delta_idle = idle.saturating_sub(prev_idle);
    let delta_kernel = kernel.saturating_sub(prev_kernel);
    let delta_user = user.saturating_sub(prev_user);
    let total = delta_kernel.saturating_add(delta_user);
    if total == 0 {
        return 0.0;
    }
    let busy = total.saturating_sub(delta_idle);
    (busy as f64 * 100.0 / total as f64).clamp(0.0, 100.0)
}

/// Extract the two hex LUID components from a GPU Engine PDH instance name,
/// e.g. `pid_1234_luid_0x00000000_0x00012345_phys_0_eng_0_engtype_3D`.
pub fn luid_key_from_instance(name: &str) -> Option<(u32, u32)> {
    let idx = name.find("luid_")?;
    let mut parts = name[idx + 5..].split('_');
    let a = parts.next()?;
    let b = parts.next()?;
    let parse = |part: &str| -> Option<u32> {
        let hex = part
            .strip_prefix("0x")
            .or_else(|| part.strip_prefix("0X"))
            .unwrap_or(part);
        u32::from_str_radix(hex, 16).ok()
    };
    Some((parse(a)?, parse(b)?))
}

/// First occurrence of `"<key>"` followed by `:` and a JSON string literal.
/// The helper protocol only carries simple fixed keys, so a full JSON parser
/// is unnecessary; escapes are decoded for robustness.
pub fn json_string_field(line: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\"");
    let start = line.find(&needle)? + needle.len();
    let rest = line[start..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let mut chars = rest.chars();
    if chars.next()? != '"' {
        return None;
    }
    let mut out = String::new();
    let mut escaped = false;
    for ch in chars {
        if escaped {
            out.push(match ch {
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                '"' => '"',
                '\\' => '\\',
                other => other,
            });
            escaped = false;
            continue;
        }
        match ch {
            '\\' => escaped = true,
            '"' => return Some(out),
            other => out.push(other),
        }
    }
    None
}

/// Non-negative integer JSON field (the request `id`).
pub fn json_u64_field(line: &str, key: &str) -> Option<u64> {
    let needle = format!("\"{key}\"");
    let start = line.find(&needle)? + needle.len();
    let rest = line[start..].trim_start().strip_prefix(':')?.trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse().ok()
    }
}

fn push_json_string(out: &mut String, value: &str) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

fn round2(value: f64) -> f64 {
    let rounded = (value * 100.0).round() / 100.0;
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

fn push_number(out: &mut String, value: f64) {
    if value.is_finite() {
        out.push_str(&format!("{}", round2(value)));
    } else {
        out.push_str("null");
    }
}

/// Serialize the snapshot object (without the outer response envelope).
pub fn snapshot_json(snapshot: &Snapshot) -> String {
    let mut out = String::from("{");
    let mut first = true;
    if let Some(cpu) = &snapshot.cpu {
        out.push_str("\"cpu\":{\"currentLoad\":");
        push_number(&mut out, cpu.current_load);
        if let Some(brand) = cpu.brand.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            out.push_str(",\"brand\":");
            push_json_string(&mut out, brand);
        }
        out.push('}');
        first = false;
    }
    if let Some(mem) = &snapshot.mem {
        if !first {
            out.push(',');
        }
        out.push_str(&format!("\"mem\":{{\"total\":{},\"used\":{}}}", mem.total, mem.used));
        first = false;
    }
    if !first {
        out.push(',');
    }
    out.push_str("\"disks\":[");
    for (i, disk) in snapshot.disks.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"fs\":");
        push_json_string(&mut out, &disk.fs);
        out.push_str(",\"mount\":");
        push_json_string(&mut out, &disk.mount);
        out.push_str(&format!(",\"size\":{},\"used\":{}}}", disk.size, disk.used));
    }
    out.push_str("],\"gpus\":[");
    for (i, gpu) in snapshot.gpus.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('{');
        let mut gpu_first = true;
        if let Some(model) = gpu.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            out.push_str("\"model\":");
            push_json_string(&mut out, model);
            gpu_first = false;
        }
        if let Some(util) = gpu.utilization.filter(|v| v.is_finite()) {
            if !gpu_first {
                out.push(',');
            }
            out.push_str("\"utilizationGpu\":");
            push_number(&mut out, util.clamp(0.0, 100.0));
        }
        out.push('}');
    }
    out.push(']');
    if let Some(temp) = snapshot.cpu_temp.filter(|v| v.is_finite()) {
        out.push_str(",\"cpuTemp\":");
        push_number(&mut out, temp);
    }
    out.push('}');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_load_uses_busy_share_of_kernel_plus_user_delta() {
        // 100 idle, 100 kernel (incl. idle), 100 user added -> busy 100/200 = 50%.
        assert_eq!(cpu_load_percent(100, 200, 100, 200, 300, 200), 50.0);
        // Pure idle growth -> 0%; pure busy growth -> 100%.
        assert_eq!(cpu_load_percent(0, 0, 0, 100, 100, 0), 0.0);
        assert_eq!(cpu_load_percent(0, 0, 0, 0, 0, 100), 100.0);
        // No elapsed time cannot divide by zero.
        assert_eq!(cpu_load_percent(10, 20, 30, 10, 20, 30), 0.0);
    }

    #[test]
    fn parses_luid_from_gpu_engine_instance_names() {
        assert_eq!(
            luid_key_from_instance("pid_1234_luid_0x00000000_0x00012345_phys_0_eng_0_engtype_3D"),
            Some((0x00000000, 0x00012345)),
        );
        assert_eq!(
            luid_key_from_instance("luid_0x00000001_0xabcdef01_phys_1"),
            Some((1, 0xabcdef01)),
        );
        assert_eq!(luid_key_from_instance("pid_1_eng_0"), None);
    }

    #[test]
    fn parses_protocol_fields_and_escapes_json() {
        let line = r#"{"cmd":"sample","id":42}"#;
        assert_eq!(json_string_field(line, "cmd").as_deref(), Some("sample"));
        assert_eq!(json_u64_field(line, "id"), Some(42));
        assert_eq!(json_string_field(r#"{"cmd":"a\"b"}"#, "cmd").as_deref(), Some("a\"b"));

        let snapshot = Snapshot {
            cpu: Some(CpuStat {
                current_load: 12.345,
                brand: Some("Intel \"Core\" \\ i5".into()),
            }),
            mem: Some(MemStat {
                total: 1000,
                used: 250,
            }),
            disks: vec![DiskStat {
                fs: "C:".into(),
                mount: "C:".into(),
                size: 500,
                used: 100,
            }],
            gpus: vec![GpuStat {
                model: Some("GPU\nA".into()),
                utilization: Some(55.555),
            }],
            cpu_temp: None,
        };
        let json = snapshot_json(&snapshot);
        assert!(json.contains(r#""cpu":{"currentLoad":12.35,"brand":"Intel \"Core\" \\ i5"}"#));
        assert!(json.contains(r#""mem":{"total":1000,"used":250}"#));
        assert!(json.contains(r#""disks":[{"fs":"C:","mount":"C:","size":500,"used":100}]"#));
        // Utilization clamped to 0..100 and emissions rounded to 2 decimals.
        assert!(json.contains(r#""gpus":[{"model":"GPU\nA","utilizationGpu":55.56}]"#));
        assert!(!json.contains("cpuTemp"));
    }

    #[test]
    fn serializes_optional_fields_cleanly() {
        assert_eq!(snapshot_json(&Snapshot::default()), r#"{"disks":[],"gpus":[]}"#);
        let snapshot = Snapshot {
            gpus: vec![GpuStat {
                model: None,
                utilization: Some(140.0),
            }],
            ..Snapshot::default()
        };
        assert_eq!(snapshot_json(&snapshot), r#"{"disks":[],"gpus":[{"utilizationGpu":100}]}"#);
    }
}
