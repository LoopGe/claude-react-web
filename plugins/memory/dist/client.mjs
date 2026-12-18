// src/client.ts
function localeIsZh() {
  return typeof navigator !== "undefined" && (navigator.language ?? "").toLowerCase().startsWith("zh");
}
function copy(en, zh) {
  return localeIsZh() ? zh : en;
}
function el(tag, text) {
  const node = document.createElement(tag);
  if (text !== void 0) node.textContent = text;
  return node;
}
function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
function titleText(title, fallback) {
  if (typeof title === "string") return title;
  if (title && typeof title === "object") {
    const rec = title;
    const preferred = localeIsZh() ? rec.zh : rec.en;
    if (typeof preferred === "string" && preferred !== "") return preferred;
    if (typeof rec.en === "string" && rec.en !== "") return rec.en;
    if (typeof rec.zh === "string" && rec.zh !== "") return rec.zh;
  }
  return fallback;
}
async function rpc(host, sessionId, op, params) {
  const data = await host.sessionRpc(sessionId, op, params);
  if (data && typeof data === "object" && "error" in data) {
    throw new Error(String(data.error));
  }
  return data;
}
var client_default = {
  activate(host) {
    const disposePanel = host.registerPanel("memory", (container, context) => {
      let disposed = false;
      let snapshot = null;
      const root = el("div");
      root.className = "memory-store";
      root.style.display = "flex";
      root.style.flexDirection = "column";
      root.style.gap = "10px";
      container.replaceChildren(root);
      const header = el("div");
      header.style.display = "flex";
      header.style.alignItems = "center";
      header.style.justifyContent = "space-between";
      const title = el("strong", copy("Memory", "\u8BB0\u5FC6"));
      const refresh = el("button", copy("Refresh", "\u5237\u65B0"));
      refresh.type = "button";
      refresh.className = "btn btn-sm";
      header.append(title, refresh);
      root.append(header);
      const status = el("div");
      status.style.opacity = "0.75";
      root.append(status);
      const body = el("div");
      body.style.display = "flex";
      body.style.flexDirection = "column";
      body.style.gap = "8px";
      root.append(body);
      const preview = el("pre");
      preview.style.whiteSpace = "pre-wrap";
      preview.style.wordBreak = "break-word";
      preview.style.maxHeight = "40vh";
      preview.style.overflow = "auto";
      preview.style.padding = "8px";
      preview.style.display = "none";
      root.append(preview);
      const rowButton = (label, detail, onClick) => {
        const button = el("button");
        button.type = "button";
        button.className = "memory-row";
        button.style.display = "flex";
        button.style.justifyContent = "space-between";
        button.style.gap = "8px";
        button.style.width = "100%";
        button.style.padding = "6px 8px";
        button.style.textAlign = "left";
        button.style.cursor = "pointer";
        button.style.background = "transparent";
        button.append(el("span", label), el("span", detail));
        button.addEventListener("click", onClick);
        return button;
      };
      const render = () => {
        if (disposed) return;
        body.replaceChildren();
        if (!snapshot) return;
        const paths = el("div");
        paths.style.display = "flex";
        paths.style.flexDirection = "column";
        paths.style.gap = "2px";
        paths.append(el("code", snapshot.ownDir));
        for (const store of snapshot.externalStores) {
          const row = el("div");
          row.append(el("span", `${titleText(store.title, store.id)} `), el("code", store.dir));
          paths.append(row);
        }
        body.append(paths);
        const index = snapshot.index;
        body.append(
          el(
            "div",
            index ? `MEMORY.md \u2014 ${index.lines} lines \xB7 ${formatBytes(index.bytes)}${index.truncated ? ` (${copy("truncated", "\u5DF2\u622A\u65AD")})` : ""}` : copy("MEMORY.md \u2014 missing", "MEMORY.md \u2014 \u7F3A\u5931")
          )
        );
        if (snapshot.files.length === 0) {
          body.append(el("div", copy("No memory files.", "\u6682\u65E0\u8BB0\u5FC6\u6587\u4EF6\u3002")));
          return;
        }
        for (const file of snapshot.files) {
          const parts = [file.filename];
          if (file.description) parts.push(file.description);
          body.append(
            rowButton(
              parts.join(" \u2014 "),
              `${file.memoryType ?? file.source} \xB7 ${formatBytes(file.bytes)}`,
              () => {
                preview.style.display = "block";
                preview.textContent = copy("Loading\u2026", "\u52A0\u8F7D\u4E2D\u2026");
                void rpc(host, context.sessionId, "file", {
                  source: file.source,
                  name: file.filename
                }).then((fileResponse) => {
                  if (disposed) return;
                  if (!fileResponse) {
                    preview.textContent = copy("File not found.", "\u672A\u627E\u5230\u6587\u4EF6\u3002");
                    return;
                  }
                  preview.textContent = fileResponse.truncated ? `${fileResponse.content}

(${copy("truncated", "\u5DF2\u622A\u65AD")} \u2014 ${formatBytes(fileResponse.bytes)})` : fileResponse.content;
                }).catch((err) => {
                  if (disposed) return;
                  preview.textContent = err instanceof Error ? err.message : String(err);
                });
              }
            )
          );
        }
      };
      const load = () => {
        status.textContent = copy("Loading\u2026", "\u52A0\u8F7D\u4E2D\u2026");
        void rpc(host, context.sessionId, "audit").then((next) => {
          if (disposed) return;
          snapshot = next;
          status.textContent = "";
          render();
        }).catch((err) => {
          if (disposed) return;
          status.textContent = err instanceof Error ? err.message : String(err);
        });
      };
      refresh.addEventListener("click", load);
      load();
      return () => {
        disposed = true;
        container.replaceChildren();
      };
    });
    return () => {
      disposePanel();
    };
  }
};
export {
  client_default as default
};
