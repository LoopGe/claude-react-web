// local-plugins/computer-use/src/service.ts
import { existsSync as existsSync2 } from "node:fs";
import { fileURLToPath } from "node:url";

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

// local-plugins/computer-use/src/computer-use-service.ts
import { existsSync } from "node:fs";

// local-plugins/computer-use/src/helper-client.ts
import { spawn } from "node:child_process";
var PROTOCOL_VERSION = 1;
var FRAME_HEADER_BYTES = 4;
var MAX_REQUEST_BYTES = 1024 * 1024;
var MIN_RESPONSE_BYTES = 64 * 1024;
var DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
var DEFAULT_MAX_SCREENSHOT_BYTES = 4718592;
var DEFAULT_MAX_IMAGE_SIDE = 2e3;
var READ_ONLY_METHODS = /* @__PURE__ */ new Set(["ping", "listWindows", "observe", "screenshot"]);
var utf8Decoder = new TextDecoder("utf-8", { fatal: true });
var DEFAULT_HELPER_TIMEOUTS = {
  hello: 5e3,
  ping: 3e3,
  listWindows: 1e4,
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
    return new CuaHelperError(code, message);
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
        input: requireStringField(capabilities, "input", "capabilities.input")
      },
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

// local-plugins/computer-use/src/computer-use-service.ts
var MAX_SESSIONS = 100;
var MAX_ACTIVITY = 50;
function clampOption(value, min, max, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
var ComputerUseService = class {
  client;
  problem;
  sessions = /* @__PURE__ */ new Map();
  desktopAvailable = null;
  desktopAvailableForPid = null;
  constructor(options) {
    const platform = options.platform ?? process.platform;
    const exists = options.exists ?? existsSync;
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
    this.sessions.clear();
    if (client) await client.dispose().catch(() => void 0);
  }
  async listWindows(signal) {
    return this.requireClient().call("listWindows", {}, { signal, retryOnExit: true });
  }
  async observe(sessionId, signal, args) {
    const params = { windowId: args.windowId };
    if (args.maxNodes !== void 0) params.maxNodes = args.maxNodes;
    if (args.maxDepth !== void 0) params.maxDepth = args.maxDepth;
    const result = await this.requireClient().call("observe", params, {
      signal,
      retryOnExit: true
    });
    const state = this.state(sessionId);
    this.applyTarget(state, result.windowId, result.title);
    state.snapshotId = result.snapshotId;
    return result;
  }
  async screenshot(sessionId, signal, args) {
    const state = this.state(sessionId);
    const windowId = args.windowId ?? this.requireActiveWindow(state);
    const params = { windowId, preview: true };
    if (args.maxSide !== void 0) params.maxSide = args.maxSide;
    const result = await this.requireClient().call("screenshot", params, {
      signal,
      retryOnExit: true
    });
    if (state.windowId !== result.windowId) this.applyTarget(state, result.windowId, void 0);
    state.captureId = result.captureId;
    state.preview = result.preview ? {
      mimeType: result.preview.mimeType,
      data: result.preview.data,
      width: result.preview.width,
      height: result.preview.height,
      capturedAt: result.capturedAt
    } : null;
    return result;
  }
  async activate(sessionId, signal, windowId) {
    const state = this.state(sessionId);
    const target = windowId ?? this.requireActiveWindow(state);
    const result = await this.requireClient().call(
      "activateWindow",
      { windowId: target },
      { signal }
    );
    if (state.windowId !== target) this.applyTarget(state, target, void 0);
    return result;
  }
  async launch(signal, args) {
    const params = { path: args.path };
    if (args.args && args.args.length > 0) params.args = args.args;
    if (args.cwd !== void 0) params.cwd = args.cwd;
    return this.requireClient().call("launchApp", params, { signal });
  }
  async click(sessionId, signal, args) {
    const client = this.requireClient();
    const state = this.state(sessionId);
    const windowId = this.requireActiveWindow(state);
    const target = this.targetFrom(state, args.elementId, args.x, args.y);
    if (!target) throw new CuaHelperError("INVALID_ARGUMENT", "Provide element_id or x and y for the click point.");
    const params = { windowId, target };
    if (args.button !== void 0) params.button = args.button;
    if (args.count !== void 0) params.count = args.count;
    if (args.modifiers && args.modifiers.length > 0) params.modifiers = args.modifiers;
    return client.call("click", params, { signal });
  }
  async drag(sessionId, signal, args) {
    const client = this.requireClient();
    const state = this.state(sessionId);
    const windowId = this.requireActiveWindow(state);
    const from = this.targetFrom(state, args.fromElementId, args.fromX, args.fromY);
    const to = this.targetFrom(state, args.toElementId, args.toX, args.toY);
    if (!from || !to) {
      throw new CuaHelperError(
        "INVALID_ARGUMENT",
        "Provide from_element_id or from_x/from_y, and to_element_id or to_x/to_y."
      );
    }
    const params = { windowId, from, to };
    if (args.button !== void 0) params.button = args.button;
    if (args.durationMs !== void 0) params.durationMs = args.durationMs;
    return client.call("drag", params, { signal });
  }
  async scroll(sessionId, signal, args) {
    const client = this.requireClient();
    const state = this.state(sessionId);
    const windowId = this.requireActiveWindow(state);
    const hasAt = args.atElementId !== void 0 || args.atX !== void 0 || args.atY !== void 0;
    let at;
    if (hasAt) {
      at = this.targetFrom(state, args.atElementId, args.atX, args.atY);
      if (!at) throw new CuaHelperError("INVALID_ARGUMENT", "Provide at_element_id or at_x and at_y for the scroll point.");
    }
    const params = { windowId };
    if (args.dx !== void 0) params.dx = args.dx;
    if (args.dy !== void 0) params.dy = args.dy;
    if (at) params.at = at;
    return client.call("scroll", params, { signal });
  }
  async typeText(sessionId, signal, text) {
    const client = this.requireClient();
    const state = this.state(sessionId);
    const windowId = this.requireActiveWindow(state);
    return client.call("typeText", { windowId, text }, { signal });
  }
  async pressKey(sessionId, signal, chord) {
    const client = this.requireClient();
    const state = this.state(sessionId);
    const windowId = this.requireActiveWindow(state);
    return client.call("pressKey", { windowId, chord }, { signal });
  }
  async invoke(sessionId, signal, elementId) {
    const client = this.requireClient();
    const state = this.state(sessionId);
    const windowId = this.requireActiveWindow(state);
    const snapshotId = this.requireSnapshot(state);
    return client.call(
      "invokeElement",
      { windowId, snapshotId, elementId },
      { signal }
    );
  }
  async setValue(sessionId, signal, elementId, value) {
    const client = this.requireClient();
    const state = this.state(sessionId);
    const windowId = this.requireActiveWindow(state);
    const snapshotId = this.requireSnapshot(state);
    return client.call(
      "setValue",
      { windowId, snapshotId, elementId, value },
      { signal }
    );
  }
  recordActivity(sessionId, entry) {
    const state = this.state(sessionId);
    state.activity.push(entry);
    if (state.activity.length > MAX_ACTIVITY) state.activity.splice(0, state.activity.length - MAX_ACTIVITY);
  }
  noteDesktopAvailability(available) {
    this.desktopAvailable = available;
    this.desktopAvailableForPid = this.client?.info?.pid ?? null;
  }
  status(sessionId) {
    const state = this.state(sessionId);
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
        maxImageSide: info.limits.maxImageSide
      } : null,
      windowId: state.windowId,
      windowTitle: state.windowTitle,
      snapshotId: state.snapshotId,
      captureId: state.captureId,
      preview: state.preview,
      activity: state.activity.slice(-30)
    };
  }
  requireClient() {
    if (!this.client) {
      throw new CuaHelperError("UNSUPPORTED", this.problem ?? "Computer Use is unavailable on this host.");
    }
    return this.client;
  }
  state(sessionId) {
    let state = this.sessions.get(sessionId);
    if (!state) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== void 0) this.sessions.delete(oldest);
      }
      state = {
        windowId: null,
        windowTitle: null,
        snapshotId: null,
        captureId: null,
        preview: null,
        activity: []
      };
      this.sessions.set(sessionId, state);
      return state;
    }
    this.sessions.delete(sessionId);
    this.sessions.set(sessionId, state);
    return state;
  }
  applyTarget(state, windowId, title) {
    if (state.windowId !== windowId) {
      state.windowId = windowId;
      state.windowTitle = title ?? null;
      state.snapshotId = null;
      state.captureId = null;
      state.preview = null;
    } else if (title !== void 0) {
      state.windowTitle = title;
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
  requireSnapshot(state) {
    if (!state.snapshotId) {
      throw new CuaHelperError(
        "OBSERVATION_REQUIRED",
        "Call cua_observe for the active window before using element_id."
      );
    }
    return state.snapshotId;
  }
  targetFrom(state, elementId, x, y) {
    const hasElement = typeof elementId === "string" && elementId.length > 0;
    const hasX = typeof x === "number";
    const hasY = typeof y === "number";
    if (hasElement && (hasX || hasY)) {
      throw new CuaHelperError("INVALID_ARGUMENT", "Use either element_id or x/y, not both.");
    }
    if (hasElement) {
      return { snapshotId: this.requireSnapshot(state), elementId };
    }
    if (hasX || hasY) {
      if (!hasX || !hasY) throw new CuaHelperError("INVALID_ARGUMENT", "Both x and y are required for a point target.");
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new CuaHelperError("INVALID_ARGUMENT", "x and y must be finite numbers.");
      }
      if (!state.captureId) {
        throw new CuaHelperError(
          "OBSERVATION_REQUIRED",
          "Call cua_screenshot for the active window before using x/y."
        );
      }
      return { captureId: state.captureId, x, y };
    }
    return void 0;
  }
};

