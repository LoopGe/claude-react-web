import { definePlugin } from '@claude-react-web/plugin-api'

// Tool registration and the session RPC command land in later tasks. This
// scaffold only proves the manifest, the activation lifecycle, and the build.
export default definePlugin({
  activate(_ctx) {
    // Task 5: register the `example-android-trace` tool server.
    // Task 6: register the local `rpc` command.
  },
  deactivate() {
    // The host drops every registration on teardown; the engine LRU is
    // disposed by the TraceService effect once it exists.
  },
})