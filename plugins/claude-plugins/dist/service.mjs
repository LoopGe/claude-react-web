import { createRequire as __crwCreateRequire } from 'node:module';const require=__crwCreateRequire(import.meta.url);

// plugins/claude-plugins/src/adoption.ts
var MAX_IMPORT_SOURCE_BYTES = 64 * 1024 * 1024;
var SCAN_WINDOW_BYTES = 64 * 1024;
var MAX_FILES = 2e3;
var MAX_DEPTH = 2;
var ROOT = "claude.projects";
var SKIP_LINE_TYPES = /* @__PURE__ */ new Set([
  // Claude Code 2.1 bookkeeping records. They carry UI/session metadata, not
  // conversation content; refusing on one blocks the whole transcript.
  "file-history-snapshot",
  "file-history-delta",
  "queue-operation",
  "summary",
  "progress",
  "last-prompt",
  "attachment",
  "ai-title",
  "custom-title",
  "agent-name",
  "tool_use_summary",
  "tool_progress",
  "atis-latch",
  "bridge-session",
  "frame-link",
  "cost-state",
  "mode",
  "permission-mode",
  "pr-link",
  "isolation-latch",
  "relocated",
  "launched",
  "started",
  "result",
  "api-request",
  "api-request-blob",
  "api-request-shape",
  "worktree-state",
  "tools-used"
]);
var SIDECHAIN_SPAWNERS = /* @__PURE__ */ new Set(["Agent", "Task", "Explore"]);
var IMAGE_MEDIA_TYPES = /* @__PURE__ */ new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
var IMAGE_REF_ID = /^sha256:[a-f0-9]{64}$/;
var SYNTHETIC_FRAME_PREFIX_RE = /^\s*<(command-name|command-message|command-args|bash-input|bash-stdout|bash-stderr|local-command-stdout|local-command-stderr)>/;
var INTERRUPT_PLACEHOLDER_RE = /^\s*\[Request interrupted by user[^\]]*\]\s*$/;
var PROMPT_PREVIEW_MAX_CHARS = 120;
function isObj(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function clone(value) {
  return structuredClone(value);
}
function condense(text) {
  const joined = String(text).replace(/\s+/g, " ").trim();
  if (!joined) return "";
  const chars = Array.from(joined);
  return chars.length > PROMPT_PREVIEW_MAX_CHARS ? `${chars.slice(0, PROMPT_PREVIEW_MAX_CHARS).join("")}\u2026` : joined;
}
function isInterruptPlaceholder(content) {
  if (typeof content === "string") return INTERRUPT_PLACEHOLDER_RE.test(content);
  if (!Array.isArray(content)) return false;
  let saw = false;
  for (const block of content) {
    if (!isObj(block) || block.type !== "text" || typeof block.text !== "string") return false;
    if (!INTERRUPT_PLACEHOLDER_RE.test(block.text)) return false;
    saw = true;
  }
  return saw;
}
function parseLastPrompt(tail) {
  if (!tail.trim()) return void 0;
  let lastPrompt = null;
  let userHit = null;
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lastPrompt && userHit) break;
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(obj)) continue;
    if (obj.type === "last-prompt" && lastPrompt === null) {
      lastPrompt = {
        index: i,
        text: typeof obj.lastPrompt === "string" ? condense(obj.lastPrompt) || void 0 : void 0
      };
      continue;
    }
    if (userHit === null && obj.type === "user" && obj.isMeta !== true && obj.isSidechain !== true && obj.isCompactSummary !== true) {
      const message2 = obj.message;
      const content = isObj(message2) ? message2.content : void 0;
      if (typeof content === "string") {
        if (!isInterruptPlaceholder(content) && !SYNTHETIC_FRAME_PREFIX_RE.test(content)) {
          const text = condense(content);
          if (text) userHit = { index: i, text };
        }
      } else if (Array.isArray(content) && !isInterruptPlaceholder(content)) {
        let hasToolResult = false;
        const texts = [];
        for (const block of content) {
          if (!isObj(block)) continue;
          if (block.type === "tool_result") hasToolResult = true;
          else if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
        }
        if (!hasToolResult) {
          const text = condense(texts.join(" "));
          if (text && !SYNTHETIC_FRAME_PREFIX_RE.test(text)) userHit = { index: i, text };
        }
      }
    }
  }
  if (lastPrompt && (!userHit || lastPrompt.index > userHit.index)) return lastPrompt.text;
  return userHit?.text;
}
function firstCwd(head) {
  for (const raw of head.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (isObj(obj) && typeof obj.cwd === "string" && isAbsolutePath(obj.cwd)) return obj.cwd;
    } catch {
    }
  }
  return void 0;
}
function isAbsolutePath(p) {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}
function isImageRefBlock(block) {
  if (!isObj(block) || block.type !== "image" || !isObj(block.attachment)) return false;
  const ref = block.attachment;
  return typeof ref.id === "string" && IMAGE_REF_ID.test(ref.id) && typeof ref.mediaType === "string" && IMAGE_MEDIA_TYPES.has(ref.mediaType) && typeof ref.bytes === "number" && Number.isFinite(ref.bytes) && ref.bytes >= 0 && typeof ref.width === "number" && Number.isInteger(ref.width) && ref.width > 0 && typeof ref.height === "number" && Number.isInteger(ref.height) && ref.height > 0;
}
function mapBlock(b) {
  if (!isObj(b)) return { error: "content block is not an object" };
  switch (b.type) {
    case "text":
      return typeof b.text === "string" ? { type: "text", text: b.text } : { error: "text block has no string text" };
    case "thinking":
      if (typeof b.thinking !== "string") return { error: "thinking block has no string thinking" };
      return {
        type: "reasoning",
        text: b.thinking,
        ...typeof b.signature === "string" ? { signature: b.signature } : {}
      };
    case "redacted_thinking":
      if (typeof b.data !== "string") return { error: "redacted_thinking block has no string data" };
      return { type: "reasoning", text: "", redacted: true, data: b.data };
    case "tool_use":
      if (typeof b.id !== "string" || typeof b.name !== "string") return { error: "tool_use block missing id/name" };
      if (!isObj(b.input)) return { error: `tool_use ${b.name} has no object input` };
      return { type: "tool-call", id: b.id, name: b.name, arguments: JSON.stringify(b.input) };
    case "image": {
      if (isObj(b.attachment)) {
        const block = { type: "image", attachment: b.attachment };
        return isImageRefBlock(block) ? block : { error: "image attachment ref is malformed" };
      }
      if (isObj(b.source) && b.source.type === "base64" && typeof b.source.data === "string" && typeof b.source.media_type === "string" && IMAGE_MEDIA_TYPES.has(b.source.media_type)) {
        return { type: "image", source: { type: "base64", data: b.source.data, media_type: b.source.media_type } };
      }
      return { error: "image block has neither a valid ref nor a supported base64 source" };
    }
    default:
      return { error: `unknown content block type ${String(b.type)}` };
  }
}
function mapUsage(u) {
  if (!isObj(u)) return void 0;
  const usage = {
    inputTokens: typeof u.input_tokens === "number" ? u.input_tokens : 0,
    outputTokens: typeof u.output_tokens === "number" ? u.output_tokens : 0
  };
  if (typeof u.cache_read_input_tokens === "number") usage.cacheReadTokens = u.cache_read_input_tokens;
  if (typeof u.cache_creation_input_tokens === "number") usage.cacheWriteTokens = u.cache_creation_input_tokens;
  return usage;
}
function contextSnapshot(cwd) {
  return `<system-reminder>Working directory: ${cwd}
Current time: ${(/* @__PURE__ */ new Date()).toISOString()}</system-reminder>`;
}
function refuse(reason, index) {
  return { ok: false, reason, index };
}
async function convertLines(lines, facts) {
  const events = [];
  let seq = 0;
  let pendingBoundary;
  let pendingAssistant;
  let lastSpawnerId;
  const push = (event) => {
    events.push({ ...event, seq: seq++ });
  };
  const flushAssistant = () => {
    if (!pendingAssistant) return;
    const p = pendingAssistant;
    pendingAssistant = void 0;
    if (p.blocks.length === 0) return;
    push({
      type: "assistant/message",
      time: p.time,
      parentToolUseId: p.parent,
      data: {
        message: {
          role: "assistant",
          id: p.lastLineUuid,
          content: p.blocks,
          source: { kind: "model", provider: "claude", model: p.model }
        },
        stream: [],
        ...p.usage ? { usage: p.usage } : {},
        ...p.stopReason ? { rawStopReason: p.stopReason } : {}
      }
    });
  };
  const lineTime = (line, index) => {
    const t = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : NaN;
    return Number.isFinite(t) ? t : { error: `line ${index} has no valid timestamp` };
  };
  const parentOf = (line) => {
    if (typeof line.parent_tool_use_id === "string") return line.parent_tool_use_id;
    if (line.isSidechain === true) return lastSpawnerId ?? "sidechain:unknown";
    return null;
  };
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && i % 500 === 0) await new Promise((resolve6) => setImmediate(resolve6));
    const raw = lines[i];
    if (!isObj(raw)) return refuse(`line ${i} is not an object`, i);
    const line = raw;
    const type = line.type;
    if (typeof type !== "string") return refuse(`line ${i} has no type`, i);
    if (SKIP_LINE_TYPES.has(type) || type.startsWith("artifact-")) continue;
    if (type === "system") {
      if (line.subtype === "compact_boundary") {
        flushAssistant();
        const time2 = lineTime(line, i);
        if (typeof time2 !== "number") return refuse(time2.error, i);
        pendingBoundary = { uuid: typeof line.uuid === "string" ? line.uuid : `compact-${i}`, time: time2 };
      }
      continue;
    }
    if (type !== "user" && type !== "assistant") return refuse(`unknown line type ${type}`, i);
    const time = lineTime(line, i);
    if (typeof time !== "number") return refuse(time.error, i);
    const uuid = typeof line.uuid === "string" ? line.uuid : void 0;
    if (!uuid) return refuse(`line ${i} (${type}) has no uuid`, i);
    const message2 = line.message;
    if (!isObj(message2)) return refuse(`line ${i} (${type}) has no message object`, i);
    const parent = parentOf(line);
    const content = message2.content;
    if (type === "assistant") {
      if (pendingBoundary) return refuse(`compact boundary before assistant line ${i} has no summary`, i);
      if (!Array.isArray(content)) return refuse(`assistant line ${i} content is not an array`, i);
      const identity = typeof message2.id === "string" ? message2.id : uuid;
      const blocks2 = [];
      for (const b of content) {
        const mapped = mapBlock(b);
        if ("error" in mapped) return refuse(`assistant line ${i}: ${mapped.error}`, i);
        if (mapped.type === "text" && typeof mapped.text === "string" && mapped.text.length === 0) continue;
        blocks2.push(mapped);
        if (mapped.type === "tool-call" && parent === null && typeof mapped.name === "string" && SIDECHAIN_SPAWNERS.has(mapped.name) && typeof mapped.id === "string") {
          lastSpawnerId = mapped.id;
        }
      }
      const usage = mapUsage(message2.usage);
      const stopReason = typeof message2.stop_reason === "string" ? message2.stop_reason : void 0;
      if (pendingAssistant && pendingAssistant.identity === identity && pendingAssistant.parent === parent) {
        pendingAssistant.blocks.push(...blocks2);
        pendingAssistant.usage ??= usage;
        if (stopReason) pendingAssistant.stopReason = stopReason;
        pendingAssistant.lastLineUuid = uuid;
      } else {
        flushAssistant();
        pendingAssistant = {
          identity,
          lastLineUuid: uuid,
          time,
          parent,
          model: typeof message2.model === "string" ? message2.model : "unknown",
          blocks: blocks2,
          usage,
          stopReason
        };
      }
      continue;
    }
    flushAssistant();
    const isSummary = line.isCompactSummary === true;
    if (isSummary) {
      const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => isObj(b) && b.type === "text" && typeof b.text === "string" ? b.text : "").join("") : "";
      const boundary = pendingBoundary;
      pendingBoundary = void 0;
      push({
        type: "session/compact",
        time: boundary?.time ?? time,
        parentToolUseId: parent,
        data: {
          text,
          context: contextSnapshot(facts.cwd),
          uuid: boundary?.uuid ?? uuid,
          timestamp: new Date(boundary?.time ?? time).toISOString()
        }
      });
      continue;
    }
    if (pendingBoundary) return refuse(`compact boundary before user line ${i} has no summary`, i);
    if (line.isMeta === true) continue;
    if (!Array.isArray(content) && typeof content !== "string") {
      return refuse(`user line ${i} content is neither string nor array`, i);
    }
    if (typeof content === "string" && content.length === 0) continue;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    const userBlocks = [];
    const resultEvents = [];
    for (const b of blocks) {
      if (isObj(b) && b.type === "tool_result") {
        if (typeof b.tool_use_id !== "string") return refuse(`user line ${i}: tool_result without tool_use_id`, i);
        const rc = b.content;
        if (rc !== void 0 && rc !== null && typeof rc !== "string" && !Array.isArray(rc)) {
          return refuse(`user line ${i}: tool_result content is neither string nor array`, i);
        }
        const rRaw = typeof rc === "string" ? [{ type: "text", text: rc }] : Array.isArray(rc) ? rc : [];
        const rBlocks = [];
        for (const rb of rRaw) {
          const mapped2 = mapBlock(rb);
          if ("error" in mapped2) return refuse(`user line ${i} tool_result: ${mapped2.error}`, i);
          rBlocks.push(mapped2);
        }
        resultEvents.push({
          type: "tool/result",
          time,
          parentToolUseId: parent,
          data: {
            message: clone({
              role: "tool",
              id: `${uuid}:${b.tool_use_id}`,
              toolCallId: b.tool_use_id,
              content: rBlocks,
              source: { kind: "tool", callId: b.tool_use_id },
              ...b.is_error === true ? { isError: true } : {}
            })
          }
        });
        continue;
      }
      const mapped = mapBlock(b);
      if ("error" in mapped) return refuse(`user line ${i}: ${mapped.error}`, i);
      if (mapped.type === "text" && typeof mapped.text === "string" && mapped.text.length === 0) continue;
      userBlocks.push(mapped);
    }
    for (const event of resultEvents) push(event);
    if (userBlocks.length > 0) {
      push({
        type: "user/message",
        time,
        parentToolUseId: parent,
        data: clone({ role: "user", id: uuid, content: userBlocks, source: { kind: "user" } })
      });
    }
  }
  flushAssistant();
  if (pendingBoundary) return refuse("transcript ends with an unpaired compact boundary", lines.length - 1);
  return { ok: true, events };
}
async function candidateFor(file, io, withPreview) {
  const parts = file.relPath.split("/");
  if (parts.length !== 2) return void 0;
  const fileName = parts[1];
  if (!fileName.endsWith(".jsonl")) return void 0;
  const sourceId = fileName.slice(0, -".jsonl".length);
  if (!/^[A-Za-z0-9_-]+$/.test(sourceId)) return void 0;
  const head = await io.read(file, { maxBytes: SCAN_WINDOW_BYTES, from: "start" });
  const cwd = firstCwd(head);
  if (!cwd) return void 0;
  let preview;
  if (withPreview) {
    const tail = await io.read(file, { maxBytes: SCAN_WINDOW_BYTES, from: "end" });
    preview = parseLastPrompt(tail);
  }
  return {
    ref: file.ref,
    sourceId,
    cwd,
    updatedAt: file.mtimeMs,
    ...preview === void 0 ? {} : { preview },
    bytes: file.bytes,
    mtimeMs: file.mtimeMs
  };
}
var handler = {
  async scan(io) {
    const files = await io.walk(ROOT, { maxDepth: MAX_DEPTH, maxFiles: MAX_FILES });
    const best = /* @__PURE__ */ new Map();
    for (const file of files) {
      try {
        const candidate = await candidateFor(file, io, true);
        if (!candidate) continue;
        const prev = best.get(candidate.sourceId);
        if (!prev || candidate.mtimeMs > prev.mtimeMs) best.set(candidate.sourceId, candidate);
      } catch {
      }
    }
    return Array.from(best.values());
  },
  async lookup(sourceId, io) {
    const files = await io.walk(ROOT, { maxDepth: MAX_DEPTH, maxFiles: MAX_FILES });
    let best;
    for (const file of files) {
      if (file.relPath.split("/")[1] !== `${sourceId}.jsonl`) continue;
      try {
        const candidate = await candidateFor(file, io, false);
        if (candidate && (!best || candidate.mtimeMs > best.mtimeMs)) best = candidate;
      } catch {
      }
    }
    return best;
  },
  async convert(candidate, io) {
    let raw;
    try {
      raw = await io.read(candidate, { maxBytes: MAX_IMPORT_SOURCE_BYTES });
    } catch (err2) {
      const code = err2 && typeof err2 === "object" && "code" in err2 ? err2.code : void 0;
      return refuse(`cannot read CLI transcript${code ? ` (${String(code)})` : ""}`, 0);
    }
    let lines;
    try {
      const rawLines = raw.split("\n").filter((line) => line.trim().length > 0);
      lines = [];
      for (let i = 0; i < rawLines.length; i++) {
        if (i > 0 && i % 500 === 0) await new Promise((resolve6) => setImmediate(resolve6));
        lines.push(JSON.parse(rawLines[i]));
      }
    } catch (err2) {
      return refuse(`malformed CLI transcript JSON (${err2 instanceof Error ? err2.message : String(err2)})`, 0);
    }
    return convertLines(lines, { cwd: candidate.cwd });
  }
};

// plugins/claude-plugins/src/memory.ts
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

// shared/project-slug.ts
var SLUG_MAX_LENGTH = 200;
function projectSlug(cwd) {
  const base = cwd.replace(/[/\\]+$/, "").replace(/[^a-zA-Z0-9]/g, "-");
  if (base.length <= SLUG_MAX_LENGTH) return base;
  let h = 0;
  for (let i = 0; i < cwd.length; i++) {
    h = (h << 5) - h + cwd.charCodeAt(i) | 0;
  }
  return `${base.slice(0, SLUG_MAX_LENGTH)}-${Math.abs(h).toString(36)}`;
}

