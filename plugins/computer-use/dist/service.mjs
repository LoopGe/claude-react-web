import { createRequire as __crwCreateRequire } from 'node:module';const require=__crwCreateRequire(import.meta.url);

// plugins/computer-use/src/service.ts
import { existsSync as existsSync2 } from "node:fs";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";

// packages/plugin-api/src/rpc.ts
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isRpcSchema(value) {
  if (!isRecord(value)) return false;
  const std = value["~standard"];
  if (isRecord(std) && typeof std.validate === "function") return true;
  return typeof value.parse === "function";
}
function defineRpc(contract) {
  if (!isRecord(contract)) throw new Error("RPC contract must be an object");
  if (typeof contract.id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(contract.id)) {
    throw new Error("RPC contract id must match [A-Za-z0-9._-]{1,64}");
  }
  if (!isRecord(contract.methods) || Object.keys(contract.methods).length === 0) {
    throw new Error(`RPC contract '${contract.id}' must declare at least one method`);
  }
  for (const [name, def] of Object.entries(contract.methods)) {
    if (!isRecord(def)) throw new Error(`RPC method '${contract.id}.${name}' must be an object`);
    if (!isRpcSchema(def.input)) throw new Error(`RPC method '${contract.id}.${name}' needs an input schema`);
    if (!isRpcSchema(def.output)) throw new Error(`RPC method '${contract.id}.${name}' needs an output schema`);
    if (def.scope !== void 0 && def.scope !== "global" && def.scope !== "session") {
      throw new Error(`RPC method '${contract.id}.${name}' scope must be 'global' or 'session'`);
    }
    if (def.timeoutMs !== void 0 && (typeof def.timeoutMs !== "number" || !Number.isFinite(def.timeoutMs))) {
      throw new Error(`RPC method '${contract.id}.${name}' timeoutMs must be a finite number`);
    }
    if (def.errors !== void 0) {
      if (!isRecord(def.errors)) throw new Error(`RPC method '${contract.id}.${name}' errors must be an object`);
      for (const [type, schema] of Object.entries(def.errors)) {
        if (!isRpcSchema(schema)) {
          throw new Error(`RPC method '${contract.id}.${name}' error '${type}' needs a data schema`);
        }
      }
    }
  }
  if (contract.events !== void 0) {
    if (!isRecord(contract.events)) throw new Error(`RPC contract '${contract.id}' events must be an object`);
    for (const [name, def] of Object.entries(contract.events)) {
      if (!isRecord(def)) throw new Error(`RPC event '${contract.id}.${name}' must be an object`);
      if (!isRpcSchema(def.data)) throw new Error(`RPC event '${contract.id}.${name}' needs a data schema`);
      if (def.scope !== void 0 && def.scope !== "global" && def.scope !== "session") {
        throw new Error(`RPC event '${contract.id}.${name}' scope must be 'global' or 'session'`);
      }
    }
  }
  return contract;
}
function rpcSchema(validate) {
  return {
    "~standard": {
      version: 1,
      vendor: "claude-react-web",
      validate(value) {
        try {
          return { value: validate(value) };
        } catch (err) {
          return { issues: [{ message: err instanceof Error ? err.message : String(err) }] };
        }
      }
    }
  };
}
function rpcParams(read) {
  return rpcSchema((value) => {
    if (!isRecord(value)) throw new Error("params must be an object");
    return read(value);
  });
}
function rpcEmptyInput() {
  return rpcSchema((value) => {
    if (value === void 0 || value === null) return void 0;
    if (isRecord(value) && Object.keys(value).length === 0) return void 0;
    throw new Error("params must be empty");
  });
}
function rpcPassthroughOutput(validate) {
  return rpcSchema(validate ?? ((value) => value));
}
function rpcOptionalString(o, key) {
  const value = o[key];
  if (value === void 0) return void 0;
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value;
}
function rpcRequiredString(o, key) {
  const value = o[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`${key} is required`);
  return value;
}
function rpcOptionalNumber(o, key) {
  const value = o[key];
  if (value === void 0) return void 0;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${key} must be a number`);
  return value;
}
function rpcOptionalStringArray(o, key) {
  const value = o[key];
  if (value === void 0) return void 0;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${key} must be an array of strings`);
  }
  return value;
}

// packages/plugin-api/src/index.ts
function definePlugin(module) {
  if (typeof module.activate !== "function") {
    throw new Error("definePlugin requires an activate(ctx) function");
  }
  return module;
}
function defineToolServer(provider) {
  if (!Array.isArray(provider.tools) || provider.tools.length === 0) {
    throw new Error("defineToolServer requires at least one tool");
  }
  const names = /* @__PURE__ */ new Set();
  for (const tool of provider.tools) {
    if (names.has(tool.name)) throw new Error(`duplicate tool '${tool.name}'`);
    names.add(tool.name);
  }
  return provider;
}

// plugins/computer-use/src/computer-use-service.ts
import { existsSync, statSync } from "node:fs";

// plugins/computer-use/src/helper-client.ts
import { spawn } from "node:child_process";
var PROTOCOL_VERSION = 1;
var FRAME_HEADER_BYTES = 4;
var MAX_REQUEST_BYTES = 1024 * 1024;
var MIN_RESPONSE_BYTES = 64 * 1024;
var DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
var DEFAULT_MAX_SCREENSHOT_BYTES = 4718592;
var DEFAULT_MAX_IMAGE_SIDE = 2e3;
var READ_ONLY_METHODS = /* @__PURE__ */ new Set(["ping", "listWindows", "observe", "screenshot", "appIcon"]);
var utf8Decoder = new TextDecoder("utf-8", { fatal: true });
var DEFAULT_HELPER_TIMEOUTS = {
  hello: 5e3,
  ping: 3e3,
  listWindows: 1e4,
  appIcon: 5e3,
  observe: 15e3,
  screenshot: 1e4,
  activateWindow: 5e3,
  launchApp: 1e4,
  click: 5e3,
  drag: 1e4,
  scroll: 5e3,
  typeText: 15e3,
  pressKey: 5e3,
  invokeElement: 1e4,
  setValue: 1e4,
  showWindow: 3e3,
  mouseMove: 3e3,
  toggleMouse: 2e3,
  sendKeyEvent: 2e3,
  releaseHeld: 2e3,
  listActions: 3e3,
  performAction: 1e4,
  selectText: 1e4,
  streamStart: 5e3,
  streamFrame: 3e3,
  streamStop: 2e3,
  overlayShow: 3e3,
  overlayClear: 2e3,
  shutdown: 2e3
};
var CuaHelperError = class extends Error {
  code;
  details;
  constructor(code, message, details) {
    super(message);
    this.name = "CuaHelperError";
    this.code = code;
    this.details = details;
  }
};
function toHelperError(value, fallbackCode, fallbackMessage) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value;
    const code = typeof record.code === "string" && record.code.length > 0 ? record.code : fallbackCode;
    const message = typeof record.message === "string" && record.message.length > 0 ? record.message : fallbackMessage;
    return new CuaHelperError(code, message, record.details);
  }
  return new CuaHelperError(fallbackCode, fallbackMessage);
}
function asRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value;
}
function requireRecordField(record, key, what) {
  const value = asRecord(record[key]);
  if (!value) throw new CuaHelperError("PROTOCOL_ERROR", `Helper hello response has an invalid ${what}`);
  return value;
}
function requireNumberField(record, key, what) {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new CuaHelperError("PROTOCOL_ERROR", `Helper hello response has an invalid ${what}`);
  }
  return value;
}
function requirePositiveNumberField(record, key, what) {
  const value = requireNumberField(record, key, what);
  if (value <= 0) throw new CuaHelperError("PROTOCOL_ERROR", `Helper hello response has an invalid ${what}`);
  return value;
}
function requireStringField(record, key, what) {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new CuaHelperError("PROTOCOL_ERROR", `Helper hello response has an invalid ${what}`);
  }
  return value;
}
function requireBooleanField(record, key, what) {
  const value = record[key];
  if (typeof value !== "boolean") throw new CuaHelperError("PROTOCOL_ERROR", `Helper hello response has an invalid ${what}`);
  return value;
}
function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}
function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}
function parseStreamCapabilities(value) {
  const record = asRecord(value);
  if (!record || typeof record.supported !== "boolean") return void 0;
  return {
    supported: record.supported,
    maxFps: finiteNonNegative(record.maxFps),
    maxSide: finiteNonNegative(record.maxSide),
    maxFrameBytes: finiteNonNegative(record.maxFrameBytes),
    formats: stringList(record.formats),
    targets: stringList(record.targets)
  };
}
function parseOverlayCapabilities(value) {
  const record = asRecord(value);
  if (!record || typeof record.supported !== "boolean") return void 0;
  return {
    supported: record.supported,
    kinds: stringList(record.kinds),
    maxElements: finiteNonNegative(record.maxElements),
    maxTextLength: finiteNonNegative(record.maxTextLength),
    maxTtlMs: finiteNonNegative(record.maxTtlMs),
    captureExcluded: record.captureExcluded === true
  };
}
function parseInputExtras(value) {
  const record = asRecord(value);
  if (!record) return void 0;
  const keys = ["mouseMove", "toggleMouse", "keyEvent", "holdMs", "relative", "show"];
  if (!keys.some((key) => typeof record[key] === "boolean")) return void 0;
  return {
    mouseMove: record.mouseMove === true,
    toggleMouse: record.toggleMouse === true,
    keyEvent: record.keyEvent === true,
    holdMs: record.holdMs === true,
    relative: record.relative === true,
    show: record.show === true
  };
}
function parseUiaExtras(value) {
  const record = asRecord(value);
  if (!record) return void 0;
  if (typeof record.diff !== "boolean" && typeof record.actions !== "boolean") return void 0;
  return { diff: record.diff === true, actions: record.actions === true };
}
function parseMonitorInfo(value) {
  const record = asRecord(value);
  if (!record) return null;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  if (typeof record.deviceName !== "string") return null;
  const bounds = asRecord(record.bounds);
  if (!bounds) return null;
  const x = bounds.x;
  const y = bounds.y;
  const width = bounds.width;
  const height = bounds.height;
  if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y) || typeof width !== "number" || !Number.isFinite(width) || typeof height !== "number" || !Number.isFinite(height)) return null;
  if (typeof record.dpi !== "number" || !Number.isFinite(record.dpi)) return null;
  if (typeof record.scale !== "number" || !Number.isFinite(record.scale) || record.scale <= 0) return null;
  if (typeof record.primary !== "boolean") return null;
  return {
    id: record.id,
    deviceName: record.deviceName,
    bounds: { x, y, width, height },
    dpi: record.dpi,
    scale: record.scale,
    primary: record.primary
  };
}
function encodeFrame(value) {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  if (payload.length === 0) throw new CuaHelperError("INVALID_REQUEST", "Cannot encode an empty frame");
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload], FRAME_HEADER_BYTES + payload.length);
}
var FrameDecoder = class {
  constructor(maxFrameBytes) {
    this.maxFrameBytes = maxFrameBytes;
  }
  chunks = [];
  buffered = 0;
  push(chunk) {
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.buffered += chunk.length;
    }
    const frames = [];
    for (; ; ) {
      if (this.buffered < FRAME_HEADER_BYTES) break;
      const header = this.peek(FRAME_HEADER_BYTES);
      const length = header.readUInt32LE(0);
      if (length === 0) throw new CuaHelperError("PROTOCOL_ERROR", "Helper sent an empty frame");
      if (length > this.maxFrameBytes) {
        throw new CuaHelperError(
          "FRAME_TOO_LARGE",
          `Helper frame of ${length} bytes exceeds the ${this.maxFrameBytes}-byte limit`
        );
      }
      if (this.buffered < FRAME_HEADER_BYTES + length) break;
      const frame = this.take(FRAME_HEADER_BYTES + length);
      const payload = frame.subarray(FRAME_HEADER_BYTES);
      let text;
      try {
        text = utf8Decoder.decode(payload);
      } catch {
        throw new CuaHelperError("PROTOCOL_ERROR", "Helper sent invalid UTF-8");
      }
      try {
        frames.push(JSON.parse(text));
      } catch {
        throw new CuaHelperError("PROTOCOL_ERROR", "Helper sent invalid JSON");
      }
    }
    return frames;
  }
  peek(count) {
    const first = this.chunks[0];
    if (first.length >= count) return first;
    const head = Buffer.allocUnsafe(count);
    let offset = 0;
    for (const chunk of this.chunks) {
      const take = Math.min(chunk.length, count - offset);
      chunk.copy(head, offset, 0, take);
      offset += take;
      if (offset === count) break;
    }
    return head;
  }
  take(count) {
    const first = this.chunks[0];
    if (first.length === count) {
      this.chunks.shift();
      this.buffered -= count;
      return first;
    }
    if (first.length > count) {
      const out2 = first.subarray(0, count);
      this.chunks[0] = first.subarray(count);
      this.buffered -= count;
      return out2;
    }
    const out = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count) {
      const chunk = this.chunks[0];
      const take = Math.min(chunk.length, count - offset);
      chunk.copy(out, offset, 0, take);
      offset += take;
      if (take === chunk.length) this.chunks.shift();
      else this.chunks[0] = chunk.subarray(take);
    }
    this.buffered -= count;
    return out;
  }
};
function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}
var CuaHelperClient = class {
  executablePath;
  args;
  env;
  cwd;
  platform;
  timeouts;
  maxResponseBytes;
  maxScreenshotBytes;
  maxImageSide;
  cancelGraceMs;
  shutdownGraceMs;
  parentPid;
  onDiagnostic;
  child = null;
  decoder = null;
  helperInfo = null;
  starting = null;
  pending = /* @__PURE__ */ new Map();
  nextId = 1;
  queueTail = Promise.resolve();
  disposed = false;
  shutdownPromise = null;
  stderrRemainder = "";
  constructor(options) {
    this.executablePath = options.executablePath;
    this.args = options.args ?? [];
    this.env = options.env ?? process.env;
    this.cwd = options.cwd;
    this.platform = options.platform ?? process.platform;
    const timeouts = { ...DEFAULT_HELPER_TIMEOUTS };
    for (const [method, value] of Object.entries(options.timeouts ?? {})) {
      if (typeof value === "number") timeouts[method] = value;
    }
    this.timeouts = timeouts;
    const requestedResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxResponseBytes = Number.isFinite(requestedResponseBytes) ? Math.min(DEFAULT_MAX_RESPONSE_BYTES, Math.max(MIN_RESPONSE_BYTES, Math.trunc(requestedResponseBytes))) : DEFAULT_MAX_RESPONSE_BYTES;
    this.maxScreenshotBytes = options.maxScreenshotBytes ?? DEFAULT_MAX_SCREENSHOT_BYTES;
    this.maxImageSide = options.maxImageSide ?? DEFAULT_MAX_IMAGE_SIDE;
    this.cancelGraceMs = options.cancelGraceMs ?? 1e3;
    this.shutdownGraceMs = options.shutdownGraceMs ?? 1500;
    this.parentPid = options.parentPid ?? process.pid;
    this.onDiagnostic = options.onDiagnostic;
  }
  get info() {
    return this.helperInfo;
  }
  get running() {
    return this.child !== null && this.child.exitCode === null;
  }
  get platformSupported() {
    return this.platform === "win32";
  }
  async start() {
    if (this.disposed) throw new CuaHelperError("HELPER_DISPOSED", "The CUA helper client has been disposed");
    return this.ensureStarted();
  }
  async call(method, params = {}, options = {}) {
    if (this.disposed) throw new CuaHelperError("HELPER_DISPOSED", "The CUA helper client has been disposed");
    if (options.signal?.aborted) throw new CuaHelperError("CANCELLED", "Request cancelled");
    if (options.retryOnExit && !READ_ONLY_METHODS.has(method)) {
      throw new CuaHelperError("INVALID_ARGUMENT", `retryOnExit is only valid for read-only methods (got ${method})`);
    }
    const attempts = options.retryOnExit ? 2 : 1;
    const run = async () => {
      let lastError;
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          return await this.runOnce(method, params, options);
        } catch (error) {
          lastError = error;
          if (attempt + 1 < attempts && error instanceof CuaHelperError && error.code === "HELPER_EXITED") continue;
          throw error;
        }
      }
      throw lastError instanceof Error ? lastError : new CuaHelperError("HELPER_EXITED", "Helper exited");
    };
    return this.enqueue(run, options.signal);
  }
  async dispose() {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.disposed = true;
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    this.shutdownPromise = (async () => {
      const timeoutMs = this.timeouts.shutdown ?? 2e3;
      let timer;
      try {
        await Promise.race([
          this.sendRequest("shutdown", {}, timeoutMs).catch(() => void 0),
          new Promise((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          })
        ]);
      } catch {
      } finally {
        if (timer) clearTimeout(timer);
      }
      const exited = await waitForExit(child, this.shutdownGraceMs);
      if (!exited) {
        try {
          child.stdin.destroy();
        } catch {
        }
        try {
          child.kill();
        } catch {
        }
        await waitForExit(child, 500);
      }
    })();
    return this.shutdownPromise;
  }
  timeoutFor(method) {
    return this.timeouts[method] ?? 1e4;
  }
  enqueue(task, signal) {
    if (signal?.aborted) return Promise.reject(new CuaHelperError("CANCELLED", "Request cancelled"));
    const slot = this.queueTail.then(() => {
      if (this.disposed) throw new CuaHelperError("HELPER_DISPOSED", "The CUA helper client has been disposed");
      if (signal?.aborted) throw new CuaHelperError("CANCELLED", "Request cancelled");
      return task();
    });
    this.queueTail = slot.then(() => void 0, () => void 0);
    if (!signal) return slot;
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(new CuaHelperError("CANCELLED", "Request cancelled"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      slot.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(error);
        }
      );
    });
  }
  async runOnce(method, params, options) {
    const signal = options.signal;
    await this.ensureStarted(signal);
    if (signal?.aborted) throw new CuaHelperError("CANCELLED", "Request cancelled");
    return this.sendRequest(method, params, options.timeoutMs ?? this.timeoutFor(method), signal);
  }
  ensureStarted(signal) {
    if (this.helperInfo && this.child && this.child.exitCode === null) return Promise.resolve(this.helperInfo);
    if (this.starting) return this.starting;
    const startPromise = this.startInternal(signal).finally(() => {
      if (this.starting === startPromise) this.starting = null;
    });
    this.starting = startPromise;
    return startPromise;
  }
  async startInternal(signal) {
    if (this.disposed) throw new CuaHelperError("HELPER_DISPOSED", "The CUA helper client has been disposed");
    if (!this.platformSupported) {
      throw new CuaHelperError("UNSUPPORTED", "The Windows CUA helper can only run on Windows");
    }
    let child;
    try {
      child = spawn(this.executablePath, this.args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: this.env,
        cwd: this.cwd
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CuaHelperError("HELPER_SPAWN_FAILED", `Failed to start helper: ${message}`);
    }
    this.child = child;
    this.decoder = new FrameDecoder(this.maxResponseBytes);
    this.helperInfo = null;
    this.stderrRemainder = "";
    this.attachChild(child);
    try {
      const raw = await this.sendRequest(
        "hello",
        {
          protocol: PROTOCOL_VERSION,
          parentPid: this.parentPid,
          maxResponseBytes: this.maxResponseBytes,
          maxScreenshotBytes: this.maxScreenshotBytes,
          maxImageSide: this.maxImageSide
        },
        this.timeoutFor("hello"),
        signal
      );
      const info = this.parseHello(raw, child.pid);
      this.helperInfo = info;
      return info;
    } catch (error) {
      const code = error instanceof CuaHelperError ? error.code : "HELPER_EXITED";
      const message = error instanceof Error ? error.message : "Helper handshake failed";
      this.dropChild(child, code, message);
      try {
        child.kill();
      } catch {
      }
      throw error;
    }
  }
  parseHello(raw, childPid) {
    const hello = asRecord(raw);
    if (!hello) throw new CuaHelperError("PROTOCOL_ERROR", "Helper hello response must be an object");
    const protocol = requireNumberField(hello, "protocol", "protocol");
    if (protocol !== PROTOCOL_VERSION) {
      throw new CuaHelperError(
        "PROTOCOL_MISMATCH",
        `Helper protocol ${protocol} does not match the required protocol ${PROTOCOL_VERSION}`
      );
    }
    const name = requireStringField(hello, "name", "name");
    const helperVersion = requireStringField(hello, "helperVersion", "helperVersion");
    const pid = requireNumberField(hello, "pid", "pid");
    if (!Number.isInteger(pid) || pid <= 0) throw new CuaHelperError("PROTOCOL_ERROR", "Helper hello pid must be a positive integer");
    if (childPid !== void 0 && pid !== childPid) {
      throw new CuaHelperError("PROTOCOL_ERROR", `Helper hello pid ${pid} does not match the spawned process ${childPid}`);
    }
    const arch = requireStringField(hello, "arch", "arch");
    const osBuild = requirePositiveNumberField(hello, "osBuild", "osBuild");
    const capabilities = requireRecordField(hello, "capabilities", "capabilities");
    const limits = requireRecordField(hello, "limits", "limits");
    const captureBackends = asRecord(capabilities.captureBackends);
    const metadata = asRecord(capabilities.metadata);
    const stream = parseStreamCapabilities(capabilities.stream);
    const overlay = parseOverlayCapabilities(capabilities.overlay);
    const inputExtras = parseInputExtras(capabilities.inputExtras);
    const uiaExtras = parseUiaExtras(capabilities.uiaExtras);
    const environment = asRecord(hello.environment);
    const displays = environment && Array.isArray(environment.displays) ? environment.displays.map((item) => parseMonitorInfo(item)).filter((item) => item !== null) : void 0;
    return {
      protocol,
      name,
      helperVersion,
      pid,
      arch,
      osBuild,
      capabilities: {
        interactiveDesktop: requireBooleanField(capabilities, "interactiveDesktop", "capabilities.interactiveDesktop"),
        uia: requireBooleanField(capabilities, "uia", "capabilities.uia"),
        capture: requireStringField(capabilities, "capture", "capabilities.capture"),
        input: requireStringField(capabilities, "input", "capabilities.input"),
        ...typeof capabilities.windowMetadata === "boolean" ? { windowMetadata: capabilities.windowMetadata } : {},
        ...typeof captureBackends?.wgc === "boolean" || typeof captureBackends?.printWindow === "boolean" ? {
          captureBackends: {
            ...typeof captureBackends.wgc === "boolean" ? { wgc: captureBackends.wgc } : {},
            ...typeof captureBackends.printWindow === "boolean" ? { printWindow: captureBackends.printWindow } : {}
          }
        } : {},
        ...Array.isArray(capabilities.uiaPatterns) ? { uiaPatterns: capabilities.uiaPatterns.filter((item) => typeof item === "string") } : {},
        ...typeof capabilities.inputForegroundOnly === "boolean" ? { inputForegroundOnly: capabilities.inputForegroundOnly } : {},
        ...typeof metadata?.aumid === "boolean" || typeof metadata?.packageFamily === "boolean" || typeof metadata?.ownerWindow === "boolean" ? {
          metadata: {
            ...typeof metadata.aumid === "boolean" ? { aumid: metadata.aumid } : {},
            ...typeof metadata.packageFamily === "boolean" ? { packageFamily: metadata.packageFamily } : {},
            ...typeof metadata.ownerWindow === "boolean" ? { ownerWindow: metadata.ownerWindow } : {}
          }
        } : {},
        ...typeof capabilities.dpiAwareness === "string" && capabilities.dpiAwareness.length > 0 ? { dpiAwareness: capabilities.dpiAwareness } : {},
        ...Array.isArray(capabilities.inputModes) ? { inputModes: capabilities.inputModes.filter((item) => typeof item === "string") } : {},
        ...stream ? { stream } : {},
        ...overlay ? { overlay } : {},
        ...inputExtras ? { inputExtras } : {},
        ...uiaExtras ? { uiaExtras } : {}
      },
      ...environment ? {
        environment: {
          ...typeof environment.sessionId === "number" && Number.isFinite(environment.sessionId) ? { sessionId: environment.sessionId } : {},
          ...typeof environment.integrity === "string" ? { integrity: environment.integrity } : {},
          ...typeof environment.elevated === "boolean" ? { elevated: environment.elevated } : {},
          ...typeof environment.interactiveDesktop === "boolean" ? { interactiveDesktop: environment.interactiveDesktop } : {},
          ...typeof environment.monitors === "number" && Number.isFinite(environment.monitors) ? { monitors: environment.monitors } : {},
          ...typeof environment.primaryDpi === "number" && Number.isFinite(environment.primaryDpi) ? { primaryDpi: environment.primaryDpi } : {},
          ...typeof environment.mixedDpi === "boolean" ? { mixedDpi: environment.mixedDpi } : {},
          ...Array.isArray(environment.monitorScales) ? {
            monitorScales: environment.monitorScales.filter(
              (item) => typeof item === "number" && Number.isFinite(item)
            )
          } : {},
          ...displays ? { displays } : {}
        }
      } : {},
      limits: {
        maxRequestBytes: requirePositiveNumberField(limits, "maxRequestBytes", "limits.maxRequestBytes"),
        maxResponseBytes: requirePositiveNumberField(limits, "maxResponseBytes", "limits.maxResponseBytes"),
        maxScreenshotBytes: requirePositiveNumberField(limits, "maxScreenshotBytes", "limits.maxScreenshotBytes"),
        maxImageSide: requirePositiveNumberField(limits, "maxImageSide", "limits.maxImageSide")
      }
    };
  }
  attachChild(child) {
    child.stdout.on("data", (chunk) => {
      if (this.child !== child || !this.decoder) return;
      let frames;
      try {
        frames = this.decoder.push(chunk);
      } catch (error) {
        const code = error instanceof CuaHelperError ? error.code : "PROTOCOL_ERROR";
        const message = error instanceof Error ? error.message : String(error);
        this.failProtocol(child, code, message);
        return;
      }
      for (const frame of frames) {
        if (this.child !== child) break;
        this.handleFrame(child, frame);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (this.child !== child) return;
      this.stderrRemainder += chunk;
      const lines = this.stderrRemainder.split(/\r?\n/);
      this.stderrRemainder = lines.pop() ?? "";
      if (this.stderrRemainder.length > 4096) this.stderrRemainder = this.stderrRemainder.slice(-4096);
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) this.onDiagnostic?.(trimmed);
      }
    });
    child.stdin.on("error", (error) => {
      this.handleChildGone(child, "HELPER_EXITED", `Helper stdin failed: ${error.message}`);
    });
    child.on("error", (error) => {
      this.handleChildGone(child, "HELPER_SPAWN_FAILED", `Failed to start helper: ${error.message}`);
    });
    child.on("close", (code, signal) => {
      const suffix = signal ? `, signal ${signal}` : "";
      this.handleChildGone(child, "HELPER_EXITED", `Helper exited (code ${code ?? "null"}${suffix})`);
    });
  }
  handleFrame(child, frame) {
    const record = asRecord(frame);
    if (!record) {
      this.failProtocol(child, "PROTOCOL_ERROR", "Helper sent a non-object frame");
      return;
    }
    if (typeof record.ok !== "boolean") {
      this.failProtocol(child, "PROTOCOL_ERROR", "Helper frame is missing ok");
      return;
    }
    const rawId = record.id;
    if (rawId === null) {
      if (record.ok === false) {
        this.rejectAllPending(toHelperError(record.error, "PROTOCOL_ERROR", "Helper rejected the request"));
      } else {
        this.failProtocol(child, "PROTOCOL_ERROR", "Helper sent a response without an id");
      }
      return;
    }
    if (typeof rawId !== "number" || !Number.isFinite(rawId)) {
      this.failProtocol(child, "PROTOCOL_ERROR", "Helper frame has an invalid id");
      return;
    }
    const pending = this.pending.get(rawId);
    if (!pending) {
      this.failProtocol(child, "PROTOCOL_ERROR", `Helper replied to unknown request ${rawId}`);
      return;
    }
    if (record.ok) pending.resolve(record.result);
    else pending.reject(toHelperError(record.error, "INTERNAL", "Helper request failed"));
  }
  failProtocol(child, code, message) {
    this.dropChild(child, code, message);
    try {
      child.kill();
    } catch {
    }
  }
  handleChildGone(child, code, message) {
    this.dropChild(child, code, message);
    try {
      child.kill();
    } catch {
    }
  }
  dropChild(child, code, message) {
    if (this.child !== child) return;
    this.child = null;
    this.decoder = null;
    this.helperInfo = null;
    this.rejectAllPending(new CuaHelperError(code, message));
  }
  rejectAllPending(error) {
    if (this.pending.size === 0) return;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) entry.reject(error);
  }
  sendRequest(method, params, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      const child = this.child;
      if (!child || child.exitCode !== null) {
        reject(new CuaHelperError("HELPER_EXITED", "Helper is not running"));
        return;
      }
      if (signal?.aborted) {
        reject(new CuaHelperError("CANCELLED", "Request cancelled"));
        return;
      }
      const id = this.nextId++;
      let encoded;
      try {
        encoded = encodeFrame({ id, method, params });
      } catch (error) {
        reject(new CuaHelperError("INVALID_REQUEST", error instanceof Error ? error.message : String(error)));
        return;
      }
      if (encoded.length > MAX_REQUEST_BYTES + FRAME_HEADER_BYTES) {
        reject(new CuaHelperError("INVALID_REQUEST", "Request exceeds the 1 MiB helper request limit"));
        return;
      }
      let settled = false;
      let aborted = false;
      let timedOut = false;
      let cancelSent = false;
      let timer = null;
      let graceTimer;
      let abortListener;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        if (signal && abortListener) signal.removeEventListener("abort", abortListener);
        this.pending.delete(id);
      };
      const terminate = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
        this.dropChild(child, error.code, error.message);
        try {
          child.kill();
        } catch {
        }
      };
      const sendCancel = () => {
        if (cancelSent) return;
        cancelSent = true;
        try {
          if (child.stdin.writable) child.stdin.write(encodeFrame({ kind: "cancel", id }));
        } catch {
        }
        graceTimer = setTimeout(() => {
          if (settled) return;
          const error = aborted ? new CuaHelperError("CANCELLED", "Request cancelled") : new CuaHelperError("HELPER_HUNG", `Helper did not settle ${method} after cancellation`);
          terminate(error);
        }, this.cancelGraceMs);
      };
      const settleValue = (value) => {
        if (settled) return;
        if (aborted) {
          settled = true;
          cleanup();
          reject(new CuaHelperError("CANCELLED", "Request cancelled"));
          return;
        }
        if (timedOut) {
          settled = true;
          cleanup();
          reject(new CuaHelperError("HELPER_HUNG", `Helper did not respond to ${method} within ${timeoutMs} ms`));
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      };
      const settleError = (error) => {
        if (settled) return;
        if (aborted) {
          settled = true;
          cleanup();
          reject(new CuaHelperError("CANCELLED", "Request cancelled"));
          return;
        }
        if (timedOut) {
          settled = true;
          cleanup();
          reject(new CuaHelperError("HELPER_HUNG", `Helper did not respond to ${method} within ${timeoutMs} ms`));
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      };
      this.pending.set(id, { resolve: settleValue, reject: settleError });
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        sendCancel();
      }, timeoutMs);
      if (signal) {
        abortListener = () => {
          if (settled) return;
          aborted = true;
          sendCancel();
        };
        signal.addEventListener("abort", abortListener, { once: true });
      }
      try {
        child.stdin.write(encoded);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        terminate(new CuaHelperError("HELPER_EXITED", `Failed to write to helper: ${message}`));
      }
    });
  }
};

