import { createRequire as __crwCreateRequire } from 'node:module';const require=__crwCreateRequire(import.meta.url);

// plugins/dingtalk/src/service.ts
import { fileURLToPath } from "node:url";

// plugins/dingtalk/src/dws-cli.ts
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";
var DWS_VERSION = "1.0.71";
var ARCHIVES = {
  "darwin-arm64": { name: "dws-darwin-arm64.tar.gz", bytes: 18407054, sha256: "9f6a33341bdcdeace1110c5067c0f54ab059037e26fd8b15258ce307c4ac7897" },
  "darwin-x64": { name: "dws-darwin-amd64.tar.gz", bytes: 20214958, sha256: "15bdb5c6367ee4d61081d5162a2973e954193a6671f65596d16606ae72289796" },
  "linux-arm64": { name: "dws-linux-arm64.tar.gz", bytes: 19480268, sha256: "615b8d5eea72961b008b4b5cbc7c734c6ef88e5d4615e0320deba067cd48d851" },
  "linux-x64": { name: "dws-linux-amd64.tar.gz", bytes: 20762076, sha256: "5fbd26ca9861cefef071b02c0bde05826abb9bc48226bc4644d8f6d3d34dce2f" },
  "win32-x64": { name: "dws-windows-amd64.zip", bytes: 25966350, sha256: "8d9e0f00d7f58104bbf523bde55fa3517086b1396ce3412d4a6b86ddb895bd56" }
};
var SKILLS = {
  name: "dws-skills.zip",
  bytes: 3656376,
  sha256: "34957be184831f82ef6419e7ca95c1279155b358ee013e6b42c19c38263228c4"
};
var RELEASE_PREFIXES = [
  "https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/download",
  "https://gitee.com/dingtalk-real-ai/dingtalk-workspace-cli/releases/download"
];
var MAX_UNZIPPED_BYTES = 256 * 1024 * 1024;
var DOWNLOAD_TIMEOUT_MS = 3e5;
function dwsExecutableName(platform = process.platform) {
  return platform === "win32" ? "dws.exe" : "dws";
}
function dwsReleaseDir(dataDir, platform = process.platform, arch = process.arch) {
  return join(dataDir, `dws-${DWS_VERSION}-${platform}-${arch}`);
}
function dwsExecutablePath(dataDir, platform = process.platform, arch = process.arch) {
  return join(dwsReleaseDir(dataDir, platform, arch), dwsExecutableName(platform));
}
function dwsSkillRoot(dataDir, platform = process.platform, arch = process.arch) {
  return join(dataDir, `dws-skill-${DWS_VERSION}-${platform}-${arch}`);
}
function isDwsExecutableInstalled(executable) {
  try {
    const stat = statSync(executable);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}
function isDwsSkillsInstalled(skillRoot) {
  try {
    const guides = join(skillRoot, "guides");
    if (!statSync(guides).isDirectory()) return false;
    return readdirSync(guides).some((entry) => entry !== "LICENSE" && entry !== "NOTICE");
  } catch {
    return false;
  }
}
async function ensureDwsExecutable(opts) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const key = `${platform}-${arch}`;
  const archive = ARCHIVES[key];
  if (!archive) throw new Error(`dingtalk: dws ${DWS_VERSION} has no release archive for ${key}`);
  const dir = dwsReleaseDir(opts.dataDir, platform, arch);
  const executable = join(dir, dwsExecutableName(platform));
  if (isDwsExecutableInstalled(executable)) return executable;
  const data = await downloadAsset(archive, opts);
  const fileName = dwsExecutableName(platform);
  let binary;
  if (archive.name.endsWith(".zip")) {
    binary = extractZip(data).get(fileName);
  } else {
    const files = extractTarGzFiles(data);
    binary = files.get(fileName) ?? [...files.entries()].find(([path]) => basename(path) === fileName)?.[1];
  }
  if (!binary || binary.length === 0) throw new Error(`dingtalk: ${archive.name} holds no ${fileName}`);
  publishExecutable(opts.dataDir, dir, executable, binary);
  return executable;
}
async function ensureDwsSkills(opts) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const root = dwsSkillRoot(opts.dataDir, platform, arch);
  if (isDwsSkillsInstalled(root)) return root;
  const data = await downloadAsset(SKILLS, opts);
  const entries = extractZip(data);
  const files = /* @__PURE__ */ new Map();
  for (const [name, content] of entries) {
    if (!/^(?:multi\/.+|LICENSE|NOTICE)$/u.test(name)) continue;
    const relative = name.replace(/^multi\//u, "");
    const safe = safeRelativePath(relative);
    files.set(join("guides", ...safe.split("/")), content);
  }
  if (files.size === 0) throw new Error("dingtalk: dws-skills.zip holds no guides");
  publishSkillRoot(opts.dataDir, root, files);
  return root;
}
async function downloadAsset(asset, opts) {
  let lastError;
  for (const prefix of RELEASE_PREFIXES) {
    if (opts.signal?.aborted) throw new Error("dingtalk: download aborted");
    const url = `${prefix.replace(/\/+$/u, "")}/v${DWS_VERSION}/${asset.name}`;
    try {
      const data = await downloadBuffer(url, opts.signal, opts.fetchImpl);
      if (data.length !== asset.bytes) throw new Error(`expected ${asset.bytes} bytes, got ${data.length}`);
      const actual = createHash("sha256").update(data).digest("hex");
      if (actual !== asset.sha256) throw new Error(`checksum mismatch for ${asset.name}`);
      return data;
    } catch (err) {
      if (opts.signal?.aborted) throw new Error("dingtalk: download aborted");
      lastError = err;
      let host = prefix;
      try {
        host = new URL(prefix).host;
      } catch {
      }
      opts.log?.warn(`dingtalk: download of ${asset.name} from ${host} failed: ${err.message}`);
    }
  }
  throw new Error(`dingtalk: could not download ${asset.name} of dws ${DWS_VERSION}: ${lastError?.message ?? "no release URL succeeded"}`);
}
async function downloadBuffer(url, parentSignal, fetchImpl = fetch) {
  const controller = new AbortController();
  const onAbort = () => {
    controller.abort();
  };
  parentSignal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort();
  }, DOWNLOAD_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect: "follow" });
    if (!response.ok) {
      await response.body?.cancel().catch(() => void 0);
      throw new Error(`HTTP ${response.status}`);
    }
    const declared = response.headers.get("content-length");
    if (declared !== null && Number(declared) > MAX_UNZIPPED_BYTES) {
      await response.body?.cancel().catch(() => void 0);
      throw new Error("release archive exceeds the size limit");
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > MAX_UNZIPPED_BYTES) throw new Error("release archive exceeds the size limit");
    return data;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onAbort);
  }
}
function publishExecutable(dataDir, dir, executable, binary) {
  mkdirSync(dataDir, { recursive: true });
  const staging = join(dataDir, `.dws-${randomBytes(6).toString("hex")}`);
  try {
    mkdirSync(staging, { recursive: true });
    const staged = join(staging, basename(executable));
    writeFileSync(staged, binary, { mode: 493 });
    try {
      chmodSync(staged, 493);
    } catch {
    }
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    try {
      renameSync(staging, dir);
    } catch (err) {
      if (!isDwsExecutableInstalled(executable)) throw err;
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
  if (!isDwsExecutableInstalled(executable)) throw new Error("dingtalk: dws executable missing after extraction");
}
function publishSkillRoot(dataDir, root, files) {
  mkdirSync(dataDir, { recursive: true });
  const staging = join(dataDir, `.dws-skill-${randomBytes(6).toString("hex")}`);
  try {
    for (const [relative, data] of files) {
      const target = join(staging, relative);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
    }
    if (existsSync(root)) rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    try {
      renameSync(staging, root);
    } catch (err) {
      if (!isDwsSkillsInstalled(root)) throw err;
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
}
function safeRelativePath(raw) {
  if (!raw || raw.startsWith("/") || raw.includes("\\")) throw new Error(`unsafe archive path ${JSON.stringify(raw)}`);
  const segments = raw.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") throw new Error(`unsafe archive path ${JSON.stringify(raw)}`);
  }
  return segments.join("/");
}
function extractZip(zip) {
  if (zip.length < 22) throw new Error("invalid zip archive");
  let eocd = -1;
  const min = Math.max(0, zip.length - 65557);
  for (let i = zip.length - 22; i >= min; i--) {
    if (zip.readUInt32LE(i) === 101010256) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error("invalid zip archive: missing central directory");
  const entries = zip.readUInt16LE(eocd + 10);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  if (entries === 65535 || cdOffset === 4294967295) throw new Error("ZIP64 archives are not supported");
  const files = /* @__PURE__ */ new Map();
  let total = 0;
  let offset = cdOffset;
  for (let i = 0; i < entries; i++) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 33639248) {
      throw new Error("invalid zip central directory entry");
    }
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const uncompressedSize = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith("/")) continue;
    const safe = safeRelativePath(name);
    if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 67324752) {
      throw new Error("invalid zip local header");
    }
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > zip.length) throw new Error("truncated zip entry");
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: MAX_UNZIPPED_BYTES });
    else throw new Error(`unsupported zip compression method ${method}`);
    if (uncompressedSize > 0 && data.length !== uncompressedSize) throw new Error("zip entry size mismatch");
    total += data.length;
    if (total > MAX_UNZIPPED_BYTES) throw new Error("zip archive exceeds the size limit");
    files.set(safe, data);
  }
  return files;
}
function extractTarGzFiles(tgz) {
  let tar;
  try {
    tar = gunzipSync(tgz, { maxOutputLength: MAX_UNZIPPED_BYTES });
  } catch (err) {
    throw new Error(`invalid gzip archive: ${err.message}`);
  }
  const files = /* @__PURE__ */ new Map();
  let offset = 0;
  let longName = null;
  let paxPath = null;
  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512);
    offset += 512;
    if (block.every((byte) => byte === 0)) break;
    const size = parseOctal(block, 124, 12);
    const type = String.fromCharCode(block[156] === 0 ? 48 : block[156]);
    if (offset + size > tar.length) throw new Error("truncated tar archive");
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (type === "x" || type === "g") {
      const path = parsePaxPath(data);
      if (type === "x" && path) paxPath = path;
      continue;
    }
    if (type === "K") continue;
    const prefix = cString(block, 345, 155);
    const baseName = cString(block, 0, 100);
    const rawPath = paxPath ?? longName ?? (prefix ? `${prefix}/${baseName}` : baseName);
    paxPath = null;
    longName = null;
    const isDir = type === "5" || rawPath.endsWith("/");
    if (!isDir && type !== "0") throw new Error(`unsupported tar entry type ${JSON.stringify(type)}`);
    if (isDir) continue;
    files.set(safeRelativePath(rawPath), Buffer.from(data));
  }
  return files;
}
function cString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero === -1 ? void 0 : zero).toString("utf8");
}
function parseOctal(buf, start, length) {
  const raw = buf.subarray(start, start + length);
  if ((raw[0] & 128) !== 0) throw new Error("unsupported base-256 tar size");
  const text2 = cString(buf, start, length).trim();
  if (text2 === "") return 0;
  if (!/^[0-7]+$/.test(text2)) throw new Error(`invalid tar size ${JSON.stringify(text2)}`);
  return Number.parseInt(text2, 8);
}
function parsePaxPath(data) {
  let offset = 0;
  let path;
  while (offset < data.length) {
    const space = data.indexOf(32, offset);
    if (space === -1) break;
    const length = Number.parseInt(data.subarray(offset, space).toString("utf8"), 10);
    if (!Number.isFinite(length) || length <= 0 || offset + length > data.length) break;
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq !== -1 && record.slice(0, eq) === "path") path = record.slice(eq + 1);
    offset += length;
  }
  return path;
}