// plugins/claude-plugins/src/memory.ts
var MAX_FILE_BYTES = 1048576;
var PROJECT_CANDIDATES = ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"];
var MAX_POINTER_HOPS = 8;
function claudeConfigDir(env = process.env, home = homedir()) {
  const override = env.CLAUDE_CONFIG_DIR;
  const raw = override !== void 0 && override.trim() !== "" ? resolve(override) : join(home, ".claude");
  return raw.normalize("NFC");
}
function isAbsent(err2) {
  const code = err2?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
function isAtOrBelow(dir, base) {
  return dir === base || dir.startsWith(base.endsWith(sep) ? base : base + sep);
}
async function gitMarker(dir, statFile) {
  const path = join(dir, ".git");
  let st;
  try {
    st = await statFile(path);
  } catch (err2) {
    if (!isAbsent(err2)) throw err2;
    return null;
  }
  if (st.isFile()) return "file";
  if (st.isDirectory()) return "dir";
  return null;
}
async function readPointer(dir, readTextFile, warn) {
  const path = join(dir, ".git");
  let text;
  try {
    text = await readTextFile(path, "utf8");
  } catch (err2) {
    if (!isAbsent(err2)) throw err2;
    return null;
  }
  const m = /^gitdir:\s*(.+)$/m.exec(text);
  if (!m) {
    warn(`malformed worktree pointer (no gitdir: line): ${path}`);
    return null;
  }
  return resolve(dir, m[1].trim());
}
function originRootOf(gitdir) {
  let root = gitdir;
  if (basename(dirname(root)) === "worktrees") root = dirname(dirname(root));
  if (basename(root) === ".git") root = dirname(root);
  return root;
}
function createClaudeMemoryReader(deps = {}) {
  const warn = deps.warn ?? (() => {
  });
  const statFile = deps.statFile ?? ((path) => stat(path));
  const readTextFile = deps.readFile ?? ((path, encoding) => readFile(path, encoding));
  const cache = /* @__PURE__ */ new Map();
  async function loadOne(out, unavailable, path, scope, maxSourceBytes) {
    let st;
    try {
      st = await statFile(path);
    } catch (err2) {
      if (!isAbsent(err2)) {
        warn(`memory file stat failed: ${path}: ${err2.message}`);
        unavailable.push({ path, scope });
        return "unavailable";
      }
      return "absent";
    }
    if (!st.isFile()) return "absent";
    if (st.size > maxSourceBytes) {
      warn(`memory file over ${maxSourceBytes}-byte cap, skipped: ${path} (${st.size} bytes)`);
      unavailable.push({ path, scope });
      return "unavailable";
    }
    const hit = cache.get(path);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      out.push({ path, scope, content: hit.content });
      return "loaded";
    }
    let content;
    try {
      content = await readTextFile(path, "utf8");
    } catch (err2) {
      if (!isAbsent(err2)) {
        warn(`memory file read failed: ${path}: ${err2.message}`);
        unavailable.push({ path, scope });
        return "unavailable";
      }
      return "absent";
    }
    cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, content });
    out.push({ path, scope, content });
    return "loaded";
  }
  return {
    async read(cwd, extraDirs = [], options = {}) {
      const out = [];
      const unavailable = [];
      const configDir = deps.configDir ?? claudeConfigDir();
      const fsRoot = deps.fsRoot ? resolve(deps.fsRoot) : null;
      const maxSourceBytes = typeof options.maxSourceBytes === "number" && Number.isFinite(options.maxSourceBytes) && options.maxSourceBytes > 0 ? options.maxSourceBytes : MAX_FILE_BYTES;
      const projectCandidates = Array.isArray(options.candidates) ? [...new Set(options.candidates)].filter((candidate) => PROJECT_CANDIDATES.includes(candidate)) : PROJECT_CANDIDATES;
      await loadOne(out, unavailable, join(configDir, "CLAUDE.md"), "user", maxSourceBytes);
      const chain1 = [];
      let current = resolve(cwd);
      let worktreeRoot = null;
      let repoRoot = null;
      let originRoot = null;
      for (; ; ) {
        if (fsRoot && !isAtOrBelow(current, fsRoot)) break;
        chain1.push(current);
        const marker = await gitMarker(current, statFile);
        if (marker === "file") {
          worktreeRoot = current;
          const gitdir = await readPointer(current, readTextFile, warn);
          if (gitdir) originRoot = originRootOf(gitdir);
          break;
        }
        if (marker === "dir") repoRoot = current;
        const up = dirname(current);
        if (up === current) break;
        current = up;
      }
      const chain2 = [];
      if (worktreeRoot && originRoot) {
        const visited = /* @__PURE__ */ new Set([worktreeRoot]);
        let cur = originRoot;
        let hops = 0;
        for (; ; ) {
          if (fsRoot && !isAtOrBelow(cur, fsRoot)) break;
          if (visited.has(cur)) break;
          visited.add(cur);
          chain2.push(cur);
          const marker = await gitMarker(cur, statFile);
          if (marker === "file") {
            const gitdir = await readPointer(cur, readTextFile, warn);
            if (!gitdir) break;
            hops += 1;
            if (hops > MAX_POINTER_HOPS) break;
            cur = originRootOf(gitdir);
            continue;
          }
          const up = dirname(cur);
          if (up === cur) break;
          cur = up;
        }
      }
      const seen = /* @__PURE__ */ new Map();
      async function collect2(dirs, base) {
        for (const dir of dirs) {
          for (const candidate of projectCandidates) {
            const path = join(dir, candidate);
            const scope = candidate === "CLAUDE.local.md" ? "local" : "project";
            const key = base && isAtOrBelow(dir, base) ? relative(base, path) : path;
            const prior = seen.get(key);
            if (prior === "loaded") continue;
            if (prior === "unavailable") {
              if (!unavailable.some((entry2) => entry2.path === path && entry2.scope === scope)) {
                unavailable.push({ path, scope });
              }
              continue;
            }
            const status = await loadOne(out, unavailable, path, scope, maxSourceBytes);
            if (status !== "absent") seen.set(key, status);
          }
        }
      }
      await collect2([...chain1].reverse(), worktreeRoot ?? repoRoot);
      await collect2(chain2, originRoot);
      for (const dir of extraDirs ?? []) {
        await collect2([resolve(dir)], worktreeRoot ?? repoRoot);
      }
      return {
        files: out,
        isGitRepo: worktreeRoot !== null || repoRoot !== null,
        ...unavailable.length > 0 ? { unavailable } : {}
      };
    }
  };
}
function claudeProjectMemoryDir(cwd) {
  return join(claudeConfigDir(), "projects", projectSlug(cwd), "memory");
}
function registerClaudeMemory(ctx2) {
  const reader = createClaudeMemoryReader({ warn: (message2) => ctx2.log.warn(message2) });
  const sourceLease = ctx2.memory.register("claude-md", {
    read: ({ cwd, dirs, candidates, maxSourceBytes }) => reader.read(cwd, dirs, { candidates, maxSourceBytes })
  });
  const storeLease = ctx2.memoryStores.register("claude", {
    resolve: (cwd) => claudeProjectMemoryDir(cwd)
  });
  return {
    dispose() {
      sourceLease.dispose();
      storeLease.dispose();
    }
  };
}

// plugins/claude-plugins/src/store.ts
import { promises as fs3, existsSync as existsSync2 } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve as resolvePath2, join as join6 } from "node:path";
import { createHash as createHash2 } from "node:crypto";

// server/json-file-store.ts
import { promises as fs } from "node:fs";
import { join as join4, resolve as resolvePath } from "node:path";
import { homedir as homedir2 } from "node:os";
import { randomBytes } from "node:crypto";

// server/log.ts
import { createWriteStream, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join as joinPath } from "node:path";
var LEVELS = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
  trace: 4
};
function parseLevel(v, fallback) {
  if (!v) return fallback;
  const k = v.toLowerCase();
  return k in LEVELS ? k : fallback;
}
function parseScopes(v) {
  if (!v) return null;
  const items = v.split(",").map((s) => s.trim()).filter(Boolean);
  return items.length > 0 ? new Set(items) : null;
}
var DEBUG_SESSION_FORCED = process.env.DEBUG_SESSION === "1" || process.env.DEBUG_SESSION === "true";
var DEFAULT_LEVEL = DEBUG_SESSION_FORCED ? "debug" : "info";
var LOG_LEVEL_FROM_ENV = typeof process.env.LOG_LEVEL === "string" && process.env.LOG_LEVEL.trim() !== "" || DEBUG_SESSION_FORCED;
var LOG_SCOPES_FROM_ENV = typeof process.env.LOG_SCOPES === "string" && process.env.LOG_SCOPES.trim() !== "";
var state = {
  level: parseLevel(process.env.LOG_LEVEL, DEFAULT_LEVEL),
  scopes: parseScopes(process.env.LOG_SCOPES)
};
var forceStderr = false;
function scopeAllowed(scope) {
  if (!state.scopes) return true;
  return state.scopes.has(scope) || state.scopes.has("*");
}
function passes(scope, level) {
  if (LEVELS[level] > LEVELS[state.level]) return false;
  return scopeAllowed(scope);
}
function createLogger(scope) {
  const tag = `[${scope}]`;
  function emit(level, consoleFn, args) {
    if (!passes(scope, level)) return;
    const fn = forceStderr && (level === "info" || level === "debug" || level === "trace") ? console.error : consoleFn;
    fn(tag, ...args);
    writeToFile(tag, args);
    writeToRing(scope, level, args);
  }
  return {
    error: (...args) => emit("error", console.error, args),
    warn: (...args) => emit("warn", console.warn, args),
    info: (...args) => emit("info", console.log, args),
    debug: (...args) => emit("debug", console.log, args),
    trace: (...args) => emit("trace", console.log, args),
    enabled: (level) => passes(scope, level)
  };
}
var fileStream = null;
var fileStreamDate = "";
var fileLoggingDir = null;
var cachedDayKey = "";
var cachedDayKeyExpiresAt = 0;
var MAX_LOG_FILES = 14;
function todayKey() {
  const now = Date.now();
  if (now < cachedDayKeyExpiresAt) return cachedDayKey;
  const d = new Date(now);
  cachedDayKey = d.toISOString().slice(0, 10);
  cachedDayKeyExpiresAt = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return cachedDayKey;
}
function serverLogFileName(dateKey) {
  return `server-${dateKey}.log`;
}
function formatFileLine(tag, msg, ts = (/* @__PURE__ */ new Date()).toISOString()) {
  return `[${ts}] ${tag} ${msg}
`;
}
function openStream(dir) {
  const date = todayKey();
  const logDir = joinPath(dir, "logs");
  mkdirSync(logDir, { recursive: true });
  const filePath = joinPath(logDir, serverLogFileName(date));
  fileStream = createWriteStream(filePath, { flags: "a" });
  fileStreamDate = date;
  pruneOldLogs(logDir);
}
function pruneOldLogs(logDir) {
  try {
    const files = readdirSync(logDir).filter((f) => /^server-\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort();
    const excess = files.length - MAX_LOG_FILES;
    if (excess <= 0) return;
    for (let i = 0; i < excess; i++) {
      try {
        unlinkSync(joinPath(logDir, files[i]));
      } catch {
      }
    }
  } catch {
  }
}
function formatArg(arg) {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return arg.stack ?? arg.message;
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return String(arg);
  }
}
function writeToFile(tag, args) {
  if (!fileStream || !fileLoggingDir) return;
  const date = todayKey();
  if (date !== fileStreamDate) {
    fileStream.end();
    openStream(fileLoggingDir);
  }
  const ts = (/* @__PURE__ */ new Date()).toISOString();
  const msg = args.map(formatArg).join(" ");
  fileStream.write(formatFileLine(tag, msg, ts));
}
var RING_LINE_MAX = 4096;
var ring = null;
function writeToRing(scope, level, args) {
  if (!ring) return;
  const raw = args.map(formatArg).join(" ");
  const msg = raw.length > RING_LINE_MAX ? `${raw.slice(0, RING_LINE_MAX - 1)}\u2026` : raw;
  ring.lines.push({ ts: Date.now(), level, scope, msg });
  const excess = ring.lines.length - ring.capacity;
  if (excess > 0) {
    ring.dropped += excess;
    ring.lines.splice(0, excess);
  }
}

// server/constants.ts
var MAX_BUFFER_BYTES = 16 * 1024 * 1024;
var MAX_SKILL_IMPORT_TOTAL_BYTES = 16 * 1024 * 1024;
var DEBOUNCE_MS = 500;
var DEFAULT_MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;
var MAX_DIFF_BYTES = 256 * 1024;
var LOG_PREVIEW_CAP = 200;
var ERROR_DETAIL_CAP = 300;
var COMMAND_PREVIEW_CAP = 80;

// shared/transcript-format.ts
var DEFAULT_DIR_NAME = ".claude-react-web";

// server/file-lease.ts
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fstatSync,
  ftruncateSync,
  mkdirSync as mkdirSync2,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync
} from "node:fs";
import { hostname } from "node:os";
import { basename as basename2, dirname as dirname3, join as join3, resolve as resolve2 } from "node:path";

// server/win32-native.ts
import { createRequire } from "node:module";
import { dirname as dirname2, join as join2 } from "node:path";
import { fileURLToPath } from "node:url";
var log = createLogger("win32-native");
function candidatePaths() {
  const here = dirname2(fileURLToPath(import.meta.url));
  const key = `${process.platform}-${process.arch}`;
  const bases = [
    join2(here, "..", "native", "prebuilds", key, "win32.node"),
    join2(here, "..", "..", "native", "prebuilds", key, "win32.node")
  ];
  const out = [];
  for (const base of bases) {
    out.push(base);
    if (base.includes("app.asar")) out.push(base.replace("app.asar", "app.asar.unpacked"));
  }
  return out;
}
function loadAddon() {
  let firstError = null;
  for (const file of candidatePaths()) {
    try {
      const require2 = createRequire(import.meta.url);
      const mod = require2(file);
      if (typeof mod?.processIdentity === "function" && typeof mod?.Win32Job === "function") return mod;
      firstError = new Error(`unexpected native win32 exports in ${file}`);
    } catch (err2) {
      if (firstError === null) firstError = err2;
    }
  }
  if (firstError && firstError.code !== "MODULE_NOT_FOUND") {
    log.debug(`native win32 addon not loaded: ${firstError.message}`);
  }
  return null;
}
var nativeWin32 = loadAddon();

// server/file-lease.ts
var log2 = createLogger("file-lease");
var GATE_VERSION = 1;
var GATE_GRACE_MS = 5e3;
var SELF_HOSTNAME = hostname();
var entries = /* @__PURE__ */ new Map();
var testHooks;
function isErrno(error, code) {
  return error?.code === code;
}
function currentTime() {
  return testHooks?.now ? testHooks.now() : Date.now();
}
function isFresh(mtimeMs, now) {
  return now - mtimeMs < GATE_GRACE_MS;
}
function canonicalPath(requested) {
  const directory = dirname3(requested);
  mkdirSync2(directory, { recursive: true, mode: 448 });
  let canonicalDir;
  try {
    canonicalDir = realpathSync.native(directory);
  } catch {
    canonicalDir = resolve2(directory);
  }
  return join3(canonicalDir, basename2(requested));
}
function leaseKey(lockPath) {
  return process.platform === "win32" ? lockPath.toLowerCase() : lockPath;
}
function parseGate(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: "invalid" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "invalid" };
  const obj = value;
  if (typeof obj.v !== "number" || !Number.isInteger(obj.v)) return { kind: "invalid" };
  if (obj.v !== GATE_VERSION) return { kind: "unsupported", version: obj.v };
  const { pid, hostname: host, token, mechanism, createdAt, released } = obj;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return { kind: "invalid" };
  if (typeof host !== "string" || host === "") return { kind: "invalid" };
  if (typeof token !== "string" || token === "") return { kind: "invalid" };
  if (mechanism !== "pidfile" && mechanism !== "kernel") return { kind: "invalid" };
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return { kind: "invalid" };
  if (released !== void 0 && typeof released !== "boolean") return { kind: "invalid" };
  return {
    kind: "valid",
    record: {
      v: GATE_VERSION,
      pid,
      hostname: host,
      token,
      mechanism,
      createdAt,
      ...released === true ? { released: true } : {}
    }
  };
}
function readGate(lockPath) {
  let raw;
  let mtimeMs;
  try {
    raw = readFileSync(lockPath, "utf8");
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "missing" };
    throw error;
  }
  const parsed = parseGate(raw);
  if (parsed.kind === "unsupported") return { ...parsed, mtimeMs };
  if (parsed.kind === "invalid") return { kind: "invalid", mtimeMs };
  return { kind: "valid", record: parsed.record, mtimeMs };
}
function tryCreateGate(lockPath, now) {
  let fd;
  try {
    fd = openSync(lockPath, "wx", 384);
  } catch (error) {
    if (isErrno(error, "EEXIST")) return void 0;
    throw error;
  }
  const record = {
    v: GATE_VERSION,
    pid: process.pid,
    hostname: SELF_HOSTNAME,
    token: randomUUID(),
    mechanism: "pidfile",
    createdAt: now
  };
  try {
    writeSync(fd, JSON.stringify(record));
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
    }
    try {
      rmSync(lockPath, { force: true });
    } catch {
    }
    throw error;
  }
  if (process.platform === "win32") {
    try {
      closeSync(fd);
    } catch {
    }
    return { record, fd: null };
  }
  return { record, fd };
}
function writeGateRecord(lockPath, fd, record) {
  const json2 = JSON.stringify(record);
  if (fd !== null) {
    try {
      ftruncateSync(fd, 0);
      writeSync(fd, json2, 0);
    } catch (error) {
      log2.warn(`could not rewrite session lock gate ${lockPath}:`, error);
    }
    return;
  }
  try {
    const current = readGate(lockPath);
    if (current.kind !== "valid" || current.record.token !== record.token) return;
    writeFileSync(lockPath, json2);
  } catch (error) {
    log2.warn(`could not rewrite session lock gate ${lockPath}:`, error);
  }
}
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  if (testHooks?.pidAlive) return testHooks.pidAlive(pid);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}
function win32SemaphoreName(lockPath) {
  return `Local\\claude-react-web-session-lock-v1-${createHash("sha256").update(lockPath.toLowerCase()).digest("hex")}`;
}
function kernelBindingOf() {
  if (testHooks?.forcePidfile) return { kind: "unavailable", reason: "forced pidfile" };
  if (!nativeWin32) return { kind: "unavailable", reason: "native win32 addon unavailable" };
  return { kind: "native" };
}
function acquireKernel(lockPath) {
  if (testHooks?.forcePidfile) return { status: "unavailable" };
  if (testHooks?.kernelAcquire) return testHooks.kernelAcquire(lockPath);
  const binding = kernelBindingOf();
  if (binding.kind === "unavailable") return { status: "unavailable" };
  const native = nativeWin32;
  if (!native) return { status: "unavailable" };
  try {
    const lock = process.platform === "win32" ? native.tryAcquireWin32Semaphore(win32SemaphoreName(lockPath)) : native.tryAcquirePosixFlock(lockPath);
    if (lock.status === "acquired") {
      let released = false;
      return {
        status: "acquired",
        release: () => {
          if (released) return;
          released = true;
          lock.release();
        }
      };
    }
    return { status: lock.status === "contended" ? "contended" : "unavailable" };
  } catch (error) {
    log2.warn(
      `cross-process session lock backend failed, keeping the gate only: ${error instanceof Error ? error.message : String(error)}`
    );
    return { status: "unavailable" };
  }
}
function classifyGate(read, lockPath, now) {
  if (read.kind === "missing") return "stale";
  if (read.kind === "invalid") return isFresh(read.mtimeMs, now) ? "held" : "stale";
  if (read.kind === "unsupported") {
    return "held";
  }
  const record = read.record;
  if (record.released === true) return "stale";
  if (record.hostname !== SELF_HOSTNAME) return "held";
  if (record.pid === process.pid) return "stale";
  if (!isPidAlive(record.pid)) return "stale";
  if (record.mechanism === "pidfile") return "held";
  const kernelAvailable = testHooks?.kernelAcquire !== void 0 || kernelBindingOf().kind !== "unavailable";
  if (!kernelAvailable) return "held";
  const probe = acquireKernel(lockPath);
  if (probe.status === "acquired") {
    probe.release();
    return isFresh(read.mtimeMs, now) ? "held" : "stale";
  }
  return "held";
}
function reapGate(lockPath) {
  const stale = `${lockPath}.stale-${randomUUID()}`;
  try {
    renameSync(lockPath, stale);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return "missing";
    if (isErrno(error, "EPERM") || isErrno(error, "EBUSY") || isErrno(error, "EACCES")) {
      return "blocked";
    }
    throw error;
  }
  try {
    rmSync(stale, { force: true });
  } catch (error) {
    log2.warn(`could not remove stale session lock ${stale}:`, error);
  }
  return "reaped";
}
var GateLease = class {
  constructor(lockPath, fd, record, releaseKernel) {
    this.lockPath = lockPath;
    this.fd = fd;
    this.record = record;
    this.releaseKernel = releaseKernel;
  }
  released = false;
  release() {
    if (this.released) return;
    this.released = true;
    this.markReleased();
    this.unlinkIfOurs();
    if (this.releaseKernel) {
      try {
        this.releaseKernel();
      } catch (error) {
        log2.warn("session lock release failed:", error);
      }
    }
    if (this.fd !== null) {
      try {
        closeSync(this.fd);
      } catch (error) {
        log2.warn("session lock gate close failed:", error);
      }
    }
  }
  /** Leave a durable released tombstone so a failed unlink (or a slow
   *  successor reader) cannot mistake a live PID for an active writer. POSIX
   *  writes through the held fd, which cannot hit a successor's replacement. */
  markReleased() {
    const record = { ...this.record, released: true };
    if (this.fd !== null) {
      try {
        ftruncateSync(this.fd, 0);
        writeSync(this.fd, JSON.stringify(record), 0);
      } catch (error) {
        log2.warn(`could not mark session lock ${this.lockPath} released:`, error);
      }
      return;
    }
    try {
      const current = readGate(this.lockPath);
      if (current.kind !== "valid" || current.record.token !== this.record.token) return;
      writeFileSync(this.lockPath, JSON.stringify(record));
    } catch (error) {
      log2.warn(`could not mark session lock ${this.lockPath} released:`, error);
    }
  }
  unlinkIfOurs() {
    if (this.fd !== null) {
      try {
        const held = fstatSync(this.fd, { bigint: true });
        const current = statSync(this.lockPath, { bigint: true });
        if (held.ino !== current.ino || held.dev !== current.dev) return;
      } catch (error) {
        if (isErrno(error, "ENOENT")) return;
        log2.warn(`could not verify session lock inode ${this.lockPath}:`, error);
        return;
      }
      try {
        rmSync(this.lockPath, { force: true });
      } catch (error) {
        log2.warn(`could not remove session lock ${this.lockPath}:`, error);
      }
      return;
    }
    try {
      const current = readGate(this.lockPath);
      if (current.kind !== "valid" || current.record.token !== this.record.token) return;
      rmSync(this.lockPath, { force: true });
    } catch (error) {
      log2.warn(`could not remove session lock ${this.lockPath}:`, error);
    }
  }
};
function acquireFresh(lockPath, onHeld) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const now = currentTime();
    const created = tryCreateGate(lockPath, now);
    if (created) {
      const kernel = acquireKernel(lockPath);
      if (kernel.status === "contended") {
        new GateLease(lockPath, created.fd, created.record, null).release();
        throw onHeld("kernel lock is held");
      }
      if (kernel.status === "acquired") {
        const current2 = readGate(lockPath);
        if (current2.kind !== "valid" || current2.record.token !== created.record.token) {
          kernel.release();
          new GateLease(lockPath, created.fd, created.record, null).release();
          continue;
        }
        const record = { ...created.record, mechanism: "kernel" };
        writeGateRecord(lockPath, created.fd, record);
        return new GateLease(lockPath, created.fd, record, kernel.release);
      }
      return new GateLease(lockPath, created.fd, created.record, null);
    }
    const current = readGate(lockPath);
    const decision = classifyGate(current, lockPath, now);
    if (decision === "held") {
      throw onHeld("another process holds the gate");
    }
    const reaped = reapGate(lockPath);
    if (reaped === "blocked") {
      throw onHeld("stale gate could not be reclaimed");
    }
  }
  throw onHeld("gate contention after retries");
}
function handleFor(key) {
  let released = false;
  return {
    get lockPath() {
      return entries.get(key)?.lease.lockPath ?? "";
    },
    release: () => {
      if (released) return;
      released = true;
      const entry2 = entries.get(key);
      if (!entry2) return;
      entry2.refs -= 1;
      if (entry2.refs > 0) return;
      entries.delete(key);
      entry2.lease.release();
    }
  };
}
function acquireLeaseAt(lockPath, onHeld, exclusive) {
  const key = leaseKey(lockPath);
  const existing = entries.get(key);
  if (existing) {
    if (exclusive) throw onHeld("a writer is active in this process");
    if (existing.exclusive) throw onHeld("an exclusive operation is in progress");
    existing.refs += 1;
    return handleFor(key);
  }
  const lease = acquireFresh(lockPath, onHeld);
  entries.set(key, { refs: 1, exclusive, lease });
  return handleFor(key);
}
function acquireFileWriteLease(lockPath, onHeld) {
  return acquireLeaseAt(canonicalPath(lockPath), onHeld, false);
}

