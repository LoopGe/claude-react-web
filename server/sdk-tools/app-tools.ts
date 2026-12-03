// Deprecated name alias for the bundled `git-tools` Tool Provider plugin.
//
// The hand-written in-process Git tool set was retired in Phase H: the only
// production implementation is `plugins/git-tools`, registered through the
// Tool Server Registry. This module is kept one release as a constant alias
// because session/config migration code and stored sessions still carry the
// legacy `git-tools` key (and its `appToolsGit` boolean). It exports no tools.
//
// Do not add definitions here. New Git tools belong in `plugins/git-tools`.

export {
  GIT_TOOLS_SERVER_NAME,
  GIT_TOOLS_SERVER_NAME as APP_TOOLS_SERVER_NAME,
} from '../../shared/first-party.js'