// plugins/computer-use/src/app-identity.ts
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { win32 } from "node:path";
var ATTR_AUMID = "windows.aumid";
var ATTR_PACKAGE_FAMILY = "windows.packageFamily";
var ATTR_EXECUTABLE_PATH = "windows.executablePath";
function displayNameFromProcess(processName, executablePath) {
  const candidate = (processName ?? "").trim() || (executablePath ? win32.basename(executablePath.trim()) : "");
  if (!candidate) return "Unknown application";
  return candidate.replace(/\.exe$/i, "");
}
function canonicalExecutablePath(executablePath) {
  let resolved = executablePath.trim();
  try {
    resolved = realpathSync.native(resolved);
  } catch {
  }
  return win32.normalize(resolved).replace(/[\\/]+$/, "").toLowerCase();
}
function normalizeAumid(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}
function normalizePackageFamily(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}
function addAttribute(target, key, value) {
  if (value.length === 0) return;
  const values = target[key] ?? [];
  if (!values.includes(value)) values.push(value);
  target[key] = values;
}
function attributesFor(canonicalPath, aumid, packageFamily) {
  const attributes = {};
  if (aumid.length > 0) addAttribute(attributes, ATTR_AUMID, aumid);
  if (packageFamily.length > 0) addAttribute(attributes, ATTR_PACKAGE_FAMILY, packageFamily);
  if (canonicalPath) addAttribute(attributes, ATTR_EXECUTABLE_PATH, canonicalPath);
  return Object.keys(attributes).length > 0 ? attributes : void 0;
}
function normalizeAttributes(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return void 0;
  const attributes = {};
  for (const [rawKey, rawValues] of Object.entries(input)) {
    if (typeof rawKey !== "string" || rawKey.trim() === "" || !Array.isArray(rawValues)) continue;
    for (const rawValue of rawValues) {
      if (typeof rawValue !== "string") continue;
      if (rawKey === ATTR_AUMID) addAttribute(attributes, rawKey, normalizeAumid(rawValue));
      else if (rawKey === ATTR_PACKAGE_FAMILY) addAttribute(attributes, rawKey, normalizePackageFamily(rawValue));
      else if (rawKey === ATTR_EXECUTABLE_PATH) {
        const trimmed = rawValue.trim();
        if (trimmed !== "") addAttribute(attributes, rawKey, canonicalExecutablePath(trimmed));
      } else {
        addAttribute(attributes, rawKey, rawValue.trim());
      }
    }
  }
  return Object.keys(attributes).length > 0 ? attributes : void 0;
}
function mergeAttributes(current, incoming) {
  const merged = {};
  for (const source of [current, incoming]) {
    if (!source) continue;
    for (const [key, values] of Object.entries(source)) {
      for (const value of values) addAttribute(merged, key, value);
    }
  }
  return Object.keys(merged).length > 0 ? merged : void 0;
}
var MATCHING_ATTRIBUTE_KEYS = /* @__PURE__ */ new Set([ATTR_AUMID, ATTR_EXECUTABLE_PATH]);
function sharesMatchingAttributes(a, b) {
  if (!a || !b) return false;
  for (const [key, values] of Object.entries(a)) {
    if (!MATCHING_ATTRIBUTE_KEYS.has(key)) continue;
    const other = b[key];
    if (other && values.some((value) => other.includes(value))) return true;
  }
  return false;
}
function attributesOf(source) {
  const normalized = normalizeAttributes(source.attributes);
  if (normalized && Object.keys(normalized).length > 0) return normalized;
  const path = typeof source.executablePath === "string" ? source.executablePath.trim() : "";
  if (path === "") return void 0;
  const attributes = {};
  addAttribute(attributes, ATTR_EXECUTABLE_PATH, canonicalExecutablePath(path));
  return attributes;
}
function matchingAttributeTokens(attributes) {
  if (!attributes) return [];
  const tokens = [];
  for (const [key, values] of Object.entries(attributes)) {
    if (!MATCHING_ATTRIBUTE_KEYS.has(key)) continue;
    for (const value of values) tokens.push(`${key}\0${value}`);
  }
  return tokens;
}
function isFrameHostExecutable(executablePath) {
  const path = (executablePath ?? "").trim();
  return path !== "" && win32.basename(path).toLowerCase() === "applicationframehost.exe";
}
function displayNameForAumid(aumid, processName, executablePath) {
  const process2 = (processName ?? "").trim();
  if (process2 !== "" && process2.toLowerCase() !== "applicationframehost.exe") {
    return displayNameFromProcess(process2, executablePath);
  }
  const pathBase = executablePath ? win32.basename(executablePath) : "";
  if (process2 === "" && pathBase !== "" && pathBase.toLowerCase() !== "applicationframehost.exe") {
    return displayNameFromProcess(void 0, executablePath);
  }
  const packagePart = aumid.split("!")[0] ?? "";
  const packageId = packagePart.split("_")[0] ?? "";
  if (packageId.length > 0) return packageId;
  return displayNameFromProcess(processName, executablePath);
}
function executableAppIdentity(executablePath, nameHint, packageFamilyName) {
  const canonical = canonicalExecutablePath(executablePath);
  return {
    id: createHash("sha256").update(`windows-exe\0${canonical}`).digest("hex"),
    name: displayNameFromProcess(nameHint, executablePath),
    executablePath: executablePath.trim(),
    attributes: attributesFor(canonical, "", normalizePackageFamily(packageFamilyName))
  };
}
function aumidAppIdentity(aumid, options = {}) {
  const rawAumid = typeof aumid === "string" ? aumid.trim() : "";
  const normalizedAumid = normalizeAumid(aumid);
  if (normalizedAumid.length === 0) throw new Error("AUMID is required");
  const executablePath = (options.executablePath ?? "").trim();
  const isFrameHost = (options.nameHint ?? "").trim().toLowerCase() === "applicationframehost.exe" || isFrameHostExecutable(executablePath);
  const canonical = executablePath.length > 0 && !isFrameHost ? canonicalExecutablePath(executablePath) : null;
  let packageFamily = normalizePackageFamily(options.packageFamilyName);
  if (packageFamily === "") {
    const separator = normalizedAumid.indexOf("!");
    if (separator > 0) packageFamily = normalizePackageFamily(normalizedAumid.slice(0, separator));
  }
  return {
    id: createHash("sha256").update(`windows-aumid\0${normalizedAumid}`).digest("hex"),
    name: displayNameForAumid(rawAumid, options.nameHint, executablePath),
    ...executablePath.length > 0 ? { executablePath } : {},
    attributes: attributesFor(canonical, normalizedAumid, packageFamily)
  };
}
function weakProcessAppIdentity(processName) {
  const normalized = processName.trim().toLowerCase();
  return {
    id: createHash("sha256").update(`windows-process\0${normalized}`).digest("hex"),
    name: displayNameFromProcess(processName),
    weak: true
  };
}
function appIdentityFromProcess(source) {
  const aumid = normalizeAumid(source.aumid);
  const executablePath = typeof source.executablePath === "string" ? source.executablePath.trim() : "";
  const processName = typeof source.processName === "string" ? source.processName.trim() : "";
  if (aumid.length > 0) {
    return aumidAppIdentity(typeof source.aumid === "string" ? source.aumid : aumid, {
      nameHint: source.processName,
      ...executablePath.length > 0 ? { executablePath } : {},
      ...source.packageFamilyName ? { packageFamilyName: source.packageFamilyName } : {}
    });
  }
  if (isFrameHostExecutable(executablePath) || processName.toLowerCase() === "applicationframehost.exe") {
    return null;
  }
  if (executablePath.length > 0) {
    return executableAppIdentity(executablePath, source.processName, source.packageFamilyName);
  }
  if (processName.length > 0) return weakProcessAppIdentity(processName);
  return null;
}
function appIdentityFromPath(executablePath) {
  return executableAppIdentity(executablePath);
}

// plugins/computer-use/src/command-utils.ts
function paramsOf(context) {
  const value = context !== null && typeof context === "object" ? context.params : void 0;
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function requireString(params, key) {
  const value = params[key];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${key} is required`);
  return value.trim();
}
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
function textNotification(invocationId, data, level = "info") {
  return {
    type: "notification",
    invocationId,
    level,
    content: { kind: "text", text: JSON.stringify(data) }
  };
}
function jsonCommand(fn) {
  return async (context) => {
    try {
      return textNotification(context.invocationId, await fn(paramsOf(context), context));
    } catch (error) {
      return textNotification(context.invocationId, { error: messageOf(error) }, "error");
    }
  };
}

// plugins/computer-use/src/app-permissions.ts
var PERMISSIONS_STORAGE_KEY = "permissions.v1";
var MAX_AUDIT_ENTRIES = 100;
var SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1e3;
var MAX_SESSIONS_PER_APP = 200;
var SCREEN_CAPTURE_IDENTITY = {
  id: "screen-capture",
  name: "Screen capture (all monitors)"
};
var AUDIT_ACTIONS = /* @__PURE__ */ new Set([
  "allow-session",
  "allow-always",
  "deny",
  "deny-always",
  "revoke-always",
  "clear-denied",
  "revoke-session"
]);
function emptyDoc() {
  return { version: 1, apps: {}, audit: [] };
}
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function cloneDoc(doc) {
  return JSON.parse(JSON.stringify(doc));
}
function parseDoc(value) {
  if (!isRecord2(value) || value.version !== 1 || !isRecord2(value.apps)) return emptyDoc();
  const doc = emptyDoc();
  for (const [id, raw] of Object.entries(value.apps)) {
    if (!isRecord2(raw) || typeof raw.name !== "string" || raw.name.trim() === "") continue;
    const sessions = {};
    if (isRecord2(raw.sessions)) {
      for (const [sessionId, entry] of Object.entries(raw.sessions)) {
        if (!isRecord2(entry) || typeof entry.revision !== "number" || !Number.isFinite(entry.revision)) continue;
        sessions[sessionId] = {
          revision: Math.max(0, Math.trunc(entry.revision)),
          decidedAt: typeof entry.decidedAt === "number" && Number.isFinite(entry.decidedAt) ? entry.decidedAt : 0
        };
      }
    }
    const alwaysDeny = raw.alwaysDeny === true;
    const attributes = normalizeAttributes(raw.attributes);
    doc.apps[id] = {
      id,
      name: raw.name,
      ...typeof raw.executablePath === "string" && raw.executablePath.length > 0 ? { executablePath: raw.executablePath } : {},
      ...raw.weak === true ? { weak: true } : {},
      ...attributes ? { attributes } : {},
      revoked: typeof raw.revoked === "number" && Number.isFinite(raw.revoked) ? Math.max(0, Math.trunc(raw.revoked)) : 0,
      always: raw.always === true && !alwaysDeny,
      alwaysDeny,
      sessions
    };
  }
  if (Array.isArray(value.audit)) {
    for (const raw of value.audit) {
      if (!isRecord2(raw)) continue;
      if (typeof raw.appId !== "string" || typeof raw.appName !== "string") continue;
      if (typeof raw.action !== "string" || !AUDIT_ACTIONS.has(raw.action)) continue;
      doc.audit.push({
        ts: typeof raw.ts === "number" && Number.isFinite(raw.ts) ? raw.ts : 0,
        action: raw.action,
        appId: raw.appId,
        appName: raw.appName,
        ...typeof raw.executablePath === "string" && raw.executablePath.length > 0 ? { executablePath: raw.executablePath } : {},
        ...typeof raw.sessionId === "string" && raw.sessionId.length > 0 ? { sessionId: raw.sessionId } : {}
      });
    }
    if (doc.audit.length > MAX_AUDIT_ENTRIES) {
      doc.audit.splice(0, doc.audit.length - MAX_AUDIT_ENTRIES);
    }
  }
  return doc;
}
function deniedError(name) {
  return new CuaHelperError(
    "APP_ACCESS_DENIED",
    `User denied access to "${name}". Do not use another tool to bypass this decision.`
  );
}
function deniedAlwaysError(name) {
  return new CuaHelperError(
    "APP_ACCESS_DENIED",
    `User denied this and all future access to "${name}". Do not use another tool to bypass this decision.`
  );
}
function revokedError(name) {
  return new CuaHelperError(
    "APP_ACCESS_REVOKED",
    `Access to "${name}" was revoked. Stop using this application; ask the user again if needed.`
  );
}
function matchingRecords(records, source) {
  const matched = /* @__PURE__ */ new Set();
  const attributeSets = [attributesOf(source)];
  for (const record of records) {
    if (record.id !== source.id) continue;
    matched.add(record);
    attributeSets.push(attributesOf(record));
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const record of records) {
      if (matched.has(record)) continue;
      const attrs = attributesOf(record);
      if (!attributeSets.some((existing) => sharesMatchingAttributes(existing, attrs))) continue;
      matched.add(record);
      attributeSets.push(attrs);
      changed = true;
    }
  }
  return records.filter((record) => matched.has(record));
}
function componentForDocument(doc, source) {
  return matchingRecords(Object.values(doc.apps), source);
}
function componentById(doc, appId) {
  const seed = doc.apps[appId];
  if (!seed) return [];
  return matchingRecords(Object.values(doc.apps), seed);
}
function pickCanonical(component, app, sessionId, now) {
  return component.find((record) => isSessionActive(record.sessions[sessionId], now)) ?? component.find((record) => record.id === app.id) ?? component.find((record) => record.always) ?? component[0];
}
function ensureCanonicalRecord(doc, app, sessionId, now) {
  const component = componentForDocument(doc, app);
  const existing = pickCanonical(component, app, sessionId, now);
  if (existing) {
    refreshRecordDisplay(existing, app);
    return existing;
  }
  const created = createRecord(app);
  doc.apps[created.id] = created;
  return created;
}
function createRecord(app) {
  const attributes = normalizeAttributes(app.attributes);
  return {
    id: app.id,
    name: app.name,
    ...app.executablePath ? { executablePath: app.executablePath } : {},
    ...app.weak ? { weak: true } : {},
    ...attributes ? { attributes } : {},
    revoked: 0,
    always: false,
    alwaysDeny: false,
    sessions: {}
  };
}
function refreshRecordDisplay(record, app) {
  record.name = app.name;
  if (app.executablePath) record.executablePath = app.executablePath;
  else delete record.executablePath;
  if (app.weak) record.weak = true;
  else delete record.weak;
  const merged = mergeAttributes(record.attributes, attributesOf(app));
  if (merged) record.attributes = merged;
  else delete record.attributes;
}
function attributesNeedRefresh(record, app) {
  const before = attributesOf(record);
  const after = mergeAttributes(record.attributes, attributesOf(app));
  const left = before ?? {};
  const right = after ?? {};
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return true;
  for (const key of leftKeys) {
    const a = left[key];
    const b = right[key];
    if (!a || !b || a.length !== b.length) return true;
    if (a.some((value) => !b.includes(value))) return true;
  }
  return false;
}
function leaseApp(app, record) {
  const result = {
    ...app,
    id: record.id,
    name: record.name
  };
  if (record.executablePath !== void 0) result.executablePath = record.executablePath;
  else delete result.executablePath;
  if (record.weak) result.weak = true;
  else delete result.weak;
  const attributes = mergeAttributes(record.attributes, app.attributes);
  if (attributes) result.attributes = attributes;
  else delete result.attributes;
  return result;
}
function leaseFrom(record, session, sessionId, app) {
  return {
    appId: record.id,
    appName: record.name,
    app: leaseApp(app, record),
    sessionId,
    revoked: record.revoked,
    sessionRevision: session.revision
  };
}
function isSessionActive(session, now) {
  return session !== void 0 && session.decidedAt >= now - SESSION_RETENTION_MS;
}
function pruneSessions(record, now) {
  const cutoff = now - SESSION_RETENTION_MS;
  let kept = Object.entries(record.sessions).filter(([, session]) => session.decidedAt >= cutoff);
  if (kept.length > MAX_SESSIONS_PER_APP) {
    kept = kept.sort((a, b) => a[1].decidedAt - b[1].decidedAt).slice(-MAX_SESSIONS_PER_APP);
  }
  record.sessions = Object.fromEntries(kept);
}
function pushAudit(doc, entry) {
  doc.audit.push(entry);
  if (doc.audit.length > MAX_AUDIT_ENTRIES) {
    doc.audit.splice(0, doc.audit.length - MAX_AUDIT_ENTRIES);
  }
}
function grantView(record) {
  return {
    id: record.id,
    name: record.name,
    ...record.executablePath !== void 0 ? { executablePath: record.executablePath } : {}
  };
}
function buildApprovalRequest(app, purpose, remember) {
  if (purpose === "screen") {
    return {
      title: {
        en: "Allow computer use to view the screen?",
        zh: "\u5141\u8BB8\u7535\u8111\u64CD\u4F5C\u67E5\u770B\u5C4F\u5E55\u5185\u5BB9\u5417\uFF1F"
      },
      detail: {
        en: "Access covers everything visible on all monitors, not just one application.",
        zh: "\u672C\u6B21\u6388\u6743\u8986\u76D6\u6240\u6709\u663E\u793A\u5668\u4E0A\u7684\u5168\u90E8\u53EF\u89C1\u5185\u5BB9\uFF0C\u4E0D\u53EA\u662F\u5355\u4E2A\u5E94\u7528\u3002"
      },
      warning: {
        en: "The assistant can capture everything visible on screen, including other applications and notifications. Protected desktops (UAC, lock screen) are not captured.",
        zh: "\u52A9\u624B\u53EF\u622A\u53D6\u5C4F\u5E55\u4E0A\u6240\u6709\u53EF\u89C1\u5185\u5BB9\uFF0C\u5305\u62EC\u5176\u4ED6\u5E94\u7528\u4E0E\u901A\u77E5\uFF1BUAC\u3001\u9501\u5C4F\u7B49\u53D7\u4FDD\u62A4\u684C\u9762\u4E0D\u4F1A\u88AB\u622A\u53D6\u3002"
      },
      subject: { name: app.name },
      remember
    };
  }
  const launch = purpose === "launch";
  return {
    title: launch ? {
      en: `Allow computer use to launch and control "${app.name}"?`,
      zh: `\u5141\u8BB8\u7535\u8111\u64CD\u4F5C\u542F\u52A8\u5E76\u63A7\u5236\u201C${app.name}\u201D\u5417\uFF1F`
    } : {
      en: `Allow computer use to read, capture, and control "${app.name}"?`,
      zh: `\u5141\u8BB8\u7535\u8111\u64CD\u4F5C\u8BFB\u53D6\u3001\u622A\u53D6\u5E76\u63A7\u5236\u201C${app.name}\u201D\u5417\uFF1F`
    },
    detail: {
      en: "Access covers every window of this application.",
      zh: "\u672C\u6B21\u6388\u6743\u8986\u76D6\u8BE5\u5E94\u7528\u7684\u6240\u6709\u7A97\u53E3\u3002"
    },
    warning: {
      en: "The assistant can read and capture this app, bring it to the foreground, and move the pointer or type on your behalf.",
      zh: "\u52A9\u624B\u53EF\u8BFB\u53D6\u5E76\u622A\u53D6\u6B64\u5E94\u7528\uFF0C\u5C06\u5176\u5207\u5230\u524D\u53F0\uFF0C\u5E76\u53EF\u80FD\u79FB\u52A8\u9F20\u6807\u6216\u4EE3\u4F60\u8F93\u5165\u3002"
    },
    subject: {
      name: app.name,
      ...app.executablePath ? { detail: app.executablePath } : {},
      ...app.icon ? { icon: app.icon } : {}
    },
    remember
  };
}
var AppPermissionService = class {
  constructor(opts = {}) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
  }
  memoryDoc = emptyDoc();
  storageBroken = false;
  docEpoch = 0;
  inFlightWrites = 0;
  locks = /* @__PURE__ */ new Map();
  active = /* @__PURE__ */ new Map();
  issued = /* @__PURE__ */ new Map();
  revokeListeners = /* @__PURE__ */ new Set();
  now;
  /** Observe local revocations (always-deny / session revoke) so callers can
   *  drop cached target state. Returns a disposer. */
  onRevoked(listener) {
    this.revokeListeners.add(listener);
    return () => {
      this.revokeListeners.delete(listener);
    };
  }
  /** Return a lease after checking fresh state or obtaining user approval. */
  async ensureAccess(call, app, purpose) {
    const lockKeys = await this.withLock("doc", async () => {
      const { doc } = await this.readDoc();
      return this.sessionLockKeys(call.sessionId, app, componentForDocument(doc, app));
    });
    return this.withLocks(lockKeys, async () => {
      const pre = await this.withLock("doc", async () => {
        const { doc, persistent } = await this.readDoc();
        const component = componentForDocument(doc, app);
        const deniedRecord = component.find((record) => record.alwaysDeny);
        if (deniedRecord) {
          this.invalidateComponent(component, app.id, () => deniedAlwaysError(deniedRecord.name));
          throw deniedAlwaysError(deniedRecord.name);
        }
        const now = this.now();
        const target = pickCanonical(component, app, call.sessionId, now);
        const existing = target?.sessions[call.sessionId];
        const active = isSessionActive(existing, now) ? existing : void 0;
        if (target && active) {
          if (attributesNeedRefresh(target, app)) {
            const updated = cloneDoc(doc);
            const canonical = updated.apps[target.id];
            refreshRecordDisplay(canonical, app);
            await this.saveDoc(updated, persistent);
            return {
              kind: "lease",
              lease: this.rememberLease(leaseFrom(canonical, canonical.sessions[call.sessionId], call.sessionId, app))
            };
          }
          return { kind: "lease", lease: this.rememberLease(leaseFrom(target, active, call.sessionId, app)) };
        }
        if (target) {
          const previouslyIssued = this.hasIssued(call.sessionId, target.id) || component.some((record) => this.hasIssued(call.sessionId, record.id)) || this.hasIssued(call.sessionId, app.id);
          if (previouslyIssued || existing !== void 0) {
            this.invalidateComponent(component, app.id, () => revokedError(target.name), {
              sessionId: call.sessionId
            });
          }
        }
        const effectiveAlways = component.some((record) => record.always);
        if ((effectiveAlways || target?.always) && persistent) {
          const updated = cloneDoc(doc);
          const canonical = ensureCanonicalRecord(updated, app, call.sessionId, now);
          canonical.always = true;
          const revision = (canonical.sessions[call.sessionId]?.revision ?? 0) + 1;
          canonical.sessions[call.sessionId] = { revision, decidedAt: now };
          pruneSessions(canonical, now);
          await this.saveDoc(updated, persistent);
          return {
            kind: "lease",
            lease: this.rememberLease(leaseFrom(canonical, canonical.sessions[call.sessionId], call.sessionId, app))
          };
        }
        return { kind: "ask", persistent };
      });
      if (pre.kind === "lease") return pre.lease;
      const remember = pre.persistent && app.weak !== true;
      if (call.signal.aborted) {
        throw new CuaHelperError("APP_ACCESS_CANCELLED", "Application approval was cancelled.");
      }
      let result;
      try {
        result = await call.approve(buildApprovalRequest(app, purpose, remember));
      } catch (error) {
        throw new CuaHelperError(
          "APP_APPROVAL_UNAVAILABLE",
          `Application approval is unavailable: ${messageOf(error)}`
        );
      }
      if (result.outcome === "unavailable") {
        throw new CuaHelperError("APP_APPROVAL_UNAVAILABLE", `Application approval is unavailable: ${result.reason}`);
      }
      if (result.outcome === "cancelled") {
        throw new CuaHelperError(
          "APP_ACCESS_CANCELLED",
          `Approval for "${app.name}" was cancelled. Do not retry without the user's request.`
        );
      }
      if (result.remember === true && !remember) {
        throw new CuaHelperError(
          "APP_ACCESS_CANCELLED",
          `Approval for "${app.name}" was cancelled. Do not retry without the user's request.`
        );
      }
      return this.withLock("doc", async () => {
        const fresh = await this.readDoc();
        const freshComponent = componentForDocument(fresh.doc, app);
        const freshDeny = freshComponent.find((record) => record.alwaysDeny);
        if (freshDeny) {
          this.invalidateComponent(freshComponent, app.id, () => deniedAlwaysError(freshDeny.name));
          throw deniedAlwaysError(freshDeny.name);
        }
        const now = this.now();
        if (result.outcome === "denied") {
          const scopeAlways2 = result.remember === true && remember && fresh.persistent;
          const updated2 = cloneDoc(fresh.doc);
          if (scopeAlways2) {
            const target2 = ensureCanonicalRecord(updated2, app, call.sessionId, now);
            for (const record of freshComponent) {
              const existing = updated2.apps[record.id];
              if (!existing) continue;
              existing.always = false;
              existing.sessions = {};
            }
            target2.always = false;
            target2.alwaysDeny = true;
            target2.sessions = {};
            target2.revoked += 1;
            this.audit(updated2, "deny-always", target2, call.sessionId);
            await this.saveDoc(updated2, fresh.persistent);
            this.invalidateComponent(freshComponent, app.id, () => deniedAlwaysError(target2.name));
            throw deniedAlwaysError(target2.name);
          }
          this.audit(updated2, "deny", app, call.sessionId);
          await this.saveDoc(updated2, fresh.persistent);
          throw deniedError(app.name);
        }
        const scopeAlways = result.remember === true && remember && fresh.persistent;
        const updated = cloneDoc(fresh.doc);
        const target = ensureCanonicalRecord(updated, app, call.sessionId, now);
        if (scopeAlways) target.always = true;
        const revision = (target.sessions[call.sessionId]?.revision ?? 0) + 1;
        target.sessions[call.sessionId] = { revision, decidedAt: now };
        pruneSessions(target, now);
        this.audit(updated, scopeAlways ? "allow-always" : "allow-session", target, call.sessionId);
        await this.saveDoc(updated, fresh.persistent);
        return this.rememberLease(leaseFrom(target, target.sessions[call.sessionId], call.sessionId, app));
      });
    });
  }
  /** Session locks shared by every identity alias of the same application:
   *  the stored component's ids plus each consent-matching attribute value,
   *  so concurrent requests serialize into one prompt even before a record
   *  exists. Any attribute overlap means a shared lock, and sorted acquisition
   *  keeps multi-key locking deadlock-free. */
  sessionLockKeys(sessionId, app, component) {
    const tokens = new Set(matchingAttributeTokens(attributesOf(app)));
    for (const record of component) {
      for (const token of matchingAttributeTokens(attributesOf(record))) tokens.add(token);
    }
    const keys = [...tokens].map((token) => `session:${sessionId}\0attr:${token}`);
    if (component.length > 0) {
      const ids = component.map((record) => record.id).sort().join(",");
      keys.push(`session:${sessionId}\0component:${ids}`);
    }
    if (keys.length === 0) keys.push(`session:${sessionId}\0app:${app.id}`);
    return keys;
  }
  invalidateComponent(component, appIdFallback, reason, opts = {}) {
    const ids = new Set(component.map((record) => record.id));
    ids.add(appIdFallback);
    for (const id of ids) this.invalidateApp(id, reason, opts);
  }
  hasIssued(sessionId, appId) {
    return this.issued.get(appId)?.has(sessionId) === true;
  }
  rememberLease(lease) {
    let sessions = this.issued.get(lease.appId);
    if (!sessions) {
      sessions = /* @__PURE__ */ new Set();
      this.issued.set(lease.appId, sessions);
    }
    sessions.add(lease.sessionId);
    return lease;
  }
  /**
   * Run one dispatch under a lease: checks fresh state before and after the
   * helper call, and cancels the call when the lease is revoked meanwhile.
   */
  async runLease(lease, signal, dispatch) {
    const controller = new AbortController();
    const operation = { appId: lease.appId, sessionId: lease.sessionId, controller };
    let operations = this.active.get(lease.appId);
    if (!operations) {
      operations = /* @__PURE__ */ new Set();
      this.active.set(lease.appId, operations);
    }
    operations.add(operation);
    const lifetime = AbortSignal.any([signal, controller.signal]);
    try {
      await this.assertPermitted(lease);
      if (controller.signal.aborted) throw abortReason(controller.signal.reason);
      const result = await dispatch(lifetime);
      if (controller.signal.aborted) throw abortReason(controller.signal.reason);
      await this.assertPermitted(lease);
      return result;
    } catch (error) {
      if (controller.signal.aborted) throw abortReason(controller.signal.reason);
      throw error;
    } finally {
      operations.delete(operation);
      if (operations.size === 0) this.active.delete(lease.appId);
    }
  }
  /** Saved always-allow / always-deny applications and recent decisions. */
  async state() {
    return this.withLock("doc", async () => {
      const { doc, persistent } = await this.readDoc();
      const allowedApps = [];
      const blockedApps = [];
      const records = Object.values(doc.apps);
      const visited = /* @__PURE__ */ new Set();
      for (const record of records) {
        if (visited.has(record.id)) continue;
        const component = matchingRecords(records, record);
        for (const member of component) visited.add(member.id);
        const denied = component.find((member) => member.alwaysDeny);
        const always = component.find((member) => member.always);
        if (denied) blockedApps.push(grantView(denied));
        else if (always) allowedApps.push(grantView(always));
      }
      return { allowedApps, blockedApps, persistent, audit: doc.audit.map((entry) => ({ ...entry })) };
    });
  }
  /** Applications with a live session grant in this session. */
  async sessionState(sessionId) {
    return this.withLock("doc", async () => {
      const { doc } = await this.readDoc();
      const now = this.now();
      const apps = [];
      const records = Object.values(doc.apps);
      const visited = /* @__PURE__ */ new Set();
      for (const record of records) {
        if (visited.has(record.id)) continue;
        const component = matchingRecords(records, record);
        for (const member of component) visited.add(member.id);
        if (component.some((member) => member.alwaysDeny)) continue;
        const active = component.find((member) => isSessionActive(member.sessions[sessionId], now));
        if (!active) continue;
        apps.push({
          ...grantView(active),
          always: component.some((member) => member.always),
          alwaysDeny: false
        });
      }
      return apps;
    });
  }
  /** Remove a saved always-allow decision without interrupting active sessions. */
  async revokeAlways(appId) {
    return this.withLock("doc", async () => {
      const { doc, persistent } = await this.readDoc();
      const component = componentById(doc, appId);
      const representative = component.find((record) => record.always);
      if (!representative) return false;
      const updated = cloneDoc(doc);
      for (const record of component) {
        const target = updated.apps[record.id];
        if (target) target.always = false;
      }
      this.audit(updated, "revoke-always", representative);
      await this.saveDoc(updated, persistent);
      return true;
    });
  }
  /** Clear a persistent denial so future requests prompt again (no grant). */
  async clearDenial(appId) {
    return this.withLock("doc", async () => {
      const { doc, persistent } = await this.readDoc();
      const component = componentById(doc, appId);
      const representative = component.find((record) => record.alwaysDeny);
      if (!representative) return false;
      const updated = cloneDoc(doc);
      for (const record of component) {
        const target = updated.apps[record.id];
        if (target) target.alwaysDeny = false;
      }
      this.audit(updated, "clear-denied", representative);
      await this.saveDoc(updated, persistent);
      return true;
    });
  }
  /** Revoke one application's grant for one session and abort its active work. */
  async revokeSession(sessionId, appId) {
    return this.withLock("doc", async () => {
      const { doc, persistent } = await this.readDoc();
      const component = componentById(doc, appId);
      const representative = component.find((record) => record.sessions[sessionId]);
      if (!representative) return false;
      const updated = cloneDoc(doc);
      for (const record of component) {
        const target = updated.apps[record.id];
        if (target) delete target.sessions[sessionId];
      }
      this.audit(updated, "revoke-session", representative, sessionId);
      await this.saveDoc(updated, persistent);
      this.invalidateComponent(component, appId, () => revokedError(representative.name), { sessionId });
      return true;
    });
  }
  async assertPermitted(lease) {
    const { doc } = await this.readDoc();
    const record = doc.apps[lease.appId];
    if (!record) {
      this.invalidateApp(lease.appId, () => revokedError(lease.appName), { sessionId: lease.sessionId });
      throw revokedError(lease.appName);
    }
    const component = componentById(doc, lease.appId);
    const denied = component.find((member) => member.alwaysDeny);
    if (denied) {
      this.invalidateComponent(component, lease.appId, () => deniedAlwaysError(denied.name));
      throw deniedAlwaysError(denied.name);
    }
    const session = record.sessions[lease.sessionId];
    const permitted = !record.alwaysDeny && record.revoked === lease.revoked && isSessionActive(session, this.now()) && session.revision === lease.sessionRevision;
    if (!permitted) {
      this.invalidateComponent(component, lease.appId, () => revokedError(lease.appName), {
        sessionId: lease.sessionId
      });
      throw revokedError(lease.appName);
    }
  }
  invalidateApp(appId, reason, opts = {}) {
    const issued = this.issued.get(appId);
    if (issued) {
      if (opts.sessionId !== void 0) issued.delete(opts.sessionId);
      else this.issued.delete(appId);
      if (issued.size === 0) this.issued.delete(appId);
    }
    const operations = this.active.get(appId);
    if (operations) {
      for (const operation of [...operations]) {
        if (opts.sessionId !== void 0 && operation.sessionId !== opts.sessionId) continue;
        operation.controller.abort(reason(operation));
      }
    }
    for (const listener of [...this.revokeListeners]) {
      listener({ appId, ...opts.sessionId !== void 0 ? { sessionId: opts.sessionId } : {} });
    }
  }
  audit(doc, action, app, sessionId) {
    pushAudit(doc, {
      ts: this.now(),
      action,
      appId: app.id,
      appName: app.name,
      ...app.executablePath ? { executablePath: app.executablePath } : {},
      ...sessionId !== void 0 ? { sessionId } : {}
    });
  }
  async readDoc() {
    if (this.storageBroken || !this.opts.storage) return { doc: this.memoryDoc, persistent: false };
    const epoch = this.docEpoch;
    try {
      const result = await this.opts.storage.get("global", PERMISSIONS_STORAGE_KEY);
      if (this.storageBroken || this.inFlightWrites > 0 || this.docEpoch !== epoch) {
        return { doc: this.memoryDoc, persistent: !this.storageBroken };
      }
      this.memoryDoc = "found" in result ? emptyDoc() : parseDoc(result.value);
      return { doc: this.memoryDoc, persistent: true };
    } catch (error) {
      if (this.inFlightWrites === 0) this.degradeStorage();
      this.opts.log?.warn?.(`computer-use permission store read failed: ${messageOf(error)}`);
      return { doc: this.memoryDoc, persistent: false };
    }
  }
  async saveDoc(doc, persistent) {
    this.docEpoch += 1;
    this.memoryDoc = doc;
    if (!persistent || !this.opts.storage) return false;
    this.inFlightWrites += 1;
    try {
      const result = await this.opts.storage.set("global", PERMISSIONS_STORAGE_KEY, doc);
      if (!result.ok) {
        this.degradeStorage();
        this.opts.log?.warn?.(`computer-use permission store write failed: ${result.error}`);
        return false;
      }
      return true;
    } catch (error) {
      this.degradeStorage();
      this.opts.log?.warn?.(`computer-use permission store write failed: ${messageOf(error)}`);
      return false;
    } finally {
      this.inFlightWrites -= 1;
      this.docEpoch += 1;
    }
  }
  degradeStorage() {
    this.storageBroken = true;
    for (const record of Object.values(this.memoryDoc.apps)) {
      record.always = false;
      record.alwaysDeny = false;
    }
  }
  async withLocks(keys, fn) {
    const ordered = [...new Set(keys)].sort();
    const acquire = (index) => {
      const key = ordered[index];
      if (key === void 0) return fn();
      return this.withLock(key, () => acquire(index + 1));
    };
    return acquire(0);
  }
  async withLock(key, fn) {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.locks.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }
};
function abortReason(reason) {
  if (reason instanceof Error) return reason;
  return new CuaHelperError("APP_ACCESS_REVOKED", "Application access was revoked.");
}