// server/json-file-store.ts
var StoreFileLockedError = class extends Error {
  constructor(message2 = "store file is locked by another process") {
    super(message2);
    this.name = "StoreFileLockedError";
  }
};
var JsonFileStore = class {
  dir;
  file;
  index = /* @__PURE__ */ new Map();
  dirty = false;
  timer = null;
  /** Set by close(): flushes still write, but no new debounce timer is armed. */
  closed = false;
  /** Serialises concurrent flushes so we never start a write while a previous
   *  one is still renaming in. */
  writing = Promise.resolve();
  /** Label for log messages — set by subclass for clarity. */
  label;
  /** Scope logger created from `this.label`. */
  storeLog;
  /** Merge bookkeeping, used only when `sharedAcrossProcesses` is true. */
  base = /* @__PURE__ */ new Map();
  localUpserts = /* @__PURE__ */ new Set();
  localRemoves = /* @__PURE__ */ new Set();
  clearAllRequested = false;
  orderDirty = false;
  pendingBase = null;
  pendingUpserts = /* @__PURE__ */ new Set();
  pendingRemoves = /* @__PURE__ */ new Set();
  pendingOrderDirty = false;
  /** Number of flush operations currently chained (including one waiting for
   *  an earlier write). A read-only sync uses this to avoid observing a file
   *  while a local write is about to replace it. */
  activeWrites = 0;
  /** Remote changes adopted by a local flush's merge, waiting for the host's
   *  poller to broadcast them. A local flush can adopt the other host's rows
   *  before the read-only poll sees them; this queue preserves that diff. */
  adoptedRemote = { created: [], updated: [], removed: [] };
  constructor(opts, fileName, defaultDirName = DEFAULT_DIR_NAME, label) {
    this.dir = resolvePath(opts.stateDir ?? join4(homedir2(), defaultDirName));
    this.file = join4(this.dir, fileName);
    this.label = label ?? fileName;
    this.storeLog = createLogger(this.label);
  }
  /** Whether this store's file is shared by multiple host processes. Opt-in
   *  subclasses get the cross-process lock and read-merge-write behavior. */
  get sharedAcrossProcesses() {
    return false;
  }
  /** True while local changes are unflushed or a flush is in flight. */
  get writeBusy() {
    return this.dirty || this.activeWrites > 0;
  }
  /** Whether a local flush should queue the remote rows it adopted for a host
   *  broadcaster. Only the session index has a live consumer today. */
  get tracksRemoteChanges() {
    return false;
  }
  // ─── Shared concrete methods ─────────────────────────────────────
  list() {
    return Array.from(this.index.values());
  }
  /** The resolved state directory this store reads/writes. Exposed so a
   *  sibling sidecar store (e.g. PromptUuidStore) can colocate its files
   *  without a separate stateDir plumbing path — and so tests that pass a
   *  temp-dir store automatically get a temp-dir sidecar (no home-dir leak). */
  getDir() {
    return this.dir;
  }
  /** Number of entries in the store without allocating an array. */
  count() {
    return this.index.size;
  }
  get(key) {
    return this.index.get(key);
  }
  /** Check if a key exists without allocating the entry. */
  has(key) {
    return this.index.has(key);
  }
  /** Insert or replace an entry. Triggers a debounced flush. */
  upsert(item) {
    const key = this.getKey(item);
    this.index.set(key, { ...item });
    if (this.sharedAcrossProcesses) {
      this.clearAllRequested = false;
      this.localUpserts.add(key);
      this.localRemoves.delete(key);
    }
    this.schedule();
  }
  /** Merge `partial` into the CURRENT entry for `key` (field-scoped write,
   *  unlike `upsert`'s wholesale replace from a caller-held snapshot). An
   *  explicit `undefined` value clears that field. Returns the merged entry,
   *  or `undefined` — inserting nothing — when `key` is absent. Triggers a
   *  debounced flush. */
  patch(key, partial) {
    const prev = this.index.get(key);
    if (prev === void 0) return void 0;
    const next = { ...prev };
    for (const [field, value] of Object.entries(partial)) {
      if (value === void 0) delete next[field];
      else next[field] = value;
    }
    this.index.set(key, next);
    if (this.sharedAcrossProcesses) {
      this.clearAllRequested = false;
      this.localUpserts.add(key);
      this.localRemoves.delete(key);
    }
    this.schedule();
    return next;
  }
  remove(key) {
    const existed = this.index.delete(key);
    if (existed && this.sharedAcrossProcesses) {
      this.localRemoves.add(key);
      this.localUpserts.delete(key);
    }
    if (existed) this.schedule();
  }
  /** Remove every entry and flush to disk. */
  async clearAll() {
    if (this.sharedAcrossProcesses) {
      this.clearAllRequested = true;
      this.localUpserts.clear();
    }
    this.index.clear();
    this.dirty = true;
    await this.flush();
  }
  /** Reorder the index to match `orderedKeys`. Entries whose key appears in
   *  `orderedKeys` are placed first, in that order; any remaining entries
   *  (keys not mentioned) are appended in their current relative order so
   *  no data is lost on a partial/stale id list. Triggers a debounced
   *  flush only when the order actually changes.
   *
   *  This exists because the base Map can't reorder via `upsert` — setting
   *  an existing key updates in place without moving it, and a new key
   *  always appends. Callers that expose user-controlled ordering (e.g. a
   *  move up/down UI) use this to rebuild the sequence atomically. */
  reorder(orderedKeys) {
    const seen = /* @__PURE__ */ new Set();
    const next = [];
    for (const key of orderedKeys) {
      if (seen.has(key)) continue;
      const item = this.index.get(key);
      if (item === void 0) continue;
      seen.add(key);
      next.push([key, item]);
    }
    for (const [key, item] of this.index) {
      if (seen.has(key)) continue;
      next.push([key, item]);
    }
    const currentKeys = Array.from(this.index.keys());
    let changed = next.length !== currentKeys.length;
    if (!changed) {
      for (let i = 0; i < next.length; i++) {
        if (next[i][0] !== currentKeys[i]) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;
    this.index.clear();
    for (const [key, item] of next) this.index.set(key, item);
    if (this.sharedAcrossProcesses) this.orderDirty = true;
    this.schedule();
  }
  /** Populate the index from parsed entries. Called by subclass `load()`. */
  initEntries(entries2) {
    for (const entry2 of entries2) {
      this.index.set(this.getKey(entry2), entry2);
    }
    if (this.sharedAcrossProcesses) {
      this.base = new Map(entries2.map((entry2) => [this.getKey(entry2), entry2]));
      this.localUpserts.clear();
      this.localRemoves.clear();
      this.clearAllRequested = false;
      this.orderDirty = false;
      this.adoptedRemote = { created: [], updated: [], removed: [] };
    }
  }
  schedule() {
    this.dirty = true;
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, DEBOUNCE_MS);
    this.timer.unref?.();
  }
  /** Cross-process stores take a `<file>.lock` gate. The critical section is a
   *  short read-merge-write; contention waits briefly, then the base flush
   *  re-marks dirty and retries on the debounce. */
  async withWriteLock(fn) {
    if (!this.sharedAcrossProcesses) return fn();
    const lockPath = `${this.file}.lock`;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      let lease;
      try {
        lease = acquireFileWriteLease(
          lockPath,
          () => new StoreFileLockedError(`${this.label} is locked by another process`)
        );
      } catch (err2) {
        if (!(err2 instanceof StoreFileLockedError)) throw err2;
        await new Promise((resolve6) => setTimeout(resolve6, 10));
        continue;
      }
      try {
        return await fn();
      } finally {
        lease.release();
      }
    }
    throw new StoreFileLockedError(`${this.label} lock is still held`);
  }
  /** The conflict rule for an entry both copies have and neither touched
   *  locally. Defaults to the on-disk copy (it is the newest write); stores
   *  with their own ordering signal (SessionStore's activity) override it. */
  mergeEntry(_local, remote) {
    return remote;
  }
  /** Hook for subclasses with derived indexes after a merge replaces the map. */
  onEntriesMerged() {
  }
  async readRemoteEntries() {
    let raw;
    try {
      raw = await fs.readFile(this.file, "utf8");
    } catch (err2) {
      if (err2.code === "ENOENT") return [];
      throw err2;
    }
    try {
      return this.parseItems(raw).map((item) => [this.getKey(item), item]);
    } catch (err2) {
      this.storeLog.warn(
        `could not parse ${this.file} during merge; treating it as empty: ${err2 instanceof Error ? err2.message : String(err2)}`
      );
      return [];
    }
  }
  /** Merge the current on-disk snapshot into this store before writing.
   *  Remote-only entries are adopted; local upserts/removes win; an entry in
   *  `base` that the remote file no longer has is a remote deletion. */
  async prepareSnapshot() {
    if (!this.sharedAcrossProcesses) return;
    const remote = await this.readRemoteEntries();
    const merged = /* @__PURE__ */ new Map();
    if (!this.clearAllRequested) {
      for (const [key, item] of remote) merged.set(key, item);
    }
    for (const [key, local] of this.index) {
      if (this.localRemoves.has(key)) {
        merged.delete(key);
        continue;
      }
      if (this.localUpserts.has(key)) {
        merged.set(key, local);
        continue;
      }
      const remoteEntry = merged.get(key);
      if (remoteEntry === void 0) {
        if (!this.base.has(key)) merged.set(key, local);
        continue;
      }
      merged.set(key, this.mergeEntry(local, remoteEntry));
    }
    for (const key of this.localRemoves) merged.delete(key);
    const before = new Map(this.index);
    let ordered;
    if (this.orderDirty) {
      ordered = [];
      const seen = /* @__PURE__ */ new Set();
      for (const [key] of this.index) {
        const entry2 = merged.get(key);
        if (entry2 === void 0) continue;
        ordered.push([key, entry2]);
        seen.add(key);
      }
      for (const [key, entry2] of merged) {
        if (!seen.has(key)) ordered.push([key, entry2]);
      }
    } else {
      ordered = [...merged];
    }
    this.pendingBase = new Map(ordered);
    this.pendingUpserts = new Set(this.localUpserts);
    this.pendingRemoves = new Set(this.localRemoves);
    this.pendingOrderDirty = this.orderDirty;
    this.index.clear();
    for (const [key, entry2] of ordered) this.index.set(key, entry2);
    if (this.tracksRemoteChanges) {
      for (const [key, next] of this.index) {
        if (this.localUpserts.has(key)) continue;
        const previous = before.get(key);
        if (previous === void 0) {
          this.adoptedRemote.created.push(next);
        } else if (JSON.stringify(previous) !== JSON.stringify(next)) {
          this.adoptedRemote.updated.push({ previous, next });
        }
      }
      for (const key of before.keys()) {
        if (this.index.has(key) || this.localRemoves.has(key)) continue;
        this.adoptedRemote.removed.push(key);
      }
    }
    this.onEntriesMerged();
  }
  afterWrite(items) {
    if (!this.sharedAcrossProcesses) return;
    const written = new Map(items.map((item) => [this.getKey(item), item]));
    if (this.pendingBase !== null) this.base = this.pendingBase;
    for (const key of this.pendingUpserts) {
      if (this.index.get(key) === written.get(key)) this.localUpserts.delete(key);
    }
    for (const key of this.pendingRemoves) this.localRemoves.delete(key);
    if (this.pendingOrderDirty) {
      const writtenKeys = items.map((item) => this.getKey(item)).join("\0");
      const currentKeys = [...this.index.keys()].join("\0");
      if (writtenKeys === currentKeys) this.orderDirty = false;
    }
    if (this.clearAllRequested && items.length === 0 && this.index.size === 0) {
      this.clearAllRequested = false;
    }
    this.pendingBase = null;
    this.pendingUpserts.clear();
    this.pendingRemoves.clear();
    this.pendingOrderDirty = false;
  }
  /** Read-only adoption of remote changes for a shared store. Never writes
   *  or marks the store dirty; local pending upserts/removes win, and an
   *  entry the remote file dropped is treated as a remote deletion only when
   *  it was in the last local base. Returns the raw diff for the caller
   *  (SessionManager broadcasts session-index changes). */
  async syncFromDisk() {
    const empty = { created: [], updated: [], removed: [] };
    if (!this.sharedAcrossProcesses || this.writeBusy) return empty;
    const remoteEntries = await this.readRemoteEntries();
    if (this.writeBusy) return empty;
    const remote = new Map(remoteEntries);
    const remoteKeys = new Set(remote.keys());
    const created = [];
    const updated = [];
    const removed = [];
    const nextBase = new Map(this.base);
    for (const [key, remoteItem] of remote) {
      if (this.localUpserts.has(key) || this.localRemoves.has(key)) continue;
      nextBase.set(key, remoteItem);
      const local = this.index.get(key);
      if (local === void 0) {
        this.index.set(key, remoteItem);
        created.push(remoteItem);
        continue;
      }
      const chosen = this.mergeEntry(local, remoteItem);
      if (chosen === remoteItem) {
        const changed = JSON.stringify(local) !== JSON.stringify(remoteItem);
        this.index.set(key, remoteItem);
        if (changed) updated.push({ previous: local, next: remoteItem });
      }
    }
    for (const [key] of [...this.index]) {
      if (remoteKeys.has(key) || this.localUpserts.has(key) || this.localRemoves.has(key)) continue;
      if (!this.base.has(key)) continue;
      this.index.delete(key);
      nextBase.delete(key);
      removed.push(key);
    }
    this.base = nextBase;
    if (created.length > 0 || updated.length > 0 || removed.length > 0) this.onEntriesMerged();
    return { created, updated, removed };
  }
  /** Take the remote diff a local flush adopted; the host broadcaster drains
   *  this on its poll tick. */
  drainAdoptedRemote() {
    const out = this.adoptedRemote;
    this.adoptedRemote = { created: [], updated: [], removed: [] };
    return out;
  }
  /** Write immediately; safe to call from shutdown paths. */
  async flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty) return;
    this.activeWrites += 1;
    this.writing = this.writing.then(async () => {
      await this.withWriteLock(async () => {
        await this.prepareSnapshot();
        const items = Array.from(this.index.values());
        const snapshot = this.serializeForWrite(items);
        this.dirty = false;
        await writeAtomic(this.dir, this.file, snapshot);
        this.afterWrite(items);
      });
    }).catch((err2) => {
      this.dirty = true;
      this.storeLog.warn(`write failed: ${err2 instanceof Error ? err2.message : String(err2)}`);
    }).finally(() => {
      this.activeWrites -= 1;
    });
    await this.writing;
    if (this.dirty && !this.timer && !this.closed) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, DEBOUNCE_MS);
      this.timer.unref?.();
    }
  }
  /** Final flush for shutdown: drain changes that land while a write is in
   *  flight, then stop the debounce from re-arming. Mutations after close are
   *  not persisted — the process is exiting. */
  async close() {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (let i = 0; i < 5; i++) {
      await this.flush();
      await this.writing;
      if (!this.dirty) return;
    }
  }
};
async function writeAtomic(dir, file, data) {
  await fs.mkdir(dir, { recursive: true });
  const suffix = randomBytes(6).toString("hex");
  const tmp = `${file}.${process.pid}.${suffix}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 384 });
  try {
    await fs.chmod(tmp, 384);
  } catch {
  }
  await renameWithRetry(tmp, file);
}
async function renameWithRetry(src, dest, attempts = 5) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err2) {
      lastErr = err2;
      const code = err2.code;
      if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY" && code !== "ENOTEMPTY") {
        throw err2;
      }
      await new Promise((r) => setTimeout(r, 10 * 2 ** i));
    }
  }
  throw lastErr;
}

// plugins/claude-plugins/src/parser.ts
import { promises as fs2 } from "node:fs";
import { existsSync } from "node:fs";
import { isAbsolute, join as join5, normalize, resolve as resolve3, sep as sep2 } from "node:path";
var MANIFEST_REL_PATH = ".claude-plugin/marketplace.json";
var PLUGIN_MANIFEST_REL_PATH = ".claude-plugin/plugin.json";
var PLUGIN_NAME_RE = /^[a-zA-Z0-9._-]+$/;
function isSafeName(s) {
  return PLUGIN_NAME_RE.test(s) && !s.startsWith(".");
}
function flattenAuthor(raw) {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw && typeof raw === "object") {
    const r = raw;
    if (typeof r.name === "string" && r.name.trim()) return r.name.trim();
  }
  return void 0;
}
function isHttpsUrl(url) {
  return typeof url === "string" && url.length > 0 && url.length <= 4096 && !url.includes("\0") && /^https:\/\/[^\s]+$/.test(url);
}
function isValidSha(sha) {
  return typeof sha === "string" && /^[0-9a-f]{7,40}$/i.test(sha);
}
function isValidParsedSource(source) {
  if (!source || source.kind === "in-repo") return true;
  return isHttpsUrl(source.url) && validateRelativePath(source.subPath) !== null && isValidSha(source.sha);
}
function validateRelativePath(p) {
  if (typeof p !== "string" || !p) return null;
  if (isAbsolute(p)) return null;
  const normalised = normalize(p).split(sep2).join("/");
  if (normalised.startsWith("/") || normalised.startsWith("../")) return null;
  if (normalised.split("/").some((seg) => seg === "..")) return null;
  return normalised;
}
async function parseMarketplace(repoRoot) {
  const manifestPath = join5(repoRoot, MANIFEST_REL_PATH);
  let raw;
  try {
    raw = await fs2.readFile(manifestPath, "utf8");
  } catch (err2) {
    const e = err2;
    if (e.code === "ENOENT") {
      throw new Error(`marketplace manifest not found at ${MANIFEST_REL_PATH}`);
    }
    throw new Error(`failed to read marketplace manifest: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err2) {
    throw new Error(`marketplace manifest is not valid JSON: ${err2.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("marketplace manifest must be a JSON object");
  }
  const root = parsed;
  const warnings = [];
  const name = typeof root.name === "string" && root.name.trim() ? root.name.trim() : "unnamed";
  const version = typeof root.version === "string" ? root.version.trim() || void 0 : void 0;
  const owner = root.owner && typeof root.owner === "object" && !Array.isArray(root.owner) ? coerceOwner(root.owner) : void 0;
  if (!Array.isArray(root.plugins)) {
    throw new Error("marketplace manifest must have a `plugins` array");
  }
  const plugins = [];
  const seenNames = /* @__PURE__ */ new Set();
  for (const rawEntry of root.plugins) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      warnings.push({ kind: "plugin-bad-shape", detail: "plugin entry is not an object" });
      continue;
    }
    const entry2 = rawEntry;
    const pName = typeof entry2.name === "string" ? entry2.name.trim() : "";
    if (!pName) {
      warnings.push({ kind: "plugin-missing-name", detail: "plugin entry missing `name` field" });
      continue;
    }
    if (!isSafeName(pName)) {
      warnings.push({
        kind: "plugin-invalid-name",
        detail: `plugin name "${pName}" rejected \u2014 must match [a-zA-Z0-9._-] and not start with a dot`
      });
      continue;
    }
    if (seenNames.has(pName)) {
      warnings.push({ kind: "plugin-bad-shape", detail: `duplicate plugin name "${pName}"; ignoring later entry` });
      continue;
    }
    seenNames.add(pName);
    const meta = {
      name: pName,
      description: typeof entry2.description === "string" ? entry2.description : void 0,
      version: typeof entry2.version === "string" ? entry2.version : void 0,
      author: flattenAuthor(entry2.author),
      category: typeof entry2.category === "string" ? entry2.category : void 0,
      tags: Array.isArray(entry2.tags) ? entry2.tags.filter((t) => typeof t === "string") : void 0
    };
    const srcType = entry2.source && typeof entry2.source === "object" && !Array.isArray(entry2.source) ? entry2.source.source : void 0;
    if (srcType === "git-subdir" || srcType === "url" || srcType === "github") {
      const src = entry2.source;
      let url;
      let subPath;
      let sha;
      if (srcType === "github") {
        const repo = typeof src.repo === "string" ? src.repo.trim() : "";
        const repoSegs = repo.split("/");
        const repoOk = repoSegs.length === 2 && repoSegs.every((s) => /^[A-Za-z0-9._-]+$/.test(s) && s !== "." && s !== "..");
        if (!repoOk) {
          warnings.push({
            kind: "plugin-bad-shape",
            detail: `plugin "${pName}" github source has an invalid repo; skipping`
          });
          continue;
        }
        url = `https://github.com/${repo}`;
        subPath = typeof src.path === "string" && src.path.trim() ? validateRelativePath(src.path) : ".";
        sha = typeof src.sha === "string" && src.sha.trim() ? src.sha.trim() : typeof src.commit === "string" && src.commit.trim() ? src.commit.trim() : void 0;
      } else {
        if (!isHttpsUrl(src.url)) {
          warnings.push({
            kind: "plugin-bad-shape",
            detail: `plugin "${pName}" ${srcType} source has a non-https url; skipping`
          });
          continue;
        }
        url = src.url;
        if (srcType === "url") {
          subPath = typeof src.path === "string" && src.path.trim() ? validateRelativePath(src.path) : ".";
        } else {
          subPath = typeof src.path === "string" ? validateRelativePath(src.path) : null;
        }
        sha = src.sha;
      }
      if (!subPath) {
        warnings.push({
          kind: "plugin-bad-shape",
          detail: `plugin "${pName}" ${srcType} source has an invalid path; skipping`
        });
        continue;
      }
      if (!isValidSha(sha)) {
        warnings.push({
          kind: "plugin-bad-shape",
          detail: `plugin "${pName}" ${srcType} source is missing a valid sha; skipping`
        });
        continue;
      }
      const ref = typeof src.ref === "string" && src.ref.trim() && !src.ref.includes("\0") && src.ref.length <= 256 ? src.ref.trim() : void 0;
      plugins.push({
        ...meta,
        dir: null,
        source: { kind: "git-subdir", url, subPath, ref, sha }
      });
      continue;
    }
    let relDir = pName;
    let rawSourcePath = null;
    if (typeof entry2.source === "string") {
      const trimmed = entry2.source.trim();
      if (trimmed) rawSourcePath = trimmed;
    } else if (entry2.source && typeof entry2.source === "object" && !Array.isArray(entry2.source)) {
      const src = entry2.source;
      if (typeof src.path === "string" && src.path.trim()) {
        rawSourcePath = src.path.trim();
      }
    }
    if (rawSourcePath !== null) {
      const validated = validateRelativePath(rawSourcePath);
      if (!validated) {
        warnings.push({
          kind: "plugin-bad-shape",
          detail: `plugin "${pName}" has invalid source path; falling back to plugin name as directory`
        });
      } else {
        relDir = validated;
      }
    }
    const absDir = resolve3(repoRoot, relDir);
    if (!existsSync(absDir)) {
      warnings.push({
        kind: "plugin-dir-not-found",
        detail: `plugin "${pName}" directory not found at ${relDir}; skipping`
      });
      continue;
    }
    plugins.push({
      ...meta,
      dir: absDir,
      source: { kind: "in-repo" }
    });
  }
  return {
    manifest: { name, version, owner, plugins },
    warnings
  };
}
async function parseSinglePlugin(repoRoot) {
  const manifestPath = join5(repoRoot, PLUGIN_MANIFEST_REL_PATH);
  let raw;
  try {
    raw = await fs2.readFile(manifestPath, "utf8");
  } catch (err2) {
    const e = err2;
    if (e.code === "ENOENT") {
      throw new Error(`plugin manifest not found at ${PLUGIN_MANIFEST_REL_PATH}`);
    }
    throw new Error(`failed to read plugin manifest: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err2) {
    throw new Error(`plugin manifest is not valid JSON: ${err2.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("plugin manifest must be a JSON object");
  }
  const root = parsed;
  const pName = typeof root.name === "string" ? root.name.trim() : "";
  if (!pName) {
    throw new Error("plugin manifest must have a non-empty `name` field");
  }
  if (!isSafeName(pName)) {
    throw new Error(
      `plugin name "${pName}" rejected \u2014 must match [a-zA-Z0-9._-] and not start with a dot`
    );
  }
  const description = typeof root.description === "string" ? root.description : void 0;
  const version = typeof root.version === "string" ? root.version.trim() || void 0 : void 0;
  const author = flattenAuthor(root.author);
  const plugin = {
    name: pName,
    description,
    version,
    author,
    dir: repoRoot,
    source: { kind: "in-repo" }
  };
  let owner;
  if (root.author && typeof root.author === "object" && !Array.isArray(root.author)) {
    owner = coerceOwner(root.author);
  } else if (author) {
    owner = { name: author };
  } else {
    owner = void 0;
  }
  return {
    manifest: { name: pName, version, owner, plugins: [plugin] },
    warnings: []
  };
}
async function parseRepoManifest(repoRoot) {
  if (existsSync(join5(repoRoot, MANIFEST_REL_PATH))) {
    return parseMarketplace(repoRoot);
  }
  if (existsSync(join5(repoRoot, PLUGIN_MANIFEST_REL_PATH))) {
    return parseSinglePlugin(repoRoot);
  }
  throw new Error(
    "no plugin manifest found \u2014 expected .claude-plugin/marketplace.json or .claude-plugin/plugin.json"
  );
}
function coerceOwner(raw) {
  const out = {};
  if (typeof raw.name === "string" && raw.name.trim()) out.name = raw.name.trim();
  if (typeof raw.url === "string" && raw.url.trim()) out.url = raw.url.trim();
  return Object.keys(out).length > 0 ? out : void 0;
}

// plugins/claude-plugins/src/store.ts
var log3 = createLogger("mp-store");
var MpStore = class _MpStore extends JsonFileStore {
  /** Side state: `<plugin>@<marketplace>` ?enabled. Sits alongside the
   *  `index` (which JsonFileStore manages for us). Mutations call
   *  `markDirty()` which wraps the base class's debounce timer. */
  enabled = /* @__PURE__ */ new Map();
  /** Enable/disable intents this process made since the last successful
   *  flush. `true` = enabled locally, `false` = disabled locally. */
  enabledLocal = /* @__PURE__ */ new Map();
  /** This process asked for clearAll; a remote enabled map must not return. */
  enabledClearAll = false;
  pendingEnabledLocal = null;
  pendingEnabledClearAll = false;
  /** `marketplaces.json` and its clone caches are shared by the web and
   *  desktop hosts. Flush takes `<file>.lock` and merges the other host's
   *  entries instead of replacing the whole document. */
  get sharedAcrossProcesses() {
    return true;
  }
  /** Subdir under `dir` where cloned repos live. Each marketplace gets its
   *  own folder name by its slug. */
  cacheDir;
  /** Holds clones of EXTERNAL repos referenced by `git-subdir` plugins.
   *  Keyed by a hash of (url, sha) so the same repo at the same commit is
   *  cloned once and shared across plugins / marketplaces. Deliberately a
   *  SIBLING of `cacheDir` (not a child) so it can never collide with a
   *  marketplace slug — a slug is always a child of `cacheDir`, so external
   *  clones living one level up are in a separate namespace entirely. This
   *  also keeps `gitPull --ff-only` on a marketplace repo from ever touching
   *  an external clone. */
  externalCacheDir;
  constructor(opts = {}) {
    super(opts, "marketplaces.json", DEFAULT_DIR_NAME, "mp-store");
    this.cacheDir = join6(this.dir, "marketplace-cache");
    this.externalCacheDir = join6(this.dir, "external-cache");
  }
  /** Deterministic on-disk dir for an external repo pinned at `sha`. Same
   *  (url, sha) → same dir, so multiple git-subdir plugins from one repo
   *  clone it once. */
  externalCloneDir(url, sha) {
    const hash = createHash2("sha256").update(`${url}\0${sha}`).digest("hex").slice(0, 16);
    return join6(this.externalCacheDir, hash);
  }
  getKey(entry2) {
    return entry2.id;
  }
  parseItems(raw) {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      log3.warn(`${this.file} is not an object; ignoring`);
      return [];
    }
    const obj = parsed;
    const entries2 = [];
    if (obj.marketplaces && typeof obj.marketplaces === "object" && !Array.isArray(obj.marketplaces)) {
      for (const [id, value] of Object.entries(obj.marketplaces)) {
        const coerced = coerceMpEntry(value, id);
        if (coerced) entries2.push(coerced);
      }
    }
    return entries2;
  }
  /** Read the enabled side map from the persisted document. */
  loadEnabled(raw) {
    this.enabled.clear();
    this.enabledLocal.clear();
    this.enabledClearAll = false;
    try {
      const parsed = JSON.parse(raw);
      const map = parsed.enabledPlugins;
      if (map && typeof map === "object" && !Array.isArray(map)) {
        for (const [key, value] of Object.entries(map)) {
          if (value === true) this.enabled.set(key, true);
        }
      }
    } catch {
    }
  }
  /** Read the other host's enabled flags. null = unreadable document; keep
   *  the local map and write it as the least destructive recovery. */
  async readRemoteEnabled() {
    let raw;
    try {
      raw = await fs3.readFile(this.file, "utf8");
    } catch (err2) {
      if (err2.code === "ENOENT") return /* @__PURE__ */ new Map();
      throw err2;
    }
    try {
      const parsed = JSON.parse(raw);
      const out = /* @__PURE__ */ new Map();
      const map = parsed.enabledPlugins;
      if (map && typeof map === "object" && !Array.isArray(map)) {
        for (const [key, value] of Object.entries(map)) {
          if (value === true) out.set(key, true);
        }
      }
      return out;
    } catch {
      return null;
    }
  }
  /** Merge the other host's enabled flags into this flush. The base merge
   *  only covers marketplace entries; serializeForWrite reads this side map,
   *  so a plain local write would drop the other host's flags. */
  async prepareSnapshot() {
    await super.prepareSnapshot();
    const remote = this.enabledClearAll ? /* @__PURE__ */ new Map() : await this.readRemoteEnabled();
    if (remote !== null) this.enabled = remote;
    for (const [key, on] of this.enabledLocal) {
      if (on) this.enabled.set(key, true);
      else this.enabled.delete(key);
    }
    this.pendingEnabledLocal = new Map(this.enabledLocal);
    this.pendingEnabledClearAll = this.enabledClearAll;
  }
  afterWrite(items) {
    super.afterWrite(items);
    if (this.pendingEnabledLocal) {
      for (const [key, on] of this.pendingEnabledLocal) {
        if (this.enabledLocal.get(key) === on) this.enabledLocal.delete(key);
      }
    }
    if (this.pendingEnabledClearAll && this.enabledClearAll) this.enabledClearAll = false;
    this.pendingEnabledLocal = null;
    this.pendingEnabledClearAll = false;
  }
  /** Read-only adoption for the service poll: pick up the other host's
   *  enable/disable changes without writing. Local pending intents win.
   *  Returns whether the in-memory map changed. */
  async syncEnabledFromDisk() {
    if (!this.sharedAcrossProcesses || this.writeBusy) return false;
    const remote = await this.readRemoteEnabled();
    if (remote === null) return false;
    const next = new Map(remote);
    for (const [key, on] of this.enabledLocal) {
      if (on) next.set(key, true);
      else next.delete(key);
    }
    if (this.enabledClearAll) next.clear();
    if (sameEnabledMap(this.enabled, next)) return false;
    this.enabled = next;
    return true;
  }
  serializeForWrite(items) {
    const marketplaces = {};
    for (const e of items) marketplaces[e.id] = e;
    const enabledPlugins = {};
    for (const [k, v] of this.enabled) enabledPlugins[k] = v;
    const out = { version: 1, marketplaces, enabledPlugins };
    return out;
  }
  /** Load both halves of the file into memory. Same shape as
   *  McpConfigStore.load() — missing/corrupt → empty store.
   *
   *  `readOnly: true` skips the manifest self-heal (reparseCachedManifests),
   *  which rewrites THIS file when a cached manifest is stale against its
   *  clone. Callers reading someone ELSE's state dir (the desktop's
   *  web-import) must pass it: rewriting another app's state file from a
   *  read is a side effect the import contract promises not to have. The
   *  desktop's own store keeps the default (self-heal on). The cost of
   *  skipping it is that a stale cached manifest is returned as-is — the
   *  caller gets exactly what the other app last persisted. */
  async load(opts = {}) {
    try {
      const raw = await fs3.readFile(this.file, "utf8");
      const entries2 = this.parseItems(raw);
      this.loadEnabled(raw);
      this.initEntries(entries2);
      if (!opts.readOnly) await this.reparseCachedManifests(entries2);
      return this.list();
    } catch (err2) {
      const e = err2;
      if (e.code === "ENOENT") return [];
      log3.warn(`failed to read ${this.file}: ${e.message}`);
      return [];
    }
  }
  // ─── Marketplace operations ──────────────────────────────────────
  /** Generate a unique slug from a URL. Prefers the last path segment
   *  with `.git` stripped; sanitises to the safe charset; appends a
   *  numeric suffix on collision. */
  generateId(url) {
    const stem = deriveSlug(url);
    if (!this.has(stem)) return stem;
    for (let i = 2; i < 1e3; i++) {
      const candidate = `${stem}-${i}`;
      if (!this.has(candidate)) return candidate;
    }
    return `${stem}-${Date.now()}`;
  }
  /** Compute the on-disk clone destination for a freshly-generated id.
   *  Caller is responsible for ensuring the dir doesn't exist before
   *  invoking gitClone (the JsonFileStore base writes to its `dir` lazily,
   *  so the cache dir is created on first write — we mkdir defensively
   *  before the clone in the route layer). */
  cloneDirFor(id) {
    return join6(this.cacheDir, id);
  }
  /** Remove every marketplace, all enabled-plugin flags, and the clone cache dirs. */
  async clearAll() {
    const cloneDirs = Array.from(this.index.values()).map((e) => e.cloneDir);
    this.enabled.clear();
    this.enabledLocal.clear();
    this.enabledClearAll = true;
    await super.clearAll();
    await Promise.all([
      ...cloneDirs.map((d) => rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {
      })),
      rm(this.cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {
      }),
      rm(this.externalCacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {
      })
    ]);
  }
  /** Hard-remove an entry: drop from index, drop all enabledPlugins
   *  scope to this marketplace, recursively delete the clone dir.
   *  Filesystem errors are swallowed — the store is still updated so a
   *  stale clone dir doesn't keep the user from re-adding. */
  async removeEntry(id) {
    const entry2 = this.get(id);
    this.remove(id);
    for (const key of Array.from(this.enabled.keys())) {
      if (key.endsWith(`@${id}`)) {
        this.enabled.delete(key);
        this.enabledLocal.set(key, false);
      }
    }
    await this.flush();
    if (entry2?.cloneDir) {
      try {
        await rm(entry2.cloneDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch (err2) {
        log3.warn(`failed to remove clone dir ${entry2.cloneDir}: ${err2.message}`);
      }
    }
    await this.pruneExternalClones();
  }
  // ─── Plugin enable/disable ───────────────────────────────────────
  /** Compose the canonical key. Mirrors the SDK's Settings.enabledPlugins
   *  format, so the same key can be passed straight to applyFlagSettings. */
  static keyOf(plugin, marketplace) {
    return `${plugin}@${marketplace}`;
  }
  isEnabled(plugin, marketplace) {
    return this.enabled.get(_MpStore.keyOf(plugin, marketplace)) === true;
  }
  setEnabled(plugin, marketplace, enabled) {
    const key = _MpStore.keyOf(plugin, marketplace);
    if (enabled) {
      this.enabled.set(key, true);
    } else {
      this.enabled.delete(key);
    }
    this.enabledLocal.set(key, enabled);
    this.enabledClearAll = false;
    const owner = this.get(marketplace);
    if (owner) this.upsert(owner);
    else void this.flush();
  }
  /** Resolve a bare plugin name to the SDK compound key "<plugin>@<marketplace>".
   *  Returns undefined when the name isn't found in any marketplace, or when it
   *  appears in multiple marketplaces (ambiguous — the caller should fall back
   *  to the bare name or error). */
  resolveCompoundKey(bareName) {
    let found;
    for (const entry2 of this.list()) {
      if (entry2.manifest.plugins.some((p) => p.name === bareName)) {
        if (found) return void 0;
        found = _MpStore.keyOf(bareName, entry2.id);
      }
    }
    return found;
  }
  /** Snapshot the enabled flags for a single marketplace. Used to
   *  populate the plugin-list response. */
  enabledMapFor(marketplace) {
    const out = {};
    const suffix = `@${marketplace}`;
    for (const [k, v] of this.enabled) {
      if (k.endsWith(suffix)) out[k.slice(0, -suffix.length)] = v;
    }
    return out;
  }
  /** Parse a compound `<plugin>@<marketplace>` key and resolve it to the
   *  plugin definition in its marketplace's manifest. Returns null if the
   *  key is malformed, the marketplace is gone, or the plugin no longer
   *  exists in the manifest. Shared by every method that walks
   *  `this.enabled` so the parsing logic lives in one place. */
  resolveEnabledPlugin(key) {
    const at = key.lastIndexOf("@");
    if (at <= 0) return null;
    const pluginName = key.slice(0, at);
    const marketplaceId = key.slice(at + 1);
    const entry2 = this.get(marketplaceId);
    if (!entry2) return null;
    const plugin = entry2.manifest.plugins.find((p) => p.name === pluginName);
    if (!plugin) return null;
    return { marketplaceId, plugin };
  }
  /** Walk every enabled plugin and return its absolute on-disk dir.
   *  Used by SessionManager.spawn() to populate Options.plugins. Plugins
   *  whose marketplace is gone, or whose dir disappeared, are silently
   *  dropped — the consumer is the SDK and a non-existent path would
   *  fail the spawn outright. */
  getEnabledPluginAbsolutePaths() {
    const paths = [];
    const seen = /* @__PURE__ */ new Set();
    const push = (p) => {
      if (seen.has(p)) return;
      seen.add(p);
      paths.push(p);
    };
    for (const [key, on] of this.enabled) {
      if (!on) continue;
      const resolved = this.resolveEnabledPlugin(key);
      if (!resolved) continue;
      const { plugin } = resolved;
      if (plugin.source && plugin.source.kind === "git-subdir") {
        const abs = resolvePath2(
          this.externalCloneDir(plugin.source.url, plugin.source.sha),
          plugin.source.subPath
        );
        if (existsSync2(abs)) push(abs);
      } else if (plugin.dir) {
        push(plugin.dir);
      }
    }
    return paths;
  }
  /** Like {@link getEnabledPluginAbsolutePaths}, but resolve only the
   *  plugins whose compound key is in `keys` (and which are still enabled).
   *  Used when a session explicitly requests a subset of enabled plugins.
   *  Disabled or unknown keys are silently dropped; the same path-dedupe
   *  and existsSync guards as the parent method apply. */
  getEnabledPluginAbsolutePathsFor(keys) {
    const wanted = new Set(keys);
    const paths = [];
    const seen = /* @__PURE__ */ new Set();
    const push = (p) => {
      if (seen.has(p)) return;
      seen.add(p);
      paths.push(p);
    };
    for (const [key, on] of this.enabled) {
      if (!on) continue;
      if (!wanted.has(key)) continue;
      const resolved = this.resolveEnabledPlugin(key);
      if (!resolved) continue;
      const { plugin } = resolved;
      if (plugin.source && plugin.source.kind === "git-subdir") {
        const abs = resolvePath2(
          this.externalCloneDir(plugin.source.url, plugin.source.sha),
          plugin.source.subPath
        );
        if (existsSync2(abs)) push(abs);
      } else if (plugin.dir) {
        push(plugin.dir);
      }
    }
    return paths;
  }
  /** Best-effort GC of external git-subdir clones no longer referenced by
   *  any still-enabled plugin across ALL marketplaces. Called after remove /
   *  refresh. Filesystem errors are swallowed — an orphaned clone only costs
   *  disk; deleting a still-referenced one would break a live plugin, so the
   *  reference set is computed across every marketplace, not just one. */
  async pruneExternalClones() {
    if (!existsSync2(this.externalCacheDir)) return;
    const referenced = /* @__PURE__ */ new Set();
    for (const [key, on] of this.enabled) {
      if (!on) continue;
      const resolved = this.resolveEnabledPlugin(key);
      if (!resolved) continue;
      const { plugin } = resolved;
      if (plugin.source?.kind === "git-subdir") {
        referenced.add(this.externalCloneDir(plugin.source.url, plugin.source.sha));
      }
    }
    try {
      const entries2 = await fs3.readdir(this.externalCacheDir);
      for (const name of entries2) {
        const full = join6(this.externalCacheDir, name);
        if (!referenced.has(full)) {
          await rm(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {
          });
        }
      }
    } catch (err2) {
      log3.warn(`pruneExternalClones failed: ${err2.message}`);
    }
  }
  /** Metadata for every enabled plugin across all marketplaces, for the
   *  New Session dialog's plugin picker. `key` is the compound key the
   *  dialog submits back as `enabledPlugins`. */
  enabledPluginEntries() {
    const out = [];
    for (const [key, on] of this.enabled) {
      if (!on) continue;
      const resolved = this.resolveEnabledPlugin(key);
      if (!resolved) continue;
      out.push({
        key,
        name: resolved.plugin.name,
        marketplace: resolved.marketplaceId,
        description: resolved.plugin.description,
        version: resolved.plugin.version
      });
    }
    return out;
  }
  /** Enabled plugins with their resolved on-disk dir plus catalog metadata,
   *  for skill/command discovery. Same dir-resolution and dedupe rules as
   *  {@link getEnabledPluginAbsolutePaths}: git-subdir plugins resolve through
   *  the external clone (skipped silently while it is absent), in-repo plugins
   *  use their parse-time-verified dir, and two plugins resolving to one dir
   *  collapse to the first entry. `keys` narrows the set like
   *  {@link getEnabledPluginAbsolutePathsFor} (undefined = all enabled,
   *  [] = none, else membership) — applied BEFORE the dir-dedup, so a subset
   *  naming the second of two plugins sharing one dir still resolves it. */
  getEnabledPluginEntries(keys) {
    const wanted = keys === void 0 ? void 0 : new Set(keys);
    const out = [];
    const seen = /* @__PURE__ */ new Set();
    for (const [key, on] of this.enabled) {
      if (!on) continue;
      if (wanted && !wanted.has(key)) continue;
      const resolved = this.resolveEnabledPlugin(key);
      if (!resolved) continue;
      const { marketplaceId, plugin } = resolved;
      let dir = null;
      if (plugin.source && plugin.source.kind === "git-subdir") {
        const abs = resolvePath2(
          this.externalCloneDir(plugin.source.url, plugin.source.sha),
          plugin.source.subPath
        );
        if (existsSync2(abs)) dir = abs;
      } else if (plugin.dir) {
        dir = plugin.dir;
      }
      if (!dir || seen.has(dir)) continue;
      seen.add(dir);
      out.push({
        key,
        name: plugin.name,
        ...plugin.description !== void 0 ? { description: plugin.description } : {},
        ...plugin.version !== void 0 ? { version: plugin.version } : {},
        dir,
        source: plugin.source,
        // resolveEnabledPlugin found the plugin in this marketplace's manifest,
        // so the entry is guaranteed present.
        cloneDir: this.get(marketplaceId).cloneDir
      });
    }
    return out;
  }
  /** Snapshot of the enabled keys scoped to one marketplace
   *  (`<plugin>@<id>` form, as applyFlagSettings expects). The single home
   *  for the suffix-scoping rule — callers must not hand-roll
   *  `endsWith(`@${id}`)` filters over enabledKeys(). */
  enabledKeysFor(marketplace) {
    const suffix = `@${marketplace}`;
    const out = [];
    for (const [k, v] of this.enabled) {
      if (v && k.endsWith(suffix)) out.push(k);
    }
    return out;
  }
  /** Snapshot of every enabled `<plugin>@<marketplace>` key. Used by the
   *  toggle route to push state into live sessions. */
  enabledKeys() {
    const out = [];
    for (const [k, v] of this.enabled) {
      if (v) out.push(k);
    }
    return out;
  }
  /** Re-parse already-cloned repo manifests with the current parser.
   *  The persisted file caches parsed manifests for fast route reads, but older
   *  app versions may have cached a lossy parse. Loading from the local clone
   *  lets parser fixes take effect without requiring a network refresh. Handles
   *  both manifest forms: a marketplace (marketplace.json) or a single-plugin
   *  repo (plugin.json) — skipping entries whose clone (and both manifests)
   *  has disappeared. */
  async reparseCachedManifests(entries2) {
    let changed = false;
    for (const entry2 of entries2) {
      const hasMarketplace = existsSync2(join6(entry2.cloneDir, MANIFEST_REL_PATH));
      const hasPlugin = existsSync2(join6(entry2.cloneDir, PLUGIN_MANIFEST_REL_PATH));
      if (!hasMarketplace && !hasPlugin) continue;
      try {
        const { manifest } = await parseRepoManifest(entry2.cloneDir);
        const displayName = manifest.name || entry2.displayName;
        if (displayName === entry2.displayName && sameManifest(entry2.manifest, manifest)) continue;
        this.upsert({ ...entry2, displayName, manifest });
        changed = true;
      } catch (err2) {
        log3.warn(`failed to reparse cached marketplace ${entry2.id}: ${err2.message}`);
      }
    }
    if (changed) await this.flush();
  }
};
function deriveSlug(url) {
  let raw = url.trim();
  raw = raw.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  raw = raw.replace(/\.git$/i, "");
  const segs = raw.split("/").filter(Boolean);
  const last = segs[segs.length - 1] ?? "";
  const sanitised = last.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  if (sanitised && sanitised.length > 0 && sanitised.length <= 64) return sanitised;
  return "marketplace";
}
function coerceMpEntry(raw, fallbackId) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw;
  const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : fallbackId;
  if (!id) return null;
  const src = r.source && typeof r.source === "object" && !Array.isArray(r.source) ? r.source : null;
  if (!src || src.type !== "https" || typeof src.url !== "string" || !src.url) return null;
  const cloneDir = typeof r.cloneDir === "string" ? r.cloneDir : "";
  if (!cloneDir) return null;
  const lastSha = typeof r.lastSha === "string" ? r.lastSha : "";
  if (!/^[0-9a-f]{40}$/i.test(lastSha)) return null;
  const manifestRaw = r.manifest;
  if (!manifestRaw || typeof manifestRaw !== "object") return null;
  const manifest = manifestRaw;
  if (typeof manifest.name !== "string" || !Array.isArray(manifest.plugins)) return null;
  manifest.plugins = manifest.plugins.filter((p) => isValidParsedSource(p?.source));
  return {
    id,
    displayName: typeof r.displayName === "string" && r.displayName ? r.displayName : manifest.name || id,
    source: {
      type: "https",
      url: src.url,
      ref: typeof src.ref === "string" ? src.ref : void 0
    },
    cloneDir,
    addedAt: typeof r.addedAt === "number" ? r.addedAt : Date.now(),
    lastRefreshedAt: typeof r.lastRefreshedAt === "number" ? r.lastRefreshedAt : Date.now(),
    lastSha,
    branch: typeof r.branch === "string" && r.branch ? r.branch : void 0,
    manifest
  };
}
function sameManifest(current, next) {
  return JSON.stringify(current) === JSON.stringify(next);
}
function sameEnabledMap(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

// plugins/claude-plugins/src/source.ts
import { promises as fs6 } from "node:fs";
import { join as join9 } from "node:path";

// plugins/claude-plugins/src/contributions.ts
import { promises as fs4 } from "node:fs";
import { basename as basename3, isAbsolute as isAbsolute2, join as join7, relative as relative2, resolve as resolve4, sep as sep3 } from "node:path";

// shared/skills.ts
var MAX_SKILL_BYTES = 1024 * 1024;
var VALID_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
var CANONICAL_SKILL_NAME_SOURCE = "[A-Za-z0-9][A-Za-z0-9._-]{0,79}(?::[\\p{L}\\p{N}._-]{1,80})*";
var CANONICAL_SKILL_NAME_FLAGS = "u";
var CANONICAL_SKILL_NAME = new RegExp("^" + CANONICAL_SKILL_NAME_SOURCE + "$", CANONICAL_SKILL_NAME_FLAGS);
var SLASH_INVOCATION = new RegExp("^/(" + CANONICAL_SKILL_NAME_SOURCE + ")(?:\\s+[\\s\\S]*)?$", CANONICAL_SKILL_NAME_FLAGS);
function parseScalar(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') || trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}
var FRONTMATTER_PAIR = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/;
var BLOCK_SCALAR_HEADER = /^([>|])([+-]?)\s*(?:#.*)?$/;
function indentOf(line) {
  return line.length - line.trimStart().length;
}
function dedentLines(lines) {
  const indents = lines.filter((line) => line.trim() !== "").map(indentOf);
  const base = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((line) => line.trim() === "" ? "" : line.slice(base));
}
function foldLines(lines) {
  let out = "";
  let breaks = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (out !== "") breaks++;
      continue;
    }
    if (out !== "") out += breaks > 0 ? "\n".repeat(breaks) : " ";
    out += line;
    breaks = 0;
  }
  return out;
}
function blockScalarValue(folded, lines) {
  const dedented = dedentLines(lines);
  const text = folded ? foldLines(dedented) : dedented.join("\n");
  return text.replace(/\n+$/, "");
}
function parseFrontmatterLines(lines) {
  const entries2 = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      index++;
      continue;
    }
    const match = FRONTMATTER_PAIR.exec(trimmed);
    if (!match) {
      index++;
      continue;
    }
    const key = match[1];
    const inline = match[2];
    const header = inline.trim().startsWith("#") ? "" : inline.trim();
    const indent = indentOf(line);
    const block = [];
    let next = index + 1;
    while (next < lines.length) {
      if (lines[next].trim() === "") {
        let after = next;
        while (after < lines.length && lines[after].trim() === "") after++;
        if (after < lines.length && indentOf(lines[after]) > indent) {
          for (let blank = next; blank < after; blank++) block.push("");
          next = after;
          continue;
        }
        break;
      }
      if (indentOf(lines[next]) <= indent) break;
      block.push(lines[next]);
      next++;
    }
    index = next;
    const headerMatch = BLOCK_SCALAR_HEADER.exec(header);
    if (headerMatch) {
      entries2.push({ key, value: block.length > 0 ? blockScalarValue(headerMatch[1] === ">", block) : "" });
      continue;
    }
    if (block.length === 0) {
      entries2.push({ key, value: parseScalar(header) });
      continue;
    }
    const isComment = (entry2) => entry2.trim().startsWith("#");
    const firstMeaningful = block.find((entry2) => entry2.trim() !== "" && !isComment(entry2));
    if (!header && firstMeaningful && FRONTMATTER_PAIR.test(firstMeaningful.trim())) {
      entries2.push({ key, value: parseScalar(header) });
      entries2.push(...parseFrontmatterLines(block));
      continue;
    }
    const plain = block.filter((entry2) => !isComment(entry2));
    if (plain.every((entry2) => entry2.trim() === "")) {
      entries2.push({ key, value: parseScalar(header) });
      continue;
    }
    entries2.push({ key, value: foldLines(header ? [header, ...plain] : plain) });
  }
  return entries2;
}
function parseSkillFrontmatter(content) {
  const errors = [];
  const normalized = content.replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") {
    return { errors: ["SKILL.md must start with YAML frontmatter delimited by ---"] };
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end < 0) return { errors: ["SKILL.md frontmatter is missing closing ---"] };
  let bodyStart = 0;
  for (let index = 0; index <= end; index++) {
    bodyStart += lines[index].length;
    if (normalized.startsWith("\r\n", bodyStart)) bodyStart += 2;
    else if (normalized[bodyStart] === "\n") bodyStart += 1;
  }
  const body = normalized.slice(bodyStart);
  let name;
  let description;
  let disableModelInvocation;
  let userInvocable;
  let argumentHint;
  for (const { key, value } of parseFrontmatterLines(lines.slice(1, end))) {
    if (key === "name") name = value;
    if (key === "description") description = value;
    if (key === "disable-model-invocation" && value === "true") disableModelInvocation = true;
    if (key === "user-invocable" && value === "false") userInvocable = false;
    if (key === "argument-hint" && value) argumentHint = value;
  }
  if (!description) errors.push("frontmatter.description is required");
  if (name && !VALID_SKILL_NAME.test(name)) errors.push("frontmatter.name is not a valid skill name");
  return {
    name,
    description,
    ...disableModelInvocation !== void 0 ? { disableModelInvocation } : {},
    ...userInvocable !== void 0 ? { userInvocable } : {},
    ...argumentHint !== void 0 ? { argumentHint } : {},
    body,
    errors
  };
}

