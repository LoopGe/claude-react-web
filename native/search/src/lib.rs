// Native search kernel for claude-react-web.
//
// This crate mirrors the semantics of the TypeScript file-search tools
// (server/providers/native/tools/grep.ts, glob.ts, server/file-search.ts).
// It only touches the filesystem below an already-fenced absolute root and
// returns structured results; path validation, error wording and final output
// formatting stay in the TS wrappers. Constants (caps, skip lists) are passed
// in from the TS side so the two implementations cannot drift silently.

#![allow(non_snake_case)]

use std::cmp::Ordering;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::Arc;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use regex::Regex;

// ── napi surface ────────────────────────────────────────────────────────

#[napi]
pub struct CancelToken {
    flag: Arc<AtomicBool>,
}

#[napi]
impl CancelToken {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            flag: Arc::new(AtomicBool::new(false)),
        }
    }

    #[napi]
    pub fn cancel(&self) {
        self.flag.store(true, AtomicOrdering::Relaxed);
    }
}

impl CancelToken {
    fn token(&self) -> Arc<AtomicBool> {
        self.flag.clone()
    }
}

impl Default for CancelToken {
    fn default() -> Self {
        Self::new()
    }
}

#[napi(object)]
pub struct GrepOptions {
    pub root: String,
    pub pattern: String,
    pub include: Option<String>,
    pub rootIsFile: bool,
    pub maxFiles: u32,
    pub maxFileBytes: u32,
    pub maxMatches: u32,
    pub skipDirs: Vec<String>,
}

#[napi(object)]
pub struct GrepMatch {
    pub file: String,
    pub line: u32,
    pub text: String,
}

#[napi(object)]
pub struct GrepResult {
    pub filesScanned: u32,
    pub totalMatches: u32,
    pub matches: Vec<GrepMatch>,
    pub aborted: bool,
}

#[napi(object)]
pub struct GlobOptions {
    pub root: String,
    pub pattern: String,
    pub rootIsFile: bool,
    pub maxCollected: u32,
    pub skipDirs: Vec<String>,
}

#[napi(object)]
pub struct GlobResult {
    pub matched: Vec<String>,
    pub aborted: bool,
}

#[napi(object)]
pub struct WalkFilesOptions {
    pub root: String,
    pub excludedDirs: Vec<String>,
    pub maxEntries: u32,
}

#[napi(object)]
pub struct RankEntry {
    pub path: String,
    pub dir: bool,
}

pub struct GrepTask {
    opts: GrepOptions,
    cancel: Arc<AtomicBool>,
}

impl Task for GrepTask {
    type Output = GrepResult;
    type JsValue = GrepResult;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        run_grep(&self.opts, &self.cancel)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn grep(opts: GrepOptions, token: &CancelToken) -> AsyncTask<GrepTask> {
    AsyncTask::new(GrepTask {
        opts,
        cancel: token.token(),
    })
}

pub struct GlobTask {
    opts: GlobOptions,
    cancel: Arc<AtomicBool>,
}

impl Task for GlobTask {
    type Output = GlobResult;
    type JsValue = GlobResult;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        run_glob(&self.opts, &self.cancel)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn glob(opts: GlobOptions, token: &CancelToken) -> AsyncTask<GlobTask> {
    AsyncTask::new(GlobTask {
        opts,
        cancel: token.token(),
    })
}

#[napi(js_name = "walkFiles")]
pub fn walk_files(opts: WalkFilesOptions) -> napi::Result<Vec<String>> {
    let excluded: HashSet<&str> = opts.excludedDirs.iter().map(|s| s.as_str()).collect();
    let mut out = Vec::new();
    walk_files_impl(
        Path::new(&opts.root),
        &excluded,
        opts.maxEntries as usize,
        &mut out,
    )?;
    Ok(out)
}

#[napi(js_name = "rankPaths")]
pub fn rank_paths(paths: Vec<String>, query: String, limit: u32) -> Vec<RankEntry> {
    rank_paths_impl(paths, query, limit as usize)
}

// ── walker ──────────────────────────────────────────────────────────────

enum WalkEnd {
    Done,
    Stopped,
    Aborted,
}

fn is_cancelled(cancel: &AtomicBool) -> bool {
    cancel.load(AtomicOrdering::Relaxed)
}

fn path_to_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Depth-first walk mirroring the recursive JS generator in grep.ts:
/// `readdir` each directory, skip symlinks (Dirent::isDirectory/isFile are
/// false for them), recurse into directories in entry order. Stack entries are
/// reversed so popping yields the original entry order.
///
/// `visit` returns false to stop the walk early.
fn walk_tree(
    root: &Path,
    skip: &HashSet<&str>,
    cancel: &AtomicBool,
    visit: &mut dyn FnMut(&Path) -> bool,
) -> WalkEnd {
    if is_cancelled(cancel) {
        return WalkEnd::Aborted;
    }

    let mut stack: Vec<(PathBuf, bool)> = Vec::new(); // (path, is_dir)
    let mut stopped = false;

    let push_dir = |dir: &Path, stack: &mut Vec<(PathBuf, bool)>, stopped: &mut bool| {
        if is_cancelled(cancel) {
            *stopped = true;
            return;
        }
        let iter = match fs::read_dir(dir) {
            Ok(it) => it,
            Err(_) => return,
        };
        let mut children: Vec<(PathBuf, bool)> = Vec::new();
        for entry in iter {
            let entry = match entry {
                Ok(e) => e,
                Err(_) => continue,
            };
            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            if file_type.is_dir() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if skip.contains(name.as_ref()) {
                    continue;
                }
                children.push((entry.path(), true));
            } else if file_type.is_file() {
                children.push((entry.path(), false));
            }
            // symlinks / other dirent types are skipped, matching Node Dirent
        }
        for child in children.into_iter().rev() {
            stack.push(child);
        }
    };

