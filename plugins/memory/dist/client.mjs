// plugins/memory/crw-plugin.json
var crw_plugin_default = {
  $schema: "https://claude-react-web.dev/schemas/app-plugin-v2.json",
  manifestVersion: 2,
  id: "memory.claude-react-web",
  name: { en: "Memory", zh: "\u8BB0\u5FC6" },
  description: {
    en: "Learned project memory: a writable memory store with an index, turn-start recall, background consolidation (dream), per-session controls, and a session side-panel audit list.",
    zh: "\u5B66\u4E60\u578B\u9879\u76EE\u8BB0\u5FC6\uFF1A\u53EF\u5199\u7684\u8BB0\u5FC6\u5B58\u50A8\u4E0E\u7D22\u5F15\u3001\u8F6E\u6B21\u5F00\u59CB\u65F6\u7684\u56DE\u5FC6\u3001\u540E\u53F0\u6574\u5408\uFF08dream\uFF09\u3001\u4F1A\u8BDD\u7EA7\u8BBE\u7F6E\uFF0C\u4EE5\u53CA\u4F1A\u8BDD\u4FA7\u680F\u4E2D\u7684\u5BA1\u8BA1\u5217\u8868\u3002"
  },
  version: "1.1.0",
  publisher: "claude-react-web",
  license: "MIT",
  engines: { claudeReactWeb: "^0.8.0", pluginApi: "^2.14.0", node: ">=20" },
  runtime: { service: "dist/service.mjs", client: "dist/client.mjs" },
  activationEvents: ["onStartup"],
  permissions: ["memory.provider"],
  contributes: {
    memoryProvider: {
      id: "auto-memory",
      title: { en: "Auto-memory", zh: "\u81EA\u52A8\u8BB0\u5FC6" },
      description: { en: "Learned-memory store, recall and consolidation", zh: "\u5B66\u4E60\u578B\u8BB0\u5FC6\u7684\u5B58\u50A8\u3001\u56DE\u5FC6\u4E0E\u6574\u5408" },
      priority: 100
    },
    sessionSettings: [
      {
        id: "memory",
        title: { en: "Memory", zh: "\u8BB0\u5FC6" },
        description: {
          en: "Per-session auto-memory directory and background consolidation.",
          zh: "\u672C\u4F1A\u8BDD\u7684\u81EA\u52A8\u8BB0\u5FC6\u76EE\u5F55\u4E0E\u540E\u53F0\u6574\u5408\u8BBE\u7F6E\u3002"
        },
        location: "panel",
        properties: [
          {
            key: "autoMemoryEnabled",
            type: "boolean",
            title: { en: "Auto-memory", zh: "\u81EA\u52A8\u8BB0\u5FC6" },
            description: {
              en: "Lets the assistant read from and write to this project's auto-memory directory; recalled memories appear in the transcript.",
              zh: "\u5141\u8BB8\u52A9\u624B\u8BFB\u5199\u672C\u9879\u76EE\u7684\u81EA\u52A8\u8BB0\u5FC6\u76EE\u5F55\uFF1B\u88AB\u56DE\u5FC6\u8D77\u6765\u7684\u8BB0\u5FC6\u4F1A\u51FA\u73B0\u5728\u8F6C\u5F55\u4E2D\u3002"
            },
            default: true
          },
          {
            key: "autoMemoryDirectory",
            type: "string",
            title: { en: "Memory directory", zh: "\u8BB0\u5FC6\u76EE\u5F55" },
            description: {
              en: "Overrides the default memory directory (supports ~/). Cleared to restore the default.",
              zh: "\u8986\u76D6\u9ED8\u8BA4\u7684\u8BB0\u5FC6\u76EE\u5F55\uFF08\u652F\u6301 ~/\uFF09\u3002\u6E05\u7A7A\u53EF\u6062\u590D\u9ED8\u8BA4\u3002"
            },
            placeholder: { en: "<state dir>/native-memory/<project>/", zh: "<\u72B6\u6001\u76EE\u5F55>/native-memory/<\u9879\u76EE>/" }
          },
          {
            key: "autoDreamEnabled",
            type: "boolean",
            title: { en: "Background memory consolidation", zh: "\u540E\u53F0\u8BB0\u5FC6\u6574\u5408" },
            description: {
              en: "Auto-dream: consolidates accumulated memories in the background so recall stays relevant.",
              zh: "Auto-dream\uFF1A\u5728\u540E\u53F0\u6574\u5408\u7D2F\u79EF\u7684\u8BB0\u5FC6\uFF0C\u8BA9\u56DE\u5FC6\u4FDD\u6301\u76F8\u5173\u3002"
            },
            default: true
          }
        ]
      }
    ],
    configuration: {
      properties: [
        {
          key: "memory.claude-react-web.dreamAfterMs",
          type: "number",
          title: { en: "Dream interval (ms)", zh: "\u6574\u5408\u95F4\u9694\uFF08\u6BEB\u79D2\uFF09" },
          description: {
            en: "Minimum time since a project's last consolidation before another dream may run. Default 24 hours.",
            zh: "\u8DDD\u8BE5\u9879\u76EE\u4E0A\u6B21\u6574\u5408\u7684\u6700\u77ED\u65F6\u95F4\uFF0C\u4E4B\u540E\u624D\u53EF\u80FD\u518D\u6B21\u540E\u53F0\u6574\u5408\u3002\u9ED8\u8BA4 24 \u5C0F\u65F6\u3002"
          },
          default: 864e5
        },
        {
          key: "memory.claude-react-web.dreamSessionCount",
          type: "number",
          title: { en: "Dream session threshold", zh: "\u6574\u5408\u4F1A\u8BDD\u9608\u503C" },
          description: {
            en: "Minimum number of other same-project sessions touched since the last consolidation before a dream may run.",
            zh: "\u81EA\u4E0A\u6B21\u6574\u5408\u4EE5\u6765\uFF0C\u540C\u9879\u76EE\u5176\u4ED6\u4F1A\u8BDD\u88AB\u89E6\u53CA\u7684\u6700\u5C11\u6570\u91CF\uFF0C\u8FBE\u5230\u540E\u624D\u53EF\u80FD\u540E\u53F0\u6574\u5408\u3002"
          },
          default: 5
        }
      ]
    },
    panels: [
      {
        id: "memory",
        title: { en: "Memory", zh: "\u8BB0\u5FC6" },
        location: "session.side",
        order: 20
      }
    ]
  }
};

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
function rpcRequiredString(o, key) {
  const value = o[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`${key} is required`);
  return value;
}