// shared/type-guards.ts
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// shared/hooks.ts
var SUPPORTED_HOOK_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "Notification",
  "UserPromptSubmit",
  "SessionStart",
  "SessionEnd",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "PermissionRequest",
  "PermissionDenied",
  "Setup",
  "TeammateIdle",
  "TaskCreated",
  "TaskCompleted",
  "Elicitation",
  "ElicitationResult",
  "ConfigChange",
  "WorktreeCreate",
  "WorktreeRemove",
  "InstructionsLoaded",
  "CwdChanged",
  "FileChanged"
];
var SUPPORTED_EVENT_SET = new Set(SUPPORTED_HOOK_EVENTS);
var SHELL_SET = /* @__PURE__ */ new Set(["bash", "powershell"]);
function optionalString(value, path, errors) {
  if (value == null) return void 0;
  if (typeof value !== "string") {
    errors.push({ path, message: "must be a string" });
    return void 0;
  }
  return value;
}
function optionalBoolean(value, path, errors) {
  if (value == null) return void 0;
  if (typeof value !== "boolean") {
    errors.push({ path, message: "must be a boolean" });
    return void 0;
  }
  return value;
}
function optionalPositiveNumber(value, path, errors) {
  if (value == null) return void 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    errors.push({ path, message: "must be a positive number" });
    return void 0;
  }
  return value;
}
function optionalStringRecord(value, path, errors) {
  if (value == null) return void 0;
  if (!isPlainObject(value)) {
    errors.push({ path, message: "must be an object of string values" });
    return void 0;
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") {
      errors.push({ path: `${path}.${key}`, message: "must be a string" });
      continue;
    }
    out[key] = item;
  }
  return out;
}
function optionalStringArray(value, path, errors) {
  if (value == null) return void 0;
  if (!Array.isArray(value)) {
    errors.push({ path, message: "must be an array of strings" });
    return void 0;
  }
  const out = [];
  value.forEach((item, index) => {
    if (typeof item !== "string") {
      errors.push({ path: `${path}[${index}]`, message: "must be a string" });
    } else {
      out.push(item);
    }
  });
  return out;
}
var ON_FAILURE_SET = /* @__PURE__ */ new Set(["continue", "block"]);
function assignBase(target, raw, path, errors) {
  const condition = optionalString(raw.if, `${path}.if`, errors);
  const timeout = optionalPositiveNumber(raw.timeout, `${path}.timeout`, errors);
  const statusMessage = optionalString(raw.statusMessage, `${path}.statusMessage`, errors);
  const once = optionalBoolean(raw.once, `${path}.once`, errors);
  const onFailure = optionalString(raw.onFailure, `${path}.onFailure`, errors);
  if (condition !== void 0) target.if = condition;
  if (timeout !== void 0) target.timeout = timeout;
  if (statusMessage !== void 0) target.statusMessage = statusMessage;
  if (once !== void 0) target.once = once;
  if (onFailure !== void 0) {
    if (!ON_FAILURE_SET.has(onFailure)) errors.push({ path: `${path}.onFailure`, message: 'must be "continue" or "block"' });
    else target.onFailure = onFailure;
  }
  return target;
}
function validatePromptLikeHook(raw, path, errors) {
  if (typeof raw.prompt !== "string" || raw.prompt.trim().length === 0) {
    errors.push({ path: `${path}.prompt`, message: "must be a non-empty string" });
    return null;
  }
  const hook = raw.type === "prompt" ? { type: "prompt", prompt: raw.prompt } : { type: "agent", prompt: raw.prompt };
  const model = optionalString(raw.model, `${path}.model`, errors);
  if (model !== void 0) hook.model = model;
  return assignBase(hook, raw, path, errors);
}
function validateHook(raw, path, errors) {
  if (!isPlainObject(raw)) {
    errors.push({ path, message: "must be an object" });
    return null;
  }
  if (raw.type !== "command" && raw.type !== "http" && raw.type !== "prompt" && raw.type !== "agent") {
    errors.push({ path: `${path}.type`, message: 'must be "command", "http", "prompt", or "agent"' });
    return null;
  }
  if (raw.type === "command") {
    if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
      errors.push({ path: `${path}.command`, message: "must be a non-empty string" });
      return null;
    }
    const hook2 = { type: "command", command: raw.command };
    const shell = optionalString(raw.shell, `${path}.shell`, errors);
    if (shell !== void 0) {
      if (!SHELL_SET.has(shell)) errors.push({ path: `${path}.shell`, message: 'must be "bash" or "powershell"' });
      else hook2.shell = shell;
    }
    const asyncHook = optionalBoolean(raw.async, `${path}.async`, errors);
    const asyncRewake = optionalBoolean(raw.asyncRewake, `${path}.asyncRewake`, errors);
    if (asyncHook !== void 0) hook2.async = asyncHook;
    if (asyncRewake !== void 0) hook2.asyncRewake = asyncRewake;
    return assignBase(hook2, raw, path, errors);
  }
  if (raw.type === "prompt" || raw.type === "agent") {
    return validatePromptLikeHook(raw, path, errors);
  }
  if (typeof raw.url !== "string" || raw.url.trim().length === 0) {
    errors.push({ path: `${path}.url`, message: "must be a non-empty URL string" });
    return null;
  }
  try {
    const parsed = new URL(raw.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      errors.push({ path: `${path}.url`, message: "must use http or https" });
    }
  } catch {
    errors.push({ path: `${path}.url`, message: "must be a valid URL" });
  }
  const hook = { type: "http", url: raw.url };
  const headers = optionalStringRecord(raw.headers, `${path}.headers`, errors);
  const allowedEnvVars = optionalStringArray(raw.allowedEnvVars, `${path}.allowedEnvVars`, errors);
  if (headers !== void 0) hook.headers = headers;
  if (allowedEnvVars !== void 0) hook.allowedEnvVars = allowedEnvVars;
  return assignBase(hook, raw, path, errors);
}
function validateSessionHooksConfig(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ path: "hooks", message: "must be an object" }] };
  }
  const errors = [];
  const value = {};
  for (const [event, matchers] of Object.entries(input)) {
    if (!SUPPORTED_EVENT_SET.has(event)) {
      errors.push({ path: event, message: `unsupported hook event; supported events: ${SUPPORTED_HOOK_EVENTS.join(", ")}` });
      continue;
    }
    if (!Array.isArray(matchers)) {
      errors.push({ path: event, message: "must be an array of matcher objects" });
      continue;
    }
    const normalizedMatchers = [];
    matchers.forEach((matcher, matcherIndex) => {
      const matcherPath = `${event}[${matcherIndex}]`;
      if (!isPlainObject(matcher)) {
        errors.push({ path: matcherPath, message: "must be an object" });
        return;
      }
      if (!Array.isArray(matcher.hooks)) {
        errors.push({ path: `${matcherPath}.hooks`, message: "must be an array" });
        return;
      }
      const normalizedHooks = [];
      matcher.hooks.forEach((hook, hookIndex) => {
        const normalized = validateHook(hook, `${matcherPath}.hooks[${hookIndex}]`, errors);
        if (normalized) normalizedHooks.push(normalized);
      });
      const matcherValue = { hooks: normalizedHooks };
      const matcherString = optionalString(matcher.matcher, `${matcherPath}.matcher`, errors);
      if (matcherString !== void 0) matcherValue.matcher = matcherString;
      normalizedMatchers.push(matcherValue);
    });
    value[event] = normalizedMatchers;
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value };
}