    push_dir(root, &mut stack, &mut stopped);

    while let Some((path, is_dir)) = stack.pop() {
        if is_cancelled(cancel) {
            return WalkEnd::Aborted;
        }
        if is_dir {
            push_dir(&path, &mut stack, &mut stopped);
        } else if !visit(&path) {
            return WalkEnd::Stopped;
        }
    }

    if stopped {
        WalkEnd::Aborted
    } else {
        WalkEnd::Done
    }
}

// ── glob translation (mirrors globToRegExp in grep.ts) ──────────────────

fn collapse_double_star_slash(glob: &str) -> String {
    let bytes = glob.as_bytes();
    let mut out = String::with_capacity(glob.len());
    let mut i = 0;
    while i < bytes.len() {
        if glob[i..].starts_with("**/") {
            out.push_str("**/");
            i += 3;
            while glob[i..].starts_with("**/") {
                i += 3;
            }
        } else {
            let ch = glob[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn glob_to_regex(glob: &str) -> std::result::Result<Regex, String> {
    let collapsed = collapse_double_star_slash(glob);
    let chars: Vec<char> = collapsed.chars().collect();
    let mut out = String::with_capacity(collapsed.len() + 8);
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '*' {
            if i + 1 < chars.len() && chars[i + 1] == '*' {
                while i + 1 < chars.len() && chars[i + 1] == '*' {
                    i += 1;
                }
                if i + 1 < chars.len() && chars[i + 1] == '/' {
                    i += 1;
                    out.push_str("(?:.*/)?");
                } else {
                    out.push_str(".*");
                }
            } else {
                out.push_str("[^/]*");
            }
        } else if ch == '?' {
            out.push_str("[^/]");
        } else if "\\^$.|+()[]{}".contains(ch) {
            out.push('\\');
            out.push(ch);
        } else {
            out.push(ch);
        }
        i += 1;
    }
    Regex::new(&format!("^{}$", out)).map_err(|e| format!("invalid glob: {e}"))
}

// ── grep ────────────────────────────────────────────────────────────────

fn run_grep(opts: &GrepOptions, cancel: &AtomicBool) -> napi::Result<GrepResult> {
    let include_re = match &opts.include {
        Some(pattern) if !pattern.is_empty() => Some(
            glob_to_regex(pattern).map_err(napi::Error::from_reason)?,
        ),
        _ => None,
    };
    let regex = regress::Regex::new(&opts.pattern).map_err(|e| {
        napi::Error::from_reason(format!("ERR_NATIVE_REGEX_UNSUPPORTED: {e:?}"))
    })?;

    let skip: HashSet<&str> = opts.skipDirs.iter().map(|s| s.as_str()).collect();
    let max_files = opts.maxFiles as usize;
    let max_bytes = opts.maxFileBytes as usize;
    let max_matches = opts.maxMatches as usize;

    let mut result = GrepResult {
        filesScanned: 0,
        totalMatches: 0,
        matches: Vec::new(),
        aborted: false,
    };

    let root = Path::new(&opts.root);

    let mut scan_file = |file: &Path| -> bool {
        if result.filesScanned as usize >= max_files {
            return false;
        }
        if let Some(re) = &include_re {
            let name = file
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            if !re.is_match(&name) {
                return true;
            }
        }
        let buf = match fs::read(file) {
            Ok(b) => b,
            Err(_) => return true,
        };
        if buf.len() > max_bytes {
            return true;
        }
        let sniff_len = buf.len().min(1024);
        if buf[..sniff_len].contains(&0) {
            return true;
        }
        result.filesScanned += 1;

        let text = String::from_utf8_lossy(&buf);
        for (line_no, line) in (1u32..).zip(text.split('\n')) {
            if is_cancelled(cancel) {
                result.aborted = true;
                return false;
            }
            if regex.find(line).is_some() {
                result.totalMatches += 1;
                if result.matches.len() < max_matches {
                    result.matches.push(GrepMatch {
                        file: path_to_string(file),
                        line: line_no,
                        text: line.to_string(),
                    });
                }
            }
        }
        true
    };

    if opts.rootIsFile {
        if is_cancelled(cancel) {
            result.aborted = true;
            return Ok(result);
        }
        scan_file(root);
    } else {
        let end = walk_tree(root, &skip, cancel, &mut |path| scan_file(path));
        if matches!(end, WalkEnd::Aborted) {
            result.aborted = true;
        }
    }

    Ok(result)
}

// ── glob ────────────────────────────────────────────────────────────────

fn to_posix_walk_relative(root: &Path, file: &Path) -> String {
    let rel = file.strip_prefix(root).unwrap_or(file);
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    parts.join("/")
}

fn run_glob(opts: &GlobOptions, cancel: &AtomicBool) -> napi::Result<GlobResult> {
    let matcher =
        glob_to_regex(&opts.pattern).map_err(|e| napi::Error::from_reason(format!("ERR_NATIVE_GLOB: {e}")))?;
    let skip: HashSet<&str> = opts.skipDirs.iter().map(|s| s.as_str()).collect();
    let max_collected = opts.maxCollected as usize;
    let root = Path::new(&opts.root);
    let mut matched: Vec<String> = Vec::new();
    let mut aborted = false;

    if opts.rootIsFile {
        if is_cancelled(cancel) {
            aborted = true;
        } else {
            let name = root
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            if matcher.is_match(&name) {
                matched.push(path_to_string(root));
            }
        }
    } else if !is_cancelled(cancel) {
        let end = walk_tree(root, &skip, cancel, &mut |path| {
            let rel = to_posix_walk_relative(root, path);
            if matcher.is_match(&rel) {
                matched.push(path_to_string(path));
                if matched.len() >= max_collected {
                    return false; // early stop: observed enough
                }
            }
            true
        });
        if matches!(end, WalkEnd::Aborted) {
            aborted = true;
        }
    } else {
        aborted = true;
    }

    Ok(GlobResult { matched, aborted })
}

// ── @file fallback walk ─────────────────────────────────────────────────

/// Mirrors `walkFiles` in server/file-search.ts: a directory-level DFS stack,
/// returning `/`-separated paths relative to `root`, with the entry budget
/// incremented per dirent (skipped symlinks included). A failure to list the
/// root propagates; unreadable subdirectories are skipped.
fn walk_files_impl(
    root: &Path,
    excluded: &HashSet<&str>,
    max_entries: usize,
    out: &mut Vec<String>,
) -> napi::Result<()> {
    let mut stack: Vec<String> = vec![String::new()];
    let mut entries: usize = 0;

    while let Some(rel_dir) = stack.pop() {
        let dir: PathBuf = if rel_dir.is_empty() {
            root.to_path_buf()
        } else {
            root.join(&rel_dir)
        };
        let iter = match fs::read_dir(&dir) {
            Ok(it) => it,
            Err(err) => {
                if rel_dir.is_empty() {
                    return Err(napi::Error::from_reason(err.to_string()));
                }
                continue;
            }
        };
        for entry in iter {
            let entry = match entry {
                Ok(e) => e,
                Err(_) => continue,
            };
            entries += 1;
            if entries > max_entries {
                return Ok(());
            }
            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            let child_rel = if rel_dir.is_empty() {
                name
            } else {
                format!("{}/{}", rel_dir, name)
            };
            if file_type.is_dir() {
                if !excluded.contains(child_rel.rsplit('/').next().unwrap_or("")) {
                    stack.push(child_rel);
                }
            } else if file_type.is_file() {
                out.push(child_rel);
            }
        }
    }
    Ok(())
}

// ── @file fuzzy rank ────────────────────────────────────────────────────

struct Scored {
    path: String,
    dir: bool,
    tier: u8,
}

fn is_subsequence(needle: &str, haystack: &str) -> bool {
    let mut i = needle.chars();
    let mut wanted = match i.next() {
        Some(c) => c,
        None => return true,
    };
    for ch in haystack.chars() {
        if ch == wanted {
            match i.next() {
                Some(c) => wanted = c,
                None => return true,
            }
        }
    }
    false
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn js_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn rank_paths_impl(paths: Vec<String>, query: String, limit: usize) -> Vec<RankEntry> {
    let q = query.to_lowercase();
    let mut dirs: Vec<String> = Vec::new();
    let mut seen_dirs: HashSet<String> = HashSet::new();
    for file in &paths {
        let mut end = file.len();
        loop {
            let prefix = &file[..end];
            let slash = match prefix.rfind('/') {
                Some(i) if i > 0 => i,
                _ => break,
            };
            let dir = prefix[..slash].to_string();
            if !seen_dirs.insert(dir.clone()) {
                break;
            }
            dirs.push(dir);
            end = slash;
        }
    }

    let mut scored: Vec<Scored> = Vec::new();

    let mut consider = |path: &str, dir: bool| {
        let p = path.to_lowercase();
        let base = match p.rfind('/') {
            Some(i) => &p[i + 1..],
            None => p.as_str(),
        };
        let tier = if base == q || p == q {
            0
        } else if base.starts_with(&q) || p.starts_with(&q) {
            1
        } else if p.contains(&q) {
            2
        } else if is_subsequence(&q, &p) {
            3
        } else {
            return;
        };
        scored.push(Scored {
            path: path.to_string(),
            dir,
            tier,
        });
    };

    for file in &paths {
        consider(file, false);
    }
    for dir in &dirs {
        consider(dir, true);
    }

    scored.sort_by(|a, b| {
        a.tier
            .cmp(&b.tier)
            .then_with(|| b.dir.cmp(&a.dir))
            .then_with(|| utf16_len(&a.path).cmp(&utf16_len(&b.path)))
            .then_with(|| js_cmp(&a.path, &b.path))
    });

    scored
        .into_iter()
        .take(limit)
        .map(|s| RankEntry {
            path: s.path,
            dir: s.dir,
        })
        .collect()
}

// ── tests ───────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{create_dir_all, write};

    fn tmp(name: &str) -> PathBuf {
        let mut dir = std::env::temp_dir();
        dir.push(format!(
            "crw-native-search-{}-{}-{}",
            name,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        create_dir_all(&dir).unwrap();
        dir
    }

    fn opts(root: &Path, pattern: &str) -> GlobOptions {
        GlobOptions {
            root: path_to_string(root),
            pattern: pattern.to_string(),
            rootIsFile: false,
            maxCollected: 101,
            skipDirs: vec!["node_modules".into(), ".git".into(), "dist".into()],
        }
    }

    fn grep_opts(root: &Path, pattern: &str, include: Option<&str>, root_is_file: bool) -> GrepOptions {
        GrepOptions {
            root: path_to_string(root),
            pattern: pattern.to_string(),
            include: include.map(|s| s.to_string()),
            rootIsFile: root_is_file,
            maxFiles: 400,
            maxFileBytes: 2 * 1024 * 1024,
            maxMatches: 200,
            skipDirs: vec!["node_modules".into(), ".git".into(), "dist".into()],
        }
    }

    #[test]
    fn glob_translation_matches_expectations() {
        let fixtures: &[(&str, &str, bool)] = &[
            ("**/*.ts", "root.ts", true),
            ("**/*.ts", "src/nested/a.ts", true),
            ("**/*.ts", "a.md", false),
            ("src/*.ts", "src/x.ts", true),
            ("src/*.ts", "src/nested/x.ts", false),
            ("src?a.ts", "srcXa.ts", true),
            ("src?a.ts", "src/a.ts", false),
            ("**/**/**/**/*.ts", "a/b/c.ts", true),
            ("a\\b.ts", "a\\b.ts", true),
        ];
        for (glob, path, expected) in fixtures {
            let re = glob_to_regex(glob).unwrap();
            assert_eq!(re.is_match(path), *expected, "glob={glob} path={path}");
        }
    }

    #[test]
    fn grep_skips_dirs_and_caps_matches() {
        let dir = tmp("grep");
        create_dir_all(dir.join("node_modules")).unwrap();
        create_dir_all(dir.join("src")).unwrap();
        write(dir.join("node_modules/x.ts"), "target\n").unwrap();
        write(dir.join("src/a.ts"), "target\ntarget\n").unwrap();
        write(dir.join("b.md"), "target\n").unwrap();

        let cancel = AtomicBool::new(false);
        let res = run_grep(&grep_opts(&dir, "target", None, false), &cancel).unwrap();
        assert_eq!(res.matches.len(), 3);
        assert_eq!(res.totalMatches, 3);
        assert_eq!(res.filesScanned, 2);

        let res = run_grep(&grep_opts(&dir, "target", Some("*.ts"), false), &cancel).unwrap();
        assert_eq!(res.matches.len(), 2);
        assert_eq!(res.totalMatches, 2);
        assert!(res.matches.iter().all(|m| m.file.ends_with("a.ts")));

        let res = run_grep(&grep_opts(&dir, "(", None, false), &cancel);
        assert!(res.is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn grep_skips_binary_oversized_and_truncates_holds_total() {
        let dir = tmp("grep-caps");
        write(dir.join("bin.ts"), b"target\0rest").unwrap();
        let mut big = vec![b't'; 20];
        big.resize(2 * 1024 * 1024 + 1, b'a');
        write(dir.join("big.ts"), &big).unwrap();
        write(dir.join("a.ts"), "x\ntarget\nx\ntarget\n").unwrap();

        let mut o = grep_opts(&dir, "target", None, false);
        o.maxMatches = 1;
        let cancel = AtomicBool::new(false);
        let res = run_grep(&o, &cancel).unwrap();
        assert_eq!(res.filesScanned, 1);
        assert_eq!(res.totalMatches, 2);
        assert_eq!(res.matches.len(), 1);
        assert_eq!(res.matches[0].line, 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn glob_walks_and_stops_at_cap() {
        let dir = tmp("glob");
        create_dir_all(dir.join("src/nested")).unwrap();
        create_dir_all(dir.join("node_modules")).unwrap();
        write(dir.join("root.ts"), "x").unwrap();
        write(dir.join("src/nested/a.ts"), "x").unwrap();
        write(dir.join("node_modules/ignored.ts"), "x").unwrap();

        let cancel = AtomicBool::new(false);
        let res = run_glob(&opts(&dir, "**/*.ts"), &cancel).unwrap();
        let mut names: Vec<String> = res
            .matched
            .iter()
            .map(|p| Path::new(p).strip_prefix(&dir).unwrap().to_string_lossy().replace('\\', "/"))
            .collect();
        names.sort();
        assert_eq!(names, vec!["root.ts", "src/nested/a.ts"]);

        for i in 0..150 {
            write(dir.join(format!("f{i:03}.txt")), "x").unwrap();
        }
        let res = run_glob(&opts(&dir, "*.txt"), &cancel).unwrap();
        assert_eq!(res.matched.len(), 101);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rank_paths_matches_ts_ordering() {
        let files: Vec<String> = vec![
            "foo.ts".into(),
            "foo.tsx".into(),
            "xfoo.ts".into(),
            "zzz.ts".into(),
        ];
        let res = rank_paths_impl(files, "foo.ts".into(), 20);
        let paths: Vec<&str> = res.iter().map(|r| r.path.as_str()).collect();
        assert_eq!(paths, vec!["foo.ts", "foo.tsx", "xfoo.ts"]);

        let files = vec!["foo/bar.ts".into(), "foo.ts".into()];
        let res = rank_paths_impl(files, "foo".into(), 20);
        assert_eq!(res[0].path, "foo");
        assert!(res[0].dir);
        assert_eq!(res[1].path, "foo.ts");
        assert!(!res[1].dir);

        let files = vec!["foo-bar.ts".into(), "zzz.ts".into()];
        let res = rank_paths_impl(files, "fb".into(), 20);
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].path, "foo-bar.ts");
    }

    #[test]
    fn abort_is_observed() {
        let dir = tmp("abort");
        create_dir_all(dir.join("src")).unwrap();
        write(dir.join("a.ts"), "target\n").unwrap();
        let cancel = AtomicBool::new(true);
        let res = run_grep(&grep_opts(&dir, "target", None, false), &cancel).unwrap();
        assert!(res.aborted);
        let res = run_glob(&opts(&dir, "**/*.ts"), &cancel).unwrap();
        assert!(res.aborted);
        let _ = fs::remove_dir_all(&dir);
    }
}