// local-plugins/computer-use/src/rpc.ts
function createComputerUseRpc(service) {
  return async (context) => {
    const rpc = context;
    if (rpc.source !== "session" || typeof rpc.sessionId !== "string") {
      throw new Error("computer-use rpc requires a session context");
    }
    const op = typeof rpc.op === "string" ? rpc.op : "";
    if (op !== "status") throw new Error(`unknown rpc op '${op}'`);
    return {
      type: "notification",
      invocationId: rpc.invocationId,
      level: "info",
      content: { kind: "text", text: JSON.stringify(service.status(rpc.sessionId)) }
    };
  };
}

// local-plugins/computer-use/src/tools.ts
var SUMMARY_MAX = 200;
function summarize(value) {
  return value.length > SUMMARY_MAX ? `${value.slice(0, SUMMARY_MAX)}\u2026` : value;
}
function formatError(error) {
  if (error instanceof CuaHelperError) return `${error.code}: ${error.message}`;
  if (error instanceof Error) return error.message || "Unexpected error";
  return String(error);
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
function formatObservation(result) {
  const size = result.width && result.height ? ` \xB7 ${result.width}x${result.height}` : "";
  const truncated = result.truncated ? " \xB7 truncated" : "";
  const header = `snapshot ${result.snapshotId} \xB7 window ${result.windowId} ${JSON.stringify(result.title ?? "")}${size} \xB7 ${result.nodeCount ?? result.elements.length} nodes${truncated}`;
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
    lines.push(`${"  ".repeat(depth)}${parts.join(" ")}`);
  }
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
    try {
      const { result, summary } = await body();
      if (tool !== "cua_list_windows") service.noteDesktopAvailability(true);
      service.recordActivity(ctx.sessionId, {
        tool,
        argsSummary: summarize(argsSummary),
        durationMs: Date.now() - started,
        ok: true,
        resultSummary: summarize(summary),
        ts: Date.now()
      });
      return result;
    } catch (error) {
      if (error instanceof CuaHelperError && error.code === "NO_INTERACTIVE_DESKTOP") {
        service.noteDesktopAvailability(false);
      }
      const message = formatError(error);
      service.recordActivity(ctx.sessionId, {
        tool,
        argsSummary: summarize(argsSummary),
        durationMs: Date.now() - started,
        ok: false,
        resultSummary: summarize(message),
        ts: Date.now()
      });
      return { isError: true, content: [{ type: "text", text: message }] };
    }
  }
  const windowIdParam = z.string().describe('Window id from cua_list_windows (for example "w3").');
  const elementIdParam = z.string().describe("Element id from the latest cua_observe.");
  const buttonParam = z.enum(["left", "right", "middle"]).describe("Mouse button (default left).");
  return [
    defineTool({
      name: "cua_list_windows",
      description: "List visible top-level desktop windows with ids, titles, apps, bounds, and focus/elevation flags.",
      input: {},
      annotations: readOnly,
      handler: async (_args, ctx) => run(ctx, "cua_list_windows", "list", async () => {
        const result = await service.listWindows(ctx.signal);
        return { result: { content: [{ type: "text", text: formatWindows(result) }] }, summary: `${result.windows.length} window(s)` };
      })
    }),
    defineTool({
      name: "cua_observe",
      description: "Read UI Automation elements of a window and make it the active window. Element ids come from the latest observation.",
      input: {
        window_id: windowIdParam,
        max_nodes: z.number().describe("Maximum elements to return (1-2000, default 500).").optional(),
        max_depth: z.number().describe("Maximum tree depth (1-32, default 12).").optional()
      },
      annotations: readOnly,
      handler: async (args, ctx) => run(
        ctx,
        "cua_observe",
        `window=${args.window_id}${args.max_nodes !== void 0 ? ` max_nodes=${args.max_nodes}` : ""}${args.max_depth !== void 0 ? ` max_depth=${args.max_depth}` : ""}`,
        async () => {
          const observed = await service.observe(ctx.sessionId, ctx.signal, {
            windowId: args.window_id,
            maxNodes: args.max_nodes,
            maxDepth: args.max_depth
          });
          return {
            result: { content: [{ type: "text", text: formatObservation(observed) }] },
            summary: `${observed.nodeCount ?? observed.elements.length} nodes${observed.truncated ? " truncated" : ""}`
          };
        }
      )
    }),
    defineTool({
      name: "cua_screenshot",
      description: "Capture the active window (or window_id) as an image and make it the active window. Coordinates for cua_click, cua_drag, and cua_scroll target this screenshot.",
      input: {
        window_id: z.string().describe("Window id from cua_list_windows; defaults to the active window.").optional(),
        max_side: z.number().describe("Longest image side in pixels; clamped to the configured max side.").optional()
      },
      annotations: readOnly,
      handler: async (args, ctx) => run(ctx, "cua_screenshot", `window=${args.window_id ?? "active"}${args.max_side !== void 0 ? ` max_side=${args.max_side}` : ""}`, async () => {
        const shot = await service.screenshot(ctx.sessionId, ctx.signal, {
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
      description: "Click in the active window with foreground pointer input, which brings the window to front and moves the pointer.",
      input: {
        element_id: z.string().describe("Element id from the latest cua_observe; mutually exclusive with x/y.").optional(),
        x: z.number().describe("Horizontal point in the latest screenshot pixel coordinates; requires y.").optional(),
        y: z.number().describe("Vertical point in the latest screenshot pixel coordinates; requires x.").optional(),
        button: buttonParam.optional(),
        count: z.number().describe("Number of clicks (1-3, default 1).").optional(),
        modifiers: z.array(z.enum(["ctrl", "shift", "alt", "win"])).describe("Modifier keys held during the click.").optional()
      },
      handler: async (args, ctx) => run(
        ctx,
        "cua_click",
        `target=${targetSummary(args.element_id, args.x, args.y)} button=${args.button ?? "left"} count=${args.count ?? 1}${args.modifiers?.length ? ` modifiers=${args.modifiers.join("+")}` : ""}`,
        async () => {
          await service.click(ctx.sessionId, ctx.signal, {
            elementId: args.element_id,
            x: args.x,
            y: args.y,
            button: args.button,
            count: args.count,
            modifiers: args.modifiers
          });
          const where = args.element_id ? `element ${args.element_id}` : `(${args.x},${args.y})`;
          return { result: { content: [{ type: "text", text: `Clicked ${args.button ?? "left"} on ${where}.` }] }, summary: "clicked" };
        }
      )
    }),
    defineTool({
      name: "cua_drag",
      description: "Drag in the active window with foreground pointer input.",
      input: {
        from_element_id: z.string().describe("Element id from the latest cua_observe for the drag start.").optional(),
        from_x: z.number().describe("Start x in the latest screenshot pixel coordinates; requires from_y.").optional(),
        from_y: z.number().describe("Start y in the latest screenshot pixel coordinates; requires from_x.").optional(),
        to_element_id: z.string().describe("Element id from the latest cua_observe for the drag end.").optional(),
        to_x: z.number().describe("End x in the latest screenshot pixel coordinates; requires to_y.").optional(),
        to_y: z.number().describe("End y in the latest screenshot pixel coordinates; requires to_x.").optional(),
        button: buttonParam.optional(),
        duration_ms: z.number().describe("Drag duration in milliseconds (50-5000, default 400).").optional()
      },
      handler: async (args, ctx) => run(
        ctx,
        "cua_drag",
        `from=${targetSummary(args.from_element_id, args.from_x, args.from_y)} to=${targetSummary(args.to_element_id, args.to_x, args.to_y)} button=${args.button ?? "left"}`,
        async () => {
          await service.drag(ctx.sessionId, ctx.signal, {
            fromElementId: args.from_element_id,
            fromX: args.from_x,
            fromY: args.from_y,
            toElementId: args.to_element_id,
            toX: args.to_x,
            toY: args.to_y,
            button: args.button,
            durationMs: args.duration_ms
          });
          return {
            result: {
              content: [
                {
                  type: "text",
                  text: `Dragged ${args.button ?? "left"} from ${targetSummary(args.from_element_id, args.from_x, args.from_y)} to ${targetSummary(args.to_element_id, args.to_x, args.to_y)}.`
                }
              ]
            },
            summary: "dragged"
          };
        }
      )
    }),
    defineTool({
      name: "cua_scroll",
      description: "Scroll the active window with the mouse wheel at a point, element, or the window center.",
      input: {
        dx: z.number().describe("Horizontal notches (positive scrolls right, -50..50); at least one of dx or dy must be non-zero.").optional(),
        dy: z.number().describe("Vertical notches (positive scrolls down, -50..50); at least one of dx or dy must be non-zero.").optional(),
        at_element_id: z.string().describe("Element id from the latest cua_observe to scroll over.").optional(),
        at_x: z.number().describe("X in the latest screenshot pixel coordinates; requires at_y.").optional(),
        at_y: z.number().describe("Y in the latest screenshot pixel coordinates; requires at_x.").optional()
      },
      handler: async (args, ctx) => run(
        ctx,
        "cua_scroll",
        `dx=${args.dx ?? 0} dy=${args.dy ?? 0}${args.at_element_id || args.at_x !== void 0 || args.at_y !== void 0 ? ` at=${targetSummary(args.at_element_id, args.at_x, args.at_y)}` : ""}`,
        async () => {
          const result = await service.scroll(ctx.sessionId, ctx.signal, {
            dx: args.dx,
            dy: args.dy,
            atElementId: args.at_element_id,
            atX: args.at_x,
            atY: args.at_y
          });
          return {
            result: {
              content: [{ type: "text", text: `Scrolled dx=${String(result.dx ?? args.dx ?? 0)} dy=${String(result.dy ?? args.dy ?? 0)}.` }]
            },
            summary: "scrolled"
          };
        }
      )
    }),
    defineTool({
      name: "cua_type",
      description: "Type Unicode text into the focused control of the active window. Click a field first; input bypasses IME composition.",
      input: {
        text: z.string().describe("Text to type (1-8000 characters per call).")
      },
      handler: async (args, ctx) => run(ctx, "cua_type", `text(${args.text.length} chars)`, async () => {
        const result = await service.typeText(ctx.sessionId, ctx.signal, args.text);
        return {
          result: { content: [{ type: "text", text: `Typed ${String(result.typed ?? args.text.length)} characters.` }] },
          summary: `${args.text.length} chars`
        };
      })
    }),
    defineTool({
      name: "cua_key",
      description: "Press a key or key combination in the active window.",
      input: {
        chord: z.string().describe('Chord such as "enter", "ctrl+a", "shift+tab", or "alt+f4".')
      },
      handler: async (args, ctx) => run(ctx, "cua_key", `chord=${args.chord}`, async () => {
        await service.pressKey(ctx.sessionId, ctx.signal, args.chord);
        return { result: { content: [{ type: "text", text: `Pressed ${args.chord}.` }] }, summary: `pressed ${args.chord}` };
      })
    }),
    defineTool({
      name: "cua_invoke",
      description: "Perform an element's default UI Automation action (invoke, toggle, select, or expand) in the active window.",
      input: { element_id: elementIdParam },
      handler: async (args, ctx) => run(ctx, "cua_invoke", `element=${args.element_id}`, async () => {
        const result = await service.invoke(ctx.sessionId, ctx.signal, args.element_id);
        const performed = typeof result.performed === "string" ? result.performed : "action";
        return {
          result: { content: [{ type: "text", text: `Performed ${performed} on ${args.element_id}.` }] },
          summary: performed
        };
      })
    }),
    defineTool({
      name: "cua_set_value",
      description: "Set an element's value through UI Automation in the active window; only writable value controls are supported.",
      input: {
        element_id: elementIdParam,
        value: z.union([z.string(), z.number()]).describe("Replacement value (string up to 10000 characters, or finite number).")
      },
      handler: async (args, ctx) => run(ctx, "cua_set_value", `element=${args.element_id}`, async () => {
        await service.setValue(ctx.sessionId, ctx.signal, args.element_id, args.value);
        return {
          result: { content: [{ type: "text", text: `Set value on ${args.element_id}.` }] },
          summary: "value set"
        };
      })
    }),
    defineTool({
      name: "cua_activate",
      description: "Bring a window to the foreground (restoring it if minimized) and make it the active window.",
      input: {
        window_id: z.string().describe("Window id from cua_list_windows; defaults to the active window.").optional()
      },
      handler: async (args, ctx) => run(ctx, "cua_activate", `window=${args.window_id ?? "active"}`, async () => {
        await service.activate(ctx.sessionId, ctx.signal, args.window_id);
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
      description: "Launch an executable on the desktop and return its PID; use cua_list_windows to find its window.",
      input: {
        path: z.string().describe("Fully qualified path to an .exe file."),
        args: z.array(z.string()).describe("Command-line arguments (up to 64).").optional(),
        cwd: z.string().describe("Absolute working directory.").optional()
      },
      handler: async (args, ctx) => run(ctx, "cua_launch", `path=${args.path}${args.args?.length ? ` args=${args.args.length}` : ""}`, async () => {
        const result = await service.launch(ctx.signal, {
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
    })
  ];
}

// local-plugins/computer-use/src/service.ts
var PLUGIN_ID = "dev.example.computer-use";
var TOOL_SERVER_ID = "example-computer-use";
function helperExecutablePath() {
  return fileURLToPath(new URL("../dist/win-x64/CuaHelper.exe", import.meta.url));
}
function clampConfig(value, min, max, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
var service_default = definePlugin({
  async activate(ctx) {
    const config = await ctx.config.get();
    const service = new ComputerUseService({
      helperPath: helperExecutablePath(),
      exists: existsSync2,
      maxImageSide: clampConfig(config[`${PLUGIN_ID}.maxImageSide`], 64, 8e3, 2e3),
      maxScreenshotBytes: clampConfig(config[`${PLUGIN_ID}.maxScreenshotBytes`], 64 * 1024, 5 * 1024 * 1024, 4718592),
      log: ctx.log
    });
    ctx.effect(() => () => service.dispose(), "computer-use helper");
    ctx.commands.register("rpc", createComputerUseRpc(service));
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
  helperExecutablePath
};