// shared/permission-modes.ts
var SDK_PERMISSION_MODES = [
  "default",
  "acceptEdits",
  "bypassPermissions",
  "dontAsk",
  "auto"
];
function isAcceptedPermissionMode(value) {
  return typeof value === "string" && SDK_PERMISSION_MODES.includes(value);
}

// shared/agent-definitions.ts
var LEGACY_INVALID_PERMISSION_MODE = "disabled";
var LEGACY_PLAN_PERMISSION_MODE = "plan";
var AGENT_FIELDS = [
  "description",
  "prompt",
  "tools",
  "disallowedTools",
  "model",
  "mcpServers",
  "skills",
  "memory",
  "effort",
  "permissionMode",
  "maxTurns",
  "background",
  "initialPrompt",
  "observer",
  "observerMessage",
  "criticalSystemReminder_EXPERIMENTAL",
  "omitClaudeMd"
];

// shared/model-capability.ts
var EMPTY_REASONING = Object.freeze({
  efforts: Object.freeze([])
});
var DEFAULT_MODEL_CAPABILITIES = Object.freeze({
  thinking: false,
  reasoning: EMPTY_REASONING,
  fastMode: false,
  source: "default"
});
var CANONICAL_EFFORT_IDS = Object.freeze([
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
]);
var CANONICAL_EFFORT_NAMES = Object.freeze({
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max"
});
var EFFORT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
function isValidEffortId(value) {
  return typeof value === "string" && EFFORT_ID_PATTERN.test(value);
}
function identityWireMap(ids) {
  const map = {};
  for (const id of ids) map[id] = id;
  return Object.freeze(map);
}
function entry(decl) {
  return Object.freeze(decl);
}
var OPUS_EFFORTS = identityWireMap(CANONICAL_EFFORT_IDS);
var SONNET_EFFORTS = identityWireMap(["low", "medium", "high", "max"]);
var SHIPPED_MODEL_CAPABILITIES = Object.freeze({
  // Opus 4.8 / Opus 5 — the only fast-mode-eligible families.
  "claude-opus-4-8": entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: "high", fastMode: true }),
  "claude-opus-5": entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: "high", fastMode: true }),
  "claude-opus-5-5": entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: "high", fastMode: true }),
  "anthropic/claude-opus-5": entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: "high", fastMode: true }),
  "anthropic/claude-opus-4-8": entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: "high", fastMode: true }),
  // Other Opus ids: thinking + effort, no fast mode.
  "claude-opus-4-1": entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: "high" }),
  "claude-opus-4-5": entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: "high" }),
  "claude-opus-4-6": entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: "high" }),
  "claude-opus-4-7": entry({ thinking: true, reasoningEfforts: OPUS_EFFORTS, defaultEffort: "high" }),
  // Sonnet family: thinking + 4 effort levels (no xhigh).
  "claude-sonnet-4-5": entry({ thinking: true, reasoningEfforts: SONNET_EFFORTS, defaultEffort: "high" }),
  "claude-sonnet-4-6": entry({ thinking: true, reasoningEfforts: SONNET_EFFORTS, defaultEffort: "high" }),
  "claude-sonnet-5": entry({ thinking: true, reasoningEfforts: SONNET_EFFORTS, defaultEffort: "high" }),
  // Haiku: the ids this app lists are the non-thinking variants.
  "claude-haiku-3-5": entry({ thinking: false, reasoningEfforts: false }),
  "claude-haiku-4-5": entry({ thinking: false, reasoningEfforts: false }),
  "claude-haiku-4-7": entry({ thinking: false, reasoningEfforts: false })
});