// plugins/computer-use/src/query.ts
var WINDOW_FIELDS = /* @__PURE__ */ new Set([
  "windowId",
  "title",
  "className",
  "pid",
  "processName",
  "executablePath",
  "aumid",
  "packageFamilyName",
  "ownerWindowId",
  "rootOwnerWindowId",
  "modal",
  "minimized",
  "maximized",
  "foreground",
  "elevated",
  "integrity",
  "dpi",
  "bounds.x",
  "bounds.y",
  "bounds.width",
  "bounds.height",
  "monitor.id",
  "monitor.deviceName",
  "monitor.bounds.x",
  "monitor.bounds.y",
  "monitor.bounds.width",
  "monitor.bounds.height",
  "monitor.dpi",
  "monitor.scale",
  "monitor.primary"
]);
var ELEMENT_FIELDS = /* @__PURE__ */ new Set([
  "elementId",
  "parentId",
  "role",
  "name",
  "value",
  "automationId",
  "className",
  "enabled",
  "focused",
  "password",
  "offscreen",
  "patterns",
  "bounds.x",
  "bounds.y",
  "bounds.width",
  "bounds.height"
]);
var OPS = /* @__PURE__ */ new Set(["eq", "ne", "in", "contains", "startsWith", "matches"]);
var DETAILS = /* @__PURE__ */ new Set(["minimal", "default", "full"]);
var MAX_SELECTOR_LIMIT = 2e3;
var QueryError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "QueryError";
  }
};
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function isScalar(value) {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}
function normalizeCondition(raw, fields, index) {
  if (!isPlainObject(raw)) throw new QueryError(`where[${index}] must be an object`);
  const field = raw.field;
  if (typeof field !== "string" || !fields.has(field)) {
    throw new QueryError(`where[${index}].field must be one of: ${[...fields].join(", ")}`);
  }
  const op = raw.op;
  if (typeof op !== "string" || !OPS.has(op)) {
    throw new QueryError(`where[${index}].op must be one of: ${[...OPS].join(", ")}`);
  }
  const value = raw.value;
  if (op === "in") {
    if (!Array.isArray(value) || value.some((item) => !isScalar(item))) {
      throw new QueryError(`where[${index}].value must be an array of strings, numbers, or booleans for 'in'`);
    }
    return { field, op, value: value.slice(0, 200) };
  }
  if (op === "matches") {
    if (typeof value !== "string" || value.length === 0 || value.length > 256) {
      throw new QueryError(`where[${index}].value must be a non-empty pattern (max 256 chars) for 'matches'`);
    }
    try {
      new RegExp(value, "i");
    } catch {
      throw new QueryError(`where[${index}].value is not a valid regular expression`);
    }
    return { field, op, value };
  }
  if (!isScalar(value)) throw new QueryError(`where[${index}].value must be a string, number, or boolean`);
  return { field, op, value };
}
function normalizeSelector(raw, fields, maxLimit = MAX_SELECTOR_LIMIT) {
  if (!isPlainObject(raw)) throw new QueryError("selector must be an object");
  const allowedKeys = /* @__PURE__ */ new Set(["where", "orderBy", "limit", "offset"]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) throw new QueryError(`unknown selector key '${key}'`);
  }
  const selector = {};
  if (raw.where !== void 0) {
    if (!Array.isArray(raw.where) || raw.where.length > 32) {
      throw new QueryError("where must be an array of at most 32 conditions");
    }
    if (raw.where.length > 0) {
      selector.where = raw.where.map((condition, index) => normalizeCondition(condition, fields, index));
    }
  }
  if (raw.orderBy !== void 0) {
    if (!isPlainObject(raw.orderBy)) throw new QueryError("orderBy must be an object");
    const field = raw.orderBy.field;
    if (typeof field !== "string" || !fields.has(field)) {
      throw new QueryError(`orderBy.field must be one of: ${[...fields].join(", ")}`);
    }
    if (raw.orderBy.desc !== void 0 && typeof raw.orderBy.desc !== "boolean") {
      throw new QueryError("orderBy.desc must be a boolean");
    }
    selector.orderBy = { field, ...raw.orderBy.desc === true ? { desc: true } : {} };
  }
  for (const key of ["limit", "offset"]) {
    const value = raw[key];
    if (value === void 0) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new QueryError(`${key} must be a non-negative integer`);
    }
    selector[key] = key === "limit" ? Math.min(value, maxLimit) : Math.min(value, 1e6);
  }
  return selector;
}
function normalizeProjection(raw) {
  const projection = {};
  if (raw.fields !== void 0) {
    if (!Array.isArray(raw.fields) || raw.fields.some((field) => typeof field !== "string")) {
      throw new QueryError("fields must be an array of field names");
    }
    const unique = [];
    for (const field of raw.fields) {
      if (!ELEMENT_FIELDS.has(field)) {
        throw new QueryError(`fields contains unknown element field '${field}'; allowed: ${[...ELEMENT_FIELDS].join(", ")}`);
      }
      if (!unique.includes(field)) unique.push(field);
    }
    if (unique.length > 0) projection.fields = unique;
  }
  if (raw.detail !== void 0) {
    if (typeof raw.detail !== "string" || !DETAILS.has(raw.detail)) {
      throw new QueryError("detail must be 'minimal', 'default', or 'full'");
    }
    projection.detail = raw.detail;
  }
  return projection;
}
function readField(record, field) {
  let current = record;
  for (const part of field.split(".")) {
    if (!isPlainObject(current) || !(part in current)) return void 0;
    current = current[part];
  }
  return current;
}
function matchesOne(actual, condition) {
  const { op, value } = condition;
  const actualList = Array.isArray(actual) ? actual : [actual];
  switch (op) {
    case "eq":
      return actualList.some((item) => item === value);
    case "ne":
      return !actualList.some((item) => item === value);
    case "in": {
      const wanted = value;
      return actualList.some((item) => wanted.includes(item));
    }
    case "contains":
      if (Array.isArray(actual)) return actual.includes(value);
      if (typeof actual === "string" && typeof value === "string") return actual.includes(value);
      return false;
    case "startsWith":
      return typeof actual === "string" && typeof value === "string" && actual.startsWith(value);
    case "matches":
      return typeof actual === "string" && typeof value === "string" && new RegExp(value, "i").test(actual);
  }
}
function matchesSelector(record, selector) {
  if (!selector?.where || selector.where.length === 0) return true;
  return selector.where.every((condition) => matchesOne(readField(record, condition.field), condition));
}
function compareValues(a, b) {
  if (a === b) return 0;
  if (a === void 0 || a === null) return 1;
  if (b === void 0 || b === null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  const left = String(a);
  const right = String(b);
  return left < right ? -1 : left > right ? 1 : 0;
}
function applySelector(items, selector) {
  let result = selector?.where?.length ? items.filter((item) => matchesSelector(item, selector)) : [...items];
  if (selector?.orderBy) {
    const { field, desc } = selector.orderBy;
    result = result.map((item, index) => ({ item, index })).sort((a, b) => {
      const value = compareValues(readField(a.item, field), readField(b.item, field));
      return value !== 0 ? desc ? -value : value : a.index - b.index;
    }).map(({ item }) => item);
  }
  const offset = selector?.offset ?? 0;
  const end = selector?.limit !== void 0 ? offset + selector.limit : void 0;
  if (offset > 0 || end !== void 0) result = result.slice(offset, end);
  return result;
}

// plugins/computer-use/src/computer-use-service.ts
var WatchFrameCollector = class {
  frames = [];
  skipped = 0;
  pendingSkipped = 0;
  lastData = null;
  add(frame) {
    if (frame.data === this.lastData) {
      this.pendingSkipped += 1;
      this.skipped += 1;
      return;
    }
    this.frames.push({ index: this.frames.length, ...frame, skipped: this.pendingSkipped });
    this.pendingSkipped = 0;
    this.lastData = frame.data;
  }
};
function invalidateObservation(state) {
  state.snapshotId = null;
  state.captureId = null;
  state.preview = null;
  state.panelPreview = null;
  state.captures.clear();
  state.windowDisplay = null;
}
var MAX_SESSIONS = 100;
var MAX_ACTIVITY = 50;
var MAX_CAPTURES = 5;
var CAPTURE_TTL_MS = 10 * 6e4;
var MAX_RULES = 3;
var MAX_RULE_RECORDS = 12;
var PANEL_STATE_DEBOUNCE_MS = 150;
var RULE_MIN_INTERVAL_MS = 250;
var RULE_MAX_INTERVAL_MS = 6e4;
var RULE_MAX_TTL_MS = 60 * 6e4;
var RULE_RUN_TIMEOUT_MS = 25e3;
var STREAM_IDLE_STOP_MS = 1e4;
var STREAM_MAX_TTL_MS = 30 * 6e4;
var STREAM_PULL_MIN_MS = 100;
var STREAM_DEFAULT_FPS = 4;
var STREAM_MIN_FPS = 1;
var STREAM_MAX_FPS = 8;
var STREAM_MAX_SIDE = 480;
var STREAM_QUALITY = 60;
var STREAM_MAX_FRAME_BYTES = 131072;
var WATCH_DEFAULT_FPS = 2;
var WATCH_MIN_FPS = 1;
var WATCH_MAX_FPS = 4;
var WATCH_DEFAULT_DURATION_MS = 1500;
var WATCH_MIN_DURATION_MS = 500;
var WATCH_MAX_DURATION_MS = 5e3;
var WATCH_DEFAULT_MAX_FRAMES = 4;
var WATCH_MAX_FRAMES = 8;
var WATCH_DEFAULT_MAX_SIDE = 480;
var WATCH_MAX_SIDE_MIN = 160;
var WATCH_MAX_SIDE_MAX = 960;
var WATCH_FIRST_FRAME_GRACE_MS = 1500;
var WATCH_MAX_WINDOW_SAMPLES = 12;
var ACTION_FRAME_MAX_SIDE = 480;
var STREAM_RESTART_ERROR_CODES = /* @__PURE__ */ new Set([
  "HELPER_EXITED",
  "HELPER_DISPOSED",
  "HELPER_HUNG",
  "STREAM_NOT_FOUND"
]);
function streamErrorInfo(error) {
  if (error instanceof CuaHelperError) return { code: error.code, message: error.message };
  if (error instanceof Error) return { code: "ERROR", message: error.message };
  return { code: "ERROR", message: String(error) };
}
function parseStreamError(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value;
  const code = typeof record.code === "string" && record.code.length > 0 ? record.code : "STREAM_ERROR";
  const message = typeof record.message === "string" && record.message.length > 0 ? record.message : "Screen stream failed.";
  return { code, message };
}
function screenStreamView(stream) {
  return {
    active: stream.state === "starting" || stream.state === "active",
    state: stream.state,
    target: stream.target,
    monitorId: stream.monitorId ?? null,
    fps: stream.fps,
    width: stream.width,
    height: stream.height,
    seq: stream.seq,
    startedAt: stream.startedAt,
    expiresAt: stream.expiresAt,
    ...stream.reason ? { reason: stream.reason } : {},
    lastError: stream.lastError ?? null
  };
}
function queryError(error) {
  if (error instanceof CuaHelperError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new CuaHelperError("INVALID_ARGUMENT", message);
}
function clampOption(value, min, max, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
function isAccessLost(error) {
  return error instanceof CuaHelperError && (error.code === "APP_ACCESS_REVOKED" || error.code === "APP_ACCESS_DENIED");
}
function isFullyQualifiedWindowsPath(path) {
  if (path.length >= 3 && /^[A-Za-z]:[\\/]/.test(path)) return true;
  return path.length >= 2 && (path[0] === "\\" || path[0] === "/") && (path[1] === "\\" || path[1] === "/");
}
function requireInteger(value, field) {
  if (!Number.isInteger(value)) throw new CuaHelperError("INVALID_ARGUMENT", `${field} must be an integer`);
  if (value < -2147483648 || value > 2147483647) {
    throw new CuaHelperError("INVALID_ARGUMENT", `${field} is out of range`);
  }
  return value;
}
function watchInteger(value, field, min, max, fallback) {
  return optionalIntegerInRange(value, field, min, max) ?? fallback;
}
function abortError(signal) {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new CuaHelperError("CANCELLED", "Request cancelled");
}
function delay(ms, signal) {
  if (signal.aborted) return Promise.reject(abortError(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
var MOUSE_BUTTONS = /* @__PURE__ */ new Set(["left", "right", "middle"]);
var PATTERN_ACTIONS = /* @__PURE__ */ new Set([
  "Invoke.Invoke",
  "Toggle.Toggle",
  "SelectionItem.Select",
  "SelectionItem.AddToSelection",
  "SelectionItem.RemoveFromSelection",
  "ExpandCollapse.Expand",
  "ExpandCollapse.Collapse",
  "ScrollItem.ScrollIntoView",
  "Value.SetValue",
  "RangeValue.SetValue",
  "Scroll.SetScrollPercent",
  "Scroll.Scroll"
]);
var CHORD_MODIFIERS = /* @__PURE__ */ new Set(["ctrl", "control", "shift", "alt", "win", "windows", "meta"]);
var CHORD_NAMED_KEYS = /* @__PURE__ */ new Set([
  "enter",
  "return",
  "tab",
  "escape",
  "esc",
  "space",
  "backspace",
  "back",
  "delete",
  "del",
  "insert",
  "ins",
  "home",
  "end",
  "pageup",
  "prior",
  "pagedown",
  "next",
  "left",
  "arrowleft",
  "up",
  "arrowup",
  "right",
  "arrowright",
  "down",
  "arrowdown",
  "capslock",
  "numlock",
  "scrolllock",
  "scroll",
  "printscreen",
  "pause",
  "apps",
  "menu",
  "plus",
  "equal",
  "comma",
  "minus",
  "period",
  "slash",
  "backtick",
  "grave",
  "bracketleft",
  "openbracket",
  "backslash",
  "bracketright",
  "closebracket",
  "quote",
  "semicolon"
]);
function validateMouseButton(button) {
  if (button !== void 0 && !MOUSE_BUTTONS.has(button)) {
    throw new CuaHelperError("INVALID_ARGUMENT", "button must be left, right or middle");
  }
}
function validateModifiers(modifiers) {
  if (!modifiers) return;
  for (const modifier of modifiers) {
    if (!CHORD_MODIFIERS.has(modifier)) {
      throw new CuaHelperError("INVALID_ARGUMENT", `Unknown modifier: ${String(modifier)}`);
    }
  }
}
function validateKeyChord(chord) {
  if (typeof chord !== "string" || chord.trim().length === 0) {
    throw new CuaHelperError("INVALID_ARGUMENT", "chord is required");
  }
  const tokens = chord.split("+").map((part) => part.trim().toLowerCase()).filter((token) => token.length > 0);
  let keyCount = 0;
  for (const token of tokens) {
    if (CHORD_MODIFIERS.has(token)) continue;
    if (keyCount > 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "A key chord may contain only one non-modifier key");
    }
    if (!isKnownChordKey(token)) {
      throw new CuaHelperError("UNSUPPORTED", `Unknown key name: ${token}; use typeText for arbitrary text`);
    }
    keyCount += 1;
  }
  if (keyCount === 0) {
    throw new CuaHelperError("INVALID_ARGUMENT", "A key chord needs a non-modifier key");
  }
}
function isKnownChordKey(token) {
  if (CHORD_NAMED_KEYS.has(token)) return true;
  if (token.length === 1) return true;
  return /^f([1-9]|1\d|2[0-4])$/.test(token);
}
var OVERLAY_KINDS = /* @__PURE__ */ new Set(["rect", "ellipse", "arrow", "line", "text"]);
var OVERLAY_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
var ANNOTATE_MAX_ITEMS = 16;
var ANNOTATE_DEFAULT_TTL_MS = 1e4;
var ANNOTATE_MIN_TTL_MS = 200;
var ANNOTATE_MAX_TTL_MS = 6e4;
var ANNOTATE_MAX_TEXT = 200;
var ANNOTATE_MAX_DIMENSION = 2e4;
var ANNOTATE_MAX_PIXELS = 16e6;
function finiteNumber(value, field) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new CuaHelperError("INVALID_ARGUMENT", `${field} must be a finite number`);
  }
  return value;
}
function optionalIntegerInRange(value, field, min, max) {
  if (value === void 0) return void 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new CuaHelperError("INVALID_ARGUMENT", `${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}
function optionalOverlayColor(value, field) {
  if (value === void 0) return void 0;
  if (typeof value !== "string" || !OVERLAY_COLOR_RE.test(value)) {
    throw new CuaHelperError("INVALID_ARGUMENT", `${field} must be a #rrggbb color`);
  }
  return value;
}
function normalizeAnnotateItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new CuaHelperError("INVALID_ARGUMENT", "items must be a non-empty array of annotations");
  }
  if (raw.length > ANNOTATE_MAX_ITEMS) {
    throw new CuaHelperError("INVALID_ARGUMENT", `at most ${ANNOTATE_MAX_ITEMS} annotation items are allowed per call`);
  }
  return raw.map((entry, index) => {
    const prefix = `items[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new CuaHelperError("INVALID_ARGUMENT", `${prefix} must be an object`);
    }
    const item = entry;
    const kind = item.kind;
    if (typeof kind !== "string" || !OVERLAY_KINDS.has(kind)) {
      throw new CuaHelperError("INVALID_ARGUMENT", `${prefix}.kind must be one of: rect, ellipse, arrow, line, text`);
    }
    const color = optionalOverlayColor(item.color, `${prefix}.color`);
    if (kind === "rect" || kind === "ellipse") {
      const width = finiteNumber(item.width, `${prefix}.width`);
      const height = finiteNumber(item.height, `${prefix}.height`);
      if (width <= 0 || height <= 0 || width > ANNOTATE_MAX_DIMENSION || height > ANNOTATE_MAX_DIMENSION) {
        throw new CuaHelperError("INVALID_ARGUMENT", `${prefix}.width and height must be between 1 and ${ANNOTATE_MAX_DIMENSION}`);
      }
      if (width * height > ANNOTATE_MAX_PIXELS) {
        throw new CuaHelperError("INVALID_ARGUMENT", `${prefix} covers too many pixels (max ${ANNOTATE_MAX_PIXELS})`);
      }
      const strokeWidth = optionalIntegerInRange(item.strokeWidth, `${prefix}.strokeWidth`, 1, 16);
      if (item.fill !== void 0 && typeof item.fill !== "boolean") {
        throw new CuaHelperError("INVALID_ARGUMENT", `${prefix}.fill must be a boolean`);
      }
      return {
        kind: kind === "rect" ? "rect" : "ellipse",
        x: finiteNumber(item.x, `${prefix}.x`),
        y: finiteNumber(item.y, `${prefix}.y`),
        width,
        height,
        ...color ? { color } : {},
        ...strokeWidth !== void 0 ? { strokeWidth } : {},
        ...typeof item.fill === "boolean" ? { fill: item.fill } : {}
      };
    }
    if (kind === "line" || kind === "arrow") {
      const x1 = finiteNumber(item.x1, `${prefix}.x1`);
      const y1 = finiteNumber(item.y1, `${prefix}.y1`);
      const x2 = finiteNumber(item.x2, `${prefix}.x2`);
      const y2 = finiteNumber(item.y2, `${prefix}.y2`);
      if (x1 === x2 && y1 === y2) {
        throw new CuaHelperError("INVALID_ARGUMENT", `${prefix} line endpoints must differ`);
      }
      const strokeWidth = optionalIntegerInRange(item.strokeWidth, `${prefix}.strokeWidth`, 1, 16);
      return {
        kind: kind === "line" ? "line" : "arrow",
        x1,
        y1,
        x2,
        y2,
        ...color ? { color } : {},
        ...strokeWidth !== void 0 ? { strokeWidth } : {}
      };
    }
    if (typeof item.text !== "string" || item.text.length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", `${prefix}.text must be a non-empty string`);
    }
    if (item.text.length > ANNOTATE_MAX_TEXT) {
      throw new CuaHelperError("INVALID_ARGUMENT", `${prefix}.text must be at most ${ANNOTATE_MAX_TEXT} characters`);
    }
    if (/[\r\n]/.test(item.text)) {
      throw new CuaHelperError("INVALID_ARGUMENT", `${prefix}.text must be a single line`);
    }
    const fontSize = optionalIntegerInRange(item.fontSize, `${prefix}.fontSize`, 10, 48);
    return {
      kind: "text",
      x: finiteNumber(item.x, `${prefix}.x`),
      y: finiteNumber(item.y, `${prefix}.y`),
      text: item.text,
      ...color ? { color } : {},
      ...fontSize !== void 0 ? { fontSize } : {}
    };
  });
}
var ComputerUseService = class {
  client;
  problem;
  exists;
  isDirectory;
  overlayFeedback;
  actionFrameEnabled;
  permissions;
  sessions = /* @__PURE__ */ new Map();
  windowApps = /* @__PURE__ */ new Map();
  iconCache = /* @__PURE__ */ new Map();
  windowCachePid = null;
  desktopAvailable = null;
  desktopAvailableForPid = null;
  now;
  publishPanelState;
  publishPanelMedia;
  panelTimers = /* @__PURE__ */ new Map();
  overlayExpiryTimers = /* @__PURE__ */ new Map();
  panelDirty = /* @__PURE__ */ new Set();
  lastErrors = /* @__PURE__ */ new Map();
  ruleSeq = 0;
  constructor(options) {
    const platform = options.platform ?? process.platform;
    const exists = options.exists ?? existsSync;
    this.now = options.now ?? (() => Date.now());
    this.overlayFeedback = options.overlayFeedback !== false;
    this.actionFrameEnabled = options.actionFrame === true;
    this.publishPanelState = options.publishPanelState;
    this.publishPanelMedia = options.publishPanelMedia;
    this.exists = exists;
    this.isDirectory = options.isDirectory ?? ((path) => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    });
    this.permissions = new AppPermissionService({
      storage: options.storage,
      now: options.now,
      log: options.log
    });
    this.permissions.onRevoked((event) => {
      for (const [sessionId, state] of this.sessions) {
        if (state.app?.id !== event.appId) continue;
        if (event.sessionId !== void 0 && event.sessionId !== sessionId) continue;
        this.stopAllRules(state, "revoked");
        this.releaseHeldInputs(sessionId);
        this.resetTarget(state);
        this.schedulePanelState(sessionId);
      }
    });
    if (platform !== "win32") {
      this.problem = "Computer Use requires Windows 10 version 2004 or later.";
      this.client = null;
      return;
    }
    if (!exists(options.helperPath)) {
      this.problem = "The Computer Use helper executable is missing.";
      this.client = null;
      return;
    }
    this.problem = null;
    const clientOptions = {
      executablePath: options.helperPath,
      maxImageSide: clampOption(options.maxImageSide, 64, 8e3, DEFAULT_MAX_IMAGE_SIDE),
      maxScreenshotBytes: clampOption(options.maxScreenshotBytes, 64 * 1024, 5 * 1024 * 1024, DEFAULT_MAX_SCREENSHOT_BYTES)
    };
    if (options.log?.debug) {
      const debug = options.log.debug.bind(options.log);
      clientOptions.onDiagnostic = (line) => debug(`cua helper: ${line}`);
    }
    const createClient = options.createClient ?? ((config) => new CuaHelperClient(config));
    this.client = createClient(clientOptions);
  }
  async dispose() {
    const client = this.client;
    for (const state of this.sessions.values()) {
      const stream = state.stream;
      if (!stream) continue;
      this.clearStreamTimer(stream);
      if (this.isStreamActive(stream)) {
        stream.state = "stopped";
        stream.reason = "disposed";
        if (client) void client.call("streamStop", { streamId: stream.streamId }).catch(() => void 0);
      }
    }
    for (const timer of this.panelTimers.values()) clearTimeout(timer);
    this.panelTimers.clear();
    for (const timer of this.overlayExpiryTimers.values()) clearTimeout(timer);
    this.overlayExpiryTimers.clear();
    this.panelDirty.clear();
    for (const sessionId of this.sessions.keys()) {
      this.releaseHeldInputs(sessionId);
    }
    for (const state of this.sessions.values()) this.stopAllRules(state, "disposed", true);
    this.sessions.clear();
    this.windowApps.clear();
    this.iconCache.clear();
    if (client) await client.dispose().catch(() => void 0);
  }
  async listWindows(signal, query) {
    let selector;
    if (query !== void 0) {
      try {
        selector = normalizeSelector(query, WINDOW_FIELDS);
      } catch (error) {
        throw queryError(error);
      }
    }
    const result = await this.requireClient().call("listWindows", {}, { signal, retryOnExit: true });
    this.rememberWindows(result.windows);
    if (!selector) return result;
    const windows = applySelector(result.windows, selector);
    return { ...result, windows };
  }
  async observe(call, args) {
    this.requireClient();
    if (args.maxNodes !== void 0) requireInteger(args.maxNodes, "maxNodes");
    if (args.maxDepth !== void 0) requireInteger(args.maxDepth, "maxDepth");
    let selector;
    try {
      if (args.query !== void 0) selector = normalizeSelector(args.query, ELEMENT_FIELDS);
      const projection = normalizeProjection({ fields: args.fields, detail: args.detail });
      const state = this.state(call.sessionId);
      const app = await this.resolveWindowIdentity(args.windowId, call.signal);
      const lease = await this.authorizeWindowApp(call, args.windowId, app, "operate", state);
      const params = { windowId: args.windowId };
      if (args.maxNodes !== void 0) params.maxNodes = args.maxNodes;
      if (args.maxDepth !== void 0) params.maxDepth = args.maxDepth;
      if (selector) params.query = selector;
      if (projection.fields) params.fields = projection.fields;
      if (projection.detail) params.detail = projection.detail;
      if (args.showDiff === true) {
        params.showDiff = true;
        if (state.snapshotId) params.baselineSnapshotId = state.snapshotId;
      }
      const result = await this.dispatchForState(
        state,
        call.sessionId,
        lease,
        call.signal,
        "observe",
        params,
        { retryOnExit: true }
      );
      this.applyTarget(state, result.windowId, result.title, lease.app);
      state.snapshotId = result.snapshotId;
      this.updateWindowDisplay(state, result);
      this.schedulePanelState(call.sessionId);
      return result;
    } catch (error) {
      throw queryError(error);
    }
  }
  async screenshot(call, args) {
    this.requireClient();
    if (args.maxSide !== void 0) requireInteger(args.maxSide, "maxSide");
    const state = this.state(call.sessionId);
    const windowId = args.windowId ?? this.requireActiveWindow(state);
    const app = state.windowId === windowId && state.app ? state.app : await this.resolveWindowIdentity(windowId, call.signal);
    const lease = await this.authorizeWindowApp(call, windowId, app, "operate", state);
    const params = { windowId, preview: true };
    if (args.maxSide !== void 0) params.maxSide = args.maxSide;
    const result = await this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "screenshot",
      params,
      { retryOnExit: true }
    );
    if (args.background) {
      this.recordPanelPreview(state, result.captureId, result.preview, result.capturedAt);
    } else {
      if (state.windowId !== result.windowId) this.applyTarget(state, result.windowId, void 0, lease.app);
      this.registerCapture(state, result);
      this.updateWindowDisplay(state, result);
    }
    this.schedulePanelState(call.sessionId);
    return result;
  }
  /** Sample a bounded burst of frames for the model (`cua_watch`). Window
   *  targets reuse the per-application grant; desktop/monitor targets need the
   *  synthetic screen-capture grant. All arguments are validated before any
   *  approval prompt, and nothing here touches the panel stream, the active
   *  target, or the capture LRU. */
  async watch(call, args = {}) {
    const targetValue = args.target === void 0 ? "window" : args.target;
    if (targetValue !== "window" && targetValue !== "desktop" && targetValue !== "monitor") {
      throw new CuaHelperError("INVALID_ARGUMENT", 'target must be "window", "desktop", or "monitor"');
    }
    const target = targetValue;
    let windowId;
    let monitorId;
    if (target === "window") {
      if (args.monitorId !== void 0) {
        throw new CuaHelperError("INVALID_ARGUMENT", 'monitorId is only valid when target is "monitor"');
      }
      if (args.windowId !== void 0) {
        if (typeof args.windowId !== "string" || args.windowId.trim().length === 0) {
          throw new CuaHelperError("INVALID_ARGUMENT", "windowId must be a non-empty string");
        }
        windowId = args.windowId.trim();
      }
    } else if (target === "monitor") {
      if (args.windowId !== void 0) {
        throw new CuaHelperError("INVALID_ARGUMENT", 'windowId is only valid when target is "window"');
      }
      if (typeof args.monitorId !== "string" || args.monitorId.trim().length === 0) {
        throw new CuaHelperError("INVALID_ARGUMENT", 'monitorId is required when target is "monitor"');
      }
      monitorId = args.monitorId.trim();
    } else {
      if (args.windowId !== void 0) {
        throw new CuaHelperError("INVALID_ARGUMENT", 'windowId is only valid when target is "window"');
      }
      if (args.monitorId !== void 0) {
        throw new CuaHelperError("INVALID_ARGUMENT", 'monitorId is only valid when target is "monitor"');
      }
    }
    const fps = watchInteger(args.fps, "fps", WATCH_MIN_FPS, WATCH_MAX_FPS, WATCH_DEFAULT_FPS);
    const durationMs = watchInteger(
      args.durationMs,
      "durationMs",
      WATCH_MIN_DURATION_MS,
      WATCH_MAX_DURATION_MS,
      WATCH_DEFAULT_DURATION_MS
    );
    const maxFrames = watchInteger(args.maxFrames, "maxFrames", 1, WATCH_MAX_FRAMES, WATCH_DEFAULT_MAX_FRAMES);
    const maxSide = watchInteger(
      args.maxSide,
      "maxSide",
      WATCH_MAX_SIDE_MIN,
      WATCH_MAX_SIDE_MAX,
      WATCH_DEFAULT_MAX_SIDE
    );
    const burst = { fps, durationMs, maxFrames, maxSide };
    if (target === "window") {
      return this.watchWindow(call, { windowId, ...burst });
    }
    return this.watchScreen(call, { target, monitorId, ...burst });
  }
  async watchWindow(call, options) {
    this.requireClient();
    const state = this.state(call.sessionId);
    const windowId = options.windowId ?? this.requireActiveWindow(state);
    const app = state.windowId === windowId && state.app ? state.app : await this.resolveWindowIdentity(windowId, call.signal);
    const lease = await this.authorizeWindowApp(call, windowId, app, "operate", state);
    const started = this.now();
    const deadline = started + options.durationMs;
    const interval = Math.max(1, Math.round(1e3 / options.fps));
    const collector = new WatchFrameCollector();
    let nextAt = started;
    let samples = 0;
    while (collector.frames.length < options.maxFrames && samples < WATCH_MAX_WINDOW_SAMPLES) {
      const now = this.now();
      if (collector.frames.length > 0 && now >= deadline) break;
      if (now < nextAt) {
        await delay(Math.min(nextAt, deadline) - now, call.signal);
        if (collector.frames.length > 0 && this.now() >= deadline) break;
      }
      const shot = await this.dispatchForState(
        state,
        call.sessionId,
        lease,
        call.signal,
        "screenshot",
        { windowId, maxSide: options.maxSide },
        { retryOnExit: true }
      );
      samples += 1;
      const t = this.now();
      collector.add({
        tMs: Math.max(0, t - started),
        width: shot.pixelWidth,
        height: shot.pixelHeight,
        capturedAt: shot.capturedAt,
        mimeType: shot.mimeType,
        data: shot.data
      });
      nextAt = t + interval;
    }
    const reason = collector.frames.length >= options.maxFrames ? "max_frames" : samples >= WATCH_MAX_WINDOW_SAMPLES ? "sample_limit" : "duration";
    if (collector.frames.length === 0) {
      throw new CuaHelperError(
        "NO_FRAMES",
        `No window frames were captured within ${options.durationMs} ms; retry with a longer duration_ms.`
      );
    }
    return {
      target: "window",
      windowId,
      fps: options.fps,
      durationMs: options.durationMs,
      frames: collector.frames,
      skipped: collector.skipped,
      reason
    };
  }
  async watchScreen(call, options) {
    const client = this.requireClient();
    if (client.info === null) {
      await client.call("ping", {}, { signal: call.signal });
    }
    if (client.info?.capabilities.stream?.supported !== true) {
      throw new CuaHelperError(
        "STREAM_UNSUPPORTED",
        "Screen capture streaming is not supported by this helper; update the helper."
      );
    }
    if (options.target === "monitor" && options.monitorId) {
      const displays = client.info.environment?.displays;
      if (Array.isArray(displays) && displays.length > 0 && !displays.some((display) => display.id === options.monitorId)) {
        throw new CuaHelperError(
          "INVALID_ARGUMENT",
          `monitorId must be one of the reported monitor ids: ${displays.map((display) => display.id).join(", ")}`
        );
      }
    }
    const lease = await this.authorizeApp(call, SCREEN_CAPTURE_IDENTITY, "screen");
    const params = {
      target: options.target,
      fps: options.fps,
      maxSide: options.maxSide,
      quality: STREAM_QUALITY,
      maxFrameBytes: STREAM_MAX_FRAME_BYTES
    };
    if (options.monitorId) params.monitorId = options.monitorId;
    return this.permissions.runLease(lease, call.signal, async (leaseSignal) => {
      let streamId = null;
      try {
        const started = this.now();
        const startResult = await client.call("streamStart", params, { signal: leaseSignal });
        if (!startResult || typeof startResult !== "object" || typeof startResult.streamId !== "string" || startResult.streamId.length === 0) {
          throw new CuaHelperError("PROTOCOL_ERROR", "Helper streamStart did not return a stream id.");
        }
        streamId = startResult.streamId;
        const nominalWidth = typeof startResult.width === "number" && Number.isFinite(startResult.width) ? Math.trunc(startResult.width) : 0;
        const nominalHeight = typeof startResult.height === "number" && Number.isFinite(startResult.height) ? Math.trunc(startResult.height) : 0;
        const resultMonitorId = typeof startResult.monitorId === "string" && startResult.monitorId.length > 0 ? startResult.monitorId : options.monitorId;
        const deadline = started + options.durationMs;
        const firstDeadline = deadline + WATCH_FIRST_FRAME_GRACE_MS;
        const pollInterval = Math.max(50, Math.round(500 / options.fps));
        const collector = new WatchFrameCollector();
        let seq = 0;
        let nextPollAt = started;
        let reason = "duration";
        while (collector.frames.length < options.maxFrames) {
          const endAt = collector.frames.length === 0 ? firstDeadline : deadline;
          const now = this.now();
          if (now >= endAt) break;
          if (now < nextPollAt) {
            await delay(Math.min(nextPollAt, endAt) - now, leaseSignal);
            if (this.now() >= (collector.frames.length === 0 ? firstDeadline : deadline)) break;
          }
          const result = await client.call(
            "streamFrame",
            { streamId, sinceSeq: seq },
            { signal: leaseSignal }
          );
          const rawState = typeof result?.state === "string" ? result.state : void 0;
          const resultError = parseStreamError(result?.error);
          if (typeof result?.seq === "number" && Number.isFinite(result.seq)) {
            seq = Math.max(seq, Math.trunc(result.seq));
          }
          if (rawState === "error" || resultError !== null) {
            throw new CuaHelperError(
              resultError?.code ?? "STREAM_ERROR",
              resultError?.message ?? "Screen capture stream failed."
            );
          }
          if (rawState === "stopped" || result?.active === false && rawState !== "starting" && rawState !== "active") {
            const stopReason = typeof result?.reason === "string" ? result.reason : "";
            if (stopReason === "desktop_locked") {
              throw new CuaHelperError("NO_INTERACTIVE_DESKTOP", "The desktop is locked or not interactive.");
            }
            if (stopReason === "monitor_changed") {
              throw new CuaHelperError(
                "DISPLAY_CHANGED",
                "The display layout changed while watching; take a new screenshot."
              );
            }
            reason = "stream_stopped";
            break;
          }
          const data = typeof result?.data === "string" && result.data.length > 0 ? result.data : null;
          if (data !== null) {
            const t = this.now();
            collector.add({
              tMs: Math.max(0, t - started),
              width: typeof result?.width === "number" && Number.isFinite(result.width) ? Math.trunc(result.width) : nominalWidth,
              height: typeof result?.height === "number" && Number.isFinite(result.height) ? Math.trunc(result.height) : nominalHeight,
              capturedAt: typeof result?.capturedAt === "number" && Number.isFinite(result.capturedAt) ? result.capturedAt : t,
              mimeType: typeof result?.mimeType === "string" && result.mimeType.length > 0 ? result.mimeType : "image/jpeg",
              data
            });
          }
          nextPollAt = this.now() + pollInterval;
        }
        if (collector.frames.length >= options.maxFrames) reason = "max_frames";
        if (collector.frames.length === 0) {
          throw new CuaHelperError(
            "NO_FRAMES",
            `No screen frames were captured within ${options.durationMs} ms; retry with a longer duration_ms.`
          );
        }
        return {
          target: options.target,
          ...resultMonitorId ? { monitorId: resultMonitorId } : {},
          fps: options.fps,
          durationMs: options.durationMs,
          frames: collector.frames,
          skipped: collector.skipped,
          reason
        };
      } finally {
        if (streamId) await client.call("streamStop", { streamId }).catch(() => void 0);
      }
    });
  }
  /** One post-action frame for input tool results when `actionFrame` is on.
   *  Best effort: returns null on any failure and never changes the target,
   *  the capture LRU, the preview, or panel state (direct helper screenshot,
   *  no preview bytes). */
  async actionFrame(call) {
    if (!this.actionFrameEnabled) return null;
    try {
      const state = this.state(call.sessionId);
      if (!state.windowId || !state.app) return null;
      const windowId = state.windowId;
      const lease = await this.authorizeWindowApp(call, windowId, state.app, "operate", state);
      const shot = await this.dispatchForState(
        state,
        call.sessionId,
        lease,
        call.signal,
        "screenshot",
        { windowId, maxSide: ACTION_FRAME_MAX_SIDE },
        { retryOnExit: true }
      );
      return {
        data: shot.data,
        mimeType: shot.mimeType,
        width: shot.pixelWidth,
        height: shot.pixelHeight
      };
    } catch {
      return null;
    }
  }
  async activate(call, windowId) {
    this.requireClient();
    const state = this.state(call.sessionId);
    const target = windowId ?? this.requireActiveWindow(state);
    const app = state.windowId === target && state.app ? state.app : await this.resolveWindowIdentity(target, call.signal);
    const lease = await this.authorizeWindowApp(call, target, app, "operate", state);
    const result = await this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "activateWindow",
      { windowId: target }
    );
    if (state.windowId !== target) this.applyTarget(state, target, void 0, lease.app);
    return result;
  }
  async launch(call, args) {
    this.requireClient();
    this.validateLaunchPath(args.path);
    if (args.args !== void 0) {
      if (!Array.isArray(args.args) || args.args.some((arg) => typeof arg !== "string")) {
        throw new CuaHelperError("INVALID_ARGUMENT", "args must be an array of strings");
      }
      if (args.args.length > 64) {
        throw new CuaHelperError("INVALID_ARGUMENT", "too many launch arguments");
      }
    }
    if (args.cwd !== void 0) {
      if (!isFullyQualifiedWindowsPath(args.cwd)) {
        throw new CuaHelperError("INVALID_ARGUMENT", "cwd must be a fully qualified path");
      }
      if (!this.isDirectory(args.cwd)) {
        throw new CuaHelperError("INVALID_ARGUMENT", "cwd does not exist");
      }
    }
    const app = appIdentityFromPath(args.path);
    const lease = await this.authorizeApp(call, app, "launch");
    const params = { path: args.path };
    if (args.args && args.args.length > 0) params.args = args.args;
    if (args.cwd !== void 0) params.cwd = args.cwd;
    return this.callHelper(lease, call.signal, "launchApp", params);
  }
  async click(call, args) {
    this.requireClient();
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    if (args.holdMs !== void 0) {
      requireInteger(args.holdMs, "holdMs");
      if (args.holdMs < 0 || args.holdMs > 5e3) {
        throw new CuaHelperError("INVALID_ARGUMENT", "holdMs must be between 0 and 5000");
      }
    }
    if (args.relative === true) await this.ensureInputExtras(call, "relative");
    if (args.holdMs !== void 0 && args.holdMs > 0) await this.ensureInputExtras(call, "holdMs");
    const target = this.targetFrom(state, args.elementId, args.x, args.y, args.captureId, args.relative === true);
    if (!target) throw new CuaHelperError("INVALID_ARGUMENT", "Provide element_id or x and y for the click point.");
    validateMouseButton(args.button);
    validateModifiers(args.modifiers);
    if (args.count !== void 0) {
      requireInteger(args.count, "count");
      if (args.count < 1 || args.count > 3) {
        throw new CuaHelperError("INVALID_ARGUMENT", "count must be between 1 and 3");
      }
    }
    const params = { windowId, target, owner: call.sessionId };
    if (args.button !== void 0) params.button = args.button;
    if (args.count !== void 0) params.count = args.count;
    if (args.modifiers && args.modifiers.length > 0) params.modifiers = args.modifiers;
    if (args.holdMs !== void 0) params.holdMs = args.holdMs;
    if (this.overlayFeedbackEnabled()) params.feedback = true;
    const lease = await this.authorizeActive(call, app, state);
    const holdBudget = 5e3 + (args.holdMs ?? 0) * (args.count ?? 1) + 2e3;
    const result = await this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "click",
      params,
      { timeoutMs: holdBudget }
    );
    this.trackHeld(state, result);
    return result;
  }
  async drag(call, args) {
    this.requireClient();
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    if (args.relative === true) await this.ensureInputExtras(call, "relative");
    const from = this.targetFrom(
      state,
      args.fromElementId,
      args.fromX,
      args.fromY,
      args.fromCaptureId,
      args.relative === true
    );
    const to = this.targetFrom(
      state,
      args.toElementId,
      args.toX,
      args.toY,
      args.toCaptureId,
      args.relative === true
    );
    if (!from || !to) {
      throw new CuaHelperError(
        "INVALID_ARGUMENT",
        "Provide from_element_id or from_x/from_y, and to_element_id or to_x/to_y."
      );
    }
    validateMouseButton(args.button);
    if (args.durationMs !== void 0) requireInteger(args.durationMs, "durationMs");
    const params = { windowId, from, to, owner: call.sessionId };
    if (args.button !== void 0) params.button = args.button;
    if (args.durationMs !== void 0) params.durationMs = args.durationMs;
    if (this.overlayFeedbackEnabled()) params.feedback = true;
    const lease = await this.authorizeActive(call, app, state);
    const result = await this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "drag",
      params
    );
    this.trackHeld(state, result);
    return result;
  }
  async scroll(call, args) {
    this.requireClient();
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    const hasAt = args.atElementId !== void 0 || args.atX !== void 0 || args.atY !== void 0;
    let at;
    if (hasAt) {
      if (args.relative === true) await this.ensureInputExtras(call, "relative");
      at = this.targetFrom(state, args.atElementId, args.atX, args.atY, args.atCaptureId, args.relative === true);
      if (!at) throw new CuaHelperError("INVALID_ARGUMENT", "Provide at_element_id or at_x and at_y for the scroll point.");
    }
    if (args.dx !== void 0) requireInteger(args.dx, "dx");
    if (args.dy !== void 0) requireInteger(args.dy, "dy");
    const dx = args.dx ?? 0;
    const dy = args.dy ?? 0;
    if (dx < -50 || dx > 50 || dy < -50 || dy > 50) {
      throw new CuaHelperError("INVALID_ARGUMENT", "dx and dy are limited to 50 notches per call");
    }
    if (dx === 0 && dy === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "dx or dy must be non-zero");
    }
    const params = { windowId, owner: call.sessionId };
    if (args.dx !== void 0) params.dx = args.dx;
    if (args.dy !== void 0) params.dy = args.dy;
    if (at) params.at = at;
    if (this.overlayFeedbackEnabled()) params.feedback = true;
    const lease = await this.authorizeActive(call, app, state);
    const result = await this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "scroll",
      params
    );
    this.trackHeld(state, result);
    return result;
  }
  async typeText(call, text) {
    this.requireClient();
    if (typeof text !== "string" || text.length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "text must not be empty");
    }
    if (text.length > 8e3) {
      throw new CuaHelperError("INVALID_ARGUMENT", "text exceeds 8000 characters; split it into smaller calls");
    }
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    const lease = await this.authorizeActive(call, app, state);
    const params = { windowId, text, owner: call.sessionId };
    if (this.overlayFeedbackEnabled()) params.feedback = true;
    const result = await this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "typeText",
      params
    );
    this.updateImeState(state, result);
    this.trackHeld(state, result);
    return result;
  }
  async pressKey(call, chord) {
    this.requireClient();
    validateKeyChord(chord);
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    const lease = await this.authorizeActive(call, app, state);
    const params = { windowId, chord, owner: call.sessionId };
    if (this.overlayFeedbackEnabled()) params.feedback = true;
    const result = await this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "pressKey",
      params
    );
    this.trackHeld(state, result);
    return result;
  }
  async move(call, args) {
    this.requireClient();
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    if (args.relative === true) await this.ensureInputExtras(call, "relative");
    const target = this.targetFrom(state, args.elementId, args.x, args.y, args.captureId, args.relative === true);
    if (!target) throw new CuaHelperError("INVALID_ARGUMENT", "Provide element_id or x and y for the move point.");
    await this.ensureInputExtras(call, "mouseMove");
    const params = { windowId, target, owner: call.sessionId };
    if (this.overlayFeedbackEnabled()) params.feedback = true;
    const lease = await this.authorizeActive(call, app, state);
    const result = await this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "mouseMove",
      params
    );
    this.trackHeld(state, result);
    return result;
  }
  async toggleMouse(call, args) {
    this.requireClient();
    validateMouseButton(args.button);
    if (args.state !== "down" && args.state !== "up") {
      throw new CuaHelperError("INVALID_ARGUMENT", 'state must be "down" or "up"');
    }
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    await this.ensureInputExtras(call, "toggleMouse");
    const params = {
      windowId,
      button: args.button,
      state: args.state,
      owner: call.sessionId
    };
    if (args.state === "down" && this.overlayFeedbackEnabled()) params.feedback = true;
    const lease = await this.authorizeActive(call, app, state);
    const result = await this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "toggleMouse",
      params
    );
    this.trackHeld(state, result);
    return result;
  }
  async keyEvent(call, args) {
    this.requireClient();
    if (typeof args.key !== "string" || args.key.trim().length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "key must be a non-empty key name");
    }
    if (args.state !== "down" && args.state !== "up") {
      throw new CuaHelperError("INVALID_ARGUMENT", 'state must be "down" or "up"');
    }
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    await this.ensureInputExtras(call, "keyEvent");
    const params = {
      windowId,
      key: args.key.trim(),
      state: args.state,
      owner: call.sessionId
    };
    if (args.state === "down" && this.overlayFeedbackEnabled()) params.feedback = true;
    const lease = await this.authorizeActive(call, app, state);
    const result = await this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "sendKeyEvent",
      params
    );
    this.trackHeld(state, result);
    return result;
  }
  async show(call, windowId) {
    this.requireClient();
    if (windowId !== void 0 && (typeof windowId !== "string" || windowId.trim().length === 0)) {
      throw new CuaHelperError("INVALID_ARGUMENT", "windowId must be a non-empty string");
    }
    const state = this.state(call.sessionId);
    const target = windowId !== void 0 ? windowId.trim() : this.requireActiveWindow(state);
    await this.ensureInputExtras(call, "show");
    const app = state.windowId === target && state.app ? state.app : await this.resolveWindowIdentity(target, call.signal);
    const lease = await this.authorizeWindowApp(call, target, app, "operate", state);
    return this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "showWindow",
      { windowId: target }
    );
  }
  async listActions(call, args) {
    this.requireClient();
    if (typeof args.elementId !== "string" || args.elementId.length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "element_id is required");
    }
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    await this.ensureUiaActions(call);
    const snapshotId = this.requireSnapshot(state);
    const lease = await this.authorizeActive(call, app, state);
    return this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "listActions",
      { windowId, snapshotId, elementId: args.elementId }
    );
  }
  async performAction(call, args) {
    this.requireClient();
    if (typeof args.elementId !== "string" || args.elementId.length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "element_id is required");
    }
    if (typeof args.action !== "string" || args.action.length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "action is required");
    }
    if (!PATTERN_ACTIONS.has(args.action)) {
      throw new CuaHelperError(
        "INVALID_ARGUMENT",
        `Unknown action "${args.action}"; call cua_list_actions for the supported action names`
      );
    }
    if (args.argument !== void 0 && (args.argument === null || typeof args.argument !== "object" || Array.isArray(args.argument))) {
      throw new CuaHelperError("INVALID_ARGUMENT", "argument must be an object");
    }
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    await this.ensureUiaActions(call);
    const snapshotId = this.requireSnapshot(state);
    const params = {
      windowId,
      snapshotId,
      elementId: args.elementId,
      action: args.action
    };
    if (args.argument !== void 0) params.argument = args.argument;
    const lease = await this.authorizeActive(call, app, state);
    return this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "performAction",
      params
    );
  }
  async selectText(call, args) {
    this.requireClient();
    if (typeof args.elementId !== "string" || args.elementId.length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "element_id is required");
    }
    if (typeof args.text !== "string" || args.text.length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "text must not be empty");
    }
    if (args.text.length > 2e3) {
      throw new CuaHelperError("INVALID_ARGUMENT", "text exceeds 2000 characters");
    }
    if (args.prefix !== void 0 && (typeof args.prefix !== "string" || args.prefix.length > 500)) {
      throw new CuaHelperError("INVALID_ARGUMENT", "prefix must be a string of at most 500 characters");
    }
    if (args.suffix !== void 0 && (typeof args.suffix !== "string" || args.suffix.length > 500)) {
      throw new CuaHelperError("INVALID_ARGUMENT", "suffix must be a string of at most 500 characters");
    }
    if (args.selectionType !== void 0 && args.selectionType !== "text" && args.selectionType !== "cursor_before" && args.selectionType !== "cursor_after") {
      throw new CuaHelperError("INVALID_ARGUMENT", "selection_type must be text, cursor_before or cursor_after");
    }
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    await this.ensureUiaActions(call);
    const snapshotId = this.requireSnapshot(state);
    const params = {
      windowId,
      snapshotId,
      elementId: args.elementId,
      text: args.text
    };
    if (args.prefix !== void 0) params.prefix = args.prefix;
    if (args.suffix !== void 0) params.suffix = args.suffix;
    if (args.selectionType !== void 0) params.selectionType = args.selectionType;
    const lease = await this.authorizeActive(call, app, state);
    return this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "selectText",
      params
    );
  }
  heldInputs(sessionId) {
    return this.sessions.get(sessionId)?.heldInputs.slice() ?? [];
  }
  /** Release keys/buttons this session still holds (revocation, eviction, dispose). */
  releaseHeldInputs(sessionId) {
    const state = this.sessions.get(sessionId);
    if (state) state.heldInputs = [];
    const client = this.client;
    if (!client) return;
    void client.call("releaseHeld", { owner: sessionId }).catch(() => void 0);
  }
  trackHeld(state, result) {
    if (!result || typeof result !== "object") return;
    const held = result.held;
    if (!Array.isArray(held)) return;
    state.heldInputs = held.filter((item) => typeof item === "string");
  }
  async ensureInputExtras(call, feature) {
    const client = this.requireClient();
    if (client.info === null) {
      await client.call("ping", {}, { signal: call.signal });
    }
    if (client.info?.capabilities.inputExtras?.[feature] !== true) {
      throw new CuaHelperError("UNSUPPORTED", `This helper does not support ${feature}; update the helper`);
    }
  }
  async ensureUiaActions(call) {
    const client = this.requireClient();
    if (client.info === null) {
      await client.call("ping", {}, { signal: call.signal });
    }
    if (client.info?.capabilities.uiaExtras?.actions !== true) {
      throw new CuaHelperError("UNSUPPORTED", "This helper does not support UIA actions; update the helper");
    }
  }
  overlaySupported() {
    return this.client?.info?.capabilities.overlay?.supported === true;
  }
  overlayFeedbackEnabled() {
    return this.overlayFeedback && this.overlaySupported();
  }
  /** Draw transient annotations over the screen. Coordinates are in the
   *  referenced capture's pixel space (same convention as click x/y). */
  async annotate(call, args) {
    const client = this.requireClient();
    if (!this.overlaySupported()) {
      throw new CuaHelperError("OVERLAY_UNSUPPORTED", "The helper does not support screen overlays; update the helper");
    }
    const items = normalizeAnnotateItems(args.items);
    let ttlMs = ANNOTATE_DEFAULT_TTL_MS;
    if (args.ttlMs !== void 0) {
      ttlMs = requireInteger(args.ttlMs, "ttlMs");
      if (ttlMs < ANNOTATE_MIN_TTL_MS || ttlMs > ANNOTATE_MAX_TTL_MS) {
        throw new CuaHelperError("INVALID_ARGUMENT", `ttlMs must be between ${ANNOTATE_MIN_TTL_MS} and ${ANNOTATE_MAX_TTL_MS}`);
      }
    }
    const state = this.state(call.sessionId);
    this.pruneCaptures(state);
    const captureId = typeof args.captureId === "string" && args.captureId.length > 0 ? args.captureId : state.captureId;
    if (!captureId) {
      throw new CuaHelperError("OBSERVATION_REQUIRED", "Call cua_screenshot for the active window before cua_annotate.");
    }
    const capture = state.captures.get(captureId);
    if (!capture || capture.windowId !== state.windowId) {
      throw new CuaHelperError("STALE_SNAPSHOT", "The capture is unknown, expired, or belongs to another window; take a new screenshot.");
    }
    const bounds = capture.bounds;
    if (!bounds) {
      throw new CuaHelperError("STALE_SNAPSHOT", "The capture has no screen bounds; take a new screenshot.");
    }
    const scale = capture.scale > 0 ? capture.scale : 1;
    const maxLocalX = Math.max(0, capture.windowWidth - 1);
    const maxLocalY = Math.max(0, capture.windowHeight - 1);
    const toScreenX = (value) => bounds.x + Math.min(maxLocalX, Math.max(0, Math.floor(value / scale)));
    const toScreenY = (value) => bounds.y + Math.min(maxLocalY, Math.max(0, Math.floor(value / scale)));
    const toSize = (value) => Math.max(1, Math.round(value / scale));
    const elements = items.map((item) => {
      if (item.kind === "rect" || item.kind === "ellipse") {
        return {
          kind: item.kind,
          x: toScreenX(item.x),
          y: toScreenY(item.y),
          width: toSize(item.width),
          height: toSize(item.height),
          ...item.color ? { color: item.color } : {},
          ...item.strokeWidth !== void 0 ? { strokeWidth: item.strokeWidth } : {},
          ...item.fill !== void 0 ? { fill: item.fill } : {}
        };
      }
      if (item.kind === "line" || item.kind === "arrow") {
        return {
          kind: item.kind,
          x1: toScreenX(item.x1),
          y1: toScreenY(item.y1),
          x2: toScreenX(item.x2),
          y2: toScreenY(item.y2),
          ...item.color ? { color: item.color } : {},
          ...item.strokeWidth !== void 0 ? { strokeWidth: item.strokeWidth } : {}
        };
      }
      return {
        kind: "text",
        x: toScreenX(item.x),
        y: toScreenY(item.y),
        text: item.text,
        ...item.color ? { color: item.color } : {},
        ...item.fontSize !== void 0 ? { fontSize: item.fontSize } : {}
      };
    });
    const result = await client.call(
      "overlayShow",
      { elements, ttlMs },
      { signal: call.signal }
    );
    if (!Array.isArray(result?.ids) || typeof result?.expiresAt !== "number" || !Number.isFinite(result.expiresAt)) {
      throw new CuaHelperError("PROTOCOL_ERROR", "Helper overlayShow response is missing ids or expiresAt");
    }
    const ids = result.ids.filter((id) => typeof id === "string");
    const expiresAt = result.expiresAt;
    const now = this.now();
    const tracked = state.overlay ?? /* @__PURE__ */ new Map();
    for (const [id, expiry] of tracked) {
      if (expiry <= now) tracked.delete(id);
    }
    for (const id of ids) tracked.set(id, expiresAt);
    state.overlay = tracked;
    this.scheduleOverlayExpiry(call.sessionId, state);
    this.schedulePanelState(call.sessionId);
    return { ids, expiresAt };
  }
  /** Clear this session's annotations (all tracked ids when `ids` is omitted
   *  or empty; ids not owned by this session are ignored). */
  async clearOverlay(sessionId, ids) {
    const state = this.state(sessionId);
    const tracked = state.overlay;
    if (!tracked || tracked.size === 0) return 0;
    let wanted;
    if (ids === void 0) {
      wanted = Array.from(tracked.keys());
    } else {
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || id.length === 0)) {
        throw new CuaHelperError("INVALID_ARGUMENT", "ids must be an array of overlay element ids");
      }
      wanted = ids.length === 0 ? Array.from(tracked.keys()) : ids.filter((id) => tracked.has(id));
      if (wanted.length === 0) return 0;
    }
    const client = this.client;
    if (!client || !this.overlaySupported()) {
      state.overlay = null;
      this.clearOverlayExpiry(sessionId);
      return 0;
    }
    const result = await client.call("overlayClear", { ids: wanted });
    if (typeof result?.cleared !== "number" || !Number.isFinite(result.cleared)) {
      throw new CuaHelperError("PROTOCOL_ERROR", "Helper overlayClear response is missing cleared");
    }
    for (const id of wanted) tracked.delete(id);
    if (tracked.size === 0) state.overlay = null;
    this.scheduleOverlayExpiry(sessionId, state);
    this.schedulePanelState(sessionId);
    return result.cleared;
  }
  overlayView(state) {
    const supported = this.overlaySupported();
    const now = this.now();
    const count = state.overlay ? Array.from(state.overlay.values()).filter((expiry) => expiry > now).length : 0;
    return { supported, active: supported && count > 0, count };
  }
  clearOverlayExpiry(sessionId) {
    const timer = this.overlayExpiryTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.overlayExpiryTimers.delete(sessionId);
  }
  // Republishes panel state when the earliest tracked annotation expires so
  // the Clear annotations button hides without waiting for the next poll.
  scheduleOverlayExpiry(sessionId, state) {
    this.clearOverlayExpiry(sessionId);
    if (!state.overlay || state.overlay.size === 0) return;
    const now = this.now();
    let earliest = Infinity;
    for (const expiry of state.overlay.values()) {
      if (expiry > now && expiry < earliest) earliest = expiry;
    }
    if (!Number.isFinite(earliest)) return;
    const timer = setTimeout(() => {
      this.overlayExpiryTimers.delete(sessionId);
      const current = this.sessions.get(sessionId);
      if (!current) return;
      this.schedulePanelState(sessionId);
      this.scheduleOverlayExpiry(sessionId, current);
    }, Math.max(0, earliest - now) + 5);
    timer.unref?.();
    this.overlayExpiryTimers.set(sessionId, timer);
  }
  async invoke(call, elementId) {
    this.requireClient();
    if (typeof elementId !== "string" || elementId.length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "elementId is required");
    }
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    const snapshotId = this.requireSnapshot(state);
    const lease = await this.authorizeActive(call, app, state);
    return this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "invokeElement",
      { windowId, snapshotId, elementId }
    );
  }
  async setValue(call, elementId, value) {
    this.requireClient();
    if (typeof elementId !== "string" || elementId.length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "elementId is required");
    }
    if (typeof value === "string") {
      if (value.length > 1e4) {
        throw new CuaHelperError("INVALID_ARGUMENT", "value exceeds 10000 characters");
      }
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new CuaHelperError("INVALID_ARGUMENT", "value must be a finite number");
    } else {
      throw new CuaHelperError("INVALID_ARGUMENT", "value must be a string or number");
    }
    const state = this.state(call.sessionId);
    const { windowId, app } = this.requireActiveTarget(state);
    const snapshotId = this.requireSnapshot(state);
    const lease = await this.authorizeActive(call, app, state);
    return this.dispatchForState(
      state,
      call.sessionId,
      lease,
      call.signal,
      "setValue",
      { windowId, snapshotId, elementId, value }
    );
  }
  permissionState() {
    return this.permissions.state();
  }
  sessionApps(sessionId) {
    return this.permissions.sessionState(sessionId);
  }
  revokeAlways(appId) {
    return this.permissions.revokeAlways(appId);
  }
  clearDenial(appId) {
    return this.permissions.clearDenial(appId);
  }
  async revokeSession(sessionId, appId) {
    const changed = await this.permissions.revokeSession(sessionId, appId);
    if (changed) this.schedulePanelState(sessionId);
    return changed;
  }
  activeAppName(sessionId) {
    return this.state(sessionId).app?.name ?? null;
  }
  recordActivity(sessionId, entry) {
    const state = this.state(sessionId);
    state.activity.push(entry);
    if (state.activity.length > MAX_ACTIVITY) state.activity.splice(0, state.activity.length - MAX_ACTIVITY);
    this.schedulePanelState(sessionId);
  }
  noteDesktopAvailability(available) {
    this.desktopAvailable = available;
    this.desktopAvailableForPid = this.client?.info?.pid ?? null;
    this.scheduleAllPanelStates();
  }
  /** Record a tool/helper failure against the capability that owns its code. */
  recordError(error) {
    const id = capabilityForError(error);
    if (!id) return;
    const code = error instanceof CuaHelperError ? error.code : "ERROR";
    const message = error instanceof Error ? error.message : String(error);
    this.lastErrors.set(id, { code, message, at: this.now() });
    this.scheduleAllPanelStates();
  }
  diagnostics(sessionId) {
    const info = this.client?.info ?? null;
    const now = this.now();
    const helper = this.client;
    const running = helper?.running ?? false;
    const entry = (id, state, reason, detail) => {
      const lastError = this.lastErrors.get(id);
      return {
        id,
        state,
        ...reason ? { reason } : {},
        ...detail ? { detail } : {},
        lastCheckedAt: now,
        ...lastError ? { lastError } : {}
      };
    };
    const diagnostics = [];
    if (this.problem) {
      diagnostics.push(entry("helper", "unavailable", "HELPER_UNSUPPORTED", this.problem));
    } else if (!info) {
      diagnostics.push(entry("helper", running ? "unknown" : "unavailable", "HELPER_NOT_STARTED", "Helper has not started yet."));
    } else {
      diagnostics.push(entry("helper", "ready", void 0, `helper v${info.helperVersion} (${info.arch}, build ${info.osBuild})`));
    }
    if (!info) {
      diagnostics.push(entry("desktop", "unknown"));
      diagnostics.push(entry("capture", "unknown"));
      diagnostics.push(entry("uia", "unknown"));
      diagnostics.push(entry("input", "unknown"));
      diagnostics.push(entry("metadata", "unknown"));
    } else {
      const desktop = info.environment?.interactiveDesktop ?? info.capabilities.interactiveDesktop;
      const effectiveDesktop = this.desktopAvailable !== null && this.desktopAvailableForPid === info.pid ? this.desktopAvailable : desktop;
      const monitorDetail = describeMonitors(info.environment);
      diagnostics.push(effectiveDesktop ? entry("desktop", "ready", void 0, monitorDetail ? `Interactive desktop \xB7 ${monitorDetail}` : "Interactive desktop") : entry("desktop", "unavailable", "DESKTOP_LOCKED", "Desktop is locked or not interactive"));
      const capture = info.capabilities.capture;
      const backends = info.capabilities.captureBackends;
      diagnostics.push(capture === "wgc" ? entry("capture", "ready", "WGC", backends?.printWindow === false ? "Windows Graphics Capture" : "Windows Graphics Capture (PrintWindow fallback available)") : entry("capture", "degraded", "PRINTWINDOW_FALLBACK", "Windows Graphics Capture is unavailable; using PrintWindow"));
      diagnostics.push(info.capabilities.uia ? entry("uia", "ready", void 0, info.capabilities.uiaPatterns?.length ? `UI Automation: ${info.capabilities.uiaPatterns.join(", ")}` : "UI Automation") : entry("uia", "unavailable", "UIA_UNAVAILABLE"));
      diagnostics.push(entry("input", "ready", void 0, describeInput(info.capabilities)));
      const meta = info.capabilities.metadata;
      if (meta) {
        const missing = [
          meta.aumid === false ? "aumid" : "",
          meta.packageFamily === false ? "packageFamily" : "",
          meta.ownerWindow === false ? "ownerWindow" : ""
        ].filter((item) => item.length > 0);
        diagnostics.push(missing.length > 0 ? entry("metadata", "degraded", "METADATA_PARTIAL", `Window metadata unavailable: ${missing.join(", ")}`) : entry("metadata", "ready", void 0, "AUMID, package family, and owner window metadata"));
      } else {
        diagnostics.push(info.capabilities.windowMetadata === false ? entry("metadata", "unknown", "METADATA_UNAVAILABLE", "Helper does not report window metadata details") : entry("metadata", "ready", void 0, "AUMID, package family, and owner window metadata"));
      }
    }
    const streamCapability = info?.capabilities.stream;
    diagnostics.push(entry("preview", info ? "ready" : "unknown", void 0, streamCapability?.supported ? `Thumbnails + live screen stream (WGC, up to ${streamCapability.maxFps} fps)` : "Thumbnails via screenshot preview"));
    const overlayCapability = info?.capabilities.overlay;
    if (!info) {
      diagnostics.push(entry("overlay", "unknown"));
    } else if (!overlayCapability || !overlayCapability.supported) {
      diagnostics.push(entry("overlay", "unavailable", "OVERLAY_UNSUPPORTED", "Screen overlays are not supported by this helper"));
    } else if (!overlayCapability.captureExcluded) {
      diagnostics.push(entry("overlay", "ready", void 0, `Annotations + agent feedback (up to ${overlayCapability.maxElements} elements; capture exclusion unavailable)`));
    } else {
      diagnostics.push(entry("overlay", "ready", void 0, `Annotations + agent feedback (up to ${overlayCapability.maxElements} elements, excluded from captures)`));
    }
    diagnostics.push(entry("clipboard", "unavailable", "NOT_IMPLEMENTED", "Clipboard access is not implemented"));
    void sessionId;
    return diagnostics;
  }
  status(sessionId) {
    const state = this.state(sessionId);
    this.pruneCaptures(state);
    this.expireRules(state);
    const info = this.client?.info ?? null;
    const interactiveDesktop = info ? this.desktopAvailable !== null && this.desktopAvailableForPid === info.pid ? this.desktopAvailable : info.capabilities.interactiveDesktop : false;
    return {
      supported: this.problem === null,
      problem: this.problem,
      running: this.client?.running ?? false,
      helper: info ? {
        version: info.helperVersion,
        capture: info.capabilities.capture,
        input: info.capabilities.input,
        interactiveDesktop,
        maxImageSide: info.limits.maxImageSide,
        ...info.capabilities.dpiAwareness ? { dpiAwareness: info.capabilities.dpiAwareness } : {},
        ...info.capabilities.inputModes ? { inputModes: info.capabilities.inputModes } : {},
        ...info.capabilities.stream ? { stream: info.capabilities.stream } : {},
        ...info.capabilities.overlay ? { overlay: info.capabilities.overlay } : {}
      } : null,
      appId: state.app?.id ?? null,
      appName: state.app?.name ?? null,
      windowId: state.windowId,
      windowTitle: state.windowTitle,
      snapshotId: state.snapshotId,
      captureId: state.captureId,
      previewCaptureId: state.panelPreview?.captureId ?? null,
      preview: state.panelPreview?.preview ?? null,
      activity: state.activity.slice(-30),
      diagnostics: this.diagnostics(sessionId),
      rules: Array.from(state.rules.values()).map(ruleView),
      display: displayState(info?.environment),
      windowDisplay: state.windowDisplay,
      ime: state.ime,
      stream: state.stream ? screenStreamView(state.stream) : null,
      overlay: this.overlayView(state),
      heldInputs: state.heldInputs.slice()
    };
  }
  /** Current preview bytes for a session (optionally pinned to a captureId). */
  preview(sessionId, captureId) {
    const state = this.state(sessionId);
    this.pruneCaptures(state);
    const previewId = state.panelPreview?.captureId ?? state.captureId;
    if (typeof captureId === "string" && captureId.length > 0 && captureId !== previewId) return null;
    return state.panelPreview?.preview ?? null;
  }
  listRules(sessionId) {
    const state = this.state(sessionId);
    this.expireRules(state);
    return Array.from(state.rules.values()).map(ruleView);
  }
  setRule(sessionId, input) {
    const state = this.state(sessionId);
    this.expireRules(state);
    let selector;
    try {
      selector = normalizeSelector(input.selector, WINDOW_FIELDS, 100);
    } catch (error) {
      throw queryError(error);
    }
    if (!selector.where || selector.where.length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "rule selector must include at least one where condition");
    }
    if (input.intervalMs !== void 0 && typeof input.intervalMs !== "number") {
      throw new CuaHelperError("INVALID_ARGUMENT", "intervalMs must be an integer");
    }
    if (input.ttlMs !== void 0 && typeof input.ttlMs !== "number") {
      throw new CuaHelperError("INVALID_ARGUMENT", "ttlMs must be an integer");
    }
    const interval = input.intervalMs === void 0 ? 1e3 : requireInteger(input.intervalMs, "intervalMs");
    if (interval < RULE_MIN_INTERVAL_MS || interval > RULE_MAX_INTERVAL_MS) {
      throw new CuaHelperError("INVALID_ARGUMENT", `intervalMs must be between ${RULE_MIN_INTERVAL_MS} and ${RULE_MAX_INTERVAL_MS}`);
    }
    const ttl = input.ttlMs === void 0 ? 6e4 : requireInteger(input.ttlMs, "ttlMs");
    if (ttl < 1e3 || ttl > RULE_MAX_TTL_MS) {
      throw new CuaHelperError("INVALID_ARGUMENT", `ttlMs must be between 1000 and ${RULE_MAX_TTL_MS}`);
    }
    const active = Array.from(state.rules.values()).filter((rule2) => rule2.state === "active");
    if (active.length >= MAX_RULES) {
      throw new CuaHelperError("INVALID_ARGUMENT", `too many active preview rules (max ${MAX_RULES})`);
    }
    const now = this.now();
    const id = `r${++this.ruleSeq}`;
    const rule = {
      id,
      selector,
      intervalMs: interval,
      createdAt: now,
      expiresAt: now + ttl,
      state: "active",
      runStartedAt: 0,
      runToken: 0
    };
    rule.timer = setInterval(() => void this.runRule(sessionId, id), interval);
    rule.timer.unref?.();
    rule.expiryTimer = setTimeout(() => {
      if (rule.state !== "active") return;
      this.stopRule(rule, "expired");
      this.schedulePanelState(sessionId);
    }, ttl);
    rule.expiryTimer.unref?.();
    state.rules.set(id, rule);
    while (state.rules.size > MAX_RULE_RECORDS) {
      const oldest = Array.from(state.rules.values()).find((candidate) => candidate.state !== "active");
      if (!oldest) break;
      state.rules.delete(oldest.id);
    }
    this.schedulePanelState(sessionId);
    void this.runRule(sessionId, id);
    return ruleView(rule);
  }
  deleteRule(sessionId, ruleId) {
    if (typeof ruleId !== "string" || ruleId.length === 0) {
      throw new CuaHelperError("INVALID_ARGUMENT", "ruleId is required");
    }
    const state = this.state(sessionId);
    const rule = state.rules.get(ruleId);
    if (!rule || rule.state !== "active") return false;
    this.stopRule(rule, "stopped", "user");
    this.schedulePanelState(sessionId);
    return true;
  }
  async startStream(sessionId, input = {}) {
    const targetValue = input.target === void 0 ? "desktop" : input.target;
    if (targetValue !== "desktop" && targetValue !== "monitor") {
      throw new CuaHelperError("INVALID_ARGUMENT", 'target must be "desktop" or "monitor"');
    }
    const target = targetValue;
    let monitorId;
    if (target === "monitor") {
      if (typeof input.monitorId !== "string" || input.monitorId.trim().length === 0) {
        throw new CuaHelperError("INVALID_ARGUMENT", 'monitorId is required when target is "monitor"');
      }
      monitorId = input.monitorId.trim();
    }
    let fps = STREAM_DEFAULT_FPS;
    if (input.fps !== void 0) {
      if (typeof input.fps !== "number" || !Number.isInteger(input.fps) || input.fps < STREAM_MIN_FPS || input.fps > STREAM_MAX_FPS) {
        throw new CuaHelperError("INVALID_ARGUMENT", `fps must be an integer between ${STREAM_MIN_FPS} and ${STREAM_MAX_FPS}`);
      }
      fps = input.fps;
    }
    const state = this.state(sessionId);
    if (typeof this.publishPanelMedia !== "function") {
      const error = new CuaHelperError("STREAM_UNAVAILABLE", "This host does not support live panel streams.");
      this.recordPreviewError(streamErrorInfo(error));
      this.schedulePanelState(sessionId);
      throw error;
    }
    const client = this.client;
    if (!client || client.info?.capabilities.stream?.supported !== true) {
      const error = new CuaHelperError("STREAM_UNSUPPORTED", "Live screen streaming is not supported on this host.");
      this.recordPreviewError(streamErrorInfo(error));
      this.schedulePanelState(sessionId);
      throw error;
    }
    if (state.stream) await this.stopStreamInternal(sessionId, "replaced", { helperStop: true });
    const params = {
      target,
      fps,
      maxSide: STREAM_MAX_SIDE,
      quality: STREAM_QUALITY,
      maxFrameBytes: STREAM_MAX_FRAME_BYTES
    };
    if (monitorId) params.monitorId = monitorId;
    let result;
    try {
      result = await client.call("streamStart", params);
    } catch (error) {
      this.recordPreviewError(streamErrorInfo(error));
      this.schedulePanelState(sessionId);
      throw error;
    }
    if (!result || typeof result !== "object" || typeof result.streamId !== "string" || result.streamId.length === 0) {
      const error = new CuaHelperError("PROTOCOL_ERROR", "Helper streamStart did not return a stream id.");
      this.recordPreviewError(streamErrorInfo(error));
      this.schedulePanelState(sessionId);
      throw error;
    }
    const now = this.now();
    const resultTarget = result.target === "monitor" || result.target === "desktop" ? result.target : target;
    const resultMonitorId = typeof result.monitorId === "string" && result.monitorId.length > 0 ? result.monitorId : resultTarget === "monitor" ? monitorId : void 0;
    const resultFps = typeof result.fps === "number" && Number.isFinite(result.fps) && result.fps > 0 ? Math.trunc(result.fps) : fps;
    const width = typeof result.width === "number" && Number.isFinite(result.width) && result.width > 0 ? Math.trunc(result.width) : 0;
    const height = typeof result.height === "number" && Number.isFinite(result.height) && result.height > 0 ? Math.trunc(result.height) : 0;
    const stream = {
      streamId: result.streamId,
      target: resultTarget,
      ...resultMonitorId ? { monitorId: resultMonitorId } : {},
      fps: resultFps,
      width,
      height,
      seq: 0,
      state: "active",
      startedAt: now,
      expiresAt: now + STREAM_MAX_TTL_MS,
      lastWatchedAt: now,
      pulling: false
    };
    this.state(sessionId).stream = stream;
    this.schedulePanelState(sessionId);
    this.scheduleStreamPull(sessionId, stream, true);
    return screenStreamView(stream);
  }
  async stopStream(sessionId, reason = "user") {
    const state = this.state(sessionId);
    const stream = state.stream;
    if (!stream) return null;
    if (!this.isStreamActive(stream)) {
      this.clearStreamTimer(stream);
      return screenStreamView(stream);
    }
    await this.stopStreamInternal(sessionId, reason, { helperStop: true });
    const after = this.sessions.get(sessionId)?.stream ?? stream;
    return screenStreamView(after);
  }
  isStreamActive(stream) {
    return stream.state === "starting" || stream.state === "active";
  }
  clearStreamTimer(stream) {
    if (stream.timer) {
      clearTimeout(stream.timer);
      stream.timer = void 0;
    }
  }
  recordPreviewError(info) {
    this.lastErrors.set("preview", { code: info.code, message: info.message, at: this.now() });
  }
  async stopStreamInternal(sessionId, reason, options = {}) {
    const state = this.sessions.get(sessionId);
    const stream = state?.stream;
    if (!state || !stream || !this.isStreamActive(stream)) return;
    this.clearStreamTimer(stream);
    stream.state = options.state ?? "stopped";
    stream.reason = reason;
    if (options.lastError !== void 0) stream.lastError = options.lastError;
    if (options.previewError) this.recordPreviewError(options.previewError);
    if (options.helperStop) {
      const client = this.client;
      if (client) await client.call("streamStop", { streamId: stream.streamId }).catch(() => void 0);
    }
    this.schedulePanelState(sessionId);
  }
  scheduleStreamPull(sessionId, stream, immediate = false) {
    if (!this.isStreamActive(stream)) return;
    this.clearStreamTimer(stream);
    const delay2 = immediate ? 0 : Math.max(STREAM_PULL_MIN_MS, Math.round(1e3 / stream.fps));
    const timer = setTimeout(() => {
      stream.timer = void 0;
      void this.pullStreamFrame(sessionId, stream.streamId);
    }, delay2);
    timer.unref?.();
    stream.timer = timer;
  }
  async pullStreamFrame(sessionId, streamId) {
    const stream = this.sessions.get(sessionId)?.stream;
    if (!stream || stream.streamId !== streamId) return;
    if (!this.isStreamActive(stream)) {
      this.clearStreamTimer(stream);
      return;
    }
    if (stream.pulling) {
      this.scheduleStreamPull(sessionId, stream);
      return;
    }
    if (this.now() >= stream.expiresAt) {
      await this.stopStreamInternal(sessionId, "expired", { helperStop: true });
      return;
    }
    const client = this.client;
    if (!client) {
      const info = { code: "STREAM_UNAVAILABLE", message: "The helper is no longer available." };
      await this.stopStreamInternal(sessionId, "error", {
        state: "error",
        lastError: info,
        previewError: info
      });
      return;
    }
    stream.pulling = true;
    try {
      const result = await client.call("streamFrame", {
        streamId: stream.streamId,
        sinceSeq: stream.seq
      });
      const after = this.sessions.get(sessionId)?.stream;
      if (!after || after !== stream || !this.isStreamActive(after)) return;
      const rawState = typeof result?.state === "string" ? result.state : void 0;
      const resultError = parseStreamError(result?.error);
      const inactive = rawState === "stopped" || rawState === "error" || result?.active === false && rawState !== "starting" && rawState !== "active";
      if (inactive) {
        const finalState = rawState === "error" || rawState !== "stopped" && resultError !== null ? "error" : "stopped";
        const reason = typeof result?.reason === "string" && result.reason.length > 0 ? result.reason : finalState === "error" ? "error" : "stopped";
        const previewError = finalState === "error" || resultError !== null ? resultError ?? { code: reason, message: reason } : null;
        await this.stopStreamInternal(sessionId, reason, {
          state: finalState,
          lastError: resultError,
          previewError,
          helperStop: true
        });
        return;
      }
      const hasData = typeof result?.data === "string" && result.data.length > 0;
      if (hasData) {
        const data = result?.data;
        const bytes = new Uint8Array(Buffer.from(data, "base64"));
        if (typeof result?.seq === "number" && Number.isFinite(result.seq)) after.seq = result.seq;
        else after.seq += 1;
        if (typeof result?.width === "number" && Number.isFinite(result.width)) after.width = result.width;
        if (typeof result?.height === "number" && Number.isFinite(result.height)) after.height = result.height;
        const frame = {
          streamId: after.streamId,
          seq: after.seq,
          mimeType: "image/jpeg",
          width: after.width,
          height: after.height,
          capturedAt: typeof result?.capturedAt === "number" && Number.isFinite(result.capturedAt) ? result.capturedAt : this.now(),
          bytes
        };
        const delivered = this.publishPanelMedia?.(sessionId, frame) ?? false;
        const now = this.now();
        if (delivered) {
          after.lastWatchedAt = now;
        } else if (now - after.lastWatchedAt >= STREAM_IDLE_STOP_MS) {
          await this.stopStreamInternal(sessionId, "idle", { helperStop: true });
          return;
        }
      } else if (this.now() - after.lastWatchedAt >= STREAM_IDLE_STOP_MS) {
        await this.stopStreamInternal(sessionId, "idle", { helperStop: true });
        return;
      }
    } catch (error) {
      const after = this.sessions.get(sessionId)?.stream;
      if (!after || after !== stream || !this.isStreamActive(after)) return;
      const info = streamErrorInfo(error);
      const reason = STREAM_RESTART_ERROR_CODES.has(info.code) ? "helper_restarted" : "error";
      await this.stopStreamInternal(sessionId, reason, {
        state: "error",
        lastError: info,
        previewError: info
      });
      return;
    } finally {
      stream.pulling = false;
    }
    const current = this.sessions.get(sessionId)?.stream;
    if (current === stream && this.isStreamActive(stream)) {
      this.scheduleStreamPull(sessionId, stream);
    }
  }
  registerCapture(state, result) {
    const now = this.now();
    const record = {
      id: result.captureId,
      windowId: result.windowId,
      mimeType: result.mimeType,
      pixelWidth: result.pixelWidth,
      pixelHeight: result.pixelHeight,
      windowWidth: result.windowWidth,
      windowHeight: result.windowHeight,
      scale: result.scale,
      ...result.bounds ? { bounds: result.bounds } : {},
      ...result.preview ? { preview: result.preview } : {},
      createdAt: now,
      expiresAt: now + CAPTURE_TTL_MS
    };
    state.captures.delete(record.id);
    state.captures.set(record.id, record);
    while (state.captures.size > MAX_CAPTURES) {
      const oldest = state.captures.keys().next().value;
      if (oldest === void 0) break;
      state.captures.delete(oldest);
    }
    state.captureId = record.id;
    state.preview = result.preview ? {
      mimeType: result.preview.mimeType,
      data: result.preview.data,
      width: result.preview.width,
      height: result.preview.height,
      capturedAt: result.capturedAt
    } : null;
    this.recordPanelPreview(state, record.id, result.preview, result.capturedAt);
  }
  recordPanelPreview(state, captureId, preview, capturedAt) {
    state.panelPreview = preview ? {
      captureId,
      preview: {
        mimeType: preview.mimeType,
        data: preview.data,
        width: preview.width,
        height: preview.height,
        capturedAt
      }
    } : null;
  }
  pruneCaptures(state) {
    const now = this.now();
    for (const [id, capture] of state.captures) {
      if (capture.expiresAt > now) continue;
      state.captures.delete(id);
      if (state.captureId === id) {
        state.captureId = null;
        state.preview = null;
      }
      if (state.panelPreview?.captureId === id) state.panelPreview = null;
    }
  }
  expireRules(state) {
    const now = this.now();
    let changed = false;
    for (const rule of state.rules.values()) {
      if (rule.state === "active" && now >= rule.expiresAt) {
        this.stopRule(rule, "expired");
        changed = true;
      }
    }
    if (changed) this.scheduleAllPanelStates();
  }
  stopRule(rule, state, reason) {
    if (rule.timer) {
      clearInterval(rule.timer);
      rule.timer = void 0;
    }
    if (rule.expiryTimer) {
      clearTimeout(rule.expiryTimer);
      rule.expiryTimer = void 0;
    }
    rule.state = state;
    if (reason) rule.reason = reason;
  }
  stopAllRules(sessionState, reason, clear = false) {
    for (const rule of sessionState.rules.values()) {
      if (rule.state === "active") this.stopRule(rule, "stopped", reason);
      else {
        this.stopRule(rule, rule.state, rule.reason);
      }
    }
    if (clear) sessionState.rules.clear();
  }
  async runRule(sessionId, ruleId) {
    const state = this.sessions.get(sessionId);
    const rule = state?.rules.get(ruleId);
    if (!state || !rule || rule.state !== "active") return;
    if (rule.running) {
      if (this.now() - rule.runStartedAt < RULE_RUN_TIMEOUT_MS) return;
      rule.lastError = "RULE_TIMEOUT";
      rule.running = false;
      this.schedulePanelState(sessionId);
    }
    if (this.now() >= rule.expiresAt) {
      this.stopRule(rule, "expired");
      this.schedulePanelState(sessionId);
      return;
    }
    rule.running = true;
    rule.runStartedAt = this.now();
    const token = rule.runToken + 1;
    rule.runToken = token;
    const signal = new AbortController().signal;
    const ownsRun = () => rule.runToken === token && rule.state === "active" && this.sessions.get(sessionId)?.rules.get(ruleId) === rule;
    try {
      if (!this.client) return;
      const listed = await this.listWindows(signal);
      if (!ownsRun()) return;
      if (this.now() >= rule.expiresAt) {
        this.stopRule(rule, "expired");
        return;
      }
      const matched = applySelector(listed.windows, rule.selector);
      const call = {
        sessionId,
        signal,
        approve: async () => ({ outcome: "unavailable", reason: "Preview rules require an existing app authorization." })
      };
      for (const window of matched.slice(0, 5)) {
        if (window.minimized) continue;
        if (!ownsRun() || this.now() >= rule.expiresAt) return;
        try {
          await this.screenshot(call, { windowId: window.windowId, background: true });
          if (!ownsRun()) return;
          rule.lastCaptureAt = this.now();
          rule.lastError = void 0;
          break;
        } catch (error) {
          if (!ownsRun()) return;
          if (isAccessLost(error)) {
            this.stopRule(rule, "stopped", "revoked");
            break;
          }
          rule.lastError = error instanceof CuaHelperError ? error.code : "ERROR";
        }
      }
      if (ownsRun() && this.now() >= rule.expiresAt) this.stopRule(rule, "expired");
    } catch (error) {
      if (ownsRun()) {
        rule.lastError = error instanceof CuaHelperError ? error.code : "ERROR";
        if (isAccessLost(error)) this.stopRule(rule, "stopped", "revoked");
      }
    } finally {
      if (rule.runToken === token) rule.running = false;
      this.schedulePanelState(sessionId);
    }
  }
  scheduleAllPanelStates() {
    for (const sessionId of this.sessions.keys()) this.schedulePanelState(sessionId);
  }
  schedulePanelState(sessionId) {
    if (!this.publishPanelState) return;
    this.panelDirty.add(sessionId);
    if (this.panelTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.panelTimers.delete(sessionId);
      void this.flushPanelState(sessionId);
    }, PANEL_STATE_DEBOUNCE_MS);
    timer.unref?.();
    this.panelTimers.set(sessionId, timer);
  }
  async flushPanelState(sessionId) {
    if (!this.panelDirty.has(sessionId)) return;
    this.panelDirty.delete(sessionId);
    if (!this.sessions.has(sessionId)) return;
    const state = this.state(sessionId);
    this.pruneCaptures(state);
    const status = this.status(sessionId);
    const sessionApps = await this.permissions.sessionState(sessionId).catch(() => []);
    if (this.panelDirty.has(sessionId)) return;
    const { preview, previewCaptureId, ...rest } = status;
    const previewRef = preview && previewCaptureId ? {
      captureId: previewCaptureId,
      mimeType: preview.mimeType,
      width: preview.width,
      height: preview.height,
      capturedAt: preview.capturedAt
    } : null;
    this.publishPanelState?.(sessionId, { status: { ...rest, previewRef }, sessionApps });
  }
  requireClient() {
    if (!this.client) {
      throw new CuaHelperError("UNSUPPORTED", this.problem ?? "Computer Use is unavailable on this host.");
    }
    return this.client;
  }
  state(sessionId) {
    this.syncWindowCachePid();
    let state = this.sessions.get(sessionId);
    if (!state) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== void 0) {
          const evicted = this.sessions.get(oldest);
          if (evicted) {
            this.stopAllRules(evicted, "evicted", true);
            this.stopStreamOnEvict(evicted);
            this.clearOverlayOnEvict(oldest, evicted);
            this.releaseHeldInputs(oldest);
          }
          this.sessions.delete(oldest);
        }
      }
      state = {
        windowId: null,
        windowTitle: null,
        app: null,
        snapshotId: null,
        captureId: null,
        preview: null,
        panelPreview: null,
        activity: [],
        captures: /* @__PURE__ */ new Map(),
        rules: /* @__PURE__ */ new Map(),
        ime: null,
        windowDisplay: null,
        stream: null,
        overlay: null,
        heldInputs: []
      };
      this.sessions.set(sessionId, state);
      return state;
    }
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, state);
    return state;
  }
  applyTarget(state, windowId, title, app) {
    if (state.windowId !== windowId) {
      state.windowId = windowId;
      state.windowTitle = title ?? null;
      state.app = app ?? null;
      state.snapshotId = null;
      state.captureId = null;
      state.preview = null;
      state.panelPreview = null;
      state.captures.clear();
      state.windowDisplay = null;
      state.ime = null;
    } else {
      if (title !== void 0) state.windowTitle = title;
      if (app) state.app = app;
    }
  }
  resetTarget(state) {
    state.windowId = null;
    state.windowTitle = null;
    state.app = null;
    state.snapshotId = null;
    state.captureId = null;
    state.preview = null;
    state.panelPreview = null;
    state.captures.clear();
    state.windowDisplay = null;
    state.ime = null;
  }
  rememberWindows(windows) {
    this.syncWindowCachePid();
    const direct = /* @__PURE__ */ new Map();
    const byId = /* @__PURE__ */ new Map();
    for (const window of windows) {
      byId.set(window.windowId, window);
      direct.set(window.windowId, appIdentityFromProcess(window));
    }
    const resolved = /* @__PURE__ */ new Map();
    const MAX_OWNER_DEPTH = 8;
    const resolve = (windowId, seen, depth) => {
      if (resolved.has(windowId)) return resolved.get(windowId) ?? null;
      if (seen.has(windowId) || depth > MAX_OWNER_DEPTH) return null;
      seen.add(windowId);
      let identity = direct.get(windowId) ?? null;
      if (!identity || identity.weak) {
        const ownerId = byId.get(windowId)?.ownerWindowId;
        if (typeof ownerId === "string" && ownerId.length > 0) {
          const ownerIdentity = resolve(ownerId, seen, depth + 1);
          if (ownerIdentity) identity = ownerIdentity;
        }
      }
      resolved.set(windowId, identity);
      return identity;
    };
    for (const window of windows) {
      this.windowApps.set(window.windowId, resolve(window.windowId, /* @__PURE__ */ new Set(), 0));
    }
  }
  /** Helper respawn invalidates live streams without calling the dead helper. */
  stopStreamForRestart(state) {
    const stream = state.stream;
    if (!stream) return;
    this.clearStreamTimer(stream);
    if (this.isStreamActive(stream)) {
      stream.state = "stopped";
      stream.reason = "helper_restarted";
    }
  }
  stopStreamOnEvict(state) {
    const stream = state.stream;
    if (!stream) return;
    this.clearStreamTimer(stream);
    if (this.isStreamActive(stream)) {
      stream.state = "stopped";
      stream.reason = "evicted";
      const client = this.client;
      if (client) void client.call("streamStop", { streamId: stream.streamId }).catch(() => void 0);
    }
  }
  syncWindowCachePid() {
    const pid = this.client?.info?.pid ?? null;
    if (pid !== this.windowCachePid) {
      this.windowApps.clear();
      this.windowCachePid = pid;
      for (const [sessionId, state] of this.sessions) {
        this.stopAllRules(state, "helper_restarted");
        this.stopStreamForRestart(state);
        state.overlay = null;
        this.clearOverlayExpiry(sessionId);
        this.resetTarget(state);
        this.schedulePanelState(sessionId);
      }
      this.lastErrors.clear();
    }
  }
  clearOverlayOnEvict(sessionId, state) {
    const overlay = state.overlay;
    state.overlay = null;
    this.clearOverlayExpiry(sessionId);
    if (!overlay || overlay.size === 0) return;
    const client = this.client;
    if (!client || !this.overlaySupported()) return;
    void client.call("overlayClear", { ids: Array.from(overlay.keys()) }).catch(() => void 0);
  }
  async resolveWindowIdentity(windowId, signal) {
    const identityUnavailable = () => new CuaHelperError("APP_IDENTITY_UNAVAILABLE", "The window has no readable application identity; it cannot be authorized.");
    this.syncWindowCachePid();
    const cached = this.windowApps.get(windowId);
    if (cached === null) throw identityUnavailable();
    if (cached !== void 0) return cached;
    await this.listWindows(signal);
    const refreshed = this.windowApps.get(windowId);
    if (refreshed === null) throw identityUnavailable();
    if (refreshed !== void 0) return refreshed;
    throw new CuaHelperError("WINDOW_NOT_FOUND", "The window is not known to this helper; list windows again.");
  }
  async withIcon(app, signal) {
    if (!app.executablePath || app.icon !== void 0) return app;
    let icon = this.iconCache.get(app.executablePath);
    if (icon === void 0) {
      try {
        const result = await this.requireClient().call(
          "appIcon",
          { path: app.executablePath },
          { signal }
        );
        icon = typeof result.icon === "string" && result.icon.startsWith("data:image/") ? result.icon : null;
      } catch (error) {
        if (signal.aborted) throw error;
        icon = null;
      }
      this.iconCache.set(app.executablePath, icon);
    }
    return icon ? { ...app, icon } : app;
  }
  async authorizeApp(call, app, purpose) {
    const subject = await this.withIcon(app, call.signal);
    return this.permissions.ensureAccess(call, subject, purpose);
  }
  async authorizeWindowApp(call, windowId, app, purpose, state) {
    try {
      return await this.authorizeApp(call, app, purpose);
    } catch (error) {
      if (state.windowId === windowId && isAccessLost(error)) this.resetTarget(state);
      throw error;
    }
  }
  async authorizeActive(call, app, state) {
    try {
      return await this.authorizeApp(call, app, "operate");
    } catch (error) {
      if (isAccessLost(error)) this.resetTarget(state);
      throw error;
    }
  }
  callHelper(lease, signal, method, params, options = {}) {
    const client = this.requireClient();
    return this.permissions.runLease(
      lease,
      signal,
      (leaseSignal) => client.call(method, params, {
        signal: leaseSignal,
        ...options.retryOnExit ? { retryOnExit: true } : {},
        ...options.timeoutMs !== void 0 ? { timeoutMs: options.timeoutMs } : {}
      })
    );
  }
  /** A window operation whose lease lost access resets the cached target so
   *  stale snapshots/captures cannot be reused after a revocation. A display
   *  change for the active window invalidates observations/captures but keeps
   *  the target so the caller only has to re-observe. */
  async dispatchForState(state, sessionId, lease, signal, method, params, options = {}) {
    try {
      return await this.callHelper(lease, signal, method, params, options);
    } catch (error) {
      if (isAccessLost(error) && state.app?.id === lease.appId) {
        this.resetTarget(state);
      } else if (error instanceof CuaHelperError && error.code === "DISPLAY_CHANGED" && typeof params.windowId === "string" && state.windowId === params.windowId) {
        invalidateObservation(state);
        this.schedulePanelState(sessionId);
      }
      throw error;
    }
  }
  updateWindowDisplay(state, result) {
    if (result.windowId !== state.windowId) return;
    if (typeof result.dpi !== "number" || !Number.isFinite(result.dpi)) return;
    const monitor = result.monitor;
    if (!monitor || typeof monitor !== "object") return;
    state.windowDisplay = { dpi: result.dpi, monitor };
  }
  updateImeState(state, result) {
    if (typeof result.inputMode !== "string" || result.inputMode.length === 0) return;
    state.ime = {
      inputMode: result.inputMode,
      keyboardLayout: typeof result.keyboardLayout === "string" ? result.keyboardLayout : null,
      imeOpen: typeof result.imeOpen === "boolean" ? result.imeOpen : null,
      imeLikely: result.imeLikely === true
    };
  }
  validateLaunchPath(path) {
    if (typeof path !== "string" || !isFullyQualifiedWindowsPath(path)) {
      throw new CuaHelperError("INVALID_ARGUMENT", "path must be a fully qualified executable path");
    }
    if (!path.toLowerCase().endsWith(".exe")) {
      throw new CuaHelperError("INVALID_ARGUMENT", "only absolute .exe paths are supported");
    }
    if (!this.exists(path)) {
      throw new CuaHelperError("INVALID_ARGUMENT", "path does not exist");
    }
  }
  requireActiveWindow(state) {
    if (!state.windowId) {
      throw new CuaHelperError(
        "NO_ACTIVE_WINDOW",
        "No active window. Call cua_list_windows, then cua_observe or cua_screenshot on a window first."
      );
    }
    return state.windowId;
  }
  requireActiveTarget(state) {
    if (!state.windowId || !state.app) {
      throw new CuaHelperError(
        "NO_ACTIVE_WINDOW",
        "No active window. Call cua_list_windows, then cua_observe or cua_screenshot on a window first."
      );
    }
    return { windowId: state.windowId, app: state.app };
  }
  requireSnapshot(state) {
    if (!state.snapshotId) {
      throw new CuaHelperError(
        "OBSERVATION_REQUIRED",
        "Call cua_observe for the active window before using element_id."
      );
    }
    return state.snapshotId;
  }
  targetFrom(state, elementId, x, y, captureId, relative = false) {
    const hasElement = typeof elementId === "string" && elementId.length > 0;
    const hasX = typeof x === "number";
    const hasY = typeof y === "number";
    const hasCapture = typeof captureId === "string" && captureId.length > 0;
    if (hasElement && relative) {
      throw new CuaHelperError("INVALID_ARGUMENT", "relative is only valid for point targets, not element_id.");
    }
    if (hasElement && (hasX || hasY || hasCapture)) {
      throw new CuaHelperError("INVALID_ARGUMENT", "Use either element_id or x/y, not both.");
    }
    if (hasElement) {
      return { snapshotId: this.requireSnapshot(state), elementId };
    }
    if (hasX || hasY || hasCapture) {
      if (!hasX || !hasY) throw new CuaHelperError("INVALID_ARGUMENT", "Both x and y are required for a point target.");
      if (relative) {
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > 999 || y > 999) {
          throw new CuaHelperError("INVALID_ARGUMENT", "relative x and y must be integers from 0 to 999.");
        }
      } else if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new CuaHelperError("INVALID_ARGUMENT", "x and y must be finite numbers.");
      }
      this.pruneCaptures(state);
      const id = hasCapture ? captureId : state.captureId;
      if (!id) {
        throw new CuaHelperError(
          "OBSERVATION_REQUIRED",
          "Call cua_screenshot for the active window before using x/y."
        );
      }
      const capture = state.captures.get(id);
      if (!capture || capture.windowId !== state.windowId) {
        throw new CuaHelperError(
          "STALE_SNAPSHOT",
          "The capture is unknown, expired, or belongs to another window; take a new screenshot."
        );
      }
      return { captureId: capture.id, x, y, ...relative ? { relative: true } : {} };
    }
    return void 0;
  }
};
function ruleView(rule) {
  return {
    id: rule.id,
    selector: rule.selector,
    intervalMs: rule.intervalMs,
    createdAt: rule.createdAt,
    expiresAt: rule.expiresAt,
    state: rule.state,
    ...rule.reason ? { reason: rule.reason } : {},
    ...rule.lastCaptureAt !== void 0 ? { lastCaptureAt: rule.lastCaptureAt } : {},
    ...rule.lastError ? { lastError: rule.lastError } : {}
  };
}
function describeMonitors(environment) {
  if (!environment || typeof environment.monitors !== "number" || !Number.isFinite(environment.monitors)) return null;
  const count = Math.max(0, Math.trunc(environment.monitors));
  const scales = Array.isArray(environment.monitorScales) ? environment.monitorScales.filter((value) => typeof value === "number" && Number.isFinite(value)).map((value) => `${Math.round(value * 100)}%`) : [];
  const pieces = [...scales];
  if (environment.mixedDpi === true) pieces.push("mixed DPI");
  const label = `${count} monitor${count === 1 ? "" : "s"}`;
  return pieces.length > 0 ? `${label} (${pieces.join(", ")})` : label;
}
function describeInput(capabilities) {
  const foregroundOnly = capabilities.inputForegroundOnly !== false;
  const modes = Array.isArray(capabilities.inputModes) ? capabilities.inputModes.filter((mode) => typeof mode === "string" && mode.length > 0) : [];
  const parts = [
    ...foregroundOnly ? ["foreground only"] : [],
    ...modes
  ];
  return parts.length > 0 ? `${capabilities.input} (${parts.join("; ")})` : capabilities.input;
}
function displayState(environment) {
  if (!environment) return null;
  const hasMonitors = typeof environment.monitors === "number" && Number.isFinite(environment.monitors);
  const displays = Array.isArray(environment.displays) ? environment.displays : void 0;
  if (!hasMonitors && !displays) return null;
  return {
    monitors: hasMonitors ? environment.monitors : displays?.length ?? 0,
    primaryDpi: typeof environment.primaryDpi === "number" && Number.isFinite(environment.primaryDpi) ? environment.primaryDpi : 0,
    mixedDpi: environment.mixedDpi === true,
    monitorScales: Array.isArray(environment.monitorScales) ? environment.monitorScales.filter((value) => typeof value === "number" && Number.isFinite(value)) : [],
    ...displays ? { displays } : {}
  };
}
function capabilityForError(error) {
  if (!(error instanceof CuaHelperError)) return null;
  const code = error.code;
  if (code === "DISPLAY_CHANGED" || code === "OWNED_MODAL_OPEN" || code === "WINDOW_CHANGED") return null;
  if (code.startsWith("STREAM_")) return "preview";
  if (code.startsWith("OVERLAY_")) return "overlay";
  if (code.startsWith("HELPER_") || code === "UNSUPPORTED" || code === "PROTOCOL_ERROR" || code === "PROTOCOL_MISMATCH") return "helper";
  if (code === "NO_INTERACTIVE_DESKTOP") return "desktop";
  if (code.startsWith("SCREENSHOT_") || code === "WINDOW_MINIMIZED") return "capture";
  if (code.startsWith("UIA_") || code.startsWith("ELEMENT_") || code === "STALE_SNAPSHOT") return "uia";
  if (code === "INPUT_BLOCKED" || code === "PERMISSION_DENIED" || code === "ACTIVATION_FAILED" || code === "LAUNCH_FAILED") return "input";
  return null;
}

// plugins/computer-use/src/admin.ts
function createComputerUseAdminCommands(service) {
  return {
    permissions: jsonCommand(async () => service.permissionState()),
    "revoke-always": jsonCommand(async (params) => ({
      ok: true,
      changed: await service.revokeAlways(requireString(params, "appId"))
    })),
    "clear-denied": jsonCommand(async (params) => ({
      ok: true,
      changed: await service.clearDenial(requireString(params, "appId"))
    }))
  };
}

// plugins/computer-use/src/rpc-contract.ts
var ComputerUseRpc = defineRpc({
  id: "computer-use",
  methods: {
    status: {
      scope: "session",
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput()
    },
    sessionApps: {
      scope: "session",
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput()
    },
    preview: {
      scope: "session",
      input: rpcParams((o) => {
        const captureId = rpcOptionalString(o, "captureId");
        return captureId === void 0 ? {} : { captureId };
      }),
      output: rpcPassthroughOutput()
    },
    rules: {
      scope: "session",
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput()
    },
    setRule: {
      scope: "session",
      input: rpcParams((o) => {
        const intervalMs = rpcOptionalNumber(o, "intervalMs");
        const ttlMs = rpcOptionalNumber(o, "ttlMs");
        return {
          selector: o.selector,
          ...intervalMs === void 0 ? {} : { intervalMs },
          ...ttlMs === void 0 ? {} : { ttlMs }
        };
      }),
      output: rpcPassthroughOutput()
    },
    deleteRule: {
      scope: "session",
      input: rpcParams((o) => ({ ruleId: rpcRequiredString(o, "ruleId") })),
      output: rpcPassthroughOutput()
    },
    streamStart: {
      scope: "session",
      input: rpcParams((o) => {
        const target = o.target;
        if (target !== void 0 && target !== "desktop" && target !== "monitor") {
          throw new Error('target must be "desktop" or "monitor"');
        }
        const monitorId = rpcOptionalString(o, "monitorId");
        const fps = rpcOptionalNumber(o, "fps");
        return {
          ...target === void 0 ? {} : { target },
          ...monitorId === void 0 ? {} : { monitorId },
          ...fps === void 0 ? {} : { fps }
        };
      }),
      output: rpcPassthroughOutput()
    },
    streamStop: {
      scope: "session",
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput()
    },
    clearOverlay: {
      scope: "session",
      input: rpcParams((o) => {
        const ids = rpcOptionalStringArray(o, "ids");
        return ids === void 0 ? {} : { ids };
      }),
      output: rpcPassthroughOutput()
    },
    revokeSession: {
      scope: "session",
      input: rpcParams((o) => ({ appId: rpcRequiredString(o, "appId") })),
      output: rpcPassthroughOutput()
    }
  }
});

// plugins/computer-use/src/rpc.ts
function sessionOf(call) {
  if (!call.sessionId) throw new Error("computer-use rpc requires a session context");
  return call.sessionId;
}
function registerComputerUseRpc(ctx, service) {
  return ctx.rpc.register(ComputerUseRpc, {
    status: (_input, call) => service.status(sessionOf(call)),
    sessionApps: (_input, call) => service.sessionApps(sessionOf(call)),
    preview: (input, call) => service.preview(sessionOf(call), input.captureId),
    rules: (_input, call) => service.listRules(sessionOf(call)),
    setRule: (input, call) => service.setRule(sessionOf(call), {
      selector: input.selector,
      intervalMs: input.intervalMs,
      ttlMs: input.ttlMs
    }),
    deleteRule: (input, call) => ({
      ok: true,
      changed: service.deleteRule(sessionOf(call), input.ruleId)
    }),
    streamStart: (input, call) => service.startStream(sessionOf(call), {
      target: input.target,
      monitorId: input.monitorId,
      fps: input.fps
    }),
    streamStop: async (_input, call) => ({
      ok: true,
      stream: await service.stopStream(sessionOf(call), "user")
    }),
    clearOverlay: async (input, call) => ({
      ok: true,
      cleared: await service.clearOverlay(sessionOf(call), input.ids)
    }),
    revokeSession: async (input, call) => ({
      ok: true,
      changed: await service.revokeSession(sessionOf(call), input.appId)
    })
  });
}

// plugins/computer-use/src/tools.ts
function toAnnotateItem(raw) {
  const kind = typeof raw.kind === "string" ? raw.kind : "";
  if (kind === "rect" || kind === "ellipse") {
    return {
      kind: kind === "rect" ? "rect" : "ellipse",
      x: Number(raw.x),
      y: Number(raw.y),
      width: Number(raw.width),
      height: Number(raw.height),
      ...typeof raw.color === "string" ? { color: raw.color } : {},
      ...typeof raw.stroke_width === "number" ? { strokeWidth: raw.stroke_width } : {},
      ...typeof raw.fill === "boolean" ? { fill: raw.fill } : {}
    };
  }
  if (kind === "line" || kind === "arrow") {
    return {
      kind: kind === "line" ? "line" : "arrow",
      x1: Number(raw.x1),
      y1: Number(raw.y1),
      x2: Number(raw.x2),
      y2: Number(raw.y2),
      ...typeof raw.color === "string" ? { color: raw.color } : {},
      ...typeof raw.stroke_width === "number" ? { strokeWidth: raw.stroke_width } : {}
    };
  }
  if (kind === "text") {
    return {
      kind: "text",
      x: Number(raw.x),
      y: Number(raw.y),
      text: typeof raw.text === "string" ? raw.text : "",
      ...typeof raw.color === "string" ? { color: raw.color } : {},
      ...typeof raw.font_size === "number" ? { fontSize: raw.font_size } : {}
    };
  }
  throw new CuaHelperError("INVALID_ARGUMENT", "items[].kind must be one of: rect, ellipse, arrow, line, text");
}
var SUMMARY_MAX = 200;
var APPROVAL_NOTE = "First use of an application requires the user's approval in a dialog; if a call fails with APP_ACCESS_DENIED, stop and do not bypass the decision.";
function summarize(value) {
  return value.length > SUMMARY_MAX ? `${value.slice(0, SUMMARY_MAX)}\u2026` : value;
}
function formatError(error) {
  if (error instanceof CuaHelperError) return `${error.code}: ${error.message}`;
  if (error instanceof Error) return error.message || "Unexpected error";
  return String(error);
}
function callFor(ctx) {
  return {
    sessionId: ctx.sessionId,
    signal: ctx.signal,
    approve: (request) => ctx.dialogs.approve(request)
  };
}
function formatWindows(result) {
  if (result.windows.length === 0) {
    return result.truncated ? "No windows listed (window list truncated)." : "No visible windows.";
  }
  const lines = result.windows.map((window) => {
    const parts = [window.windowId, JSON.stringify(window.title ?? "")];
    if (window.processName) {
      parts.push(`(${window.processName}${window.pid ? ` pid ${window.pid}` : ""})`);
    } else if (window.pid) {
      parts.push(`(pid ${window.pid})`);
    }
    if (window.bounds) {
      parts.push(`at ${window.bounds.x},${window.bounds.y} ${window.bounds.width}x${window.bounds.height}`);
    }
    if (window.ownerWindowId) parts.push(`owner=${window.ownerWindowId}`);
    if (typeof window.rootOwnerWindowId === "string" && window.rootOwnerWindowId.length > 0 && window.rootOwnerWindowId !== window.ownerWindowId) {
      parts.push(`rootOwner=${window.rootOwnerWindowId}`);
    }
    if (window.modal === true) parts.push("modal");
    if (window.foreground) parts.push("foreground");
    if (window.minimized) parts.push("minimized");
    if (window.maximized) parts.push("maximized");
    if (window.elevated === true) parts.push("elevated");
    else if (window.elevated === null) parts.push("integrity=unknown");
    else if (window.integrity && window.integrity !== "medium") parts.push(`integrity=${window.integrity}`);
    return parts.join(" ");
  });
  if (result.truncated) lines.push("(window list truncated)");
  return lines.join("\n");
}
function asObserveDiff(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value;
}
function elementParts(element) {
  const parts = [element.elementId, element.role];
  if (element.name) parts.push(JSON.stringify(element.name));
  if (!element.password && element.value !== void 0 && element.value !== null) {
    parts.push(`value=${JSON.stringify(element.value)}`);
  }
  if (element.password) parts.push("password");
  if (element.enabled === false) parts.push("disabled");
  if (element.focused) parts.push("focused");
  if (element.offscreen) parts.push("offscreen");
  if (element.patterns && element.patterns.length > 0) parts.push(`[${element.patterns.join(",")}]`);
  if (element.bounds) {
    parts.push(`@${element.bounds.x},${element.bounds.y} ${element.bounds.width}x${element.bounds.height}`);
  }
  return parts;
}
function formatDiffValue(value) {
  if (value === void 0 || value === null) return "none";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
function formatFullObservation(result, showDiffRequested, diffNote) {
  const size = result.width && result.height ? ` \xB7 ${result.width}x${result.height}` : "";
  const truncated = result.truncated ? " \xB7 truncated" : "";
  const header = `snapshot ${result.snapshotId} \xB7 window ${result.windowId} ${JSON.stringify(result.title ?? "")}${size} \xB7 ${result.nodeCount ?? result.elements.length} nodes${result.matchedCount !== void 0 ? ` \xB7 ${result.matchedCount} matched` : ""}${truncated}`;
  const lines = [header];
  const byId = new Map(result.elements.map((element) => [element.elementId, element]));
  for (const element of result.elements) {
    let depth = 0;
    let parentId = element.parentId;
    const seen = /* @__PURE__ */ new Set();
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      depth += 1;
      parentId = byId.get(parentId)?.parentId;
      if (depth > 32) break;
    }
    lines.push(`${"  ".repeat(depth)}${elementParts(element).join(" ")}`);
  }
  if (showDiffRequested) {
    lines.push(diffNote ?? "(diff unavailable: this helper does not support show_diff; full tree returned)");
  }
  if (result.hasUnreadableElements) lines.push("(some elements could not be read)");
  if (result.truncated) lines.push("(truncated: increase max_nodes or max_depth for more)");
  return lines.join("\n");
}
function formatObservation(result, options = {}) {
  const showDiffRequested = options.showDiffRequested === true;
  const diff = asObserveDiff(result.diff);
  if (!diff) return formatFullObservation(result, showDiffRequested);
  if (diff.full === true) {
    const reason = typeof diff.reason === "string" && diff.reason.length > 0 ? diff.reason : "unavailable";
    return formatFullObservation(result, true, `(diff unavailable: ${reason}; full tree returned)`);
  }
  const added = new Set(Array.isArray(diff.added) ? diff.added : []);
  const updated = /* @__PURE__ */ new Map();
  if (Array.isArray(diff.updated)) {
    for (const entry of diff.updated) {
      if (entry && typeof entry.elementId === "string" && entry.changes && typeof entry.changes === "object") {
        updated.set(entry.elementId, entry.changes);
      }
    }
  }
  const removed = Array.isArray(diff.removed) ? diff.removed : [];
  const moved = Array.isArray(diff.moved) ? diff.moved : [];
  const size = result.width && result.height ? ` \xB7 ${result.width}x${result.height}` : "";
  const truncated = result.truncated ? " \xB7 truncated" : "";
  const baseline = typeof diff.baselineSnapshotId === "string" ? diff.baselineSnapshotId : "previous";
  const counts = `+${added.size} ~${updated.size} -${removed.length}${moved.length > 0 ? ` >${moved.length}` : ""}`;
  const header = `snapshot ${result.snapshotId} \xB7 window ${result.windowId} ${JSON.stringify(result.title ?? "")}${size} \xB7 ${result.nodeCount ?? result.elements.length} nodes \xB7 diff ${baseline}\u2192${result.snapshotId} (${counts}, ${diff.unchangedCount ?? 0} unchanged)${truncated}`;
  const lines = [header];
  for (const element of result.elements) {
    const isAdded = added.has(element.elementId);
    const changes = updated.get(element.elementId);
    const parts = elementParts(element);
    if (changes) {
      const described = Object.entries(changes).map(([field, change]) => {
        const from = formatDiffValue(change?.from);
        const to = formatDiffValue(change?.to);
        return `${field}: ${from} \u2192 ${to}`;
      });
      parts.push(`changes: { ${described.join("; ")} }`);
    }
    if (isAdded && element.parentId) parts.push(`parent=${element.parentId}`);
    lines.push(`${isAdded ? "+" : "~"}${parts.join(" ")}`);
  }
  for (const move of moved) {
    const from = move.fromParentId ?? "root";
    const to = move.toParentId ?? "root";
    lines.push(`>${move.elementId} parent ${from} \u2192 ${to}`);
  }
  for (const id of removed) lines.push(`-${id}`);
  if (result.hasUnreadableElements) lines.push("(some elements could not be read)");
  if (result.truncated) lines.push("(truncated: increase max_nodes or max_depth for more)");
  return lines.join("\n");
}
function targetSummary(elementId, x, y) {
  if (elementId) return `element=${elementId}`;
  if (x !== void 0 || y !== void 0) return `${x ?? "?"},${y ?? "?"}`;
  return "none";
}
function buildComputerUseTools(z, defineTool, service) {
  const readOnly = { readOnlyHint: true };
  async function run(ctx, tool, argsSummary, body) {
    const started = Date.now();
    const call = callFor(ctx);
    const appBefore = service.activeAppName(ctx.sessionId);
    const record = (ok, resultSummary) => {
      const appName = service.activeAppName(ctx.sessionId) ?? appBefore;
      service.recordActivity(ctx.sessionId, {
        tool,
        argsSummary: summarize(argsSummary),
        durationMs: Date.now() - started,
        ok,
        resultSummary: summarize(resultSummary),
        ts: Date.now(),
        ...appName ? { appName } : {}
      });
    };
    try {
      const { result, summary } = await body(call);
      if (tool !== "cua_list_windows") service.noteDesktopAvailability(true);
      record(true, summary);
      return result;
    } catch (error) {
      if (error instanceof CuaHelperError && error.code === "NO_INTERACTIVE_DESKTOP") {
        service.noteDesktopAvailability(false);
      }
      service.recordError(error);
      const message = formatError(error);
      record(false, message);
      return { isError: true, content: [{ type: "text", text: message }] };
    }
  }
  function heldSuffix(call) {
    const held = service.heldInputs(call.sessionId);
    return held.length > 0 ? `
Held down: ${held.join(", ")}.` : "";
  }
  async function inputResult(call, text) {
    const frame = await service.actionFrame(call);
    const lines = [text];
    if (frame) lines.push(`Post-action frame ${frame.width}x${frame.height} attached.`);
    const held = heldSuffix(call);
    if (held.length > 0) lines.push(held.slice(1));
    const content = [{ type: "text", text: lines.join("\n") }];
    if (frame) content.push({ type: "image", data: frame.data, mimeType: frame.mimeType });
    return { content };
  }
  const windowIdParam = z.string().describe('Window id from cua_list_windows (for example "w3").');
  const elementIdParam = z.string().describe("Element id from the latest cua_observe.");
  const buttonParam = z.enum(["left", "right", "middle"]).describe("Mouse button (default left).");
  const scalarParam = z.union([z.string(), z.number(), z.boolean()]);
  const conditionSchema = z.object({
    field: z.string().describe("Whitelisted field name (dotted paths like bounds.x are allowed)."),
    op: z.enum(["eq", "ne", "in", "contains", "startsWith", "matches"]).describe("Comparison operator; matches is case-insensitive."),
    value: z.union([scalarParam, z.array(scalarParam)]).describe("Comparison value (array for in).")
  });
  const selectorSchema = z.object({
    where: z.array(conditionSchema).describe("AND-combined conditions.").optional(),
    orderBy: z.object({
      field: z.string(),
      desc: z.boolean().optional()
    }).optional(),
    limit: z.number().describe("Maximum records to return.").optional(),
    offset: z.number().describe("Records to skip.").optional()
  });
  const selectorDescription = "Optional data selector: where[] conditions over whitelisted fields (windows: windowId, title, processName, executablePath, aumid, ownerWindowId, rootOwnerWindowId, modal, dpi, monitor.id, monitor.deviceName, monitor.bounds.x/y/width/height, monitor.dpi, monitor.scale, monitor.primary, bounds.x/y/width/height, foreground, minimized, maximized, elevated, integrity, pid, className; elements: elementId, parentId, role, name, value, automationId, className, enabled, focused, password, offscreen, patterns, bounds.x/y/width/height), optional orderBy, offset, limit.";
  const annotateColorParam = z.string().describe("Optional #rrggbb color (defaults: shapes amber #ffb300, text white #ffffff).");
  const annotateItemSchema = z.union([
    z.object({
      kind: z.enum(["rect", "ellipse"]).describe("Outline rectangle or ellipse."),
      x: z.number().describe("Left edge x in the latest screenshot pixel coordinates."),
      y: z.number().describe("Top edge y in the latest screenshot pixel coordinates."),
      width: z.number().describe("Width in screenshot pixels."),
      height: z.number().describe("Height in screenshot pixels."),
      color: annotateColorParam.optional(),
      stroke_width: z.number().describe("Stroke width 1-16 (default 3).").optional(),
      fill: z.boolean().describe("Also fill the shape with a translucent tint.").optional()
    }),
    z.object({
      kind: z.enum(["arrow", "line"]).describe("Straight line; arrow adds a head at (x2,y2)."),
      x1: z.number().describe("Start x in the latest screenshot pixel coordinates."),
      y1: z.number().describe("Start y in the latest screenshot pixel coordinates."),
      x2: z.number().describe("End x in the latest screenshot pixel coordinates."),
      y2: z.number().describe("End y in the latest screenshot pixel coordinates."),
      color: annotateColorParam.optional(),
      stroke_width: z.number().describe("Stroke width 1-16 (default 3).").optional()
    }),
    z.object({
      kind: z.literal("text").describe("One-line text on a dark background pill."),
      x: z.number().describe("Text box left edge x in the latest screenshot pixel coordinates."),
      y: z.number().describe("Text box top edge y in the latest screenshot pixel coordinates."),
      text: z.string().describe("Text to show (1-200 characters)."),
      color: annotateColorParam.optional(),
      font_size: z.number().describe("Font size in pixels 10-48 (default 16).").optional()
    })
  ]).describe("One annotation item, positioned in the latest screenshot pixel coordinates.");
  return [
    defineTool({
      name: "cua_list_windows",
      description: "List visible top-level desktop windows with ids, titles, apps, owner/root owner window ids (ownerWindowId, rootOwnerWindowId), bounds, focus/elevation flags, modal flags (modal), and display/DPI metadata (dpi, monitor). Optional query filters/sorts/limits windows server-side (see field list in query description). Windows owned by another window show owner=<id> (and rootOwner=<id> when rootOwnerWindowId differs); operate an owned dialog as its own window (when the dialog's own metadata cannot identify an application, it shares the owning application's consent). A visible modal dialog (modal=true) blocks its owner: operating the owner fails with OWNED_MODAL_OPEN naming the dialog to operate instead. Listing is metadata only and does not grant access to operate a window.",
      input: {
        query: selectorSchema.describe(selectorDescription).optional()
      },
      annotations: readOnly,
      handler: async (args, ctx) => run(ctx, "cua_list_windows", `list${args.query ? " query" : ""}`, async () => {
        const result = await service.listWindows(ctx.signal, args.query);
        return { result: { content: [{ type: "text", text: formatWindows(result) }] }, summary: `${result.windows.length} window(s)` };
      })
    }),
    defineTool({
      name: "cua_observe",
      description: `Read UI Automation elements of a window and make it the active window. Optional query filters/sorts/projects elements server-side before returning them; element ids stay tied to the full snapshot so filtered elements remain operable. Element ids come from the latest observation. Set show_diff: true after an earlier observation of the same window to return only what changed since it (added, updated fields, moved and removed ids); the diff series keeps matched element ids stable, while a full observation (show_diff omitted or false) renumbers from e1. Diff falls back to a full tree when there is no comparable baseline (first read, window/display change, different limits, truncated or unreadable tree). Results include display metadata (dpi, monitor); if the window's DPI or monitor changes, actions fail with DISPLAY_CHANGED and require a fresh observation. ${APPROVAL_NOTE}`,
      input: {
        window_id: windowIdParam,
        max_nodes: z.number().describe("Maximum elements to traverse (1-2000, default 500).").optional(),
        max_depth: z.number().describe("Maximum tree depth (1-32, default 12).").optional(),
        query: selectorSchema.describe(selectorDescription).optional(),
        fields: z.array(z.string()).describe("Optional element fields to project (elementId is always included).").optional(),
        detail: z.enum(["minimal", "default", "full"]).describe("Projection preset; minimal returns elementId, parentId, role, name, password.").optional(),
        show_diff: z.boolean().describe("Return only changes since the previous observation of this window (added/updated/moved/removed) when comparable; falls back to the full tree otherwise.").optional()
      },
      annotations: readOnly,
      handler: async (args, ctx) => run(
        ctx,
        "cua_observe",
        `window=${args.window_id}${args.max_nodes !== void 0 ? ` max_nodes=${args.max_nodes}` : ""}${args.max_depth !== void 0 ? ` max_depth=${args.max_depth}` : ""}${args.query ? " query" : ""}${args.fields?.length ? ` fields=${args.fields.length}` : ""}${args.detail ? ` detail=${args.detail}` : ""}${args.show_diff ? " show_diff" : ""}`,
        async (call) => {
          const observed = await service.observe(call, {
            windowId: args.window_id,
            maxNodes: args.max_nodes,
            maxDepth: args.max_depth,
            query: args.query,
            fields: args.fields,
            detail: args.detail,
            showDiff: args.show_diff === true
          });
          return {
            result: { content: [{ type: "text", text: formatObservation(observed, { showDiffRequested: args.show_diff === true }) }] },
            summary: observed.diff && observed.diff.full !== true ? "diff" : `${observed.matchedCount ?? observed.elements.length}/${observed.nodeCount ?? observed.elements.length} nodes${observed.truncated ? " truncated" : ""}`
          };
        }
      )
    }),
    defineTool({
      name: "cua_screenshot",
      description: `Capture the active window (or window_id) as an image and make it the active window. Coordinates for cua_click, cua_drag, and cua_scroll target this screenshot. Results include display metadata (dpi, monitor); a display change invalidates the capture with DISPLAY_CHANGED. ${APPROVAL_NOTE}`,
      input: {
        window_id: z.string().describe("Window id from cua_list_windows; defaults to the active window.").optional(),
        max_side: z.number().describe("Longest image side in pixels; clamped to the configured max side.").optional()
      },
      annotations: readOnly,
      handler: async (args, ctx) => run(ctx, "cua_screenshot", `window=${args.window_id ?? "active"}${args.max_side !== void 0 ? ` max_side=${args.max_side}` : ""}`, async (call) => {
        const shot = await service.screenshot(call, {
          windowId: args.window_id,
          maxSide: args.max_side
        });
        const scale = Number(shot.scale.toFixed(3));
        const text = `Screenshot ${shot.pixelWidth}x${shot.pixelHeight} of window ${shot.windowId} (${shot.mimeType}, scale ${scale}; window ${shot.windowWidth}x${shot.windowHeight}). Point coordinates use this ${shot.pixelWidth}x${shot.pixelHeight} image.`;
        const content = [
          { type: "text", text },
          { type: "image", data: shot.data, mimeType: shot.mimeType }
        ];
        return { result: { content }, summary: `${shot.pixelWidth}x${shot.pixelHeight} ${shot.mimeType}` };
      })
    }),
    defineTool({
      name: "cua_click",
      description: `Click in the active window with foreground pointer input, which brings the window to front and moves the pointer. hold_ms holds each press down for that many milliseconds (click and hold); relative: true treats x/y as integers 0-999 across the window's width/height. ${APPROVAL_NOTE}`,
      input: {
        element_id: z.string().describe("Element id from the latest cua_observe; mutually exclusive with x/y.").optional(),
        x: z.number().describe("Horizontal point in the screenshot pixel coordinates (or 0-999 when relative is true); requires y.").optional(),
        y: z.number().describe("Vertical point in the screenshot pixel coordinates (or 0-999 when relative is true); requires x.").optional(),
        capture_id: z.string().describe("Optional capture id from a previous cua_screenshot (must belong to the active window); defaults to the latest screenshot.").optional(),
        button: buttonParam.optional(),
        count: z.number().describe("Number of clicks (1-3, default 1).").optional(),
        modifiers: z.array(z.enum(["ctrl", "shift", "alt", "win"])).describe("Modifier keys held during the click.").optional(),
        hold_ms: z.number().describe("Hold each press down for this many milliseconds (0-5000, default 0).").optional(),
        relative: z.boolean().describe("Treat x/y as integers 0-999 thousandths of the window size (requires a screenshot of the window; cannot be used with element_id).").optional()
      },
      handler: async (args, ctx) => run(
        ctx,
        "cua_click",
        `target=${targetSummary(args.element_id, args.x, args.y)} button=${args.button ?? "left"} count=${args.count ?? 1}${args.modifiers?.length ? ` modifiers=${args.modifiers.join("+")}` : ""}${args.hold_ms !== void 0 ? ` hold_ms=${args.hold_ms}` : ""}${args.relative ? " relative" : ""}`,
        async (call) => {
          await service.click(call, {
            elementId: args.element_id,
            x: args.x,
            y: args.y,
            captureId: args.capture_id,
            button: args.button,
            count: args.count,
            modifiers: args.modifiers,
            holdMs: args.hold_ms,
            relative: args.relative
          });
          const where = args.element_id ? `element ${args.element_id}` : `(${args.x},${args.y}${args.relative ? " relative" : ""})`;
          const result = await inputResult(call, `Clicked ${args.button ?? "left"} on ${where}.`);
          return { result, summary: "clicked" };
        }
      )
    }),
    defineTool({
      name: "cua_drag",
      description: `Drag in the active window with foreground pointer input. ${APPROVAL_NOTE}`,
      input: {
        from_element_id: z.string().describe("Element id from the latest cua_observe for the drag start.").optional(),
        from_x: z.number().describe("Start x in the screenshot pixel coordinates; requires from_y.").optional(),
        from_y: z.number().describe("Start y in the screenshot pixel coordinates; requires from_x.").optional(),
        from_capture_id: z.string().describe("Optional capture id for the drag start point; defaults to the latest screenshot.").optional(),
        to_element_id: z.string().describe("Element id from the latest cua_observe for the drag end.").optional(),
        to_x: z.number().describe("End x in the screenshot pixel coordinates; requires to_y.").optional(),
        to_y: z.number().describe("End y in the screenshot pixel coordinates; requires to_x.").optional(),
        to_capture_id: z.string().describe("Optional capture id for the drag end point; defaults to the latest screenshot.").optional(),
        button: buttonParam.optional(),
        duration_ms: z.number().describe("Drag duration in milliseconds (50-5000, default 400).").optional(),
        relative: z.boolean().describe("Treat point coordinates as integers 0-999 thousandths of the window size (cannot be used with element targets).").optional()
      },
      handler: async (args, ctx) => run(
        ctx,
        "cua_drag",
        `from=${targetSummary(args.from_element_id, args.from_x, args.from_y)} to=${targetSummary(args.to_element_id, args.to_x, args.to_y)} button=${args.button ?? "left"}${args.relative ? " relative" : ""}`,
        async (call) => {
          await service.drag(call, {
            fromElementId: args.from_element_id,
            fromX: args.from_x,
            fromY: args.from_y,
            fromCaptureId: args.from_capture_id,
            toElementId: args.to_element_id,
            toX: args.to_x,
            toY: args.to_y,
            toCaptureId: args.to_capture_id,
            button: args.button,
            durationMs: args.duration_ms,
            relative: args.relative
          });
          const result = await inputResult(
            call,
            `Dragged ${args.button ?? "left"} from ${targetSummary(args.from_element_id, args.from_x, args.from_y)} to ${targetSummary(args.to_element_id, args.to_x, args.to_y)}.`
          );
          return { result, summary: "dragged" };
        }
      )
    }),
    defineTool({
      name: "cua_scroll",
      description: `Scroll the active window with the mouse wheel at a point, element, or the window center. ${APPROVAL_NOTE}`,
      input: {
        dx: z.number().describe("Horizontal notches (positive scrolls right, -50..50); at least one of dx or dy must be non-zero.").optional(),
        dy: z.number().describe("Vertical notches (positive scrolls down, -50..50); at least one of dx or dy must be non-zero.").optional(),
        at_element_id: z.string().describe("Element id from the latest cua_observe to scroll over.").optional(),
        at_x: z.number().describe("X in the screenshot pixel coordinates; requires at_y.").optional(),
        at_y: z.number().describe("Y in the screenshot pixel coordinates; requires at_x.").optional(),
        at_capture_id: z.string().describe("Optional capture id for the scroll point; defaults to the latest screenshot.").optional(),
        relative: z.boolean().describe("Treat at_x/at_y as integers 0-999 thousandths of the window size (cannot be used with at_element_id).").optional()
      },
      handler: async (args, ctx) => run(
        ctx,
        "cua_scroll",
        `dx=${args.dx ?? 0} dy=${args.dy ?? 0}${args.at_element_id || args.at_x !== void 0 || args.at_y !== void 0 ? ` at=${targetSummary(args.at_element_id, args.at_x, args.at_y)}` : ""}${args.relative ? " relative" : ""}`,
        async (call) => {
          const result = await service.scroll(call, {
            dx: args.dx,
            dy: args.dy,
            atElementId: args.at_element_id,
            atX: args.at_x,
            atY: args.at_y,
            atCaptureId: args.at_capture_id,
            relative: args.relative
          });
          const toolResult = await inputResult(
            call,
            `Scrolled dx=${String(result.dx ?? args.dx ?? 0)} dy=${String(result.dy ?? args.dy ?? 0)}.`
          );
          return { result: toolResult, summary: "scrolled" };
        }
      )
    }),
    defineTool({
      name: "cua_type",
      description: `Type Unicode text into the focused control of the active window. Click a field first; direct Unicode injection does not drive IME composition \u2014 prefer cua_set_value for writable controls. Clipboard paste is not available. ${APPROVAL_NOTE}`,
      input: {
        text: z.string().describe("Text to type (1-8000 characters per call).")
      },
      handler: async (args, ctx) => run(ctx, "cua_type", `text(${args.text.length} chars)`, async (call) => {
        const result = await service.typeText(call, args.text);
        const base = `Typed ${String(result.typed ?? args.text.length)} characters.`;
        const hint = typeof result.hint === "string" && result.hint.trim().length > 0 ? result.hint : "";
        const toolResult = await inputResult(call, hint ? `${base}
${hint}` : base);
        return { result: toolResult, summary: `${args.text.length} chars` };
      })
    }),
    defineTool({
      name: "cua_key",
      description: `Press a key or key combination in the active window. ${APPROVAL_NOTE}`,
      input: {
        chord: z.string().describe('Chord such as "enter", "ctrl+a", "shift+tab", or "alt+f4".')
      },
      handler: async (args, ctx) => run(ctx, "cua_key", `chord=${args.chord}`, async (call) => {
        await service.pressKey(call, args.chord);
        const toolResult = await inputResult(call, `Pressed ${args.chord}.`);
        return { result: toolResult, summary: `pressed ${args.chord}` };
      })
    }),
    defineTool({
      name: "cua_invoke",
      description: `Perform an element's default UI Automation action (invoke, toggle, select, or expand) in the active window. ${APPROVAL_NOTE}`,
      input: { element_id: elementIdParam },
      handler: async (args, ctx) => run(ctx, "cua_invoke", `element=${args.element_id}`, async (call) => {
        const result = await service.invoke(call, args.element_id);
        const performed = typeof result.performed === "string" ? result.performed : "action";
        return {
          result: { content: [{ type: "text", text: `Performed ${performed} on ${args.element_id}.` }] },
          summary: performed
        };
      })
    }),
    defineTool({
      name: "cua_set_value",
      description: `Set an element's value through UI Automation in the active window. Writable value controls are set through ValuePattern; range controls (sliders, spinners) accept a finite numeric value within their range via RangeValuePattern. ${APPROVAL_NOTE}`,
      input: {
        element_id: elementIdParam,
        value: z.union([z.string(), z.number()]).describe("Replacement value (string up to 10000 characters, or finite number).")
      },
      handler: async (args, ctx) => run(ctx, "cua_set_value", `element=${args.element_id}`, async (call) => {
        await service.setValue(call, args.element_id, args.value);
        return {
          result: { content: [{ type: "text", text: `Set value on ${args.element_id}.` }] },
          summary: "value set"
        };
      })
    }),
    defineTool({
      name: "cua_activate",
      description: `Bring a window to the foreground (restoring it if minimized) and make it the active window. ${APPROVAL_NOTE}`,
      input: {
        window_id: z.string().describe("Window id from cua_list_windows; defaults to the active window.").optional()
      },
      handler: async (args, ctx) => run(ctx, "cua_activate", `window=${args.window_id ?? "active"}`, async (call) => {
        await service.activate(call, args.window_id);
        return {
          result: {
            content: [{ type: "text", text: `Activated window ${args.window_id ?? "active"}.` }]
          },
          summary: "activated"
        };
      })
    }),
    defineTool({
      name: "cua_launch",
      description: `Launch an executable on the desktop and return its PID; use cua_list_windows to find its window. ${APPROVAL_NOTE}`,
      input: {
        path: z.string().describe("Fully qualified path to an .exe file."),
        args: z.array(z.string()).describe("Command-line arguments (up to 64).").optional(),
        cwd: z.string().describe("Absolute working directory.").optional()
      },
      handler: async (args, ctx) => run(ctx, "cua_launch", `path=${args.path}${args.args?.length ? ` args=${args.args.length}` : ""}`, async (call) => {
        const result = await service.launch(call, {
          path: args.path,
          args: args.args,
          cwd: args.cwd
        });
        const pid = typeof result.pid === "number" ? result.pid : null;
        const launchedPath = typeof result.path === "string" ? result.path : args.path;
        return {
          result: {
            content: [{ type: "text", text: `Launched ${launchedPath}${pid !== null ? ` (pid ${pid})` : ""}.` }]
          },
          summary: "launched"
        };
      })
    }),
    defineTool({
      name: "cua_annotate",
      description: "Draw temporary annotations over the screen (rectangle, ellipse, line, arrow, or one-line text) to show the user what you mean, for example circling where to click. Coordinates use the latest screenshot's pixel coordinates (the same space as cua_click); take a screenshot of the active window first. Annotations are click-through, never intercept input, stay visible for ttl_ms (default 10 s, max 60 s), and do not appear in later screenshots.",
      input: {
        items: z.array(annotateItemSchema).describe("Annotations to draw (1-16 items)."),
        ttl_ms: z.number().describe("How long the annotations stay on screen in milliseconds (200-60000, default 10000).").optional(),
        capture_id: z.string().describe("Optional capture id from a previous cua_screenshot of the active window; defaults to the latest screenshot.").optional()
      },
      handler: async (args, ctx) => run(
        ctx,
        "cua_annotate",
        `items=${Array.isArray(args.items) ? args.items.length : 0}${args.ttl_ms !== void 0 ? ` ttl_ms=${args.ttl_ms}` : ""}`,
        async (call) => {
          const items = (Array.isArray(args.items) ? args.items : []).map(
            (item) => toAnnotateItem(item && typeof item === "object" ? item : {})
          );
          const result = await service.annotate(call, {
            items,
            ...args.ttl_ms !== void 0 ? { ttlMs: args.ttl_ms } : {},
            ...args.capture_id !== void 0 ? { captureId: args.capture_id } : {}
          });
          const ttl = args.ttl_ms ?? 1e4;
          return {
            result: {
              content: [{
                type: "text",
                text: `Annotated ${items.length} item(s) on screen for ${ttl} ms${result.ids.length > 0 ? ` (ids: ${result.ids.join(", ")})` : ""}.`
              }]
            },
            summary: `${items.length} annotation(s)`
          };
        }
      )
    }),
    defineTool({
      name: "cua_watch",
      description: `Sample a short, bounded burst of screen frames so you can see change over time (the model has no continuous screen input; this is the closest to live viewing). Returns a JSON summary text block followed by up to max_frames image blocks in time order (JPEG for desktop/monitor streams; the helper's PNG or JPEG for window screenshots). target "window" (default) samples the active window (or window_id) and uses that application's approval; target "desktop" samples all monitors and target "monitor" one monitor (monitor_id from cua_list_windows; must be a reported monitor id) \u2014 the first desktop/monitor call asks the user to approve screen viewing. fps 1-4 (default 2), duration_ms 500-5000 (default 1500), max_frames 1-8 distinct frames (default 4), max_side 160-960 (default 480). The call returns after roughly duration_ms and the frames appear in your next turn; identical consecutive samples are skipped (frames[].skipped and the summary skipped total). A window burst takes at most 12 screenshots; summary reason is max_frames, duration, stream_stopped, or sample_limit. Coordinates in each frame use that frame's width x height. Frames count toward the session image budget; call it again for a fresh burst rather than expecting a persistent stream.`,
      input: {
        target: z.enum(["window", "desktop", "monitor"]).describe('What to sample: "window" (default), "desktop" (all monitors), or "monitor" (one monitor).').optional(),
        window_id: z.string().describe('Window id from cua_list_windows; defaults to the active window. Only for target "window".').optional(),
        monitor_id: z.string().describe('Monitor id from cua_list_windows monitor metadata; required for target "monitor".').optional(),
        fps: z.number().describe("Sampling rate in frames per second (1-4, default 2).").optional(),
        duration_ms: z.number().describe("Sampling window in milliseconds (500-5000, default 1500).").optional(),
        max_frames: z.number().describe("Maximum distinct frames to return (1-8, default 4).").optional(),
        max_side: z.number().describe("Longest frame side in pixels (160-960, default 480).").optional()
      },
      annotations: readOnly,
      handler: async (args, ctx) => run(
        ctx,
        "cua_watch",
        `target=${args.target ?? "window"}${args.window_id ? ` window=${args.window_id}` : ""}${args.monitor_id ? ` monitor=${args.monitor_id}` : ""} fps=${args.fps ?? WATCH_DEFAULT_FPS} duration_ms=${args.duration_ms ?? WATCH_DEFAULT_DURATION_MS} max_frames=${args.max_frames ?? WATCH_DEFAULT_MAX_FRAMES}`,
        async (call) => {
          const result = await service.watch(call, {
            target: args.target,
            windowId: args.window_id,
            monitorId: args.monitor_id,
            fps: args.fps,
            durationMs: args.duration_ms,
            maxFrames: args.max_frames,
            maxSide: args.max_side
          });
          const summary = {
            target: result.target,
            ...result.windowId ? { windowId: result.windowId } : {},
            ...result.monitorId ? { monitorId: result.monitorId } : {},
            fps: result.fps,
            durationMs: result.durationMs,
            skipped: result.skipped,
            reason: result.reason,
            frames: result.frames.map((frame) => ({
              index: frame.index,
              tMs: frame.tMs,
              width: frame.width,
              height: frame.height,
              capturedAt: frame.capturedAt,
              mimeType: frame.mimeType,
              skipped: frame.skipped
            }))
          };
          const content = [
            { type: "text", text: JSON.stringify(summary) },
            ...result.frames.map((frame) => ({
              type: "image",
              data: frame.data,
              mimeType: frame.mimeType
            }))
          ];
          return {
            result: { content },
            summary: `${result.target} ${result.frames.length} frame(s)`
          };
        }
      )
    }),
    defineTool({
      name: "cua_move",
      description: `Move the pointer to an element or point in the active window without clicking. Foreground pointer input: brings the active window to front. Coordinates use the latest screenshot (or 0-999 thousandths with relative: true). ${APPROVAL_NOTE}`,
      input: {
        element_id: z.string().describe("Element id from the latest cua_observe; mutually exclusive with x/y.").optional(),
        x: z.number().describe("Horizontal point in the screenshot pixel coordinates (or 0-999 when relative is true); requires y.").optional(),
        y: z.number().describe("Vertical point in the screenshot pixel coordinates (or 0-999 when relative is true); requires x.").optional(),
        capture_id: z.string().describe("Optional capture id from a previous cua_screenshot (must belong to the active window); defaults to the latest screenshot.").optional(),
        relative: z.boolean().describe("Treat x/y as integers 0-999 thousandths of the window size (requires a screenshot of the window).").optional()
      },
      handler: async (args, ctx) => run(
        ctx,
        "cua_move",
        `target=${targetSummary(args.element_id, args.x, args.y)}${args.relative ? " relative" : ""}`,
        async (call) => {
          const result = await service.move(call, {
            elementId: args.element_id,
            x: args.x,
            y: args.y,
            captureId: args.capture_id,
            relative: args.relative
          });
          const x = typeof result.x === "number" ? result.x : "?";
          const y = typeof result.y === "number" ? result.y : "?";
          return {
            result: { content: [{ type: "text", text: `Moved pointer to (${x},${y}).${heldSuffix(call)}` }] },
            summary: "moved"
          };
        }
      )
    }),
    defineTool({
      name: "cua_toggle_mouse",
      description: `Press or release one mouse button at the current pointer position without moving it. A down is held across calls until the matching up; another action that needs the held button fails with INPUT_BUSY, and the plugin releases held buttons on session revocation, eviction, or dispose. ${APPROVAL_NOTE}`,
      input: {
        button: buttonParam.optional(),
        state: z.enum(["down", "up"]).describe("Press (down) or release (up) the button.")
      },
      handler: async (args, ctx) => run(
        ctx,
        "cua_toggle_mouse",
        `button=${args.button ?? "left"} state=${args.state}`,
        async (call) => {
          await service.toggleMouse(call, { button: args.button ?? "left", state: args.state });
          return {
            result: {
              content: [{
                type: "text",
                text: `Mouse button ${args.button ?? "left"} ${args.state}.${heldSuffix(call)}`
              }]
            },
            summary: `mouse ${args.state}`
          };
        }
      )
    }),
    defineTool({
      name: "cua_key_event",
      description: `Send one key-down or key-up event for a single key (including modifier keys such as shift, ctrl, alt, or win) to the active window. Held keys stay down across calls until the matching up and are reported; release them explicitly (the plugin also releases them on session cleanup). For complete keystrokes prefer cua_key. ${APPROVAL_NOTE}`,
      input: {
        key: z.string().describe('Single key name such as "shift", "ctrl", "enter" or "a" (modifiers are their own key events).'),
        state: z.enum(["down", "up"]).describe("Press (down) or release (up) the key.")
      },
      handler: async (args, ctx) => run(
        ctx,
        "cua_key_event",
        `key=${args.key} state=${args.state}`,
        async (call) => {
          await service.keyEvent(call, { key: args.key, state: args.state });
          return {
            result: {
              content: [{
                type: "text",
                text: `Key ${args.key.trim().toLowerCase()} ${args.state}.${heldSuffix(call)}`
              }]
            },
            summary: `key ${args.state}`
          };
        }
      )
    }),
    defineTool({
      name: "cua_show",
      description: `Restore or show a window in the background without activating it or taking focus (ShowWindowAsync SW_SHOWNOACTIVATE). Use it to bring back a minimized window before a screenshot or an action; use cua_activate when foreground input is needed. ${APPROVAL_NOTE}`,
      input: {
        window_id: z.string().describe("Window id from cua_list_windows; defaults to the active window.").optional()
      },
      handler: async (args, ctx) => run(ctx, "cua_show", `window=${args.window_id ?? "active"}`, async (call) => {
        const result = await service.show(call, args.window_id);
        const shownId = typeof result.windowId === "string" ? result.windowId : args.window_id ?? "active";
        const changed = result.foregroundChanged === true ? " (foreground changed)" : "";
        return {
          result: {
            content: [{ type: "text", text: `Showed window ${shownId} without activating it${changed}.` }]
          },
          summary: "shown"
        };
      })
    }),
    defineTool({
      name: "cua_list_actions",
      description: `List the named UI Automation actions an element supports (Invoke.Invoke, Toggle.Toggle, SelectionItem.*, ExpandCollapse.*, ScrollItem.ScrollIntoView, Value.SetValue, RangeValue.SetValue, Scroll.SetScrollPercent, Scroll.Scroll), each with its argument schema when it takes one. Read-only; use cua_perform_action to run an action. ${APPROVAL_NOTE}`,
      input: { element_id: elementIdParam },
      annotations: readOnly,
      handler: async (args, ctx) => run(ctx, "cua_list_actions", `element=${args.element_id}`, async (call) => {
        const result = await service.listActions(call, { elementId: args.element_id });
        const rawActions = Array.isArray(result.actions) ? result.actions : [];
        const lines = [];
        for (const item of rawActions) {
          if (!item || typeof item !== "object") continue;
          const record = item;
          if (typeof record.name !== "string") continue;
          lines.push(record.schema !== void 0 ? `- ${record.name} ${JSON.stringify(record.schema)}` : `- ${record.name}`);
        }
        const text = lines.length > 0 ? `Actions for ${args.element_id}:
${lines.join("\n")}` : `No named actions for ${args.element_id} (it may still support cua_invoke or cua_set_value).`;
        return {
          result: { content: [{ type: "text", text }] },
          summary: `${lines.length} action(s)`
        };
      })
    }),
    defineTool({
      name: "cua_perform_action",
      description: `Perform a named UI Automation action on an element from the latest observation. Use cua_list_actions for action names and argument schemas; actions with required fields take an argument object matching the schema (for example Value.SetValue {"value":"hello"}). Validates the element, action and argument before dispatch and never falls back to pointer input. ${APPROVAL_NOTE}`,
      input: {
        element_id: elementIdParam,
        action: z.string().describe('Action name from cua_list_actions, for example "ExpandCollapse.Expand" or "Scroll.SetScrollPercent".'),
        argument: z.record(z.string(), z.unknown()).describe("Optional argument object matching the action schema.").optional()
      },
      handler: async (args, ctx) => run(ctx, "cua_perform_action", `element=${args.element_id} action=${args.action}`, async (call) => {
        const result = await service.performAction(call, {
          elementId: args.element_id,
          action: args.action,
          argument: args.argument
        });
        const performed = typeof result.performed === "string" ? result.performed : args.action;
        return {
          result: { content: [{ type: "text", text: `Performed ${performed} on ${args.element_id}.` }] },
          summary: performed
        };
      })
    }),
    defineTool({
      name: "cua_select_text",
      description: `Select a literal occurrence of text in an element that supports the UI Automation TextPattern, or place the cursor before/after it (selection_type). When the text occurs more than once, pass prefix and/or suffix to pick the occurrence; the control must retain the requested selection (SELECTION_CHANGED otherwise). ${APPROVAL_NOTE}`,
      input: {
        element_id: elementIdParam,
        text: z.string().describe("Literal text to find and select (1-2000 characters)."),
        prefix: z.string().describe("Optional text immediately before the occurrence to disambiguate repeated matches (up to 500 characters).").optional(),
        suffix: z.string().describe("Optional text immediately after the occurrence to disambiguate repeated matches (up to 500 characters).").optional(),
        selection_type: z.enum(["text", "cursor_before", "cursor_after"]).describe("Select the text (default) or place the cursor before/after it.").optional()
      },
      handler: async (args, ctx) => run(
        ctx,
        "cua_select_text",
        `element=${args.element_id} text(${args.text.length} chars)${args.selection_type ? ` ${args.selection_type}` : ""}`,
        async (call) => {
          await service.selectText(call, {
            elementId: args.element_id,
            text: args.text,
            prefix: args.prefix,
            suffix: args.suffix,
            selectionType: args.selection_type
          });
          const mode = args.selection_type ?? "text";
          const text = mode === "text" ? `Selected ${JSON.stringify(args.text)} in ${args.element_id}.` : `Placed the cursor ${mode === "cursor_before" ? "before" : "after"} ${JSON.stringify(args.text)} in ${args.element_id}.`;
          return { result: { content: [{ type: "text", text }] }, summary: mode };
        }
      )
    })
  ];
}

