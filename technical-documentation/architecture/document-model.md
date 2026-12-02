# Document model

The single source of truth for an OpenScreen project is `AxcutDocument`, a Zod-typed
JSON object defined in `src/lib/ai-edition/schema/index.ts` and persisted as one file
per project on disk. The renderer holds one instance in a Zustand store
(`src/lib/ai-edition/store/projectStore.ts`); the main process owns persistence
(`electron/ai-edition/document-service.ts`); and every editor surface — timeline,
preview, floating inspector, captions, an agent over MCP — reads and writes that one
document. The model is the contract the rest of the editor hangs off; this page is
the contract.

## `schemaVersion` and top-level shape

`axcutSchemaVersion` is **9** — exported as a literal at the top of
`src/lib/ai-edition/schema/index.ts`. Every document on disk carries
`schemaVersion: 9`; anything older is upgraded on parse (see [Migrations](#migrations))
and anything unknown is rejected by the `z.literal(axcutSchemaVersion)` check in
`documentSchemaShape`.

| Field | Holds | Notes |
|---|---|---|
| `schemaVersion` | `9` | Bumping requires a migration; see the chain below. |
| `project` | `{ id, title, createdAt, updatedAt, primaryAssetId? }` | One project per file. |
| `assets[]` | `AxcutAsset` (one per recorded/imported media file) | Carries `originalPath`, `cameraTrack`, `durationSec` (renderer probes), and for a window take `windowRect`: see [A window take's margin](#a-window-takes-margin). |
| `transcript` | `AxcutTranscript \| null` | Legacy primary transcript; left for back-compat, no longer the source of truth. |
| `transcripts[]` | `AxcutTranscript[]` | Per-asset transcripts; what the captions layer actually reads. |
| `timeline` | `{ clips[], gaps[], trimRanges[], muteRanges[], speedRanges[], captionRanges[] }` | Clips carry their own in/out (`sourceStartSec`/`sourceEndSec`); trims are anchored to a clip (`clipId?`) since v7. See [timeline-model.md](timeline-model.md). |
| `annotations[]` | `AxcutAnnotationRegion[]` | Text/image/figure/blur overlays, anchored to a clip (`clipId?`). |
| `zoomRanges[]` | `AxcutZoomRegion[]` | Zoom-in effects, depth 1–6, anchored to a clip (`clipId?`). |
| `layoutRegions[]?` | `LayoutRegion[]` | Optional clip-anchored layout partition (v9). Absent or empty uses the global `legacyEditor.webcamLayoutPreset`. See [Layout passages (v9)](#layout-passages-v9). |
| `shaderEffects[]?` | `AxcutShaderEffect[]` | Agent-written shader effects: WGSL `code`, `name`, `description`, the contract version, declared `params`, and the compositor's cached `cost`. Optional: absent on a document without effects. A definition no region uses is dropped by the edit that removed its last region. See [docs/shader-effects.md](../../docs/shader-effects.md). |
| `shaderEffectRanges[]?` | `AxcutShaderEffectRange[]` | Where each effect applies: clip-anchored regions like the zooms, with the parameter `values` that differ from the defaults, a `target` (`image`, `text`, `both`). One effect at a time: regions do not overlap. Optional, like `shaderEffects`. |
| `audioTracks[]` | `AxcutAudioTrack[]` | Imported audio (voiceover / BGM / SFX, issue #350) mixed over the programme. NOT clip-anchored — addressed in RAW/document timeline seconds (`timelineStartSec`), with `trimStartSec`/`trimEndSec` windowing the source and `gainDb` its level. Added from the timeline toolbar; the referenced asset has `kind: "audio"`. |
| `legacyEditor` | OpenScreen v2 `ProjectEditorState` passthrough | Appearance/cursor settings not yet first-class in the AI-edition schema. |
| `preview` | `{ strategy: "seek" \| "mse-proxy", revision: number }` | `revision` is the bump used to invalidate cached frames after an edit. |
| `export` | `{ preset, lastJobId }` | The last export run. |
| `history` | `{ revisions: AxcutRevision[] }` | Append-only revision log; declared by the schema (line 506) and currently populated only by tests. Undo/redo in the editor uses the in-memory `pushHistory` snapshot stack in `src/lib/ai-edition/store/undo.ts` rather than the persisted revision list — see [Undo / history](#undo--history). |

## A window take's margin

A window recording holds a black band around the window, where the window's own shadow was ([recording.md](recording.md#a-window-is-recorded-with-its-shadow-margin-and-the-helper-says-where-the-window-is)). The capture helper measures where the visible window is, and the asset carries it as `windowRect`: `{ x, y, width, height }` in 0–1 fractions of the recorded picture. It is optional and additive, with no schema-version bump: an asset without one is a monitor, a window with no margin, a window that could not be measured, or a take from before this was measured. An older build drops the key on save and the clips keep their crops.

There is no margin setting. How much of the margin a clip shows is its ordinary `cropRegion`, anywhere between the window alone and the whole picture (`src/lib/windowMargin.ts`: `cropForWindowMargin`, and `windowMarginOfCrop` to read it back). Every reader of a crop therefore already shows it: the preview, the export, the output format, the agent's tools. A crop that is not one of those is the user's own framing, and nothing here touches it.

| Where a clip of a window take comes from | How it is framed |
|---|---|
| A fresh take in the editor (`recordingImport.ts`) | `adoptWindowRect` records the rectangle on the asset. The take has no clip yet, because the import knows no duration: the clip `documentAfterProbedDuration` builds once the video reports its length is framed on the window by `replaceTimeline`. |
| `startRecording` / `stopRecording` over MCP, and `openscreen record --project` | The same, through `adoptWindowRect` (`media-tools.ts`) and `migrateProjectDataToAxcutDocument`, which reads `media.windowRect` from the project file. |
| A clip placed later (`insertAssetClip`: the media panel's drop, the agent's `insertClip`) | The margin the take's clips already keep, read from the first of them framed on the window; the window alone when there is none. |
| A rebuilt timeline (`replaceTimeline`) | A clip that survives keeps its crop and rotation. A new one takes the crop every clip of the asset shares, and none when they differ. |

The Effects pane's **Window margin** slider is the same crops (`document/windowMargin.ts`, `store/useWindowMargin.ts`): 0% is the window alone, which is how a take opens, and 100% is everything recorded, stored as no crop at all. It moves every clip framed on its window and leaves a clip cropped by hand alone; with no measured window in the project, or every clip of one cropped by hand, it is not shown. A drag is live writes and one save on release, so one undo step.

## Migrations

Migrations are **one-way and forward-only**. There is no version downgrade path: a
newer document that lands on an older build is rejected by the `schemaVersion`
literal, not silently truncated. The chain runs **at load time** through
`migrateRawDocumentToCurrent` (`src/lib/ai-edition/document/migrate.ts`) — the
upgraders compose the chain and `documentSchema.parse` is a pure v9 validator.
Every JSON-read site (`DocumentService`, the browser shim, the renderer's
`handleBrowseProject` / `openLoadedProject` disk-load paths) must call the
helper before `documentSchema.parse`. The pre-hoist implementation wrapped this
chain in a `z.preprocess`, so it ran on every `setDocument` / `saveDocument` /
`loadProject` parse — measurable per-parse overhead on documents that were
already current. Hoisting it to load time makes the in-memory parse a single
`z.literal(9)` + shape check on already-upgraded data.

### v3 → v4 (`upgradeV3DocumentToV4`, `schema/index.ts`)

v3 documents carried a single project-level `cameraTrack`; v4 moves it onto the
owning asset. The upgrader pulls the legacy `cameraTrack` field off the
document root and copies it onto the asset identified by `project.primaryAssetId`
(or the first asset if that is unset), then strips the root field and rewrites
`schemaVersion: 4`. v2 documents are not touched by this upgrader — they are
handled by the separate `migrateProjectDataToAxcutDocument` pure function
described below — and unknown versions pass through unchanged so the caller's
`documentSchema.parse` can reject them via the `schemaVersion` literal.

### v4 → v5 (`upgradeV4DocumentToV5`, `schema/index.ts`)

v5 makes modifiers (zoom, annotation, speed, camera-fullscreen) clip-anchored:
each region is split into one fragment per covered clip, with the source-time
window (`clipId`, `sourceStartSec`, `sourceEndSec`) as the source of truth and
`startMs`/`endMs` re-derived as a transition cache. The upgrader reads the RAW
clip layout out of `timeline.clips` and runs every region array through
`anchorRegionsWithDerivedMs` (`src/lib/ai-edition/timeline/timelineMap.ts:459`):

- `document.zoomRanges`
- `document.annotations`
- `document.legacyEditor.speedRegions`
- `document.legacyEditor.cameraFullscreenRegions`

A region that covers no clip — zero-length, or off the end of the timeline — is
dropped, because it could never play. A document with no clips has nothing to
anchor to, so its regions pass through untouched (the anchor is optional during
the transition). The v4→v5 migration lives **only** in this upgrader —
`document/migrate.ts` deliberately emits a v4 draft (see the v2→current
section below) so the same code path is reused for the legacy import.

### v5 → v6 (`upgradeV5DocumentToV6`, `schema/index.ts`)

v6 retires the `"native"` AspectRatio, a runtime-only sentinel that resolved to
the timeline's largest clip. The upgrader bakes the concrete `"W:H"` token into
`legacyEditor.aspectRatio` so the resolution is permanent, matching the answer
the runtime gave yesterday. It is **opportunistic**: baking needs real source
dimensions, and a project imported from v1.7 has none until the renderer probes
its media, so when they are unknown the sentinel is left in place (it keeps
resolving dynamically) and converts on a later load. Guessing `"16:9"` there
would permanently reframe every portrait v1.7 project on its first open.

### v6 → v7 (`upgradeV6DocumentToV7`, `schema/index.ts`)

v7 finishes what v5 started: **trims** become clip-anchored too. They were the
last ruler region addressed by `assetId` alone. `AxcutTrimRange.startSec` /
`endSec` already *are* a source-time window, so the only missing piece was
`clipId` — no `sourceStartSec`/`sourceEndSec` pair is added, which would only
create two fields that can drift.

Source time is per **asset**, so a v6 trim is unambiguous exactly while one asset
backs one clip. Duplicate a clip (or place the same recording twice) and the two
clips share a coordinate space: a cut authored on the second was indistinguishable
from one on the first, and each reader guessed differently — the transcript pane
showed the cut on **both** clips, the ruler drew it on the **first**, and
playback/export removed the span from **both**. `trimAppliesToClip`
(`src/lib/ai-edition/timeline/trim-mapping.ts`) is now the single definition every
reader routes through.

The upgrader **ventilates** rather than picks: a stored trim is replaced by one
anchored row per clip it covers, each clamped to that clip's source window, the
first keeping the original id. A v6 trim genuinely did cut every clip of its
asset, so this restates the document without moving its output — but the rows are
now separately addressable, which is what lets a user delete the copy on the clip
they did not mean. A trim covering no clip is kept **unchanged** rather than
dropped (`replaceTimeline` mints exactly those: the complement of the kept
intervals, outside every clip by construction), and an unprobed clip has no real
window to clamp against so its trims stay un-anchored. Un-anchored trims keep the
pre-v7 asset-wide meaning, which is what makes the fallback lossless.

### v7 → v8 (`upgradeV7DocumentToV8`, `schema/index.ts`)

v8 makes **Auto** the default AspectRatio. A document whose user never opened the
ratio menu stores no `legacyEditor.aspectRatio`: every reader falls back to the
default (`getEditorSettings`). Changing the default alone would reshape all of those
projects on their next open, so the upgrader writes down the frame they have always
shown, `"16:9"`. It pins only a **missing** value (no envelope, or no key), which is
exactly what the read would have defaulted; any stored ratio, `"native"` included, is
left alone. Documents created from v8 on store none and read Auto.

The legacy v2 format keeps the same reading: `normalizeProjectEditor` fills a missing
ratio with `"16:9"` (`DEFAULT_EDITOR_LAYOUT_SETTINGS`), since every v2 file predates
Auto. The one producer of new v2 files, `openscreen record --project`, states Auto
explicitly.

### v8 → v9 (`upgradeV8DocumentToV9`, `schema/index.ts`)

The load migration converts Full Camera into `camera-only` passages and removes the
old mutable collection. Migration-only `legacyCamera` metadata preserves the
original source envelopes and easing. A v8 document with existing `layoutRegions`
retains them; when its clip timeline exists and `legacyEditor.aspectRatio` is
missing, the upgrader pins `"16:9"`. The released v7 → v8 aspect-ratio migration
remains in the chain unchanged. Validation stays pure.

### Legacy v2 → current (`migrateProjectDataToAxcutDocument`, `document/migrate.ts`)

OpenScreen's pre-merge editor stored projects as `EditorProjectData` (an envelope
versioned `PROJECT_VERSION = 2`, defined at
`src/components/video-editor/projectPersistence.ts:66`). On first open in the new
editor, the renderer calls this function to produce a current-shape document. The
migration is **pure** — no DOM, no fs, no network — and maps each `EditorProjectData`
field into the equivalent current slot:

- The single recorded screen video becomes one asset plus one clip spanning its
  source, with the webcam path lifted into `asset.cameraTrack`.
- `editor.trimRegions` (kept ranges) invert into `timeline.trimRanges` (kept ranges
  in source seconds). v2 semantics matched here — both are "kept", not "cut". The
  trims are anchored to the single minted clip right in this function rather than
  left to `upgradeV6DocumentToV7`: a v2 project has exactly one clip so the answer
  is unambiguous, and the upgrader could not do it anyway — the clip it mints has
  no source extent until the renderer probes the media.
- `editor.speedRegions`, `editor.zoomRegions`, and `editor.annotationRegions` carry
  over into `legacyEditor.speedRegions`, `document.zoomRanges`, and
  `document.annotations` respectively (with v4→v5 anchoring applied during the
  parse at the end).
- The full `editor` blob — wallpaper, cursor theme, webcam layout, blur settings,
  and the other ~20 fields without a first-class home — round-trips through
  `legacyEditor` so toggling AI-edition off then back on is lossless.

The function returns the current result by emitting a v4-shaped draft and running
it through `migrateRawDocumentToCurrent` (the whole `upgradeV3DocumentToV4` →
`upgradeV6DocumentToV7` chain) before `documentSchema.parse`. That is why the
draft is labelled `schemaVersion: 4` and not `axcutSchemaVersion`: labelling it
already-current would make the v4→v5 upgrader skip the anchoring and leave the
imported regions without clip anchors.

## Persistence

There are exactly two owners of the document bytes: the renderer store and the
main-process service. They never duplicate fields and never diverge on shape — the
service stores exactly what `JSON.stringify(document, null, 2)` produces.

| | Renderer | Main process |
|---|---|---|
| Code | `src/lib/ai-edition/store/projectStore.ts` | `electron/ai-edition/document-service.ts` |
| Role | Live editor state, transport (`playing`, `currentTimeSec`, `sourceDurationSec`), `dirty`/`lastSavedAt` | Read, write, list, add asset, remove asset |
| Transport | `nativeBridgeClient.aiEdition.*` IPC | — |
| On disk | — | `userData/projects/<id>.openscreen` (one JSON per project) |
| Extension | — | **`.openscreen`**. Older builds wrote the same v3/v4 documents under `.axcut`; the service renames them to `.openscreen` on first access (`migrateLegacyExtensions`, lines 119-145). The file content is unchanged — the extension migration is a pure rename keyed off the schema version in the JSON, not the file name. |
| Atomicity | — | Temp + rename per save (`writeProjectNow`, lines 354-394), with a per-project write queue (`writeQueues`, line 106) so two concurrent saves serialise and an interrupted write cannot leave a half-written document behind. |

Both layers run every read through `migrateRawDocumentToCurrent` then
`documentSchema.parse` so an on-disk document of any supported version comes out
as the current `AxcutDocument` shape; the renderer never holds a stale
`schemaVersion: 3` snapshot.

## Undo / history

The schema declares a `history.revisions[]` field (`schema/index.ts:506-510`) for
an append-only revision log, populated by tests today and reserved for future
revision browsing. The interactive undo/redo in the editor uses a different,
lighter mechanism so the user can undo any edit, including one an agent made over MCP,
without growing the persisted document.

The mechanism lives in `src/lib/ai-edition/store/undo.ts`:

- A bounded snapshot stack (`past[]`, `future[]`, `MAX_HISTORY = 50`) holds the
  previous document JSON per project.
- Every call to `setDocument` in the project store (`projectStore.ts:218-232`)
  pushes the outgoing document onto `past` before swapping in the new one
  (`pushHistory`, `undo.ts:18-25`). The push is deferred via a dynamic
  `import("./undo")` so the store does not load the undo module at module-init
  time.
- `undo()` and `redo()` (`undo.ts:30-66`) swap snapshots back through
  `setDocument`, with an `enabled` flag that suppresses a recursive push during
  the swap itself.
- `useUndoRedoShortcuts` (`undo.ts:68-103`) wires Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y to
  the snapshot stack, ignoring key events whose target is a text input or
  contenteditable so typing in the transcript or rename field does not get
  intercepted.

An agent's edit to the open project goes through the same boundary. Each MCP tool
call that changes the document is applied by `applyAgentDocumentIfCurrent`, which
ends in `setDocument`, so each call is one undo step: undoing a series of N tool
calls means N Ctrl+Z presses, each unwinding one call in reverse order. What takes a
whole series back in one step is the MCP server's `restoreCheckpoint`, which lands
as one undo step itself — see [mcp-server.md](mcp-server.md#checkpoints).

## Known gaps

- `history.revisions` is declared by the schema but only the renderer snapshot
  stack is populated today. A persisted revision log would let "undo" survive
  app restarts and give users a history view; both are deferred.
- The undo stack has no notion of an agent's turn. It undoes one MCP tool call at a
  time; only a checkpoint the agent took (`createCheckpoint`, in memory) reverts a
  series at once.

## Layout passages (v9)

`layoutRegions` is an optional, typed partition anchored by clip ID and source time.
An absent or empty array uses `legacyEditor.webcamLayoutPreset` for the whole video.
`document/layout.ts` owns adding a change, changing a passage, moving a boundary and
removing a change. The UI and the MCP tools use these same operations.
A change lasts until the next one; removing it extends the preceding passage. The
first passage cannot be removed. Equal neighbours merge, and a uniform partition
collapses back to the global preset. Global settings writes also use this partition.

The [v8 → v9 load migration](#v8--v9-upgradev8documenttov9-schemaindexts) preserves
existing Full Camera playback and layout partitions when opening older projects.