// server/agent-definition-store.ts
var log4 = createLogger("agent-definitions");
var STRING_OPTIONAL = ["model", "initialPrompt", "observer", "observerMessage", "criticalSystemReminder_EXPERIMENTAL"];
var STRING_ARRAY_OPTIONAL = ["tools", "disallowedTools", "mcpServers", "skills"];
var MEMORY_VALUES = ["user", "project", "local"];
var BOOKKEEPING_FIELDS = ["name", "enabled", "createdAt", "updatedAt", "hooks"];
var KNOWN_KEYS = /* @__PURE__ */ new Set([...BOOKKEEPING_FIELDS, ...AGENT_FIELDS]);
function coerceStoredAgentDefinition(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const d = raw;
  if (typeof d.name !== "string" || !d.name.trim()) return null;
  if (typeof d.description !== "string" || !d.description.trim()) return null;
  if (typeof d.prompt !== "string" || !d.prompt.trim()) return null;
  if (typeof d.enabled !== "boolean") return null;
  if (typeof d.createdAt !== "number" || typeof d.updatedAt !== "number") return null;
  const out = {};
  for (const [k, v] of Object.entries(d)) {
    if (KNOWN_KEYS.has(k)) out[k] = v;
  }
  const name = out.name;
  const strip = (field, why) => {
    log4.warn(`agent "${name}": dropping invalid ${field} ${JSON.stringify(out[field])} \u2014 ${why}`);
    delete out[field];
  };
  for (const s of STRING_OPTIONAL) {
    if (out[s] !== void 0 && (typeof out[s] !== "string" || !out[s].trim())) return null;
  }
  for (const a of STRING_ARRAY_OPTIONAL) {
    if (out[a] === void 0) continue;
    if (!Array.isArray(out[a]) || out[a].some((v) => typeof v !== "string" || !v.trim())) return null;
  }
  if (out.memory !== void 0 && !MEMORY_VALUES.includes(out.memory)) {
    strip("memory", `must be one of ${MEMORY_VALUES.join(", ")}`);
  }
  const effort = out.effort;
  if (effort !== void 0) {
    const ok2 = typeof effort === "number" ? Number.isFinite(effort) : typeof effort === "string" && isValidEffortId(effort);
    if (!ok2) strip("effort", "must be a finite number or a valid reasoning level id");
  }
  const pm = out.permissionMode;
  if (pm !== void 0 && !isAcceptedPermissionMode(pm)) {
    if (pm === LEGACY_INVALID_PERMISSION_MODE) {
      log4.warn(
        `agent "${name}": legacy permissionMode 'disabled' was never an SDK mode \u2014 disabling the agent (enabled: false) to preserve inert intent; re-enable and pick a real mode if you want it to run`
      );
      delete out.permissionMode;
      out.enabled = false;
    } else if (pm === LEGACY_PLAN_PERMISSION_MODE) {
      log4.warn(
        `agent "${name}": permissionMode 'plan' is no longer a permission mode \u2014 dropping it`
      );
      delete out.permissionMode;
    } else {
      strip("permissionMode", "must be an SDK PermissionMode");
    }
  }
  if (out.maxTurns !== void 0 && (typeof out.maxTurns !== "number" || !Number.isFinite(out.maxTurns))) {
    strip("maxTurns", "must be a finite number");
  }
  if (out.background !== void 0 && typeof out.background !== "boolean") {
    strip("background", "must be a boolean");
  }
  if (out.omitClaudeMd !== void 0 && typeof out.omitClaudeMd !== "boolean") {
    strip("omitClaudeMd", "must be a boolean");
  }
  if (out.hooks !== void 0) {
    const validation = validateSessionHooksConfig(out.hooks);
    if (validation.ok) {
      out.hooks = validation.value;
    } else {
      strip("hooks", validation.errors.map((e) => `${e.path}: ${e.message}`).join("; "));
    }
  }
  return out;
}

// plugins/claude-plugins/src/contributions.ts
var log5 = createLogger("claude-plugin-contributions");
var MANIFEST_FILE = join7(".claude-plugin", "plugin.json");
var COMMANDS_DIR = "commands";
var AGENTS_DIR = "agents";
var HOOKS_FILE = join7("hooks", "hooks.json");
var MCP_FILE = ".mcp.json";
var SKILL_FILE = "SKILL.md";
var MAX_SCAN_DEPTH = 8;
var MAX_SCAN_FILES = 500;
function message(err2) {
  return err2?.message ?? String(err2);
}
function report(errors, kind, detail) {
  log5.warn(`plugin contribution ${kind}: ${detail}`);
  errors.push({ kind, detail });
}
function sanitizeName(name) {
  return name.replace(/[^\p{L}\p{N}_-]/gu, "-");
}
function pathEntries(raw, field, dir, errors) {
  if (typeof raw === "string") return { declared: raw !== "", entries: raw ? [raw] : [] };
  if (Array.isArray(raw)) {
    const entries2 = raw.filter((s) => typeof s === "string");
    if (entries2.length !== raw.length) {
      report(errors, "manifest", `${dir}: ${field} has non-string entries, ignored`);
    }
    return { declared: true, entries: entries2 };
  }
  if (raw !== void 0) {
    report(errors, "manifest", `${dir}: ${field} must be a string or string[], ignored`);
  }
  return { declared: false, entries: [] };
}
function additions(raw, field, dir, errors) {
  if (raw === void 0) return [];
  const one = (value) => {
    if (typeof value === "string") return value ? [{ path: value }] : [];
    if (isPlainObject(value)) return [{ inline: value }];
    report(errors, "manifest", `${dir}: ${field} entries must be a path or an object, ignored`);
    return [];
  };
  return Array.isArray(raw) ? raw.flatMap(one) : one(raw);
}
function isMcpBundlePath(path) {
  return /\.(mcpb|dxt)$/i.test(path.trim());
}
function optionalString2(value) {
  return typeof value === "string" && value.trim() ? value : void 0;
}
async function readPluginManifest(dir, errors) {
  let raw;
  try {
    raw = await fs4.readFile(join7(dir, MANIFEST_FILE), "utf8");
  } catch (err2) {
    if (err2.code === "ENOENT") return void 0;
    throw err2;
  }
  const parsed = JSON.parse(raw);
  const name = optionalString2(parsed.name)?.trim();
  const rawCommands = parsed.commands;
  const commands = isPlainObject(rawCommands) ? { declared: true, entries: [] } : pathEntries(rawCommands, "commands", dir, errors);
  const commandMap = [];
  if (isPlainObject(rawCommands)) {
    for (const [commandName, value] of Object.entries(rawCommands)) {
      if (!isPlainObject(value)) {
        report(errors, "manifest", `${dir}: commands.${commandName} must be an object, ignored`);
        continue;
      }
      const content = optionalString2(value.content);
      const description = optionalString2(value.description);
      const argumentHint = optionalString2(value.argumentHint);
      commandMap.push({
        // Sanitized like a path segment; error messages keep the RAW key so a
        // refusal still names what the manifest authored.
        name: sanitizeName(commandName),
        spec: {
          sources: pathEntries(value.source, `commands.${commandName}.source`, dir, errors).entries,
          ...content !== void 0 ? { content } : {},
          ...description !== void 0 ? { description } : {},
          ...argumentHint !== void 0 ? { argumentHint } : {}
        }
      });
    }
  }
  const agents = pathEntries(parsed.agents, "agents", dir, errors);
  return {
    name,
    commandsDeclared: commands.declared,
    commandPaths: commands.entries,
    commandMap,
    agentsDeclared: agents.declared,
    agentPaths: agents.entries,
    hooks: additions(parsed.hooks, "hooks", dir, errors),
    mcpServers: additions(parsed.mcpServers, "mcpServers", dir, errors)
  };
}
function lexicalTarget(dir, raw, kind, errors) {
  const target = resolve4(dir, raw);
  const rel = relative2(dir, target);
  if (rel === ".." || rel.startsWith(`..${sep3}`) || isAbsolute2(rel)) {
    report(errors, "traversal", `${kind} entry escapes the plugin dir, skipping: ${raw}`);
    return null;
  }
  return target;
}
async function realInside(pluginReal, target, kind, errors) {
  let real;
  try {
    real = await fs4.realpath(target);
  } catch (err2) {
    if (err2.code === "ENOENT") return target;
    report(errors, kind, `${target}: ${message(err2)}`);
    return null;
  }
  const rel = relative2(pluginReal, real);
  if (rel === ".." || rel.startsWith(`..${sep3}`) || isAbsolute2(rel)) {
    report(errors, "traversal", `${kind} target resolves outside the plugin dir, skipping: ${target}`);
    return null;
  }
  return real;
}
async function readJsonDocument(file, kind, declared, errors) {
  let raw;
  try {
    raw = await fs4.readFile(file, "utf8");
  } catch (err2) {
    if (err2.code === "ENOENT" && !declared) return null;
    report(errors, kind, `${file}: ${message(err2)}`);
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err2) {
    report(errors, kind, `${file}: ${message(err2)}`);
    return null;
  }
  if (!isPlainObject(parsed)) {
    report(errors, kind, `${file}: must be a JSON object`);
    return null;
  }
  return parsed;
}
async function walkMarkdown(root, pluginReal, kind, errors, stopAtSkillDir) {
  const out = [];
  let capped = false;
  const walk = async (dir, segments, depth) => {
    let entries2;
    try {
      entries2 = await fs4.readdir(dir, { withFileTypes: true });
    } catch (err2) {
      const code = err2.code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      report(errors, kind, `${dir}: ${message(err2)}`);
      return;
    }
    const names = entries2.map((e) => e.name).sort((a, b) => a.localeCompare(b));
    if (stopAtSkillDir && depth > 0 && names.includes(SKILL_FILE)) return;
    for (const name of names) {
      if (out.length >= MAX_SCAN_FILES) {
        if (!capped) {
          capped = true;
          report(errors, kind, `${root}: file cap ${MAX_SCAN_FILES} reached, remaining files omitted`);
        }
        return;
      }
      const full = join7(dir, name);
      const real = await realInside(pluginReal, full, kind, errors);
      if (!real) continue;
      let stat2;
      try {
        stat2 = await fs4.stat(real);
      } catch (err2) {
        report(errors, kind, `${full}: ${message(err2)}`);
        continue;
      }
      if (stat2.isFile()) {
        if (!name.endsWith(".md") || stopAtSkillDir && name === SKILL_FILE) continue;
        out.push({ file: real, name: [...segments, sanitizeName(basename3(name, ".md"))].join(":") });
      } else if (stat2.isDirectory()) {
        if (depth + 1 > MAX_SCAN_DEPTH) {
          report(errors, kind, `${full}: depth cap ${MAX_SCAN_DEPTH} reached, subtree omitted`);
          continue;
        }
        await walk(real, [...segments, sanitizeName(name)], depth + 1);
      }
    }
  };
  await walk(root, [], 0);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
async function manifestMarkdownFiles(raw, dir, pluginReal, kind, errors, stopAtSkillDir) {
  const target = lexicalTarget(dir, raw, kind, errors);
  if (!target) return [];
  const real = await realInside(pluginReal, target, kind, errors);
  if (!real) return [];
  let stat2;
  try {
    stat2 = await fs4.stat(real);
  } catch (err2) {
    report(errors, kind, `${real}: ${message(err2)}`);
    return [];
  }
  if (stat2.isDirectory()) return walkMarkdown(real, pluginReal, kind, errors, stopAtSkillDir);
  return [{ file: real, name: sanitizeName(basename3(real, ".md")) }];
}
function parseCommandDocument(content) {
  const normalized = content.replace(/^\uFEFF/, "");
  if (normalized.split(/\r?\n/, 1)[0].trim() !== "---") {
    return { description: "", argumentHint: "", body: normalized };
  }
  const parsed = parseSkillFrontmatter(normalized);
  if (parsed.body === void 0) return null;
  return {
    description: parsed.description ?? "",
    argumentHint: parsed.argumentHint ?? "",
    // The single separator newline after the closing delimiter belongs to the
    // document format, not the prompt (same strip as skill-render).
    body: parsed.body.replace(/^\r?\n/, "")
  };
}
async function readCommandFile(file, name, overrides, errors) {
  let content;
  try {
    const stat2 = await fs4.stat(file);
    if (!stat2.isFile()) {
      report(errors, "commands", `${file}: not a regular file`);
      return null;
    }
    if (stat2.size > MAX_SKILL_BYTES) {
      report(errors, "commands", `${file}: over ${MAX_SKILL_BYTES} bytes, omitting`);
      return null;
    }
    content = await fs4.readFile(file, "utf8");
  } catch (err2) {
    report(errors, "commands", `${file}: ${message(err2)}`);
    return null;
  }
  const doc = parseCommandDocument(content);
  if (!doc) {
    report(errors, "commands", `${file}: frontmatter is missing its closing ---`);
    return null;
  }
  return {
    name,
    description: overrides.description ?? doc.description,
    argumentHint: overrides.argumentHint ?? doc.argumentHint,
    body: doc.body
  };
}
function nameClaimer(kind, errors) {
  const seen = /* @__PURE__ */ new Map();
  return (name, source) => {
    const prior = seen.get(name);
    if (prior !== void 0) {
      report(errors, kind, `${source}: name "${name}" is already declared by ${prior}; refusing the duplicate`);
      return false;
    }
    seen.set(name, source);
    return true;
  };
}
async function scanCommands(dir, pluginReal, manifest, errors) {
  const out = [];
  const claim = nameClaimer("commands", errors);
  const files = [];
  if (manifest?.commandsDeclared) {
    for (const raw of manifest.commandPaths) {
      files.push(...await manifestMarkdownFiles(raw, dir, pluginReal, "commands", errors, true));
    }
  } else {
    files.push(...await walkMarkdown(join7(dir, COMMANDS_DIR), pluginReal, "commands", errors, true));
  }
  for (const { file, name } of files) {
    const cmd = await readCommandFile(file, name, {}, errors);
    if (cmd && claim(name, file)) out.push(cmd);
  }
  for (const { name, spec } of manifest?.commandMap ?? []) {
    const overrides = { description: spec.description, argumentHint: spec.argumentHint };
    if (spec.content !== void 0 && spec.sources.length > 0) {
      report(errors, "commands", `commands.${name}: declares both source and content; the schema allows only one`);
      continue;
    }
    if (spec.content !== void 0) {
      const doc = parseCommandDocument(spec.content);
      if (!doc) {
        report(errors, "commands", `commands.${name}: inline content frontmatter is missing its closing ---`);
        continue;
      }
      if (claim(name, `commands.${name}`)) {
        out.push({
          name,
          description: overrides.description ?? doc.description,
          argumentHint: overrides.argumentHint ?? doc.argumentHint,
          body: doc.body
        });
      }
      continue;
    }
    if (spec.sources.length !== 1) {
      report(errors, "commands", `commands.${name}: needs exactly one source file, got ${spec.sources.length}`);
      continue;
    }
    const sources = await manifestMarkdownFiles(spec.sources[0], dir, pluginReal, "commands", errors, true);
    if (sources.length > 1) {
      report(errors, "commands", `commands.${name}: source resolves to ${sources.length} files; one command name needs one file`);
      continue;
    }
    for (const { file } of sources) {
      const cmd = await readCommandFile(file, name, overrides, errors);
      if (cmd && claim(name, `commands.${name}`)) out.push(cmd);
    }
  }
  return out;
}
var AGENT_LIST_FIELDS = /* @__PURE__ */ new Set(["tools", "disallowedTools", "mcpServers", "skills"]);
var AGENT_SCALAR_FIELDS = /* @__PURE__ */ new Set(["model", "permissionMode"]);
var AGENT_NUMERIC_FIELDS = /* @__PURE__ */ new Set(["maxTurns", "effort"]);
function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') || trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}
function listItems(value) {
  const inner = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  return inner.split(",").map((item) => unquote(item)).filter((item) => item !== "");
}
function agentFrontmatterFields(content) {
  const normalized = content.replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end < 0) return {};
  const out = {};
  let pending = null;
  const flush = () => {
    if (pending && pending.items.length > 0) out[pending.key] = pending.items;
    pending = null;
  };
  for (const line of lines.slice(1, end)) {
    const item = /^\s*-\s*(.+)$/.exec(line);
    if (pending && item) {
      pending.items.push(unquote(item[1]));
      continue;
    }
    flush();
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1];
    const value = unquote(match[2]);
    if (AGENT_LIST_FIELDS.has(key)) {
      if (value === "") pending = { key, items: [] };
      else out[key] = listItems(value);
    } else if (AGENT_SCALAR_FIELDS.has(key)) {
      if (value !== "") out[key] = value;
    } else if (AGENT_NUMERIC_FIELDS.has(key)) {
      if (value === "") continue;
      const numeric = Number(value);
      out[key] = Number.isFinite(numeric) ? numeric : value;
    }
  }
  flush();
  return out;
}
async function readAgentFile(file, name, errors) {
  let content;
  let mtimeMs;
  try {
    const stat2 = await fs4.stat(file);
    if (!stat2.isFile()) {
      report(errors, "agents", `${file}: not a regular file`);
      return null;
    }
    if (stat2.size > MAX_SKILL_BYTES) {
      report(errors, "agents", `${file}: over ${MAX_SKILL_BYTES} bytes, omitting`);
      return null;
    }
    mtimeMs = stat2.mtimeMs;
    content = await fs4.readFile(file, "utf8");
  } catch (err2) {
    report(errors, "agents", `${file}: ${message(err2)}`);
    return null;
  }
  const parsed = parseSkillFrontmatter(content);
  const def = coerceStoredAgentDefinition({
    ...agentFrontmatterFields(content),
    name,
    description: parsed.description ?? "",
    prompt: (parsed.body ?? "").replace(/^\r?\n/, ""),
    enabled: true,
    createdAt: mtimeMs,
    updatedAt: mtimeMs
  });
  if (!def) {
    report(errors, "agents", `${file}: definition failed validation${parsed.errors.length ? ` (${parsed.errors.join("; ")})` : ""}`);
    return null;
  }
  return def;
}
async function scanAgents(dir, pluginReal, manifest, errors) {
  const files = [];
  if (manifest?.agentsDeclared) {
    for (const raw of manifest.agentPaths) {
      files.push(...await manifestMarkdownFiles(raw, dir, pluginReal, "agents", errors, false));
    }
  } else {
    files.push(...await walkMarkdown(join7(dir, AGENTS_DIR), pluginReal, "agents", errors, false));
  }
  const out = [];
  const claim = nameClaimer("agents", errors);
  for (const { file, name } of files) {
    const def = await readAgentFile(file, name, errors);
    if (def && claim(name, file)) out.push(def);
  }
  return out;
}
function mergeHooks(target, value) {
  for (const [event, matchers] of Object.entries(value)) {
    target[event] = [...target[event] ?? [], ...matchers];
  }
}
function validateHooks(raw, source, errors) {
  const result = validateSessionHooksConfig(raw);
  if (!result.ok) {
    report(errors, "hooks", `${source}: ${result.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`);
    return null;
  }
  return result.value;
}
async function applyHooksDocument(file, declared, pluginReal, errors, target, seen) {
  const real = await realInside(pluginReal, file, "hooks", errors);
  if (!real) return;
  const doc = await readJsonDocument(real, "hooks", declared, errors);
  if (!doc) return;
  if (seen.has(real)) {
    log5.debug(`plugin hooks file already loaded, skipping duplicate: ${file}`);
    return;
  }
  seen.add(real);
  if (doc.modules !== void 0) {
    report(errors, "modules", `${file}: executable hook modules are not loaded (data-only): ${JSON.stringify(doc.modules)}`);
  }
  if (doc.hooks === void 0) return;
  const value = validateHooks(doc.hooks, file, errors);
  if (value) mergeHooks(target, value);
}
async function scanHooks(dir, pluginReal, manifest, errors) {
  const hooks = {};
  const seen = /* @__PURE__ */ new Set();
  await applyHooksDocument(join7(dir, HOOKS_FILE), false, pluginReal, errors, hooks, seen);
  for (const addition of manifest?.hooks ?? []) {
    if ("inline" in addition) {
      const value = validateHooks(addition.inline, `${dir}: manifest hooks`, errors);
      if (value) mergeHooks(hooks, value);
      continue;
    }
    const target = lexicalTarget(dir, addition.path, "hooks", errors);
    if (target) await applyHooksDocument(target, true, pluginReal, errors, hooks, seen);
  }
  return hooks;
}
function mergeMcpServers(target, raw, source, dir, errors) {
  if (raw === void 0) return;
  if (!isPlainObject(raw)) {
    report(errors, "mcp", `${source}: mcpServers must be an object keyed by server name`);
    return;
  }
  for (const [name, config] of Object.entries(raw)) {
    if (Object.hasOwn(target, name)) log5.warn(`plugin ${dir}: MCP server ${name} redeclared by ${source}, the later declaration wins`);
    target[name] = config;
  }
}
async function scanMcpServers(dir, pluginReal, manifest, errors) {
  const servers = /* @__PURE__ */ Object.create(null);
  const base = await realInside(pluginReal, join7(dir, MCP_FILE), "mcp", errors);
  const baseDoc = base ? await readJsonDocument(base, "mcp", false, errors) : null;
  if (baseDoc) mergeMcpServers(servers, baseDoc.mcpServers, MCP_FILE, dir, errors);
  for (const addition of manifest?.mcpServers ?? []) {
    if ("inline" in addition) {
      mergeMcpServers(servers, addition.inline, "manifest mcpServers", dir, errors);
      continue;
    }
    if (isMcpBundlePath(addition.path)) {
      report(errors, "mcpb", `${addition.path}: MCPB/DXT binary bundles are not supported on the native provider`);
      continue;
    }
    const target = lexicalTarget(dir, addition.path, "mcpServers", errors);
    if (!target) continue;
    const real = await realInside(pluginReal, target, "mcp", errors);
    if (!real) continue;
    const doc = await readJsonDocument(real, "mcp", true, errors);
    if (doc) mergeMcpServers(servers, doc.mcpServers, addition.path, dir, errors);
  }
  return servers;
}
async function collect(kind, fallback, errors, scan) {
  try {
    return await scan();
  } catch (err2) {
    report(errors, kind, message(err2));
    return fallback;
  }
}
async function scanClaudePlugin(entry2) {
  const dir = entry2.dir;
  const errors = [];
  const pluginReal = await fs4.realpath(dir);
  let manifest;
  try {
    manifest = await readPluginManifest(dir, errors);
  } catch (err2) {
    report(errors, "manifest", `${join7(dir, MANIFEST_FILE)}: ${message(err2)}`);
  }
  const name = manifest?.name ?? entry2.name;
  const commands = await collect("commands", [], errors, () => scanCommands(dir, pluginReal, manifest, errors));
  const agents = await collect("agents", [], errors, () => scanAgents(dir, pluginReal, manifest, errors));
  const hooks = await collect("hooks", {}, errors, () => scanHooks(dir, pluginReal, manifest, errors));
  const mcpServers = await collect("mcp", {}, errors, () => scanMcpServers(dir, pluginReal, manifest, errors));
  return { key: entry2.key, name, dir, commands, agents, hooks, mcpServers, errors };
}
async function listClaudePluginContributions(source, enabledPlugins) {
  const entries2 = source.getEnabledPluginEntries(enabledPlugins);
  const out = [];
  for (const entry2 of entries2) {
    try {
      out.push(await scanClaudePlugin(entry2));
    } catch (err2) {
      const detail = message(err2);
      log5.warn(`plugin ${entry2.name} (${entry2.dir}): contribution scan failed: ${detail}`);
      out.push({
        key: entry2.key,
        name: entry2.name,
        dir: entry2.dir,
        commands: [],
        agents: [],
        hooks: {},
        mcpServers: {},
        errors: [{ kind: "scan", detail }]
      });
    }
  }
  return out;
}