// plugins/computer-use/src/service.ts
var PLUGIN_ID = "computer-use.claude-react-web";
var TOOL_SERVER_ID = "computer-use";
function redirectAsarPath(filePath, separator = sep) {
  const marker = `${separator}app.asar${separator}`;
  const index = filePath.lastIndexOf(marker);
  if (index < 0) return filePath;
  return `${filePath.slice(0, index)}${separator}app.asar.unpacked${separator}${filePath.slice(index + marker.length)}`;
}
function resolveHelperExecutablePath(moduleUrl) {
  return redirectAsarPath(fileURLToPath(new URL("../dist/win-x64/CuaHelper.exe", moduleUrl)));
}
function helperExecutablePath() {
  return resolveHelperExecutablePath(import.meta.url);
}
function clampConfig(value, min, max, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
var service_default = definePlugin({
  async activate(ctx) {
    const config = await ctx.config.get();
    const panelMedia = ctx.panelMedia;
    const publishPanelMedia = typeof panelMedia?.publish === "function" ? (sessionId, frame) => {
      try {
        return panelMedia.publish("computer-use", sessionId, frame) === true;
      } catch (error) {
        ctx.log.warn(`panel media publish failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    } : void 0;
    const service = new ComputerUseService({
      helperPath: helperExecutablePath(),
      exists: existsSync2,
      maxImageSide: clampConfig(config[`${PLUGIN_ID}.maxImageSide`], 64, 8e3, 2e3),
      maxScreenshotBytes: clampConfig(config[`${PLUGIN_ID}.maxScreenshotBytes`], 64 * 1024, 5 * 1024 * 1024, 4718592),
      overlayFeedback: config[`${PLUGIN_ID}.overlayFeedback`] !== false,
      actionFrame: config[`${PLUGIN_ID}.actionFrame`] === true,
      storage: ctx.storage,
      log: ctx.log,
      publishPanelState: (sessionId, state) => {
        try {
          const panelState = ctx.panelState;
          panelState?.publish?.("computer-use", sessionId, state);
        } catch (error) {
          ctx.log.warn(`panel state publish failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
      ...publishPanelMedia ? { publishPanelMedia } : {}
    });
    ctx.effect(() => () => service.dispose(), "computer-use helper");
    registerComputerUseRpc(ctx, service);
    for (const [id, handler] of Object.entries(createComputerUseAdminCommands(service))) {
      ctx.commands.register(id, handler);
    }
    const tools = buildComputerUseTools(ctx.tools.z, ctx.tools.defineTool, service);
    ctx.tools.register(TOOL_SERVER_ID, defineToolServer({ tools }));
  },
  deactivate() {
  }
});
export {
  PLUGIN_ID,
  TOOL_SERVER_ID,
  service_default as default,
  helperExecutablePath,
  redirectAsarPath,
  resolveHelperExecutablePath
};