// plugins/dingtalk/src/service.ts
var PROGRAM = "dws";
var ENTRY = fileURLToPath(new URL("../skills/dingtalk/SKILL.md", import.meta.url));
var AUTHORIZATION_LINK = /^\s*(https:\/\/\S+)\s*$/u;
var INCONCLUSIVE = /* @__PURE__ */ new Set(["local_state_requires_repair", "local_state_unreadable", "ciphertext_key_mismatch", "dek_missing", "keychain_unavailable"]);
var text = (en, zh) => ({ en, zh });
var SKILL_DESCRIPTION = "\u9489\u9489\u63D2\u4EF6\uFF1A\u901A\u8FC7 dws \u4F7F\u7528\u9489\u9489\u7684\u65E5\u7A0B\u4E0E\u4F1A\u8BAE\u5BA4\u3001\u5F85\u529E\u3001\u7FA4\u804A\u4E0E\u673A\u5668\u4EBA\u3001\u901A\u8BAF\u5F55\u3001\u6587\u6863\u3001\u9489\u76D8\u3001\u77E5\u8BC6\u5E93\u3001AI \u8868\u683C\u3001\u90AE\u7BB1\u3001AI \u542C\u8BB0\u3001\u5BA1\u6279\u3001\u8003\u52E4\u3001\u65E5\u5FD7\u3001\u767D\u677F\u3001AI \u641C\u95EE\u548C\u4E8B\u4EF6\u76D1\u542C\u7B49\u529F\u80FD\u3002\u7528\u6237\u63D0\u5230\u9489\u9489\u6216\u8FD9\u4E9B\u529F\u80FD\uFF0C\u6216\u7ED9\u51FA alidocs.dingtalk.com \u7B49\u9489\u9489\u94FE\u63A5\u65F6\uFF0C\u5148\u52A0\u8F7D\u672C\u6280\u80FD\uFF0C\u518D\u6309\u7D22\u5F15\u8BFB\u53D6\u5BF9\u5E94\u5B50\u6307\u5357\u3002";
var COPY = {
  title: text("DingTalk account", "\u9489\u9489\u8D26\u53F7"),
  hint: text(
    "The DingTalk account is shared with dws in this computer's terminal. Turning the plugin off does not sign out.",
    "\u9489\u9489\u8D26\u53F7\u4E0E\u8FD9\u53F0\u7535\u8111\u7EC8\u7AEF\u91CC\u7684 dws \u5171\u7528\uFF1B\u5173\u95ED\u63D2\u4EF6\u4E0D\u4F1A\u9000\u51FA\u767B\u5F55\u3002"
  ),
  activation: {
    title: text("Connect your DingTalk account", "\u8FDE\u63A5\u9489\u9489\u8D26\u53F7"),
    body: text("The DingTalk plugin is on. Connect your DingTalk account to use it in conversations.", "\u9489\u9489\u63D2\u4EF6\u5DF2\u5F00\u542F\u3002\u8FDE\u63A5\u4F60\u7684\u9489\u9489\u8D26\u53F7\u540E\uFF0C\u5C31\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u4F7F\u7528\u5B83\u3002"),
    connect: text("Connect DingTalk", "\u8FDE\u63A5\u9489\u9489")
  }
};
var T = {
  checking: text("Checking connection", "\u6B63\u5728\u68C0\u67E5\u8FDE\u63A5"),
  unavailable: text("Cannot confirm sign-in right now", "\u6682\u65F6\u65E0\u6CD5\u786E\u8BA4\u767B\u5F55\u72B6\u6001"),
  detailDisconnected: text(
    "Sign in with a DingTalk account that belongs to an organization to use calendar, to-dos, docs, AI tables, group chats, contacts, and more in conversations. An organization admin must first turn on CLI access in the DingTalk developer console; until then, you can request it on the authorization page.",
    "\u767B\u5F55\u5DF2\u52A0\u5165\u7EC4\u7EC7\u7684\u9489\u9489\u8D26\u53F7\u540E\uFF0C\u5C31\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u4F7F\u7528\u65E5\u7A0B\u3001\u5F85\u529E\u3001\u6587\u6863\u3001AI \u8868\u683C\u3001\u7FA4\u804A\u548C\u901A\u8BAF\u5F55\u7B49\u529F\u80FD\u3002\u7EC4\u7EC7\u7BA1\u7406\u5458\u9700\u8981\u5148\u5728\u9489\u9489\u5F00\u53D1\u8005\u540E\u53F0\u5F00\u542F CLI \u8BBF\u95EE\uFF1B\u672A\u5F00\u542F\u65F6\uFF0C\u53EF\u4EE5\u5728\u6388\u6743\u9875\u5411\u7BA1\u7406\u5458\u7533\u8BF7\u3002"
  ),
  detailUnavailable: text(
    "The existing sign-in is kept. Try again later.",
    "\u5DF2\u4FDD\u7559\u73B0\u6709\u767B\u5F55\uFF0C\u53EF\u4EE5\u7A0D\u540E\u91CD\u8BD5\u3002"
  ),
  detailMissing: text(
    "dws or its skills could not be downloaded. Check the network or proxy, then retry.",
    "\u6CA1\u80FD\u4E0B\u8F7D dws \u6216\u5B83\u7684\u6280\u80FD\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u6216\u4EE3\u7406\u540E\u91CD\u8BD5\u3002"
  ),
  detailConnected: text(
    "Ask the agent to use DingTalk directly in a conversation.",
    "\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u76F4\u63A5\u8BF7 Agent \u4F7F\u7528\u9489\u9489\u3002"
  ),
  actionConnect: text("Connect DingTalk", "\u8FDE\u63A5\u9489\u9489"),
  actionSignOut: text("Sign out", "\u9000\u51FA\u767B\u5F55"),
  actionAddAccount: text("Sign in to another organization", "\u767B\u5F55\u5176\u4ED6\u7EC4\u7EC7"),
  actionRetry: text("Retry", "\u91CD\u8BD5"),
  confirmSignOut: text(
    "This signs out the current DingTalk account, including in dws in this computer's terminal. Accounts of other organizations signed in on this computer stay signed in.",
    "\u5C06\u9000\u51FA\u5F53\u524D\u9489\u9489\u8D26\u53F7\uFF0C\u8FD9\u53F0\u7535\u8111\u7EC8\u7AEF\u91CC\u7684 dws \u4E5F\u4F1A\u9000\u51FA\u8FD9\u4E2A\u8D26\u53F7\uFF1B\u672C\u673A\u767B\u5F55\u7684\u5176\u4ED6\u7EC4\u7EC7\u8D26\u53F7\u4E0D\u53D7\u5F71\u54CD\u3002"
  )
};
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function parseDwsStatus(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.authenticated !== "boolean") return null;
  const status = parsed;
  if (!status.authenticated) {
    return {
      account: status.reason !== void 0 && INCONCLUSIVE.has(status.reason) ? { state: "unverified" } : { state: "signed-out" }
    };
  }
  const account = {
    state: "connected",
    ...status.user_name === void 0 ? {} : { userName: status.user_name },
    ...status.corp_name === void 0 ? {} : { corpName: status.corp_name }
  };
  const profile = status.corp_id !== void 0 && status.user_id !== void 0 ? `${status.corp_id}:${status.user_id}` : void 0;
  return { account, ...profile === void 0 ? {} : { profile } };
}
function present(account) {
  switch (account.state) {
    case "unchecked":
      return { phase: "checking", detail: T.checking, buttons: [] };
    case "not-installed":
      return {
        phase: "unavailable",
        detail: T.detailMissing,
        buttons: [{ id: "retry", action: { kind: "start", operation: "check" }, label: T.actionRetry }]
      };
    case "unverified":
      return {
        phase: "unavailable",
        detail: T.detailUnavailable,
        buttons: [{ id: "retry", action: { kind: "start", operation: "check" }, label: T.actionRetry }]
      };
    case "signed-out":
      return {
        phase: "disconnected",
        detail: T.detailDisconnected,
        buttons: [{ id: "connect", action: { kind: "start", operation: "sign-in" }, label: T.actionConnect }],
        activation: { operation: "sign-in" }
      };
    case "connected": {
      let detail = T.detailConnected;
      if (account.userName !== void 0) {
        detail = account.corpName === void 0 ? text(
          `Signed in as ${account.userName}. ${T.detailConnected.en}`,
          `\u5DF2\u767B\u5F55\u4E3A ${account.userName}\u3002${T.detailConnected.zh}`
        ) : text(
          `Signed in as ${account.userName} at ${account.corpName}. ${T.detailConnected.en}`,
          `\u5DF2\u767B\u5F55\u4E3A ${account.corpName} \u7684 ${account.userName}\u3002${T.detailConnected.zh}`
        );
      }
      return {
        phase: "connected",
        detail,
        buttons: [
          { id: "add-account", action: { kind: "start", operation: "sign-in" }, label: T.actionAddAccount },
          {
            id: "sign-out",
            action: { kind: "start", operation: "sign-out" },
            label: T.actionSignOut,
            confirm: T.confirmSignOut
          }
        ]
      };
    }
  }
}
function activate(ctx) {
  const executable = () => dwsExecutablePath(ctx.dataDir);
  const skillRoot = () => dwsSkillRoot(ctx.dataDir);
  let profile;
  async function check(control) {
    const result = await control.run("auth-status", ["auth", "status", "--format", "json"]);
    const parsed = result.exitCode === 0 ? parseDwsStatus(result.stdout) : null;
    if (parsed === null) {
      throw new Error(`dingtalk: auth status exited with ${String(result.exitCode)} or printed an unknown status`);
    }
    profile = parsed.profile;
    control.publish(parsed.account);
    return parsed.account;
  }
  async function perform(kind, control) {
    if (kind === "check") {
      await check(control);
      return;
    }
    if (kind === "sign-in") {
      control.stage("authorizing");
      const login = await control.run("auth-login", ["auth", "login", "--no-browser", "--format", "json"], {
        awaitsUser: true,
        onLine: (line) => {
          const link = AUTHORIZATION_LINK.exec(line);
          if (link !== null) control.offer(link[1]);
        }
      });
      if (login.exitCode !== 0) throw new Error("dingtalk: auth login failed");
      control.stage("checking");
      if ((await check(control)).state !== "connected") {
        throw new Error("dingtalk: auth login left no signed-in account");
      }
      return;
    }
    if (kind === "sign-out") {
      if (profile === void 0) throw new Error("dingtalk: no signed-in account to sign out");
      control.stage("signing-out");
      const logout = await control.run("auth-logout", ["auth", "logout", "--profile", profile]);
      if (logout.exitCode !== 0) throw new Error("dingtalk: auth logout failed");
      await check(control);
      return;
    }
    throw new Error(`dingtalk: unsupported operation ${kind}`);
  }
  ctx.contributions.register("skills", {
    id: `${ctx.pluginId}:skills:dingtalk`,
    list: () => {
      const root = skillRoot();
      if (!isDwsSkillsInstalled(root)) return { namespace: "dingtalk" };
      return {
        namespace: "dingtalk",
        skills: [{
          scope: "plugin",
          name: "dingtalk",
          description: SKILL_DESCRIPTION,
          path: ENTRY,
          relativePath: ENTRY,
          readOnly: true,
          valid: true,
          errors: [],
          baseDir: root
        }]
      };
    },
    describe: () => ({ name: "DingTalk guides", tags: ["dingtalk"] })
  });
  ctx.cliAccounts.register({
    name: "dingtalk",
    cli: { product: "DingTalk", program: PROGRAM, executable, scripts: true },
    prepare: {
      phase: "downloading",
      unprepared: { state: "not-installed" },
      ready: () => isDwsExecutableInstalled(executable()) && isDwsSkillsInstalled(skillRoot()),
      async run(signal) {
        await ensureDwsExecutable({ dataDir: ctx.dataDir, signal, log: ctx.log });
        await ensureDwsSkills({ dataDir: ctx.dataDir, signal, log: ctx.log });
        ctx.contributions.refresh();
      }
    },
    account: { state: "unchecked" },
    check: "check",
    cancellable: ["downloading", "authorizing"],
    authorizationHosts: ["login.dingtalk.com"],
    operations: () => ["check", "sign-in", "sign-out"],
    copy: COPY,
    present,
    perform
  });
}
export {
  activate,
  parseDwsStatus
};