// plugins/claude-plugins/src/skills.ts
import { promises as fs5, realpathSync as realpathSync2 } from "node:fs";
import { basename as basename4, dirname as dirname4, isAbsolute as isAbsolute3, join as join8, relative as relative3, resolve as resolve5, sep as sep4 } from "node:path";
var log6 = createLogger("claude-plugin-skills");
var SKILL_FILE2 = "SKILL.md";
var DEFAULT_SKILLS_DIR = "skills";
var FRONTMATTER_NAME_ERROR = "frontmatter.name is not a valid skill name";
function sanitizeSkillName(name) {
  return name.replace(/[^a-zA-Z0-9_-]/g, "-");
}
function singleDirSkillName(prefix, frontmatterName, dir) {
  const trimmed = frontmatterName?.trim() ?? "";
  const stripped = trimmed.startsWith(`${prefix}:`) ? trimmed.slice(prefix.length + 1) : trimmed;
  return sanitizeSkillName(stripped || basename4(dir));
}
async function readPluginManifest2(dir) {
  let raw;
  try {
    raw = await fs5.readFile(join8(dir, ".claude-plugin", "plugin.json"), "utf8");
  } catch (err2) {
    if (err2.code === "ENOENT") return void 0;
    throw err2;
  }
  const parsed = JSON.parse(raw);
  const name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : void 0;
  const rawSkills = parsed.skills;
  if (typeof rawSkills === "string") {
    return { name, skillsDeclared: rawSkills !== "", skillEntries: rawSkills ? [rawSkills] : [] };
  }
  if (Array.isArray(rawSkills)) {
    const entries2 = rawSkills.filter((s) => typeof s === "string");
    if (entries2.length !== rawSkills.length) {
      log6.warn(`plugin manifest ${dir}: non-string skills entries ignored`);
    }
    return { name, skillsDeclared: true, skillEntries: entries2 };
  }
  if (rawSkills !== void 0) {
    log6.warn(`plugin manifest ${dir}: skills field must be a string or string[], ignored`);
  }
  return { name, skillsDeclared: false, skillEntries: [] };
}
async function isFile(path) {
  try {
    return (await fs5.stat(path)).isFile();
  } catch {
    return false;
  }
}
async function isDirectory(path) {
  try {
    return (await fs5.stat(path)).isDirectory();
  } catch {
    return false;
  }
}
async function readPluginSkill(file, pluginDir, prefix, seen, deriveName) {
  let stat2;
  try {
    stat2 = await fs5.stat(file);
  } catch (err2) {
    if (err2.code !== "ENOENT") {
      log6.warn(`plugin skill stat failed ${file}: ${err2.message ?? err2}`);
    }
    return null;
  }
  if (!stat2.isFile()) return null;
  if (stat2.size > MAX_SKILL_BYTES) {
    log6.warn(`plugin skill over ${MAX_SKILL_BYTES} bytes, omitting: ${file}`);
    return null;
  }
  let key;
  try {
    key = realpathSync2(file);
  } catch (err2) {
    log6.warn(`plugin skill realpath failed, keeping without dedup ${file}: ${err2.message ?? err2}`);
    key = file;
  }
  if (seen.has(key)) {
    log6.debug(`skipping duplicate plugin skill (realpath already loaded): ${file}`);
    return null;
  }
  let content;
  try {
    content = await fs5.readFile(file, "utf8");
  } catch (err2) {
    log6.warn(`plugin skill read failed, omitting ${file}: ${err2.message ?? err2}`);
    return null;
  }
  seen.add(key);
  const parsed = parseSkillFrontmatter(content);
  const errors = parsed.errors.filter((e) => e !== FRONTMATTER_NAME_ERROR);
  const skillName = deriveName(parsed.name, dirname4(file));
  return {
    scope: "plugin",
    name: `${prefix}:${skillName}`,
    description: parsed.description ?? "",
    path: file,
    relativePath: relative3(pluginDir, file),
    readOnly: true,
    valid: errors.length === 0,
    errors,
    updatedAt: stat2.mtimeMs,
    size: stat2.size,
    plugin: prefix,
    ...parsed.disableModelInvocation !== void 0 ? { disableModelInvocation: parsed.disableModelInvocation } : {},
    ...parsed.userInvocable !== void 0 ? { userInvocable: parsed.userInvocable } : {},
    ...parsed.argumentHint !== void 0 ? { argumentHint: parsed.argumentHint } : {}
  };
}
async function scanSkillsRoot(root, pluginDir, prefix, seen) {
  let entries2;
  try {
    entries2 = await fs5.readdir(root, { withFileTypes: true });
  } catch (err2) {
    log6.warn(`plugin skills root readdir failed, omitting ${root}: ${err2.message ?? err2}`);
    return [];
  }
  const dirs = entries2.filter((e) => e.isDirectory() || e.isSymbolicLink()).sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const entry2 of dirs) {
    const record = await readPluginSkill(
      join8(root, entry2.name, SKILL_FILE2),
      pluginDir,
      prefix,
      seen,
      (_frontmatterName, dir) => sanitizeSkillName(basename4(dir))
    );
    if (record) out.push(record);
  }
  return out;
}
async function scanManifestEntry(target, pluginDir, prefix, seen) {
  const direct = join8(target, SKILL_FILE2);
  if (await isFile(direct)) {
    const record = await readPluginSkill(direct, pluginDir, prefix, seen, (fmName, dir) => singleDirSkillName(prefix, fmName, dir));
    return record ? [record] : [];
  }
  return scanSkillsRoot(target, pluginDir, prefix, seen);
}
async function scanPlugin(entry2, seen) {
  const dir = entry2.dir;
  const manifest = await readPluginManifest2(dir);
  const prefix = manifest?.name ?? entry2.name;
  const isRoot = dir === entry2.cloneDir;
  const defaultRoot = resolve5(dir, DEFAULT_SKILLS_DIR);
  const resolvedEntries = [];
  for (const raw of manifest?.skillEntries ?? []) {
    const target = resolve5(dir, raw);
    const rel = relative3(dir, target);
    if (rel === ".." || rel.startsWith(`..${sep4}`) || isAbsolute3(rel)) {
      log6.warn(`plugin ${prefix}: manifest skills entry escapes the plugin dir, skipping: ${raw}`);
      continue;
    }
    if (target === defaultRoot) continue;
    if (isRoot && target === resolve5(dir)) continue;
    resolvedEntries.push(target);
  }
  const out = [];
  const defaultExists = await isDirectory(defaultRoot);
  if (defaultExists && !(isRoot && resolvedEntries.length > 0)) {
    out.push(...await scanSkillsRoot(defaultRoot, dir, prefix, seen));
  }
  for (const target of resolvedEntries) {
    out.push(...await scanManifestEntry(target, dir, prefix, seen));
  }
  if (!isRoot && !defaultExists && !manifest?.skillsDeclared && await isFile(join8(dir, SKILL_FILE2))) {
    const record = await readPluginSkill(
      join8(dir, SKILL_FILE2),
      dir,
      prefix,
      seen,
      (fmName, skillDir) => singleDirSkillName(prefix, fmName, skillDir)
    );
    if (record) out.push(record);
  }
  return out;
}
async function listClaudePluginSkills(mpStore, enabledPlugins) {
  const entries2 = mpStore.getEnabledPluginEntries(enabledPlugins);
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry2 of entries2) {
    try {
      out.push(...await scanPlugin(entry2, seen));
    } catch (err2) {
      log6.warn(`plugin ${entry2.name} (${entry2.dir}): skill scan failed, omitting: ${err2.message ?? err2}`);
    }
  }
  return out;
}

// plugins/claude-plugins/src/source.ts
var MCP_NAMES_CACHE_TTL_MS = 3e4;
var MCP_SERVER_LIMIT = 24;
var MCP_SERVER_NAME_MAX_CHARS = 64;
var mcpCache = /* @__PURE__ */ new Map();
async function mcpServerNames(dir) {
  const now = Date.now();
  const hit = mcpCache.get(dir);
  if (hit !== void 0 && now - hit.at < MCP_NAMES_CACHE_TTL_MS) return hit.names;
  let names = [];
  try {
    const raw = await fs6.readFile(join9(dir, ".mcp.json"), "utf8");
    const parsed = JSON.parse(raw);
    const servers = parsed?.mcpServers;
    if (servers !== null && typeof servers === "object" && !Array.isArray(servers)) {
      names = Object.keys(servers).filter((name) => name.trim() !== "" && !new RegExp("\\p{Cc}", "u").test(name)).sort().slice(0, MCP_SERVER_LIMIT).map((name) => name.slice(0, MCP_SERVER_NAME_MAX_CHARS));
    }
  } catch {
  }
  mcpCache.set(dir, { at: now, names });
  return names;
}
function createClaudeMarketplaceSource(store2, entry2, pluginId) {
  return {
    id: `${pluginId}:marketplace:${entry2.key}`,
    selectionKey: entry2.key,
    async list(query) {
      if (query.selection !== void 0 && !query.selection.includes(entry2.key)) {
        return { namespace: entry2.name };
      }
      const [contributions, skills] = await Promise.all([
        listClaudePluginContributions(store2, [entry2.key]),
        listClaudePluginSkills(store2, [entry2.key])
      ]);
      const contribution = contributions[0];
      if (!contribution) {
        return {
          namespace: entry2.name,
          errors: [{ kind: "scan", detail: `no contribution record for ${entry2.key}` }]
        };
      }
      return {
        namespace: contribution.name,
        skills,
        commands: contribution.commands,
        agents: contribution.agents,
        hooks: contribution.hooks,
        mcpServers: contribution.mcpServers,
        errors: contribution.errors
      };
    },
    async describe() {
      const mcpServers = await mcpServerNames(entry2.dir);
      return {
        name: entry2.name,
        selectionKey: entry2.key,
        ...entry2.description !== void 0 ? { description: entry2.description } : {},
        ...mcpServers.length > 0 ? { mcpServers } : {}
      };
    }
  };
}

// plugins/claude-plugins/src/ops.ts
import { mkdir as mkdir2, rm as rm2 } from "node:fs/promises";
import { existsSync as existsSync3 } from "node:fs";
import { dirname as dirname6, join as join11 } from "node:path";

// server/git-clone.ts
import { execFile as execFile2 } from "node:child_process";
import { promisify as promisify2 } from "node:util";

// server/errors.ts
var HttpError = class extends Error {
  constructor(status, message2, body) {
    super(message2);
    this.status = status;
    this.name = "HttpError";
    this.body = body;
  }
  /** Optional structured response body. When set, the error handler emits
   *  this verbatim instead of `{ error: message }` — used for typed error
   *  contracts (e.g. PluginCommandError) the client branches on by field. */
  body;
};

// server/git.ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";
var log7 = createLogger("git");
var execFileAsync = promisify(execFile);
var GIT_ERROR_CAP = 500;
var ANSI_SGR_RE = new RegExp(String.fromCharCode(27, 91) + "[0-9;]*m", "g");
function trimGitErrorOutput(raw) {
  const clean = raw.replace(ANSI_SGR_RE, "");
  const bytes = Buffer.byteLength(clean, "utf8");
  if (bytes <= GIT_ERROR_CAP) return clean;
  const ELISION = "\n... [stderr truncated] ...\n";
  const headBytes = Math.floor(GIT_ERROR_CAP * 0.6);
  const tailBytes = GIT_ERROR_CAP - headBytes - ELISION.length;
  const buf = Buffer.from(clean, "utf8");
  const headEnd = snapDownToCodepoint(buf, headBytes);
  const tailStart = snapUpToCodepoint(buf, bytes - tailBytes);
  return buf.subarray(0, headEnd).toString("utf8") + ELISION + buf.subarray(tailStart).toString("utf8");
}
var MAX_AI_DIFF_BYTES = 16 * 1024;
function snapDownToCodepoint(buf, offset) {
  let i = Math.min(offset, buf.length);
  while (i > 0 && (buf[i] & 192) === 128) i--;
  return i;
}
function snapUpToCodepoint(buf, offset) {
  let i = Math.max(0, Math.min(offset, buf.length));
  while (i < buf.length && (buf[i] & 192) === 128) i++;
  return i;
}

// server/git-clone.ts
var log8 = createLogger("git-clone");
var execFileAsync2 = promisify2(execFile2);
var CLONE_TIMEOUT_MS = 5 * 60 * 1e3;
var FULL_CLONE_TIMEOUT_MS = 10 * 60 * 1e3;
var PULL_TIMEOUT_MS = 6e4;
var NON_INTERACTIVE_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "echo",
  GCM_INTERACTIVE: "never"
};
function assertHttpsUrl(url) {
  if (typeof url !== "string" || !url) {
    throw new HttpError(400, "git URL required");
  }
  if (url.length > 4096) {
    throw new HttpError(400, "git URL too long");
  }
  if (url.includes("\0")) {
    throw new HttpError(400, "git URL contains NUL byte");
  }
  if (!/^https:\/\/[^\s]+$/.test(url)) {
    throw new HttpError(400, "only https:// URLs are supported");
  }
}
async function runGitOutside(args, cwd, timeoutMs = PULL_TIMEOUT_MS) {
  const start = Date.now();
  try {
    const { stdout } = await execFileAsync2("git", [...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER_BYTES,
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, ...NON_INTERACTIVE_ENV }
    });
    log8.debug(`git ${args[0]} ok in ${Date.now() - start}ms`);
    return stdout;
  } catch (err2) {
    const elapsed = Date.now() - start;
    const e = err2;
    if (e.code === "ENOENT") {
      log8.error("git executable not found in PATH");
      throw new HttpError(503, "git executable not found in PATH");
    }
    if (e.code === "ENOBUFS" || e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      const partial = trimGitErrorOutput((e.stderr || e.message || "").trim());
      throw new HttpError(500, `git output exceeded maxBuffer: ${partial}`);
    }
    if (e.killed) {
      log8.error(`git ${args[0]} timed out after ${elapsed}ms`);
      throw new HttpError(504, "git command timed out");
    }
    if (typeof e.code === "number") {
      const detail = trimGitErrorOutput((e.stderr || e.message || "").trim());
      log8.error(`git ${args[0]} exit=${e.code} elapsed=${elapsed}ms: ${detail.slice(0, LOG_PREVIEW_CAP)}`);
      throw new HttpError(500, `git failed (exit ${e.code}): ${detail}`);
    }
    log8.error(`git ${args[0]} failed elapsed=${elapsed}ms: ${e.message}`);
    throw new HttpError(500, `git failed: ${e.message}`);
  }
}
async function gitClone(url, dest, opts = {}) {
  assertHttpsUrl(url);
  const args = ["clone", "--depth", "1", "--single-branch"];
  if (opts.ref) {
    if (typeof opts.ref !== "string" || opts.ref.includes("\0") || opts.ref.length > 256) {
      throw new HttpError(400, "invalid ref");
    }
    args.push("--branch", opts.ref);
  }
  args.push("--", url, dest);
  log8.info(`clone url=${url} ref=${opts.ref ?? "(default)"} dest=${dest}`);
  await runGitOutside(args, void 0, CLONE_TIMEOUT_MS);
}
async function gitCloneAtSha(url, dest, opts) {
  assertHttpsUrl(url);
  if (typeof opts.sha !== "string" || !/^[0-9a-f]{7,40}$/i.test(opts.sha)) {
    throw new HttpError(400, "invalid sha");
  }
  log8.info(`cloneAtSha url=${url} sha=${opts.sha} ref=${opts.ref ?? "(none)"}`);
  await runGitOutside(["clone", "--no-checkout", "--", url, dest], void 0, FULL_CLONE_TIMEOUT_MS);
  try {
    await runGitOutside(["-C", dest, "checkout", opts.sha], void 0, CLONE_TIMEOUT_MS);
  } catch (err2) {
    if (opts.ref && typeof opts.ref === "string" && !opts.ref.includes("\0") && opts.ref.length <= 256) {
      log8.warn(`cloneAtSha checkout failed, retrying with ref=${opts.ref}`);
      await runGitOutside(["-C", dest, "fetch", "origin", opts.ref], void 0, FULL_CLONE_TIMEOUT_MS);
      await runGitOutside(["-C", dest, "checkout", opts.sha], void 0, CLONE_TIMEOUT_MS);
    } else {
      throw err2;
    }
  }
}
async function gitPull(cwd) {
  const before = await gitGetHeadSha(cwd);
  await runGitOutside(["pull", "--ff-only"], cwd);
  const after = await gitGetHeadSha(cwd);
  return { updated: before !== after, newSha: after };
}
async function gitBranchName(cwd) {
  try {
    const out = await runGitOutside(["branch", "--show-current"], cwd);
    return out.trim();
  } catch (err2) {
    log8.warn(`branch resolve failed for ${cwd}: ${err2.message}`);
    return "";
  }
}
async function gitGetHeadSha(cwd) {
  const stdout = await runGitOutside(["rev-parse", "HEAD"], cwd);
  const sha = stdout.trim();
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    throw new HttpError(500, `unexpected HEAD output: ${sha.slice(0, COMMAND_PREVIEW_CAP)}`);
  }
  return sha;
}
function parseLsRemoteSha(stdout) {
  for (const line of stdout.split("\n")) {
    const tok = line.trim().split(/\s+/)[0] ?? "";
    if (/^[0-9a-f]{40}$/i.test(tok)) return tok;
  }
  return "";
}
async function gitLsRemoteHead(url, ref) {
  assertHttpsUrl(url);
  const refArg = ref && typeof ref === "string" && !ref.includes("\0") && ref.length <= 256 ? ref : "HEAD";
  let stdout = await runGitOutside(["ls-remote", "--", url, refArg], void 0, PULL_TIMEOUT_MS);
  let sha = parseLsRemoteSha(stdout);
  if (!sha && refArg === "HEAD") {
    stdout = await runGitOutside(["ls-remote", "--", url], void 0, PULL_TIMEOUT_MS);
    sha = parseLsRemoteSha(stdout);
  }
  if (!sha) {
    throw new HttpError(500, "ls-remote returned no parseable SHA");
  }
  return sha;
}

