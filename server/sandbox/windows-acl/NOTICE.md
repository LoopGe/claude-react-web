# Vendored Windows ACL sandbox code

The files in this directory (including `win32-process/`) are adapted from
**DeepSeek Harness (DSH)**:

- `packages/sandbox/sandbox-windows-acl/src/*`
- `packages/subprocess/win32-process/src/*`

Copyright (c) 2026 DeepSeek — MIT License. The upstream repository and its
license text are at `D:\codes\deepseek-harness` (LICENSE, MIT).

Local adaptations:

- removed the Cordis plugin/skill wiring, the ACL diagnosis skill, and the
  subprocess control-pipe channel;
- replaced the DSH lazy-require/error helpers with local minimal versions;
- rewrote `.ts` imports to `.js` and package imports to local paths;
- added `provider.ts`, `runner-entry.ts`, `paths.ts`, and `cleanup.ts` for the
  claude-react-web sandbox seam, CLI cleanup command, and build artifacts.

The upstream mechanism (restricted token, capability SIDs, standing workspace
ACE, revocable temp ACE, Low integrity label) is unchanged. See the Agent Note
`.agents/notes/implemented/architecture/2026-12-14-windows-acl-runner.md`.