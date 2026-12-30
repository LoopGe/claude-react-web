import { createRequire as __crwCreateRequire } from 'node:module';const require=__crwCreateRequire(import.meta.url);

// plugins/feishu/src/service.ts
import { dirname as dirname2 } from "node:path";
import { fileURLToPath } from "node:url";

// plugins/feishu/src/lark-cli.ts
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
var LARK_CLI_VERSION = "1.0.101";
var LARK_CLI_INTEGRITY = "sha512-TmSw0UtsF4+JorLpTBoqZFU7JjhQwJYptCBHDI4H2zw+RnU0i/8c3Sbqkoudm5qIWXBxlkTQSH8ILOSr+26RgA==";
var REGISTRIES = ["https://registry.npmjs.org", "https://registry.npmmirror.com"];
var MAX_PACKAGE_BYTES = 64 * 1024 * 1024;
var MAX_TAR_BYTES = 128 * 1024 * 1024;
var DOWNLOAD_TIMEOUT_MS = 12e4;
function larkExecutableName(platform = process.platform) {
  return platform === "win32" ? "lark-cli.exe" : "lark-cli";
}
function larkCliInstallDir(dataDir, platform = process.platform, arch = process.arch) {
  return join(dataDir, `lark-cli-${LARK_CLI_VERSION}-${platform}-${arch}`);
}
function larkCliExecutablePath(dataDir, platform = process.platform, arch = process.arch) {
  return join(larkCliInstallDir(dataDir, platform, arch), "bin", larkExecutableName(platform));
}
function isLarkCliInstalled(executable) {
  try {
    const stat = statSync(executable);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}
async function ensureLarkCli(opts) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const dir = larkCliInstallDir(opts.dataDir, platform, arch);
  const executable = join(dir, "bin", larkExecutableName(platform));
  if (isLarkCliInstalled(executable)) return executable;
  if (!existsSync(join(dir, "scripts", "install.js")) || !existsSync(join(dir, "checksums.txt")) || !existsSync(join(dir, "package.json"))) {
    await downloadAndExtractPackage(opts, dir);
  }
  if (isLarkCliInstalled(executable)) return executable;
  if (opts.signal?.aborted) throw new Error("feishu: install aborted");
  await runInstaller(join(dir, "scripts", "install.js"), dir, opts.signal);
  if (!isLarkCliInstalled(executable)) throw new Error("feishu: lark-cli installer left no executable");
  return executable;
}
async function downloadAndExtractPackage(opts, dir) {
  const tarballName = `cli-${LARK_CLI_VERSION}.tgz`;
  const packagePath = `@larksuite/cli/-/${tarballName}`;
  let lastError;
  for (const registry of candidateRegistries()) {
    if (opts.signal?.aborted) throw new Error("feishu: download aborted");
    try {
      const buffer = await downloadBuffer(`${registry}/${packagePath}`, opts.signal, opts.fetchImpl);
      const actual = `sha512-${createHash("sha512").update(buffer).digest("base64")}`;
      if (actual !== LARK_CLI_INTEGRITY) {
        throw new Error(`integrity mismatch for @larksuite/cli@${LARK_CLI_VERSION}`);
      }
      const files = extractNpmTarball(buffer);
      publishPackage(opts.dataDir, dir, files);
      return;
    } catch (err) {
      if (opts.signal?.aborted) throw new Error("feishu: download aborted");
      lastError = err;
      opts.log?.warn(`feishu: download from ${new URL(registry).host} failed: ${err.message}`);
    }
  }
  throw new Error(`feishu: could not download @larksuite/cli@${LARK_CLI_VERSION}: ${lastError?.message ?? "no registry succeeded"}`);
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
function publishPackage(dataDir, dir, files) {
  mkdirSync(dataDir, { recursive: true });
  const staging = join(dataDir, `.lark-cli-${randomBytes(6).toString("hex")}`);
  try {
    for (const [relative, data] of files) {
      const target = join(staging, relative);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
    }
    if (existsSync(dir)) {
      if (existsSync(join(dir, "scripts", "install.js")) && existsSync(join(dir, "checksums.txt")) && existsSync(join(dir, "package.json"))) return;
      rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    }
    try {
      renameSync(staging, dir);
    } catch (err) {
      if (!existsSync(join(dir, "scripts", "install.js"))) throw err;
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
}
function installerEnv(base, versions = process.versions) {
  return { ...base, LARK_CLI_RUN: "true", ...versions.electron === void 0 ? {} : { ELECTRON_RUN_AS_NODE: "1" } };
}
function runInstaller(script, cwd, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("feishu: install aborted"));
      return;
    }
    let child;
    try {
      child = spawn(process.execPath, [script], {
        cwd,
        env: installerEnv(process.env),
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
        ...signal ? { signal } : {}
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4096);
    });
    child.on("error", (err) => reject(err instanceof Error ? err : new Error(String(err))));
    child.on("exit", (code, sig) => {
      if (code === 0) resolve();
      else reject(new Error(`feishu: installer exited with ${code === null ? sig ?? "null" : String(code)}${stderr ? `: ${stderr.trim().slice(-500)}` : ""}`));
    });
  });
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

