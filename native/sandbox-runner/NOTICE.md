# Native Windows ACL sandbox runner provenance

`native/sandbox-runner/` is a Rust port of the Windows ACL sandbox mechanism
adapted from **DeepSeek Harness (DSH)**:

- `packages/sandbox/sandbox-windows-acl/src/*`
- `packages/subprocess/win32-process/src/*`

Copyright (c) 2026 DeepSeek — MIT License. The mechanism (restricted token,
capability SIDs, standing workspace ACE, revocable temp ACE, Low integrity
label, kill-on-close Job) and SID derivation algorithm are unchanged from the
upstream TypeScript port; the Rust implementation mirrors the same constants,
layouts and failure contract.

Local adaptations: standalone Rust executable (`windows-sys`), no Cordis/plugin
wiring, no subprocess control-pipe channel, native `cleanup` subcommand.
See `.agents/notes/implemented/architecture/2026-12-23-rust-windows-acl-sandbox-runner.md`.
