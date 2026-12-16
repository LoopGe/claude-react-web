# Agent Note: Plugin tool results carry image content blocks

Status: implemented

## Problem

App Plugin tool providers could only return text. The published
`CallToolResult` type declared a single text block shape, and the native
provider's MCP connection layer joined text blocks while serializing every
other content block with `JSON.stringify` into the text result. A screenshot
from a plugin tool — the core output of a computer-use or browser-inspection
plugin — reached the model as a base64 JSON blob rather than an image, and the
tool card had no durable image to render.

The host already had a complete store-backed image pipeline for `Read` and
`AttachmentRead`: validation, content-addressed publication, request-media
budgeting, immediate-projection handoff, and ref blocks in the neutral
conversation log. The MCP tool-result path simply never entered it.

## Decision

Tool results accept standard MCP image content blocks next to text blocks.
`@claude-react-web/plugin-api` declares `CallToolTextContent | CallToolImageContent`
(`{ type: 'image', data: base64, mimeType }`) and bumps to 2.4.0; the host API
version follows in `shared/app-plugins/manifest.ts`.

The host keeps store-backed `ImageRefBlock`s as the only persisted image form:

- `NativeMcpConnections.call` returns the validated MCP `content` blocks in
  source order instead of flattening non-text blocks, keeping a capped `text`
  summary for callers that only need text.
- `server/providers/native/mcp/result.ts` projects one MCP result into a
  `ToolOutcome`. Text-only results return the existing `{ text }` shape
  unchanged. Results with images keep text/image order, ingest each image
  through the shared `ingestImageBytes` helper (validate → publish → reserve
  request-media budget → prepare handoff), and emit `ImageRefBlock`s. A result
  with no text block gets one metadata text block so it has a UI summary.
- Limits per tool result: at most 8 images and 20 MiB decoded total, on top of
  the existing per-image 5 MiB / 8000 px / JPEG-PNG-GIF-WebP validation. Invalid
  or oversized images fail the whole tool call with the image's ordinal and
  content index, release every image reservation already made for that call,
  and never echo base64. A duplicate digest is replaced with a short text note
  because the model already has that image in the conversation. `isError: true`
  results keep the text-only error path; audio/resource blocks keep their old
  JSON text fallback.
- `PreparedImageStore` now allows several distinct image slots per `toolUseId`
  (keyed by tool_use id + attachment id). `confirmPersisted` accepts the
  attachment ids retained by the persisted result so a PostToolUse rewrite that
  drops image blocks releases those slots and their budget.
- Live tool-result frames carry text plus durable image refs (file blocks stay
  persistence-only), and the host adapter projects image refs to the SDK
  `{ type: 'image', attachment }` shape. This also makes `Read` images visible
  in the live tool card. `ToolResultDetails` resolves refs through the existing
  image content route (`useImageContents`, sharing the single-ref cache) and
  groups legacy base64 and ref images into one Lightbox run in source order.
- Model requests are unchanged on the projection side: `projectNativeMessages`
  already resolves refs from the prepared store or the image store, and
  `neutralImageOccurrences` already counts images nested in `tool/result`
  events when rebuilding the request-media ledger.
- The plugin SDK documents the image result contract and limits; the plugin
  API version advances to 2.4.0 while existing `^2.x` ranges remain accepted.

External stdio MCP servers returning image blocks use the same path and gain
image support as well. This extends the durable-ref model of
[durable image references](2026-11-09-image-attachment-references.md) and the
shared media outcome builder from
[native media reads](../feature/2026-11-28-native-media-reads.md).

## Alternatives considered

**Keep legacy inline base64 image blocks in the tool result.** The model and
the old client renderer would accept them with a smaller change, but base64
would enter the session log and WebSocket history, bypass the request-media
ledger and digest dedupe, and depend on the 2M/4M-character tool_result trim
silently dropping oversized images. Legacy inline blocks remain readable for
old sessions only.

**Tell plugins to save screenshots in the workspace and call `Read`.** This
needs no host change, but adds a round trip per image, pollutes the workspace
with temporary files, and cannot show the image in the originating tool card.

**Extend the plugin SDK with host attachment refs.** That leaks the host's
content-addressed store and budget internals into the public SDK. Plugins
return the standard MCP image block; only the host converts it.

**Allow images on `isError` results.** The existing MCP error contract turns a
soft `isError` into a thrown tool error with text only. Changing that would
change error-frame semantics beyond this feature; error results stay text-only.

## Consequences

Plugins and external MCP servers can return screenshots and diagrams as real
model-visible images, and users see them live and on history replay without
base64 reaching logs or WebSocket frames. The costs are a new per-result image
cap, a strict failure mode for malformed images, and a small widening of the
`PreparedImageStore` contract. The host still does not resize images: plugins
must downscale before returning anything over the limits.