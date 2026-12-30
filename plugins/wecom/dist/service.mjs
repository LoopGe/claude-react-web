import { createRequire as __crwCreateRequire } from 'node:module';const require=__crwCreateRequire(import.meta.url);

// plugins/wecom/src/service.ts
import { fileURLToPath } from "node:url";

// plugins/wecom/src/wecom-cli.ts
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
var WECOM_CLI_VERSION = "1.3.6";
var WECOM_CLI_INTEGRITY = {
  "win32-x64": "sha512-QsSpK03NGYSn3tksmVH/0FOv42aJJ3t1VVn3qvrUI5Uyvd7ac5i0fTPUmRFMOP7ZbJ4TWDvZoXxJTzMRZ08yHQ==",
  "darwin-arm64": "sha512-fy5vx9bAld21h5k0DUldWmqqpwiWX5k1wWrBPWAgHAoky9xYsGaSbWRbPmSotSckrwC/oRcmgC0qdlBxgiNpVQ==",
  "darwin-x64": "sha512-z6tp3dppyvWA1nrBlPZTLxui93tJyEYqQq+tJwBDFACuvpmNqXNMT0enUqW8Qv6kS588g+MV6pvS4xeAl8B23A==",
  "linux-x64": "sha512-we4fXu8qqxTGRi8EZTfK5fCuYozBuhpsEDwcMzm40GjLOO9Ay3tlR3EnUvllcuM1mbwC26bchfoIfG6TvgKhXA==",
  "linux-arm64": "sha512-AJZVqdCLtIP23e4cRKXyBW4TblmYijw7Yz4YvGRzAdw7AOfixLWwYUAZBRJx0ep2mq4H8RFZrvNEGbGBNXKPeg=="
};
var DEFAULT_REGISTRIES = ["https://registry.npmjs.org", "https://registry.npmmirror.com"];
var MAX_PACKAGE_BYTES = 64 * 1024 * 1024;
var MAX_TAR_BYTES = 128 * 1024 * 1024;
var DOWNLOAD_TIMEOUT_MS = 12e4;
function wecomExecutableName(platform = process.platform) {
  return platform === "win32" ? "wecom-cli.exe" : "wecom-cli";
}
function wecomCliInstallDir(dataDir, platform = process.platform, arch = process.arch) {
  return join(dataDir, `wecom-cli-${WECOM_CLI_VERSION}-${platform}-${arch}`);
}
function wecomCliExecutablePath(dataDir, platform = process.platform, arch = process.arch) {
  return join(wecomCliInstallDir(dataDir, platform, arch), "bin", wecomExecutableName(platform));
}
function isWecomCliInstalled(executable) {
  try {
    const stat = statSync(executable);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}
async function ensureWecomCli(opts) {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const key = `${platform}-${arch}`;
  const integrity = WECOM_CLI_INTEGRITY[key];
  if (!integrity) throw new Error(`wecom: unsupported platform ${key}`);
  const dir = wecomCliInstallDir(opts.dataDir, platform, arch);
  const executable = join(dir, "bin", wecomExecutableName(platform));
  if (isWecomCliInstalled(executable)) return executable;
  const tarballName = `cli-${key}-${WECOM_CLI_VERSION}.tgz`;
  const packagePath = `@wecom/cli-${key}/-/${tarballName}`;
  let lastError;
  for (const registry of candidateRegistries()) {
    if (opts.signal?.aborted) throw new Error("wecom: download aborted");
    const url = `${registry}/${packagePath}`;
    try {
      const buffer = await downloadBuffer(url, opts.signal, opts.fetchImpl);
      verifyIntegrity(buffer, integrity, key);
      const files = extractNpmTarball(buffer);
      const binary = files.get(`bin/${wecomExecutableName(platform)}`);
      if (!binary || binary.length === 0) {
        throw new Error(`wecom: ${tarballName} holds no ${wecomExecutableName(platform)}`);
      }
      publishBinary(opts.dataDir, dir, executable, binary);
      return executable;
    } catch (err) {
      if (opts.signal?.aborted) throw new Error("wecom: download aborted");
      lastError = err;
      opts.log?.warn(`wecom: download from ${new URL(registry).host} failed: ${err.message}`);
    }
  }
  throw new Error(`wecom: could not download wecom-cli ${WECOM_CLI_VERSION} for ${key}: ${lastError?.message ?? "no registry succeeded"}`);
}
function candidateRegistries() {
  const candidates = [];
  const envRegistry = process.env.npm_config_registry?.trim();
  if (envRegistry) candidates.push(envRegistry);
  candidates.push(...DEFAULT_REGISTRIES);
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
    const declared = Number(response.headers.get("content-length") ?? Number.NaN);
    if (Number.isFinite(declared) && declared > MAX_PACKAGE_BYTES) {
      await response.body?.cancel().catch(() => void 0);
      throw new Error("package exceeds the 64 MiB limit");
    }
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > MAX_PACKAGE_BYTES) throw new Error("package exceeds the 64 MiB limit");
    return data;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onAbort);
  }
}
function verifyIntegrity(buffer, expected, label) {
  const actual = `sha512-${createHash("sha512").update(buffer).digest("base64")}`;
  if (actual !== expected) {
    throw new Error(`integrity mismatch for @wecom/cli-${label}@${WECOM_CLI_VERSION}`);
  }
}
function publishBinary(dataDir, dir, executable, binary) {
  mkdirSync(dataDir, { recursive: true });
  const staging = join(dataDir, `.wecom-cli-${randomBytes(6).toString("hex")}`);
  try {
    mkdirSync(join(staging, "bin"), { recursive: true });
    const staged = join(staging, "bin", basename(executable));
    writeFileSync(staged, binary, { mode: 493 });
    try {
      chmodSync(staged, 493);
    } catch {
    }
    if (existsSync(dir) && !isWecomCliInstalled(executable)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    }
    try {
      renameSync(staging, dir);
    } catch (err) {
      if (!isWecomCliInstalled(executable)) throw err;
    }
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
  if (!isWecomCliInstalled(executable)) throw new Error("wecom: executable missing after extraction");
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

// plugins/wecom/src/service.ts
var WECOM_SKILLS = {
  repository: "WecomTeam/wecom-cli",
  commit: "078e7e10c2c815734892d60b915f155d39e6687b",
  directory: "skills",
  exclude: [],
  license: "LICENSE",
  bytes: 2021517,
  sha256: "213495df5c3a7285cd8f6e956bea9f9be8b325315acb189774438c371e017e67"
};
var PROGRAM = "wecom-cli";
var ENTRY = fileURLToPath(new URL("../skills/wecom/SKILL.md", import.meta.url));
var STATUS_LINE = /^Status:[ \t]*(authorized|unauthorized)[ \t]*$/mu;
var BOT_LINE = /^Bot ID:[ \t]*(\S+)[ \t]*$/mu;
var AUTHORIZATION_LINK = /^\s*(https:\/\/\S+)\s*$/u;
var text = (en, zh) => ({ en, zh });
var COPY = {
  title: text("WeCom authorization", "\u4F01\u4E1A\u5FAE\u4FE1\u6388\u6743"),
  hint: text(
    "The authorization is shared with wecom-cli in this computer's terminal. Turning the plugin off does not revoke it.",
    "\u6388\u6743\u4E0E\u8FD9\u53F0\u7535\u8111\u7EC8\u7AEF\u91CC\u7684 wecom-cli \u5171\u7528\uFF1B\u5173\u95ED\u63D2\u4EF6\u4E0D\u4F1A\u89E3\u9664\u6388\u6743\u3002"
  ),
  activation: {
    title: text("Connect WeCom", "\u8FDE\u63A5\u4F01\u4E1A\u5FAE\u4FE1"),
    body: text("The WeCom plugin is on. Scan a QR code to authorize it, then use it in conversations.", "\u4F01\u4E1A\u5FAE\u4FE1\u63D2\u4EF6\u5DF2\u5F00\u542F\u3002\u626B\u7801\u6388\u6743\u540E\uFF0C\u5C31\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u4F7F\u7528\u5B83\u3002"),
    connect: text("Connect WeCom", "\u8FDE\u63A5\u4F01\u4E1A\u5FAE\u4FE1")
  }
};
var STATE_TEXT = {
  checking: text("Checking authorization", "\u6B63\u5728\u68C0\u67E5\u6388\u6743"),
  connected: text("Authorized", "\u5DF2\u6388\u6743"),
  disconnected: text("Not authorized", "\u672A\u6388\u6743"),
  unavailable: text("Cannot read authorization right now", "\u6682\u65F6\u65E0\u6CD5\u8BFB\u53D6\u6388\u6743\u72B6\u6001"),
  detailDisconnected: text(
    "Scan a QR code with WeCom to bind a smart bot. After that, you can use WeCom docs, calendar, meetings, to-dos, messages, and other features through this bot in conversations.",
    "\u7528\u4F01\u4E1A\u5FAE\u4FE1\u626B\u7801\u7ED1\u5B9A\u4E00\u4E2A\u667A\u80FD\u673A\u5668\u4EBA\u3002\u6388\u6743\u540E\uFF0C\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u901A\u8FC7\u8FD9\u4E2A\u673A\u5668\u4EBA\u4F7F\u7528\u4F01\u4E1A\u5FAE\u4FE1\u7684\u6587\u6863\u3001\u65E5\u7A0B\u3001\u4F1A\u8BAE\u3001\u5F85\u529E\u548C\u6D88\u606F\u7B49\u529F\u80FD\u3002"
  ),
  detailUnavailable: text(
    "The wecom-cli authorization could not be read. Try again later.",
    "\u6CA1\u80FD\u8BFB\u53D6 wecom-cli \u7684\u6388\u6743\u72B6\u6001\uFF0C\u53EF\u4EE5\u7A0D\u540E\u91CD\u8BD5\u3002"
  ),
  detailMissing: text(
    "The WeCom CLI or skills could not be downloaded. Check that this computer can reach the npm registry and GitHub, then retry.",
    "\u6CA1\u80FD\u4E0B\u8F7D\u4F01\u4E1A\u5FAE\u4FE1 CLI \u6216\u6280\u80FD\uFF0C\u8BF7\u786E\u8BA4\u8FD9\u53F0\u7535\u8111\u80FD\u8BBF\u95EE npm registry \u548C GitHub\uFF0C\u7136\u540E\u91CD\u8BD5\u3002"
  ),
  detailConnected: text(
    "Ask the agent to use WeCom directly in a conversation.",
    "\u53EF\u4EE5\u5728\u5BF9\u8BDD\u4E2D\u76F4\u63A5\u8BF7 Agent \u4F7F\u7528\u4F01\u4E1A\u5FAE\u4FE1\u3002"
  ),
  actionConnect: text("Connect WeCom", "\u8FDE\u63A5\u4F01\u4E1A\u5FAE\u4FE1"),
  actionRebind: text("Change bot", "\u66F4\u6362\u673A\u5668\u4EBA"),
  confirmRebind: text(
    "You will scan a QR code to bind another smart bot. It replaces the bot that wecom-cli on this computer is bound to, including the wecom-cli in your terminal.",
    "\u5C06\u91CD\u65B0\u626B\u7801\u7ED1\u5B9A\u4E00\u4E2A\u667A\u80FD\u673A\u5668\u4EBA\uFF0C\u66FF\u6362\u8FD9\u53F0\u7535\u8111\u4E0A wecom-cli \u5F53\u524D\u7ED1\u5B9A\u7684\u673A\u5668\u4EBA\uFF0C\u7EC8\u7AEF\u91CC\u7684 wecom-cli \u4E5F\u4E00\u8D77\u66F4\u6362\u3002"
  ),
  actionRetry: text("Retry", "\u91CD\u8BD5")
};
function parseAuthShow(stdout) {
  const state = STATUS_LINE.exec(stdout)?.[1];
  if (state !== "authorized" && state !== "unauthorized") return null;
  if (state === "unauthorized") return { state: "unauthorized" };
  const botId = BOT_LINE.exec(stdout)?.[1];
  return { state: "authorized", ...botId === void 0 ? {} : { botId } };
}
function present(account) {
  switch (account.state) {
    case "unchecked":
      return { phase: "checking", detail: STATE_TEXT.checking, buttons: [] };
    case "not-installed":
      return {
        phase: "unavailable",
        detail: STATE_TEXT.detailMissing,
        buttons: [{ id: "retry", action: { kind: "start", operation: "check" }, label: STATE_TEXT.actionRetry }]
      };
    case "unauthorized":
      return {
        phase: "disconnected",
        detail: STATE_TEXT.detailDisconnected,
        buttons: [{ id: "connect", action: { kind: "start", operation: "connect" }, label: STATE_TEXT.actionConnect }],
        activation: { operation: "connect" }
      };
    case "authorized":
      return {
        phase: "connected",
        detail: account.botId === void 0 ? STATE_TEXT.detailConnected : text(`Bound bot: ${account.botId}`, `\u5DF2\u7ED1\u5B9A\u673A\u5668\u4EBA\uFF1A${account.botId}`),
        buttons: [{
          id: "rebind",
          action: { kind: "start", operation: "connect" },
          label: STATE_TEXT.actionRebind,
          confirm: STATE_TEXT.confirmRebind
        }]
      };
  }
}
async function check(control) {
  const result = await control.run("auth-status", ["auth", "show"]);
  const account = result.exitCode === 0 ? parseAuthShow(result.stdout) : null;
  if (account === null) {
    throw new Error("wecom: auth show failed or printed an unknown status");
  }
  control.publish(account);
  return account;
}
async function perform(kind, control, _signal) {
  if (kind === "check") {
    await check(control);
    return;
  }
  if (kind !== "connect") throw new Error(`wecom: unsupported operation ${kind}`);
  control.stage("authorizing");
  const init = await control.run("auth-init", ["auth", "init", "--noninteractive", "--no-browser"], {
    awaitsUser: true,
    onLine: (line) => {
      const link = AUTHORIZATION_LINK.exec(line);
      if (link !== null) control.offer(link[1]);
    }
  });
  if (init.exitCode !== 0) throw new Error("wecom: auth init failed");
  control.stage("checking");
  const account = await check(control);
  if (account.state !== "authorized") throw new Error("wecom: auth init left no authorization");
}
function activate(ctx) {
  const executable = () => wecomCliExecutablePath(ctx.dataDir);
  const guides = ctx.upstreamSkills.register({
    name: "wecom",
    entry: ENTRY,
    set: WECOM_SKILLS
  });
  ctx.contributions.register("skills", {
    id: `${ctx.pluginId}:skills:wecom`,
    list: () => {
      const skill = guides.entrySkill();
      return {
        namespace: "wecom",
        ...skill === null ? {} : { skills: [skill] }
      };
    },
    describe: () => ({ name: "WeCom guides", tags: ["wecom"] })
  });
  ctx.cliAccounts.register({
    name: "wecom",
    cli: { product: "WeCom", program: PROGRAM, executable, scripts: true },
    prepare: {
      phase: "downloading",
      unprepared: { state: "not-installed" },
      ready: () => isWecomCliInstalled(executable()) && guides.installed(),
      async run(signal) {
        await ensureWecomCli({ dataDir: ctx.dataDir, signal, log: ctx.log });
        await guides.install(signal);
        ctx.contributions.refresh();
      }
    },
    account: { state: "unchecked" },
    check: "check",
    cancellable: ["downloading", "authorizing"],
    authorizationHosts: ["work.weixin.qq.com"],
    operations: () => ["check", "connect"],
    copy: COPY,
    present,
    perform
  });
}
export {
  WECOM_SKILLS,
  activate,
  parseAuthShow
};