// plugins/claude-plugins/src/locks.ts
import { mkdir } from "node:fs/promises";
import { dirname as dirname5, join as join10 } from "node:path";
var WAIT_MS = 12e4;
var RETRY_MS = 25;
var localQueues = /* @__PURE__ */ new Map();
function marketplaceOpsLockPath(stateDir) {
  return join10(stateDir, "marketplace-locks", "ops.lock");
}
async function withMarketplaceOpsLock(stateDir, operation) {
  const lockPath = marketplaceOpsLockPath(stateDir);
  await mkdir(dirname5(lockPath), { recursive: true });
  const previous = localQueues.get(lockPath) ?? Promise.resolve();
  let releaseLocal;
  const gate = new Promise((resolve6) => {
    releaseLocal = resolve6;
  });
  localQueues.set(lockPath, previous.then(() => gate));
  await previous;
  let lease = null;
  const deadline = Date.now() + WAIT_MS;
  try {
    for (; ; ) {
      try {
        lease = acquireFileWriteLease(
          lockPath,
          (detail) => new Error(`marketplace operations are locked (${detail})`)
        );
        break;
      } catch (err2) {
        if (Date.now() >= deadline) throw err2;
        await new Promise((resolve6) => setTimeout(resolve6, RETRY_MS));
      }
    }
    return await operation();
  } finally {
    lease?.release();
    releaseLocal();
  }
}

// plugins/claude-plugins/src/ops.ts
var log9 = createLogger("mp-ops");
function assertSafeName(name, label) {
  if (typeof name !== "string" || !/^[a-zA-Z0-9._-]+$/.test(name) || name.startsWith(".")) {
    throw new HttpError(400, `invalid ${label}: "${name}" \u2014 must match [a-zA-Z0-9._-] and not start with a dot`);
  }
}
function toMpListItem(e, store2) {
  const enabledMap = store2.enabledMapFor(e.id);
  const enabledCount = e.manifest.plugins.reduce(
    (n, p) => enabledMap[p.name] === true ? n + 1 : n,
    0
  );
  return {
    id: e.id,
    displayName: e.displayName,
    source: { ...e.source, branch: e.branch ?? e.source.ref },
    addedAt: e.addedAt,
    lastRefreshedAt: e.lastRefreshedAt,
    lastSha: e.lastSha,
    pluginCount: e.manifest.plugins.length,
    enabledCount,
    manifestVersion: e.manifest.version,
    ownerName: e.manifest.owner?.name
  };
}
function toPluginListItem(p, enabled) {
  return {
    name: p.name,
    description: p.description,
    version: p.version,
    author: p.author,
    category: p.category,
    tags: p.tags,
    enabled
  };
}
function listMarketplaces(store2) {
  const items = store2.list().map((e) => toMpListItem(e, store2));
  items.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return items;
}
function listMarketplacePlugins(store2, id) {
  const entry2 = store2.get(id);
  if (!entry2) throw new HttpError(404, `marketplace ${id} not found`);
  const enabledMap = store2.enabledMapFor(id);
  const plugins = entry2.manifest.plugins.map((p) => toPluginListItem(p, enabledMap[p.name] === true));
  plugins.sort((a, b) => a.name.localeCompare(b.name));
  return plugins;
}
async function checkMarketplaceUpdates(store2) {
  const entries2 = store2.list();
  const settled = await Promise.allSettled(
    entries2.map(async (e) => {
      const remoteSha = await gitLsRemoteHead(e.source.url, e.source.ref);
      return { id: e.id, hasUpdate: remoteSha !== e.lastSha, remoteSha };
    })
  );
  return settled.map((r, i) => {
    const id = entries2[i].id;
    if (r.status === "fulfilled") return r.value;
    const reason = r.reason;
    const msg = reason instanceof HttpError ? reason.message : reason instanceof Error ? reason.message : String(reason);
    log9.warn(`check-updates failed for ${id}: ${msg.slice(0, LOG_PREVIEW_CAP)}`);
    return { id, hasUpdate: false, error: msg.slice(0, ERROR_DETAIL_CAP) };
  });
}
async function setMarketplacePluginEnabled(store2, id, plugin, enabled) {
  assertSafeName(id, "marketplace id");
  assertSafeName(plugin, "plugin name");
  return withMarketplaceOpsLock(store2.getDir(), async () => {
    await store2.syncFromDisk();
    const entry2 = store2.get(id);
    if (!entry2) throw new HttpError(404, `marketplace ${id} not found`);
    const pluginEntry = entry2.manifest.plugins.find((p) => p.name === plugin);
    if (!pluginEntry) {
      throw new HttpError(404, `plugin ${plugin} not in marketplace ${id}`);
    }
    if (enabled && pluginEntry.source?.kind === "git-subdir") {
      await ensureExternalCloneInternal(store2, pluginEntry.source);
    }
    store2.setEnabled(plugin, id, enabled);
    await store2.flush();
    if (!enabled && pluginEntry.source?.kind === "git-subdir") {
      await store2.pruneExternalClones();
    }
    return toPluginListItem(pluginEntry, enabled);
  });
}
async function removeMarketplace(store2, id) {
  assertSafeName(id, "marketplace id");
  return withMarketplaceOpsLock(store2.getDir(), async () => {
    await store2.syncFromDisk();
    if (!store2.has(id)) throw new HttpError(404, `marketplace ${id} not found`);
    await store2.removeEntry(id);
  });
}
async function ensureExternalCloneInternal(store2, src) {
  const cloneDir = store2.externalCloneDir(src.url, src.sha);
  if (existsSync3(cloneDir)) {
    if (existsSync3(join11(cloneDir, ".git"))) {
      try {
        const head = await gitGetHeadSha(cloneDir);
        if (head === src.sha || head.startsWith(src.sha)) return;
      } catch {
      }
    }
    await rm2(cloneDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {
    });
  }
  await mkdir2(dirname6(cloneDir), { recursive: true });
  try {
    await gitCloneAtSha(src.url, cloneDir, { sha: src.sha, ref: src.ref });
  } catch (err2) {
    await rm2(cloneDir, { recursive: true, force: true }).catch(() => {
    });
    throw err2;
  }
}
async function addMarketplaceByUrl(store2, opts) {
  const { url, ref } = opts;
  assertHttpsUrl(url);
  return withMarketplaceOpsLock(store2.getDir(), async () => {
    await store2.syncFromDisk();
    const id = store2.generateId(url);
    const cloneDir = store2.cloneDirFor(id);
    await mkdir2(dirname6(cloneDir), { recursive: true });
    await gitClone(url, cloneDir, { ref });
    let parseResult;
    try {
      parseResult = await parseRepoManifest(cloneDir);
    } catch (err2) {
      try {
        await rm2(cloneDir, { recursive: true, force: true });
      } catch {
      }
      throw new HttpError(400, `plugin source parse failed: ${err2.message}`);
    }
    const sha = await gitGetHeadSha(cloneDir);
    const branch = await gitBranchName(cloneDir) || ref || void 0;
    const now = Date.now();
    const entry2 = {
      id,
      displayName: parseResult.manifest.name || id,
      source: { type: "https", url, ref },
      cloneDir,
      addedAt: now,
      lastRefreshedAt: now,
      lastSha: sha,
      branch,
      manifest: parseResult.manifest
    };
    store2.upsert(entry2);
    await store2.flush();
    return { entry: entry2, warnings: parseResult.warnings };
  });
}
async function refreshMarketplace(store2, id) {
  assertSafeName(id, "marketplace id");
  return withMarketplaceOpsLock(store2.getDir(), async () => {
    await store2.syncFromDisk();
    const entry2 = store2.get(id);
    if (!entry2) throw new HttpError(404, `marketplace ${id} not found`);
    const { newSha, updated } = await gitPull(entry2.cloneDir);
    const parseResult = await parseRepoManifest(entry2.cloneDir);
    const next = {
      ...entry2,
      lastRefreshedAt: Date.now(),
      lastSha: newSha,
      manifest: parseResult.manifest,
      displayName: parseResult.manifest.name || entry2.displayName,
      branch: await gitBranchName(entry2.cloneDir) || entry2.source.ref || void 0
    };
    store2.upsert(next);
    await store2.flush();
    const enabledMap = store2.enabledMapFor(id);
    for (const p of next.manifest.plugins) {
      if (p.source?.kind === "git-subdir" && enabledMap[p.name] === true) {
        try {
          await ensureExternalCloneInternal(store2, p.source);
        } catch (err2) {
          log9.warn(`refresh re-clone failed for ${p.name}@${id}: ${err2.message}`);
        }
      }
    }
    await store2.pruneExternalClones();
    return { entry: next, updated, warnings: parseResult.warnings };
  });
}

// plugins/claude-plugins/src/tools.ts
var MARKETPLACE_TOOLS_SERVER_NAME = "marketplace-tools";
function ok(text) {
  return { content: [{ type: "text", text }] };
}
function err(message2) {
  return { content: [{ type: "text", text: message2 }], isError: true };
}
async function guard(fn) {
  try {
    return await fn();
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  }
}
function json(value) {
  return ok(JSON.stringify(value, null, 2));
}
function buildMarketplaceTools(host, api) {
  const { z, defineTool } = api;
  const readOnly = { annotations: { readOnlyHint: true } };
  return [
    defineTool({
      name: "list",
      description: "List the installed plugin marketplaces with their source URL, plugin counts and last-refreshed metadata. Enabling a plugin IS installing it, so enabledCount is how many of the marketplace's plugins are installed.",
      input: {},
      handler: async () => guard(async () => json({ marketplaces: host.list() })),
      ...readOnly
    }),
    defineTool({
      name: "plugins",
      description: "List one marketplace's plugins with their description, version, author, category, tags and whether each is enabled (installed). id is the marketplace id from list.",
      input: { id: z.string().describe("marketplace id (from list)") },
      handler: async (a) => guard(async () => json({ plugins: host.plugins(a.id) })),
      ...readOnly
    }),
    defineTool({
      name: "add",
      description: "Install a plugin marketplace by cloning its git repository and parsing the manifest. url must be an HTTPS git URL; ref is an optional branch/tag. Returns the new marketplace id, its plugins and any manifest parse warnings.",
      input: {
        url: z.string().describe("HTTPS git URL of the marketplace repo"),
        ref: z.string().optional().describe("branch or tag to clone; defaults to the remote default branch")
      },
      handler: async (a) => guard(async () => json(await host.add(a.url, a.ref)))
    }),
    defineTool({
      name: "check_updates",
      description: "Check every marketplace upstream for new commits (git ls-remote against the stored SHA). Per-marketplace failures are isolated and reported on that entry. Read-only: no store or disk writes; only `git ls-remote`.",
      input: {},
      handler: async () => guard(async () => json({ updates: await host.checkUpdates() })),
      ...readOnly
    }),
    defineTool({
      name: "set_plugin_enabled",
      description: "Enable or disable a plugin in a marketplace. Enabling installs it for subsequent sessions; disabling removes it. Returns the plugin's updated record.",
      input: {
        id: z.string().describe("marketplace id (from list)"),
        plugin: z.string().describe("plugin name (from plugins)"),
        enabled: z.boolean()
      },
      handler: async (a) => guard(async () => json({ plugin: await host.setPluginEnabled(a.id, a.plugin, a.enabled) }))
    }),
    defineTool({
      name: "remove",
      description: "Hard-remove a plugin marketplace: disables its enabled plugins on every live session, then deletes the entry, its enabled-plugin flags and its clone directory. Destructive \u2014 requires confirm: true.",
      input: {
        id: z.string().describe("marketplace id (from list)"),
        confirm: z.boolean().optional().describe("must be true; the call is refused otherwise")
      },
      handler: async (a) => guard(async () => {
        if (a.confirm !== true) throw new Error("confirm: true required for destructive remove");
        await host.remove(a.id);
        return json({ ok: true });
      })
    })
  ];
}

// plugins/claude-plugins/src/service.ts
var log10 = createLogger("claude-plugins");
var SYNC_INTERVAL_MS = 2e3;
var FEATURE_CONFIG_KEYS = {
  marketplace: "claude-plugins.claude-react-web.marketplace",
  adoption: "claude-plugins.claude-react-web.adoption",
  memory: "claude-plugins.claude-react-web.memory"
};
var ctx;
var store;
var features = { marketplace: true, adoption: true, memory: true };
var sourceLeases = /* @__PURE__ */ new Map();
var toolLease = null;
var transcriptLease = null;
var memoryLease = null;
function paramsOf(context) {
  const value = context.params;
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function dataResult(context, data, level = "info") {
  return {
    type: "notification",
    invocationId: context.invocationId,
    level,
    content: { kind: "text", text: JSON.stringify(data) }
  };
}
function errorResult(context, err2) {
  return dataResult(context, { error: err2 instanceof Error ? err2.message : String(err2) }, "error");
}
function command(fn) {
  return async (context) => {
    try {
      return dataResult(context, await fn(paramsOf(context), context));
    } catch (err2) {
      return errorResult(context, err2);
    }
  };
}
function requireString(params, key) {
  const value = params[key];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${key} is required`);
  return value.trim();
}
function requireMarketplace() {
  if (!features.marketplace) throw new Error("Marketplace compatibility is turned off in plugin settings");
}
async function readFeatures() {
  const config = await ctx.config.get();
  return {
    marketplace: config[FEATURE_CONFIG_KEYS.marketplace] !== false,
    adoption: config[FEATURE_CONFIG_KEYS.adoption] !== false,
    memory: config[FEATURE_CONFIG_KEYS.memory] !== false
  };
}
function syncSources() {
  if (!features.marketplace) {
    disposeSources();
    ctx.contributions.refresh();
    return;
  }
  const enabled = new Map(store.getEnabledPluginEntries().map((entry2) => [entry2.key, entry2]));
  for (const [key, lease] of Array.from(sourceLeases)) {
    if (enabled.has(key)) continue;
    lease.dispose();
    sourceLeases.delete(key);
  }
  for (const entry2 of enabled.values()) {
    if (sourceLeases.has(entry2.key)) continue;
    sourceLeases.set(entry2.key, ctx.contributions.register(
      "marketplace",
      createClaudeMarketplaceSource(store, entry2, ctx.pluginId)
    ));
  }
  ctx.contributions.refresh();
}
function disposeSources() {
  for (const lease of sourceLeases.values()) lease.dispose();
  sourceLeases.clear();
}
function registerMarketplaceTools() {
  return ctx.tools.register(MARKETPLACE_TOOLS_SERVER_NAME, {
    tools: buildMarketplaceTools({
      list: () => listMarketplaces(store),
      plugins: (id) => listMarketplacePlugins(store, id),
      add: async (url, ref) => {
        const { entry: entry2, warnings } = await addMarketplaceByUrl(store, { url, ...ref !== void 0 ? { ref } : {} });
        syncSources();
        return { id: entry2.id, displayName: entry2.displayName, plugins: listMarketplacePlugins(store, entry2.id), warnings };
      },
      checkUpdates: () => checkMarketplaceUpdates(store),
      setPluginEnabled: async (id, plugin, enabled) => {
        const item = await setMarketplacePluginEnabled(store, id, plugin, enabled);
        syncSources();
        return item;
      },
      remove: async (id) => {
        await removeMarketplace(store, id);
        syncSources();
      }
    }, { z: ctx.tools.z, defineTool: ctx.tools.defineTool })
  });
}
function syncLease(current, enabled, acquire) {
  if (enabled) return current ?? acquire();
  current?.dispose();
  return null;
}
function syncMarketplaceSurface() {
  toolLease = syncLease(toolLease, features.marketplace, registerMarketplaceTools);
  syncSources();
}
function syncTranscript() {
  transcriptLease = syncLease(
    transcriptLease,
    features.adoption,
    () => ctx.transcripts.register("claude-cli", handler)
  );
}
function syncMemory() {
  memoryLease = syncLease(memoryLease, features.memory, () => registerClaudeMemory(ctx));
}
function applyFeatures(next) {
  const prev = features;
  features = next;
  if (prev.marketplace !== next.marketplace) syncMarketplaceSurface();
  if (prev.adoption !== next.adoption) syncTranscript();
  if (prev.memory !== next.memory) syncMemory();
}
async function loadStore() {
  store = new MpStore({ stateDir: ctx.paths.stateDir });
  await store.load();
}
function disposeFeatureLeases() {
  for (const lease of [toolLease, transcriptLease, memoryLease]) lease?.dispose();
  toolLease = null;
  transcriptLease = null;
  memoryLease = null;
  disposeSources();
}
async function syncFromDisk() {
  const diff = await store.syncFromDisk();
  const enabledChanged = await store.syncEnabledFromDisk();
  const changed = /* @__PURE__ */ new Set([
    ...diff.created.map((entry2) => entry2.id),
    ...diff.updated.map((update) => update.next.id),
    ...diff.removed
  ]);
  if (changed.size > 0) {
    for (const [key, lease] of Array.from(sourceLeases)) {
      const at = key.lastIndexOf("@");
      if (at > 0 && changed.has(key.slice(at + 1))) {
        lease.dispose();
        sourceLeases.delete(key);
      }
    }
  }
  if (changed.size > 0 || enabledChanged) syncSources();
}
async function syncTick() {
  if (ctx.signal.aborted) return;
  const next = await readFeatures();
  if (ctx.signal.aborted) return;
  applyFeatures(next);
  if (features.marketplace) await syncFromDisk();
}
var service_default = {
  async activate(context) {
    ctx = context;
    ctx.effect(() => () => disposeFeatureLeases(), "feature-leases");
    features = await readFeatures();
    await loadStore();
    syncMarketplaceSurface();
    syncTranscript();
    syncMemory();
    ctx.commands.register("list", command(async () => features.marketplace ? { marketplaces: listMarketplaces(store) } : { marketplaces: [], disabled: true }));
    ctx.commands.register("plugins", command(async (params) => {
      requireMarketplace();
      return { plugins: listMarketplacePlugins(store, requireString(params, "id")) };
    }));
    ctx.commands.register("check-updates", command(async () => {
      requireMarketplace();
      return { updates: await checkMarketplaceUpdates(store) };
    }));
    ctx.commands.register("add", command(async (params) => {
      requireMarketplace();
      const { entry: entry2, warnings } = await addMarketplaceByUrl(store, {
        url: requireString(params, "url"),
        ...typeof params.ref === "string" && params.ref.trim() !== "" ? { ref: params.ref.trim() } : {}
      });
      syncSources();
      return { entry: toMpListItem(entry2, store), warnings };
    }));
    ctx.commands.register("refresh", command(async (params) => {
      requireMarketplace();
      const result = await refreshMarketplace(store, requireString(params, "id"));
      syncSources();
      return { entry: toMpListItem(result.entry, store), updated: result.updated, warnings: result.warnings };
    }));
    ctx.commands.register("remove", command(async (params) => {
      requireMarketplace();
      if (params.confirm !== true) throw new Error("confirm: true required for destructive remove");
      await removeMarketplace(store, requireString(params, "id"));
      syncSources();
      return { ok: true };
    }));
    ctx.commands.register("toggle", command(async (params) => {
      requireMarketplace();
      if (typeof params.enabled !== "boolean") throw new Error("enabled boolean required");
      const item = await setMarketplacePluginEnabled(
        store,
        requireString(params, "id"),
        requireString(params, "plugin"),
        params.enabled
      );
      syncSources();
      return { plugin: item };
    }));
    ctx.commands.register("reset", command(async () => {
      requireMarketplace();
      disposeSources();
      await withMarketplaceOpsLock(store.getDir(), () => store.clearAll());
      syncSources();
      return { ok: true };
    }));
    ctx.effect(() => {
      const timer = setInterval(() => {
        void syncTick().catch((err2) => log10.warn(`claude-plugins sync failed: ${err2.message}`));
      }, SYNC_INTERVAL_MS);
      timer.unref?.();
      return () => clearInterval(timer);
    }, "sync-timer");
  }
};
export {
  service_default as default
};