// plugins/memory/src/rpc-contract.ts
var MemoryRpc = defineRpc({
  id: "memory",
  methods: {
    audit: {
      scope: "session",
      input: rpcEmptyInput(),
      output: rpcPassthroughOutput()
    },
    file: {
      scope: "session",
      input: rpcParams((o) => ({
        source: rpcRequiredString(o, "source"),
        name: rpcRequiredString(o, "name")
      })),
      output: rpcPassthroughOutput()
    }
  }
});

// plugins/memory/src/client.ts
var MEMORY_COPY = {
  "memory.title": "Memory",
  "memory.refresh": "Refresh",
  "memory.loading": "Loading\u2026",
  "memory.loadingSubtitle": "Reading the memory store\u2026",
  "memory.subtitle": "Learned long-term memory",
  "memory.updatedAt": "Updated {ago}",
  "memory.indexLabel": "Memory index",
  "memory.indexBadge": "Index",
  "memory.indexMeta": "{lines} lines \xB7 {bytes}",
  "memory.indexMissing": "MEMORY.md \u2014 missing",
  "memory.truncated": "truncated",
  "memory.pathOwn": "This project",
  "memory.copyContent": "Copy content",
  "memory.searchPlaceholder": "Search file names or descriptions\u2026",
  "memory.searchAria": "Search memory",
  "memory.filterAria": "Filter by type",
  "memory.filterAll": "All",
  "memory.typeBreakdown": "Memory types",
  "memory.type.project": "Project",
  "memory.type.feedback": "Feedback",
  "memory.type.reference": "Reference",
  "memory.type.user": "User",
  "memory.type.other": "Other",
  "memory.filesTitle": "Memory files",
  "memory.noMatch": "No matching memories",
  "memory.noMatchDesc": "Try another keyword, or clear the type filter.",
  "memory.emptyTitle": "No memories yet",
  "memory.emptyDesc": "The assistant saves durable preferences, project conventions and references here during conversation, and recalls them in later sessions.",
  "memory.back": "All memories",
  "memory.footer": "Read-only view \xB7 Memories are written by the assistant in conversation",
  "memory.truncatedNote": "Preview truncated ({bytes} total).",
  "memory.fileNotFound": "File not found.",
  "memory.fileLoadError": "Could not load this memory file.",
  "memory.loadError": "Could not load the memory store.",
  "memory.retry": "Retry",
  "memory.justNow": "just now",
  "memory.settings.reset": "Reset (use default)",
  "memory.settings.notSet": "Not set (using default).",
  "memory.settings.isEnabled": "Enabled.",
  "memory.settings.isDisabled": "Disabled.",
  "memory.settings.descResume": "Resume the session to change these settings.",
  "memory.settings.updateFailed": "Could not update memory settings."
};
var MEMORY_TYPES = ["project", "feedback", "reference", "user"];
var TYPE_ORDER = [...MEMORY_TYPES, "other"];
var TYPE_META = {
  project: { icon: "folder", tone: "accent" },
  feedback: { icon: "message", tone: "warn" },
  reference: { icon: "book", tone: "alt" },
  user: { icon: "user", tone: "ok" },
  other: { icon: "file", tone: "neutral" }
};
var SETTINGS_SECTIONS = crw_plugin_default.contributes?.sessionSettings ?? [];
function isMemoryType(value) {
  return typeof value === "string" && MEMORY_TYPES.includes(value);
}
function displayTypeOf(file) {
  return isMemoryType(file.memoryType) ? file.memoryType : "other";
}
function typeCounts(files) {
  const counts = { all: files.length, project: 0, feedback: 0, reference: 0, user: 0, other: 0 };
  for (const file of files) counts[displayTypeOf(file)] += 1;
  return counts;
}
function filterFiles(files, filter, query) {
  const q = query.trim().toLowerCase();
  const filtered = files.filter((file) => {
    if (filter !== "all" && displayTypeOf(file) !== filter) return false;
    if (q === "") return true;
    return `${file.filename} ${file.description ?? ""}`.toLowerCase().includes(q);
  });
  const groups = [];
  for (const type of TYPE_ORDER) {
    const group = filtered.filter((file) => displayTypeOf(file) === type);
    if (group.length > 0) groups.push({ type, files: group });
  }
  return { filtered, groups };
}
function interpolate(template, params) {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_.]+)\}/g, (match, name) => {
    const value = params[name];
    return value === void 0 ? match : String(value);
  });
}
function translate(context, key, params) {
  const translated = context.services?.translate?.(key, params);
  const template = translated && translated !== key ? translated : MEMORY_COPY[key];
  return interpolate(template, params);
}
function typeLabel(context, type) {
  return translate(context, `memory.type.${type}`);
}
function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
function localizedText(value, locale) {
  if (typeof value === "string") return value.trim() === "" ? void 0 : value;
  if (!value || typeof value !== "object") return void 0;
  const entries = Object.entries(value).filter(
    (entry) => typeof entry[1] === "string" && entry[1].trim() !== ""
  );
  if (entries.length === 0) return void 0;
  const lang = locale.split("-")[0].toLowerCase();
  const exact = entries.find(([tag]) => tag.toLowerCase() === locale.toLowerCase());
  if (exact) return exact[1];
  const sameLanguage = entries.find(([tag]) => tag.split("-")[0].toLowerCase() === lang);
  if (sameLanguage) return sameLanguage[1];
  const base = entries.find(([tag]) => tag.toLowerCase() === "en");
  return base ? base[1] : entries[0][1];
}
function relativeTime(context, ms, now, locale) {
  const diff = Math.max(0, now - ms);
  if (diff < 6e4) return translate(context, "memory.justNow");
  try {
    const rtf = new Intl.RelativeTimeFormat(locale || "en", { numeric: "auto" });
    const minutes = Math.floor(diff / 6e4);
    if (minutes < 60) return rtf.format(-minutes, "minute");
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return rtf.format(-hours, "hour");
    const days = Math.floor(hours / 24);
    if (days < 30) return rtf.format(-days, "day");
    const months = Math.floor(days / 30);
    if (months < 12) return rtf.format(-months, "month");
    return rtf.format(-Math.floor(months / 12), "year");
  } catch {
    return new Date(ms).toLocaleDateString(locale || "en");
  }
}
function stripFrontmatter(content) {
  const normalized = content.replace(/^\uFEFF/, "");
  if (!/^---\s*\r?\n/.test(normalized)) return content;
  const lines = normalized.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === "---" || line === "...") {
      return lines.slice(i + 1).join("\n").replace(/^\n+/, "");
    }
  }
  return content;
}
function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
function rowFocusId(file) {
  return `memory-file:${file.source}:${file.filename}`;
}
function createMemoryView(host, context) {
  const ui = host.ui;
  const panelRpc = host.rpc(MemoryRpc, { sessionId: context.sessionId });
  let disposed = false;
  let snapshot = null;
  let auditLoading = true;
  let auditError = null;
  let query = "";
  let filter = "all";
  let view = { kind: "list" };
  let detail = { status: "loading", content: null, truncated: false, bytes: 0, error: null };
  let auditSeq = 0;
  let fileSeq = 0;
  let settingsBusy = false;
  const invalidate = () => {
    if (!disposed) context.invalidate();
  };
  const locale = () => {
    const value = context.services?.locale;
    return typeof value === "string" && value.trim() !== "" ? value : "en";
  };
  const sourceLabel = (file, loc) => {
    if (file.source === "own") return translate(context, "memory.pathOwn");
    const store = snapshot?.externalStores.find((entry) => entry.id === file.source);
    return store && localizedText(store.title, loc) || store?.id || file.source;
  };
  const isCurrentDetail = (file) => view.kind === "detail" && view.file.source === file.source && view.file.filename === file.filename;
  async function loadAudit() {
    const seq = ++auditSeq;
    auditLoading = true;
    auditError = null;
    invalidate();
    try {
      const next = await panelRpc.audit();
      if (disposed || seq !== auditSeq) return;
      snapshot = next;
      auditLoading = false;
      auditError = null;
      if (filter !== "all" && (typeCounts(next.files)[filter] ?? 0) === 0) filter = "all";
      invalidate();
    } catch (err) {
      if (disposed || seq !== auditSeq) return;
      auditLoading = false;
      auditError = errorMessage(err);
      invalidate();
    }
  }
  async function loadFile(file) {
    const seq = ++fileSeq;
    detail = { status: "loading", content: null, truncated: false, bytes: file.bytes, error: null };
    invalidate();
    try {
      const response = await panelRpc.file({
        source: file.source,
        name: file.filename
      });
      if (disposed || seq !== fileSeq || !isCurrentDetail(file)) return;
      if (response == null) {
        detail = { status: "missing", content: null, truncated: false, bytes: file.bytes, error: null };
      } else {
        detail = {
          status: "ready",
          content: response.content,
          truncated: response.truncated,
          bytes: response.bytes,
          error: null
        };
      }
      invalidate();
    } catch (err) {
      if (disposed || seq !== fileSeq || !isCurrentDetail(file)) return;
      detail = { status: "error", content: null, truncated: false, bytes: file.bytes, error: errorMessage(err) };
      invalidate();
    }
  }
  function openDetail(file) {
    view = { kind: "detail", file };
    void loadFile(file);
  }
  function backToList() {
    fileSeq += 1;
    view = { kind: "list" };
    invalidate();
  }
  function setQuery(value) {
    if (query === value) return;
    query = value;
    invalidate();
  }
  function setFilter(next) {
    if (filter === next) return;
    filter = next;
    invalidate();
  }
  async function commitSetting(key, value) {
    if (settingsBusy || context.sessionSettingsEditable === false) return;
    settingsBusy = true;
    invalidate();
    try {
      await host.updateSessionSettings(context.sessionId, { [key]: value });
    } catch (err) {
      const prefix = translate(context, "memory.settings.updateFailed");
      const message = errorMessage(err);
      context.services?.notify?.("error", message ? `${prefix} ${message}` : prefix);
    } finally {
      settingsBusy = false;
      invalidate();
    }
  }
  function renderSettings() {
    const effective = context.sessionSettings;
    if (!effective || SETTINGS_SECTIONS.length === 0) return null;
    const explicit = context.explicitSessionSettings ?? {};
    const editableFlag = context.sessionSettingsEditable !== false;
    const disabled = !editableFlag || settingsBusy;
    const loc = locale();
    const groups = [];
    for (const section of SETTINGS_SECTIONS) {
      const rows = [];
      for (const prop of section.properties) {
        if (prop.type !== "boolean" && prop.type !== "string") continue;
        const title = localizedText(prop.title, loc) ?? prop.key;
        const description = localizedText(prop.description, loc);
        const isExplicit = explicit[prop.key] !== void 0;
        const raw = effective[prop.key];
        const boolValue = typeof raw === "boolean" ? raw : prop.default === true;
        const stringValue = typeof raw === "string" ? raw : typeof prop.default === "string" ? prop.default : "";
        const hint = [];
        if (description) hint.push(description, " ");
        if (!editableFlag) hint.push(translate(context, "memory.settings.descResume"));
        else if (prop.type === "boolean") {
          hint.push(
            !isExplicit ? translate(context, "memory.settings.notSet") : boolValue ? translate(context, "memory.settings.isEnabled") : translate(context, "memory.settings.isDisabled")
          );
        }
        if (isExplicit) {
          hint.push(" ", ui.linkButton({
            key: `reset-${prop.key}`,
            label: translate(context, "memory.settings.reset"),
            onClick: () => {
              void commitSetting(prop.key, null);
            },
            disabled,
            focusId: `memory-reset-${prop.key}`
          }));
        }
        if (prop.type === "boolean") {
          rows.push(ui.settingsRow({
            key: prop.key,
            title,
            hint,
            children: ui.switch({
              key: `switch-${prop.key}`,
              checked: boolValue,
              label: title,
              disabled,
              focusId: `memory-switch-${prop.key}`,
              onChange: (next) => {
                void commitSetting(prop.key, next);
              }
            })
          }));
          continue;
        }
        const placeholder = localizedText(prop.placeholder, loc) ?? (typeof prop.default === "string" ? prop.default : "");
        rows.push(ui.settingsRow({
          key: prop.key,
          stack: true,
          title,
          hint,
          children: ui.textField({
            key: `field-${prop.key}`,
            value: stringValue,
            label: title,
            placeholder,
            disabled,
            focusId: `memory-field-${prop.key}`,
            onCommit: (next) => {
              const trimmed = next.trim();
              if (trimmed === stringValue) return;
              void commitSetting(prop.key, trimmed === "" ? null : trimmed);
            }
          })
        }));
      }
      if (rows.length === 0) continue;
      groups.push(ui.settingsGroup({
        key: section.id,
        title: localizedText(section.title, loc) ?? section.id,
        description: localizedText(section.description, loc),
        children: rows
      }));
    }
    return groups;
  }
  function renderList() {
    const now = Date.now();
    const loc = locale();
    const total = snapshot?.files.length ?? 0;
    const index = snapshot?.index ?? null;
    const subtitle = snapshot ? [
      translate(context, "memory.subtitle"),
      index ? translate(context, "memory.updatedAt", { ago: relativeTime(context, index.mtimeMs, now, loc) }) : null
    ].filter((part) => Boolean(part)).join(" \xB7 ") : auditError ? translate(context, "memory.subtitle") : translate(context, "memory.loadingSubtitle");
    const header = ui.header({
      key: "header",
      title: translate(context, "memory.title"),
      count: snapshot ? total : void 0,
      subtitle,
      actions: ui.iconButton({
        icon: "refresh",
        label: translate(context, "memory.refresh"),
        onClick: () => {
          void loadAudit();
        },
        disabled: auditLoading,
        focusId: "memory-refresh"
      })
    });
    const children = [header, renderSettings()];
    if (auditError) {
      children.push(
        ui.note({
          key: "audit-error",
          tone: "danger",
          icon: "alert",
          text: `${translate(context, "memory.loadError")} ${auditError}`.trim()
        }),
        ui.button({
          key: "audit-retry",
          label: translate(context, "memory.retry"),
          onClick: () => {
            void loadAudit();
          },
          focusId: "memory-retry"
        })
      );
    }
    if (!snapshot) {
      if (auditLoading && !auditError) {
        children.push(
          ui.skeleton({ key: "list-loading", variant: "list", label: translate(context, "memory.loading") })
        );
      }
      return ui.page({ viewKey: "list", label: translate(context, "memory.title"), children });
    }
    if (total === 0) {
      children.push(
        ui.card({
          key: "empty-card",
          label: translate(context, "memory.indexLabel"),
          children: ui.emptyState({
            key: "empty-state",
            icon: "brain",
            title: translate(context, "memory.emptyTitle"),
            description: translate(context, "memory.emptyDesc")
          })
        }),
        ui.card({
          key: "empty-paths",
          label: translate(context, "memory.pathOwn"),
          children: ui.copyField({
            key: "empty-path-own",
            label: translate(context, "memory.pathOwn"),
            value: snapshot.ownDir,
            copyable: true,
            focusId: "memory-path-own"
          })
        })
      );
      return ui.page({ viewKey: "list", label: translate(context, "memory.title"), children });
    }
    const counts = typeCounts(snapshot.files);
    const { filtered, groups } = filterFiles(snapshot.files, filter, query);
    const indexChildren = [];
    let indexMeta = translate(context, "memory.indexMissing");
    if (index) {
      indexMeta = [
        translate(context, "memory.indexMeta", { lines: index.lines, bytes: formatBytes(index.bytes) }),
        translate(context, "memory.updatedAt", { ago: relativeTime(context, index.mtimeMs, now, loc) })
      ].join(" \xB7 ");
      if (index.truncated) indexMeta += ` (${translate(context, "memory.truncated")})`;
    }
    indexChildren.push(
      ui.cardHead({
        key: "index-head",
        icon: "book",
        tone: "accent",
        title: "MEMORY.md",
        titleVariant: "mono",
        meta: indexMeta,
        badges: index ? [ui.badge({ text: translate(context, "memory.indexBadge"), tone: "ok" })] : void 0
      })
    );
    const segments = TYPE_ORDER.filter((type) => (counts[type] ?? 0) > 0).map(
      (type) => ({
        key: type,
        label: typeLabel(context, type),
        count: counts[type],
        tone: TYPE_META[type].tone
      })
    );
    if (segments.length > 0) {
      indexChildren.push(
        ui.distribution({
          key: "distribution",
          segments,
          ariaLabel: translate(context, "memory.typeBreakdown")
        })
      );
    }
    const pathFields = [
      ui.copyField({
        key: "path-own",
        label: translate(context, "memory.pathOwn"),
        value: snapshot.ownDir,
        copyable: true,
        focusId: "memory-path-own"
      }),
      ...snapshot.externalStores.map(
        (store) => ui.copyField({
          key: `path-${store.id}`,
          label: localizedText(store.title, loc) ?? store.id,
          value: store.dir,
          copyable: true,
          focusId: `memory-path-${store.id}`
        })
      )
    ];
    indexChildren.push(ui.divider(), ...pathFields);
    children.push(ui.card({ key: "index-card", label: translate(context, "memory.indexLabel"), children: indexChildren }));
    const chipItems = [
      {
        id: "all",
        label: translate(context, "memory.filterAll"),
        count: total,
        pressed: filter === "all",
        onClick: () => setFilter("all"),
        focusId: "memory-chip-all"
      },
      ...TYPE_ORDER.filter((type) => (counts[type] ?? 0) > 0).map((type) => ({
        id: type,
        label: typeLabel(context, type),
        count: counts[type],
        tone: TYPE_META[type].tone,
        pressed: filter === type,
        onClick: () => setFilter(type),
        focusId: `memory-chip-${type}`
      }))
    ];
    children.push(
      ui.searchField({
        key: "search",
        value: query,
        placeholder: translate(context, "memory.searchPlaceholder"),
        ariaLabel: translate(context, "memory.searchAria"),
        onInput: setQuery,
        focusId: "memory-search"
      }),
      ui.chips({ key: "chips", ariaLabel: translate(context, "memory.filterAria"), items: chipItems })
    );
    const listChildren = [];
    if (groups.length === 0) {
      listChildren.push(
        ui.emptyState({
          key: "no-match",
          icon: "folder",
          title: translate(context, "memory.noMatch"),
          description: translate(context, "memory.noMatchDesc")
        })
      );
    } else {
      for (const group of groups) {
        const meta = TYPE_META[group.type];
        const rows = group.files.map(
          (file) => ui.row({
            key: `${file.source}:${file.filename}`,
            focusId: rowFocusId(file),
            icon: meta.icon,
            tone: meta.tone,
            title: file.filename,
            titleVariant: "mono",
            description: file.description ?? void 0,
            meta: [formatBytes(file.bytes), relativeTime(context, file.mtimeMs, now, loc)],
            badges: file.source !== "own" ? [ui.badge({ text: sourceLabel(file, loc), tone: "neutral", icon: "lock" })] : void 0,
            chevron: true,
            onClick: () => openDetail(file)
          })
        );
        listChildren.push(
          ui.group({
            key: group.type,
            title: typeLabel(context, group.type),
            count: group.files.length,
            tone: meta.tone,
            children: rows
          })
        );
      }
    }
    children.push(
      ui.list({
        key: "list",
        title: translate(context, "memory.filesTitle"),
        count: filtered.length,
        label: translate(context, "memory.filesTitle"),
        children: listChildren
      }),
      ui.caption({ key: "footer", icon: "lock", text: translate(context, "memory.footer") })
    );
    return ui.page({ viewKey: "list", label: translate(context, "memory.title"), children });
  }
  function renderDetail() {
    if (view.kind !== "detail") return renderList();
    const entry = view.file;
    const now = Date.now();
    const loc = locale();
    const type = displayTypeOf(entry);
    const meta = TYPE_META[type];
    const badges = [
      ui.badge({ text: typeLabel(context, type), tone: meta.tone }),
      ui.badge({
        text: sourceLabel(entry, loc),
        tone: "neutral",
        icon: entry.source === "own" ? void 0 : "lock"
      })
    ];
    const actions = detail.status === "ready" && detail.content !== null ? ui.copyButton({
      key: "detail-copy",
      icon: "copy",
      label: translate(context, "memory.copyContent"),
      value: () => detail.content ?? "",
      focusId: "memory-copy-content"
    }) : void 0;
    const cardChildren = [
      ui.cardHead({
        key: "detail-head",
        icon: meta.icon,
        tone: meta.tone,
        title: entry.filename,
        titleVariant: "mono",
        titleAs: "h2",
        meta: `${formatBytes(entry.bytes)} \xB7 ${relativeTime(context, entry.mtimeMs, now, loc)}`,
        badges
      })
    ];
    if (entry.description && entry.description.trim() !== "") {
      cardChildren.push(ui.note({ key: "detail-desc", tone: meta.tone, text: entry.description }));
    }
    if (detail.status === "loading") {
      cardChildren.push(
        ui.skeleton({ key: "detail-loading", variant: "detail", label: translate(context, "memory.loading") })
      );
    } else if (detail.status === "missing") {
      cardChildren.push(
        ui.note({ key: "detail-missing", tone: "neutral", icon: "file", text: translate(context, "memory.fileNotFound") })
      );
    } else if (detail.status === "error") {
      cardChildren.push(
        ui.note({
          key: "detail-error",
          tone: "danger",
          icon: "alert",
          text: `${translate(context, "memory.fileLoadError")} ${detail.error ?? ""}`.trim()
        }),
        ui.button({
          key: "detail-retry",
          label: translate(context, "memory.retry"),
          onClick: () => {
            void loadFile(entry);
          },
          focusId: "memory-file-retry"
        })
      );
    } else {
      if (detail.truncated) {
        cardChildren.push(
          ui.note({
            key: "detail-truncated",
            tone: "warn",
            icon: "alert",
            text: translate(context, "memory.truncatedNote", { bytes: formatBytes(detail.bytes) })
          })
        );
      }
      cardChildren.push(ui.markdown({ key: "detail-body", text: stripFrontmatter(detail.content ?? "") }));
    }
    return ui.page({
      viewKey: `detail:${entry.source}:${entry.filename}`,
      label: entry.filename,
      children: [
        ui.detailHeader({
          key: "detail-header",
          backLabel: translate(context, "memory.back"),
          onBack: backToList,
          actions,
          focusId: "memory-back"
        }),
        ui.card({ key: "detail-card", label: entry.filename, children: cardChildren })
      ]
    });
  }
  const viewHandle = {
    render() {
      return view.kind === "detail" ? renderDetail() : renderList();
    },
    dispose() {
      disposed = true;
      auditSeq += 1;
      fileSeq += 1;
    }
  };
  void loadAudit();
  return viewHandle;
}
var client_default = {
  activate(host) {
    const disposeView = host.registerPanelView("memory", {
      create(context) {
        return createMemoryView(host, context);
      }
    });
    return () => {
      disposeView();
    };
  }
};
export {
  MEMORY_COPY,
  client_default as default,
  stripFrontmatter
};
