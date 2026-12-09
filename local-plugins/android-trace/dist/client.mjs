// local-plugins/android-trace/src/client.ts
var client_default = {
  activate(host) {
    const dispose = host.registerPanel("trace", (container) => {
      const el = document.createElement("div");
      el.className = "android-trace-panel";
      el.textContent = "Android Trace";
      container.append(el);
      return () => el.remove();
    });
    return () => dispose();
  },
  deactivate() {
  }
};
export {
  client_default as default
};