// plugins/feishu/src/service.ts
var PROGRAM = "lark-cli";
var ENTRY = fileURLToPath(new URL("../skills/feishu/SKILL.md", import.meta.url));
var CONFIG_LINK = /^\s*(https:\/\/\S+)\s*$/u;
var SIGNED_OUT = /* @__PURE__ */ new Set(["missing", "not_configured", "needs_refresh"]);
var text = (en, zh) => ({ en, zh });
var SKILL_DESCRIPTION = "Feishu (\u98DE\u4E66) and Lark through the bundled lark-cli: documents and wiki, Base, sheets, slides, Drive files, messages and group chats, calendar, video meetings and minutes, tasks, approvals, mail, contacts, OKR, attendance, events, and the CLI's app setup and sign-in. Load it before any Feishu or Lark task; it indexes the guides and how to open them.";
var COPY = {
  title: text("Feishu account", "\u98DE\u4E66\u8D26\u53F7"),
  hint: text(
    "The Feishu account is shared with the Feishu CLI in this computer's terminal.",
    "\u98DE\u4E66\u8D26\u53F7\u4E0E\u8FD9\u53F0\u7535\u8111\u7EC8\u7AEF\u91CC\u7684\u98DE\u4E66 CLI \u5171\u7528\u3002"
  ),
  activation: {
    title: text("Connect your Feishu account", "\u8FDE\u63A5\u98DE\u4E66\u8D26\u53F7"),
    body: text("The Feishu plugin is on. Connect your Feishu account to use it in conversations.", "\u98DE\u4E66\u63D2\u4EF6\u5DF2\u5F00\u542F\u3002\u8FDE\u63A5\u4F60\u7684\u98DE\u4E66\u8D26\u53F7\u540E\uFF0C\u5C31\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u4F7F\u7528\u5B83\u3002"),
    connect: text("Connect Feishu", "\u8FDE\u63A5\u98DE\u4E66")
  }
};
var T = {
  checking: text("Checking connection", "\u6B63\u5728\u68C0\u67E5\u8FDE\u63A5"),
  unavailable: text("Cannot confirm sign-in right now", "\u6682\u65F6\u65E0\u6CD5\u786E\u8BA4\u767B\u5F55\u72B6\u6001"),
  detailNoApp: text(
    "Link a Feishu app first, either a new one or one you already have, then sign in to Feishu. After that, you can use Feishu docs, messages, and other features you authorize in conversations.",
    "\u5148\u5173\u8054\u4E00\u4E2A\u98DE\u4E66\u5E94\u7528\uFF08\u53EF\u4EE5\u65B0\u5EFA\uFF0C\u4E5F\u53EF\u4EE5\u9009\u62E9\u5DF2\u6709\u5E94\u7528\uFF09\uFF0C\u518D\u767B\u5F55\u98DE\u4E66\u8D26\u53F7\u3002\u8FDE\u63A5\u540E\uFF0C\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u4F7F\u7528\u98DE\u4E66\u6587\u6863\u3001\u6D88\u606F\u53CA\u5176\u4ED6\u4F60\u6388\u6743\u7684\u529F\u80FD\u3002"
  ),
  detailSignedOut: text(
    "A Feishu app is linked. Sign in to Feishu to use it in conversations.",
    "\u5DF2\u5173\u8054\u98DE\u4E66\u5E94\u7528\u3002\u767B\u5F55\u98DE\u4E66\u8D26\u53F7\u540E\uFF0C\u5C31\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u4F7F\u7528\u98DE\u4E66\u3002"
  ),
  detailUnavailable: text(
    "The existing setup and sign-in are kept. Try again later.",
    "\u5DF2\u4FDD\u7559\u73B0\u6709\u914D\u7F6E\u548C\u767B\u5F55\uFF0C\u53EF\u4EE5\u7A0D\u540E\u91CD\u8BD5\u3002"
  ),
  detailMissing: text(
    "The Feishu CLI could not be downloaded. Check the network or proxy, then retry.",
    "\u6CA1\u80FD\u4E0B\u8F7D\u98DE\u4E66 CLI\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u6216\u4EE3\u7406\u540E\u91CD\u8BD5\u3002"
  ),
  detailConnected: text(
    "Ask the agent to use Feishu directly in a conversation.",
    "\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u76F4\u63A5\u8BF7 Agent \u4F7F\u7528\u98DE\u4E66\u3002"
  ),
  actionConnect: text("Connect Feishu", "\u8FDE\u63A5\u98DE\u4E66"),
  actionLinkApp: text("Link Feishu app", "\u5173\u8054\u98DE\u4E66\u5E94\u7528"),
  actionSignIn: text("Sign in to Feishu", "\u767B\u5F55\u98DE\u4E66\u8D26\u53F7"),
  actionReplaceApp: text("Change app", "\u66F4\u6362\u5E94\u7528"),
  actionSignOut: text("Sign out", "\u9000\u51FA\u767B\u5F55"),
  actionRetry: text("Retry", "\u91CD\u8BD5"),
  confirmSignOut: text(
    "This signs out the Feishu CLI's default account, including lark-cli in this computer's terminal. The linked Feishu app is kept.",
    "\u5C06\u9000\u51FA\u98DE\u4E66 CLI \u7684\u9ED8\u8BA4\u8D26\u53F7\uFF0C\u8FD9\u53F0\u7535\u8111\u7EC8\u7AEF\u91CC\u7684 lark-cli \u4E5F\u4F1A\u4E00\u8D77\u9000\u51FA\u3002\u5DF2\u5173\u8054\u7684\u98DE\u4E66\u5E94\u7528\u4F1A\u4FDD\u7559\u3002"
  ),
  confirmReplaceApp: text(
    "A Feishu page opens where you create or choose an app. The Feishu CLI on this computer, including lark-cli in its terminal, is then configured with that app only, and you sign in to Feishu again.",
    "\u5C06\u6253\u5F00\u98DE\u4E66\u9875\u9762\uFF0C\u65B0\u5EFA\u6216\u9009\u62E9\u4E00\u4E2A\u5E94\u7528\u3002\u8FD9\u53F0\u7535\u8111\u4E0A\u98DE\u4E66 CLI \u7684\u914D\u7F6E\u4F1A\u66FF\u6362\u4E3A\u8FD9\u4E2A\u5E94\u7528\uFF0C\u7EC8\u7AEF\u91CC\u7684 lark-cli \u4E5F\u4E00\u6837\uFF1B\u66F4\u6362\u540E\u9700\u8981\u91CD\u65B0\u767B\u5F55\u98DE\u4E66\u8D26\u53F7\u3002"
  )
};
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isNotConfiguredOutput(textValue) {
  try {
    const parsed = JSON.parse(textValue);
    if (!isRecord(parsed) || parsed.ok !== false || !isRecord(parsed.error)) return false;
    return parsed.error.subtype === "not_configured";
  } catch {
    return false;
  }
}
function parseAuthStatusOutput(output) {
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.appId !== "string" || parsed.appId.length === 0) return null;
  const identities = parsed.identities;
  if (!isRecord(identities) || !isRecord(identities.user)) return null;
  const user = identities.user;
  if (typeof user.status !== "string" || typeof user.available !== "boolean") return null;
  if (user.verified !== void 0 && typeof user.verified !== "boolean") return null;
  if (user.userName !== void 0 && typeof user.userName !== "string") return null;
  if (user.openId !== void 0 && typeof user.openId !== "string") return null;
  const appId = parsed.appId;
  const account = user.available && user.verified === true ? { state: "connected", appId, ...user.userName === void 0 ? {} : { userName: user.userName } } : { state: SIGNED_OUT.has(user.status) ? "signed-out" : "unverified", appId };
  return { account, ...user.openId === void 0 ? {} : { openId: user.openId } };
}
function parseLoginEvent(line) {
  if (!line.trimStart().startsWith("{")) return null;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.event === "device_authorization" && typeof parsed.verification_uri_complete === "string") {
    return { type: "link", url: parsed.verification_uri_complete };
  }
  if (parsed.event === "authorization_complete" && typeof parsed.user_open_id === "string" && parsed.user_open_id.length > 0) {
    const missing = Array.isArray(parsed.missing) && parsed.missing.every((item) => typeof item === "string") ? parsed.missing : [];
    return { type: "complete", openId: parsed.user_open_id, missing };
  }
  return null;
}
async function check(control) {
  const result = await control.run("auth-status", ["auth", "status", "--verify", "--json"]);
  if (result.exitCode !== 0) {
    if (!isNotConfiguredOutput(result.stderr)) throw new Error("feishu: auth status failed");
    const account = { state: "unconfigured" };
    control.publish(account);
    return { account };
  }
  const parsed = parseAuthStatusOutput(result.stdout);
  if (parsed === null) throw new Error("feishu: auth status returned invalid JSON");
  control.publish(parsed.account);
  return parsed;
}
async function linkApp(control) {
  control.stage("configuring");
  let offered = false;
  const setup = await control.run("config-init", ["config", "init", "--new"], {
    awaitsUser: true,
    onLine: (line) => {
      if (offered) return;
      const link = CONFIG_LINK.exec(line);
      if (link !== null) offered = control.offer(link[1]);
    }
  });
  if (setup.exitCode !== 0) throw new Error("feishu: config init failed");
  control.stage("checking");
  if ((await check(control)).account.state === "unconfigured") {
    throw new Error("feishu: config init left no app");
  }
}
async function signIn(control) {
  control.stage("authorizing");
  let complete;
  const login = await control.run("auth-login", ["auth", "login", "--json"], {
    awaitsUser: true,
    onLine: (line) => {
      const event = parseLoginEvent(line);
      if (event === null) return;
      if (event.type === "link") control.offer(event.url);
      else complete = event;
    }
  });
  if (complete === void 0 || login.exitCode !== 0 && !(login.exitCode === 3 && complete.missing.length > 0)) {
    throw new Error("feishu: auth login did not complete");
  }
  control.stage("verifying");
  const found = await check(control);
  if (found.account.state !== "connected" || found.openId !== complete.openId) {
    throw new Error("feishu: sign-in did not verify");
  }
}
async function perform(kind, control) {
  switch (kind) {
    case "check":
      await check(control);
      return;
    case "link-app":
      await linkApp(control);
      return;
    case "sign-in":
      await signIn(control);
      return;
    case "sign-out": {
      control.stage("signing-out");
      const result = await control.run("auth-logout", ["auth", "logout", "--json"]);
      if (result.exitCode !== 0) throw new Error("feishu: auth logout failed");
      await check(control);
      return;
    }
    default:
      throw new Error(`feishu: unsupported operation ${kind}`);
  }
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
    case "unconfigured":
      return {
        phase: "disconnected",
        detail: T.detailNoApp,
        buttons: [{ id: "link-app", action: { kind: "start", operation: "link-app" }, label: T.actionLinkApp }],
        activation: { operation: "link-app" }
      };
    case "signed-out":
      return {
        phase: "disconnected",
        detail: text(
          `Feishu app: ${account.appId}. ${T.detailSignedOut.en}`,
          `\u98DE\u4E66\u5E94\u7528\uFF1A${account.appId}\u3002${T.detailSignedOut.zh}`
        ),
        buttons: [
          { id: "sign-in", action: { kind: "start", operation: "sign-in" }, label: T.actionSignIn },
          { id: "link-app", action: { kind: "start", operation: "link-app" }, label: T.actionReplaceApp, confirm: T.confirmReplaceApp }
        ],
        activation: { operation: "sign-in" }
      };
    case "unverified":
      return {
        phase: "unavailable",
        detail: text(
          `Feishu app: ${account.appId}. ${T.detailUnavailable.en}`,
          `\u98DE\u4E66\u5E94\u7528\uFF1A${account.appId}\u3002${T.detailUnavailable.zh}`
        ),
        buttons: [{ id: "retry", action: { kind: "start", operation: "check" }, label: T.actionRetry }]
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
function activate(ctx) {
  const executable = () => larkCliExecutablePath(ctx.dataDir);
  ctx.contributions.register("skills", {
    id: `${ctx.pluginId}:skills:feishu`,
    list: () => ({
      namespace: "feishu",
      skills: [{
        scope: "plugin",
        name: "feishu",
        description: SKILL_DESCRIPTION,
        path: ENTRY,
        relativePath: ENTRY,
        readOnly: true,
        valid: true,
        errors: [],
        baseDir: dirname2(ENTRY)
      }]
    }),
    describe: () => ({ name: "Feishu guides", tags: ["feishu"] })
  });
  ctx.cliAccounts.register({
    name: "feishu",
    cli: { product: "Feishu", program: PROGRAM, executable },
    prepare: {
      phase: "downloading",
      unprepared: { state: "not-installed" },
      ready: () => isLarkCliInstalled(executable()),
      async run(signal) {
        await ensureLarkCli({ dataDir: ctx.dataDir, signal, log: ctx.log });
      }
    },
    account: { state: "unchecked" },
    check: "check",
    cancellable: ["downloading", "configuring", "authorizing"],
    authorizationHosts: ["feishu.cn", "larksuite.com"],
    operations: () => ["check", "link-app", "sign-in", "sign-out"],
    copy: COPY,
    present,
    perform
  });
}
export {
  activate,
  isNotConfiguredOutput,
  parseAuthStatusOutput,
  parseLoginEvent
};
