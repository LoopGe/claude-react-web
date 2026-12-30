import { createRequire as __crwCreateRequire } from 'node:module';const require=__crwCreateRequire(import.meta.url);

// plugins/tencent-meeting/src/service.ts
import { fileURLToPath } from "node:url";

// plugins/tencent-meeting/src/tmeet-cli.ts
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, join } from "node:path";
import { gunzipSync } from "node:zlib";
var TMEET_VERSION = "1.1.4";
var TMEET_INTEGRITY = "sha512-VyZkRpLy884NWrEumqqkQnO/6Nk5yHT6iHmyPzRwh0zMLMUhQQ24o5CXkV2QATRgTsVqptA3LCK7mx6SpbsPxQ==";
var TMEET_PLATFORM_FILES = {
  "win32-x64": "tmeet-Windows-x86_64.exe",
  "darwin-x64": "tmeet-macOS-Intel",
  "darwin-arm64": "tmeet-macOS-AppleSilicon",
  "linux-x64": "tmeet-Linux-x86_64",
  "linux-arm64": "tmeet-Linux-ARM64"
};
var REGISTRIES = ["https://registry.npmjs.org", "https://registry.npmmirror.com"];
var MAX_PACKAGE_BYTES = 64 * 1024 * 1024;
var MAX_TAR_BYTES = 256 * 1024 * 1024;
var DOWNLOAD_TIMEOUT_MS = 12e4;
function tmeetCliInstallDir(dataDir, platform = process.platform, arch = process.arch) {
  return join(dataDir, `tmeet-${TMEET_VERSION}-${platform}-${arch}`);
}
function tmeetCliExecutablePath(dataDir, platform = process.platform, arch = process.arch) {
  const file = TMEET_PLATFORM_FILES[`${platform}-${arch}`];
  if (!file) throw new Error(`tencent-meeting: unsupported platform ${platform}-${arch}`);
  return join(tmeetCliInstallDir(dataDir, platform, arch), "dist", file);
}
function isTmeetCliInstalled(executable) {
  try {
    const stat = statSync(executable);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}
async function ensureTmeetCli(opts) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const key = `${platform}-${arch}`;
  const file = TMEET_PLATFORM_FILES[key];
  if (!file) throw new Error(`tencent-meeting: unsupported platform ${key}`);
  const dir = tmeetCliInstallDir(opts.dataDir, platform, arch);
  const executable = join(dir, "dist", file);
  if (isTmeetCliInstalled(executable)) return executable;
  const tarballName = `tmeet-${TMEET_VERSION}.tgz`;
  const packagePath = `@tencentcloud/tmeet/-/${tarballName}`;
  let lastError;
  for (const registry of candidateRegistries()) {
    if (opts.signal?.aborted) throw new Error("tencent-meeting: download aborted");
    try {
      const buffer = await downloadBuffer(`${registry}/${packagePath}`, opts.signal, opts.fetchImpl);
      const actual = `sha512-${createHash("sha512").update(buffer).digest("base64")}`;
      if (actual !== TMEET_INTEGRITY) {
        throw new Error(`integrity mismatch for @tencentcloud/tmeet@${TMEET_VERSION}`);
      }
      const files = extractNpmTarball(buffer);
      const binary = files.get(`dist/${file}`);
      if (!binary || binary.length === 0) throw new Error(`tencent-meeting: ${tarballName} holds no ${file}`);
      publishBinary(opts.dataDir, dir, "dist", file, binary);
      return executable;
    } catch (err) {
      if (opts.signal?.aborted) throw new Error("tencent-meeting: download aborted");
      lastError = err;
      opts.log?.warn(`tencent-meeting: download from ${new URL(registry).host} failed: ${err.message}`);
    }
  }
  throw new Error(`tencent-meeting: could not download @tencentcloud/tmeet@${TMEET_VERSION}: ${lastError?.message ?? "no registry succeeded"}`);
}
function candidateRegistries() {
  const candidates = [];
  const envRegistry = process.env.npm_config_registry?.trim();
  if (envRegistry) candidates.push(envRegistry);
  candidates.push(...REGISTRIES);
  const usable = [];
  for (const raw of candidates) {
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) continue;
      const value = url.toString().replace(/\/+$/, "");
      if (!usable.includes(value)) usable.push(value);
    } catch {
    }
  }
  return usable;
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
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > MAX_PACKAGE_BYTES) throw new Error("package exceeds the 64 MiB limit");
    return data;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onAbort);
  }
}
function publishBinary(dataDir, dir, subdir, fileName, binary) {
  mkdirSync(dataDir, { recursive: true });
  const staging = join(dataDir, `.tmeet-${randomBytes(6).toString("hex")}`);
  try {
    mkdirSync(join(staging, subdir), { recursive: true });
    const staged = join(staging, subdir, basename(fileName));
    writeFileSync(staged, binary, { mode: 493 });
    try {
      chmodSync(staged, 493);
    } catch {
    }
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    try {
      renameSync(staging, dir);
    } catch (err) {
      if (!isTmeetCliInstalled(join(dir, subdir, basename(fileName)))) throw err;
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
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
function safeRelativePath(raw) {
  if (!raw || raw.startsWith("/") || raw.includes("\\")) throw new Error(`unsafe tar path ${JSON.stringify(raw)}`);
  const segments = raw.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") throw new Error(`unsafe tar path ${JSON.stringify(raw)}`);
  }
  return segments.join("/");
}
function extractNpmTarball(tgz) {
  let tar;
  try {
    tar = gunzipSync(tgz, { maxOutputLength: MAX_TAR_BYTES });
  } catch (err) {
    throw new Error(`invalid gzip package: ${err.message}`);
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
    if (offset + size > tar.length) throw new Error("truncated tar package");
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (type === "x" || type === "g") {
      const path2 = parsePaxPath(data);
      if (type === "x" && path2) paxPath = path2;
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
    const safe = safeRelativePath(rawPath);
    const slash = safe.indexOf("/");
    if (slash === -1) continue;
    const path = safe.slice(slash + 1);
    if (path) files.set(path, Buffer.from(data));
  }
  return files;
}

// plugins/tencent-meeting/src/service.ts
var TMEET_SKILLS = {
  repository: "TencentCloud/tencentmeeting-cli",
  commit: "fae35f62615d2b9edf2fa3683957bbaab872e00b",
  directory: "skills/tmeet-skill",
  exclude: ["skills/tmeet-skill/scripts/agent_init.py"],
  license: "LICENSE",
  bytes: 190307,
  sha256: "67226c613c4e0ac4013b2dec9b5c1d11d445d0e067f8cee787de7bff95745caf"
};
var PROGRAM = "tmeet";
var ENTRY = fileURLToPath(new URL("../skills/tencent-meeting/SKILL.md", import.meta.url));
var LOGIN_LINK = /^authorize url: (https:\/\/\S+)[ \t]*$/u;
var text = (en, zh) => ({ en, zh });
var COPY = {
  title: text("Tencent Meeting account", "\u817E\u8BAF\u4F1A\u8BAE\u8D26\u53F7"),
  hint: text(
    "The Tencent Meeting account is shared with tmeet in this computer's terminal. Turning the plugin off does not sign it out.",
    "\u817E\u8BAF\u4F1A\u8BAE\u8D26\u53F7\u4E0E\u8FD9\u53F0\u7535\u8111\u7EC8\u7AEF\u91CC\u7684 tmeet \u5171\u7528\uFF1B\u5173\u95ED\u63D2\u4EF6\u4E0D\u4F1A\u9000\u51FA\u767B\u5F55\u3002"
  ),
  activation: {
    title: text("Connect your Tencent Meeting account", "\u8FDE\u63A5\u817E\u8BAF\u4F1A\u8BAE\u8D26\u53F7"),
    body: text("The Tencent Meeting plugin is on. Connect your Tencent Meeting account to use it in conversations.", "\u817E\u8BAF\u4F1A\u8BAE\u63D2\u4EF6\u5DF2\u5F00\u542F\u3002\u8FDE\u63A5\u4F60\u7684\u817E\u8BAF\u4F1A\u8BAE\u8D26\u53F7\u540E\uFF0C\u5C31\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u4F7F\u7528\u5B83\u3002"),
    connect: text("Connect Tencent Meeting", "\u8FDE\u63A5\u817E\u8BAF\u4F1A\u8BAE")
  }
};
var T = {
  checking: text("Checking connection", "\u6B63\u5728\u68C0\u67E5\u8FDE\u63A5"),
  unavailable: text("Cannot confirm sign-in right now", "\u6682\u65F6\u65E0\u6CD5\u786E\u8BA4\u767B\u5F55\u72B6\u6001"),
  detailDisconnected: text(
    "Sign in to Tencent Meeting to use meetings, recordings, minutes, meeting reports, and other features in conversations.",
    "\u767B\u5F55\u817E\u8BAF\u4F1A\u8BAE\u8D26\u53F7\u540E\uFF0C\u5C31\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u4F7F\u7528\u4F1A\u8BAE\u3001\u5F55\u5236\u3001\u7EAA\u8981\u548C\u4F1A\u8BAE\u62A5\u544A\u7B49\u529F\u80FD\u3002"
  ),
  detailUnavailable: text(
    "The existing sign-in is kept. Try again later.",
    "\u5DF2\u4FDD\u7559\u73B0\u6709\u767B\u5F55\uFF0C\u53EF\u4EE5\u7A0D\u540E\u91CD\u8BD5\u3002"
  ),
  detailMissing: text(
    "The Tencent Meeting CLI or skill could not be downloaded. Check that this computer can reach the npm registry and GitHub, then retry.",
    "\u6CA1\u80FD\u4E0B\u8F7D\u817E\u8BAF\u4F1A\u8BAE CLI \u6216\u6280\u80FD\uFF0C\u8BF7\u786E\u8BA4\u8FD9\u53F0\u7535\u8111\u80FD\u8BBF\u95EE npm registry \u548C GitHub\uFF0C\u7136\u540E\u91CD\u8BD5\u3002"
  ),
  detailConnected: text(
    "Ask the agent to use Tencent Meeting directly in a conversation.",
    "\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u76F4\u63A5\u8BF7 Agent \u4F7F\u7528\u817E\u8BAF\u4F1A\u8BAE\u3002"
  ),
  actionConnect: text("Connect Tencent Meeting", "\u8FDE\u63A5\u817E\u8BAF\u4F1A\u8BAE"),
  actionSignOut: text("Sign out", "\u9000\u51FA\u767B\u5F55"),
  actionRetry: text("Retry", "\u91CD\u8BD5"),
  confirmSignOut: text(
    "This signs out tmeet, including tmeet in this computer's terminal.",
    "\u5C06\u9000\u51FA tmeet \u7684\u767B\u5F55\uFF0C\u8FD9\u53F0\u7535\u8111\u7EC8\u7AEF\u91CC\u7684 tmeet \u4E5F\u4F1A\u4E00\u8D77\u9000\u51FA\u3002"
  )
};
function parseTmeetStatus(stdout) {
  if (/^[ \t]*Not logged in\./mu.test(stdout)) return { state: "signed-out" };
  if (!/^Logged in$/mu.test(stdout)) return null;
  if (/^[ \t]*RefreshToken:[ \t]+expired\b/mu.test(stdout)) return { state: "signed-out" };
  const userName = /^[ \t]*UserName:[ \t]+(\S.*?)[ \t]*$/mu.exec(stdout)?.[1];
  return { state: "connected", ...userName === void 0 ? {} : { userName } };
}
async function check(control) {
  const result = await control.run("auth-status", ["auth", "status"]);
  const account = result.exitCode === 0 ? parseTmeetStatus(result.stdout) : null;
  if (account === null) {
    throw new Error(`tencent-meeting: auth status exited with ${String(result.exitCode)} or printed an unknown status`);
  }
  control.publish(account);
  return account;
}
async function perform(kind, control, _signal) {
  if (kind === "check") {
    await check(control);
    return;
  }
  if (kind === "sign-in") {
    control.stage("authorizing");
    const login = await control.run("auth-login", ["auth", "login", "--no-browser"], {
      awaitsUser: true,
      onLine: (line) => {
        const link = LOGIN_LINK.exec(line);
        if (link !== null) control.offer(link[1]);
      }
    });
    if (login.exitCode !== 0) throw new Error("tencent-meeting: auth login failed");
    control.stage("checking");
    if ((await check(control)).state !== "connected") {
      throw new Error("tencent-meeting: auth login left no verified sign-in");
    }
    return;
  }
  if (kind === "sign-out") {
    control.stage("signing-out");
    if ((await check(control)).state === "signed-out") return;
    const logout = await control.run("auth-logout", ["auth", "logout"]);
    if (logout.exitCode !== 0) throw new Error("tencent-meeting: auth logout failed");
    await check(control);
    return;
  }
  throw new Error(`tencent-meeting: unsupported operation ${kind}`);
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
    case "signed-out":
      return {
        phase: "disconnected",
        detail: T.detailDisconnected,
        buttons: [{ id: "connect", action: { kind: "start", operation: "sign-in" }, label: T.actionConnect }],
        activation: { operation: "sign-in" }
      };
    case "connected":
      return {
        phase: "connected",
        detail: account.userName === void 0 ? T.detailConnected : text(
          `Signed in as ${account.userName}. ${T.detailConnected.en}`,
          `\u5DF2\u767B\u5F55\u4E3A ${account.userName}\u3002${T.detailConnected.zh}`
        ),
        buttons: [{
          id: "sign-out",
          action: { kind: "start", operation: "sign-out" },
          label: T.actionSignOut,
          confirm: T.confirmSignOut
        }]
      };
  }
}
function safeExecutable(ctx) {
  return tmeetCliExecutablePath(ctx.dataDir);
}
function activate(ctx) {
  const guides = ctx.upstreamSkills.register({
    name: "tencent-meeting",
    entry: ENTRY,
    set: TMEET_SKILLS
  });
  ctx.contributions.register("skills", {
    id: `${ctx.pluginId}:skills:tencent-meeting`,
    list: () => {
      const skill = guides.entrySkill();
      return {
        namespace: "tencent-meeting",
        ...skill === null ? {} : { skills: [skill] }
      };
    },
    describe: () => ({ name: "Tencent Meeting guides", tags: ["tencent-meeting"] })
  });
  ctx.cliAccounts.register({
    name: "tencent-meeting",
    cli: { product: "Tencent Meeting", program: PROGRAM, executable: () => safeExecutable(ctx) },
    prepare: {
      phase: "downloading",
      unprepared: { state: "not-installed" },
      ready: () => isTmeetCliInstalled(safeExecutable(ctx)) && guides.installed(),
      async run(signal) {
        await ensureTmeetCli({ dataDir: ctx.dataDir, signal, log: ctx.log });
        await guides.install(signal);
        ctx.contributions.refresh();
      }
    },
    account: { state: "unchecked" },
    check: "check",
    cancellable: ["downloading", "authorizing"],
    authorizationHosts: ["meeting.tencent.com"],
    operations: () => ["check", "sign-in", "sign-out"],
    copy: COPY,
    present,
    perform
  });
}
export {
  TMEET_SKILLS,
  activate,
  parseTmeetStatus
};
