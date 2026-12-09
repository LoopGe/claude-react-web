// packages/plugin-api/src/index.ts
function definePlugin(module) {
  if (typeof module.activate !== "function") {
    throw new Error("definePlugin requires an activate(ctx) function");
  }
  return module;
}

// local-plugins/android-trace/src/service.ts
var service_default = definePlugin({
  activate(_ctx) {
  },
  deactivate() {
  }
});
export {
  service_default as default
};
