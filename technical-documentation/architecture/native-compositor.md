# Native compositor

`crates/compositor/` is the Rust crate behind both the live preview and the export. It renders
with wgpu over Vulkan and exposes its compositor and pipeline to Electron through a small
napi-rs addon (`compositor-view-napi/`) loaded by
[`compositorViewService`](../../electron/native-bridge/services/compositorViewService.ts).
The whole path lives here — `demux → decode → composite → encode → mux` — and is shared,
with the same scene contract, by
[preview.md](preview.md) (frame-by-frame RGBA8 pull) and
[export-pipeline.md](export-pipeline.md) (multiclip MP4 write). The performance
numbers and the rejected alternatives that drove the design live in
[engineering/rendering-performance.md](../engineering/rendering-performance.md).

One `Gpu` ([`crates/compositor/src/d3d_linux.rs`](../../crates/compositor/src/d3d_linux.rs))
holds the wgpu device and queue every consumer on the path shares. `probe()` classes the
adapter it finds: a real GPU driver (RADV, NVK and the like) is `Backend::Hardware`,
and Mesa's software rasteriser, lavapipe, is `Backend::Cpu`, which the preview announces with
a notice and the export with a warning. With no Vulkan ICD at all there is no backend, and
`diagnose` names the Mesa package to install. `OPENSCREEN_COMPOSITOR_BACKEND=hardware|cpu`
forces the choice.

Frames are decoded in software by libavcodec
([`linux_decode.rs`](../../crates/compositor/src/linux_decode.rs)) and uploaded as two textures,
Y and interleaved UV ([`linux_frames.rs`](../../crates/compositor/src/linux_frames.rs)): Vulkan
has no portable NV12 format, so the shader samples both and does the YUV to RGB conversion. The
export encodes H.264 with `h264_vaapi`, fed the composed frame as a dmabuf with no CPU readback,
when a VAAPI device opens; otherwise it reads the frame back and encodes in software with
`libopenh264`. `OPENSCREEN_EXPORT_ENCODER` forces an encoder by name.

## Module map

| source | responsibility |
|---|---|
| [`crates/compositor/src/lib.rs`](../../crates/compositor/src/lib.rs) | crate root: declares every module below, and re-exports the four backend modules as `crate::d3d`, `crate::compositor`, `crate::pipeline` and `crate::text`, the names every call-site uses |
| [`crates/compositor/src/d3d_linux.rs`](../../crates/compositor/src/d3d_linux.rs) | the wgpu device and queue (`Gpu`), the hardware/CPU backend choice, `probe` and `diagnose` |
| [`crates/compositor/src/ffi.rs`](../../crates/compositor/src/ffi.rs) | bindgen-generated `libav*` bindings (ffmpeg 8.x headers) |
| [`crates/compositor/src/compositor_linux.rs`](../../crates/compositor/src/compositor_linux.rs) | the compositor — every per-frame pass (`compose_frame`, background, screen, webcam, cursor, annotations, shadows, blur) and the readback ring the export uses |
| [`crates/compositor/src/frame_geometry.rs`](../../crates/compositor/src/frame_geometry.rs) | where every layer goes: `plan_frame` produces the `FrameGeometry` the compositor only renders |
| [`crates/compositor/src/scene.rs`](../../crates/compositor/src/scene.rs) | the `Scene` struct parsed from the app's `SceneDescription` JSON |
| [`crates/compositor/src/shader_fx.rs`](../../crates/compositor/src/shader_fx.rs) | agent-written shader effects: the WGSL contract, validation and loop rule, cost tiers, parameter packing; `compositor_linux.rs` builds the wgpu pipelines on a background thread |
| [`crates/compositor/src/regions.rs`](../../crates/compositor/src/regions.rs) | zoom / speed / Full Camera regions — envelope shapes and per-frame state sampling |
| [`crates/compositor/src/linux_decode.rs`](../../crates/compositor/src/linux_decode.rs), [`linux_frames.rs`](../../crates/compositor/src/linux_frames.rs) | software decode through libavcodec, and the upload of each frame as two wgpu textures (Y, UV) |
| [`crates/compositor/src/pipeline_linux.rs`](../../crates/compositor/src/pipeline_linux.rs) | demux + decode + composite + encode + mux (`run_composited_multi`): `h264_vaapi` over dmabuf, or `libopenh264` / `libkvazaar` in software |
| [`crates/compositor/src/timeline_walk.rs`](../../crates/compositor/src/timeline_walk.rs) | the clip walk both exports (MP4, GIF) share, so "which source frame belongs at output frame N" is defined exactly once |
| [`crates/compositor/src/audio.rs`](../../crates/compositor/src/audio.rs) | per-clip audio decode, swresample → f32 planar 48 kHz stereo, libavfilter `atempo` speed stretch (WSOLA fallback), multi-track mix, AAC encoder |
| [`crates/compositor/src/cursor.rs`](../../crates/compositor/src/cursor.rs) | `.cursor.json` parser + interpolated cursor track (position, click bounces, adaptive follow samples) |
| [`crates/compositor/src/text_linux.rs`](../../crates/compositor/src/text_linux.rs) | `cosmic-text` rasterisation for annotation labels and captions, into an R8 coverage atlas the shader tints, cached per (content, style, box) |
| [`crates/compositor/src/text_anim.rs`](../../crates/compositor/src/text_anim.rs) | text-annotation appearance animations (port of the TS animation curves, in fractions of the output short side) |
| [`crates/compositor/src/config.rs`](../../crates/compositor/src/config.rs) | cumulative bench configs C0..C8 (each adds one layer: composite, rounded corners, shadow, background blur, zoom, layout animation, cursor, motion blur) |
| [`crates/compositor/src/live.rs`](../../crates/compositor/src/live.rs) | off-screen view: `Player` + `Compositor::compose_frame` → RGBA8 frame, pulled by the napi addon |
| [`crates/compositor/src/vk_shaders/`](../../crates/compositor/src/vk_shaders/layer.wgsl) | the WGSL shaders: `layer.wgsl` (every layer mode — see pipeline below), `blur.wgsl`, `yuv.wgsl` |

## The compositing pipeline

Every visible frame is rasterised into one RGBA render target
(`OUT_W × OUT_H = 1920×1080`, then optionally bilinearly resized to the real
output aspect). `Compositor::compose_frame`
([`compositor_linux.rs`](../../crates/compositor/src/compositor_linux.rs))
runs one fixed draw order — derived from the per-frame math it performs, not
from any list the caller can reorder — and `layer.wgsl` keys each effect off
the `mode` field of the same `LayerCB` struct, so the modes below are exactly
what `layer.wgsl` actually implements:

1. **Background** (the wallpaper). `mode = 1` for a solid colour,
   `mode = 5` for a CSS gradient, or a cover-fitted
   image loaded through `draw_image_bg`. When the
   scene's `effects.blur` is on, `blur_bg` (dual-Kawase, sigma ~13 px at
   1080p) blurs whatever was just drawn — that is what "Blur BG" does, mirroring the web
   `frameRenderer.blurredBackgroundLayer`.
2. **Screen shadow.** Drop-shadow SDF; opacity scales with the `shadow`
   slider. The shadow tracks the rendered silhouette — a tilted plane gets a
   tilted shadow, not a rect shadow
   (`mode = 12`).
3. **Screen video.** Cropped from the active clip's source, with the zoom region
   applied to its UVs and rounded corners via SDF. `mode = 0` for the standard
   quad;
   `mode = 8` for the 3D tilt path (zoom `rotation: iso | left | right`). Motion blur
   uses the previous frame's UV delta as a per-pixel velocity vector and samples
   along it (the "blur by velocity" optimisation — early-outs on still frames).
   In the block layouts (Side by side, Top / bottom) the screen's slot is a fixed
   container that masks it (`ScreenMask` in
   [`frame_geometry.rs`](../../crates/compositor/src/frame_geometry.rs)): the zoom
   and the 3D tilt act on the footage and are cropped to the slot. Under a window
   or device frame, the frame is that container, drawn at rest around the slot and
   never zoomed or tilted, and `computeCompositeLayout` makes room for it beside the
   camera. Everywhere else the frame zooms and tilts with the screen. In every layout
   the padding is measured from the frame's outer edge, so at rest the whole frame
   stays on the canvas and is what gets centred.
4. **Cursor.** A sprite picked from `cursor.cursorSprites` by the OS cursor state
   recorded in the `.cursor.json` track (`arrow`, `text`, `pointer`, the resize
   handles…), anchored so the sprite's hotspot — a 0..1 fraction of its own image,
   so it survives the size slider — lands on the recorded position. Falls back to
   the arrow for an unknown state, then to a math dot+ring if the app supplied no
   sprites at all. When the screen is tilted the cursor lives *on* the plane: its
   position is kept in plane coordinates and its four sprite corners go through the
   same projection as the video, drawn by `mode = 13` — the mode-8 warp sampling the
   cursor texture instead of the video. It replaces a pointer that was part of the
   captured image, so a flat sprite over a tilted scene reads as a sticker.
   Motion blur is its own accumulation buffer (additive blend into an
   isolated RT, then "over"-composited onto the scene), independent of the
   scene's `effects.motionBlur`. Click
   bounce amplitude comes from the `.cursor.json` track
   ([`crates/compositor/src/cursor.rs`](../../crates/compositor/src/cursor.rs)).
5. **Webcam shadow.** Drawn only when `cfg.shadow` is on AND the layout is PiP
   (not the block layouts, which weld the camera flush to the screen — no
   floating bubble, no shadow). The strength fades to zero as the camera
   enters Full Camera mode
   (`mode = 12`).
6. **Webcam video.** UV rectangle derived from the destination aspect, with
   mirror, mask shape (rectangle / circle / square / rounded), and reactive
   scale applied
   (`mode = 0`).
   Full Camera lerps the destination to `[0, 0, 1, 1]`, same rule as
   `computeCameraFullscreenRect` on the TS side, and dissolves the mask shape
   on its own, later curve (`camera_fullscreen_shape_at`): the corners hold
   while the camera grows and square off once it reaches the frame edges.
7. **Annotations.** Highest layer. One full-frame copy of
   the composed scene is taken at the top of `draw_annotations` so that
   multiple blur annotations on the same frame read from a consistent snapshot
   of the underlying pixels.
   Per-annotation: figure (arrow, `mode = 9`), blur/mosaic (`mode = 10`),
   text (a `cosmic-text` coverage atlas, `mode = 11`), image (cached per
   annotation id).

   Text, figures and images are anchored on the screen box *without* the zoom
   (`s_ann`); captions (`space: "frame"`) are anchored on the output frame.
   Neither follows the zoom, so they hold still while the content zooms
   underneath.
   Blur/mosaic is the one exception: it is a privacy mask, so it must keep
   covering what it hides. `FrameGeometry::privacy_mask`
   ([`frame_geometry.rs`](../../crates/compositor/src/frame_geometry.rs)) places
   it on the zoomed box, warps it through the same `TiltedQuad` as the screen
   under a 3D preset (`mode = 10` with `mb.z = 1`), widens it to the previous
   frame's rect while velocity motion blur is on (an oval then falls back to
   its rectangle), pads it by one resting-box pixel per side, and scales the
   blur radius / mosaic block with the content's magnification.

```mermaid
flowchart TB
    subgraph frame["compose_frame - one frame"]
        BG["background<br/>mode 1 / 5 / image<br/>+ optional blur_bg dual-Kawase"]
        SS["screen shadow<br/>mode 12<br/>tilt-aware quad"]
        SV["screen video<br/>mode 0 or 8 (tilt)<br/>velocity motion blur"]
        CU["cursor<br/>math dot+ring or sprite<br/>own accumulation buffer"]
        WS["webcam shadow<br/>mode 12, PiP only"]
        WV["webcam video<br/>mode 0<br/>shape + reactive scale"]
        ANN["annotations<br/>mode 9 figure<br/>mode 10 blur<br/>text/image quad"]
    end
    BG --> SS --> SV --> CU --> WS --> WV --> ANN
```

### Shader effects

An agent-written effect is WGSL that defines `fn effect(uv: vec2<f32>) -> vec4<f32>`, carried by the
scene (`Scene::shader_effects`) and applied by `compose_frame` as a full-frame pass. The design and
the contract are in [docs/shader-effects.md](../../docs/shader-effects.md);
[`shader_fx.rs`](../../crates/compositor/src/shader_fx.rs) holds everything that is not
backend-specific.

- **The module.** The agent's code comes first, then the generated `FxParams` struct (its declared
  parameters, bound at `b3`), then the contract-v1 prelude: `frame()`, `ctx` (`b2`), `fx_px`,
  `fx_hash` and the `fx_vs`/`fx_fs` entry points. Errors therefore point at the agent's lines.
- **Validation** (`analyze`) is naga's, plus the loop rule: every loop is a `for` with literal
  bounds, at most 4 096 iterations per pixel. An effect declares no binding beyond the prelude's
  four. It also estimates the cost, in `frame()` reads per pixel, as an indicative tier (light,
  medium, heavy, very heavy). Nothing is refused on cost.
- **Compilation never happens on the render thread.** `set_scene` starts one background compile per
  new source. The cache is keyed by contract, code and parameter layout, and keeps the 64 most
  recently used. The WGSL goes to wgpu as it is: the thread builds the shader module and the
  pipeline, against an explicit layout of the prelude's four bindings. wgpu panics on a
  validation error, since no `on_uncaptured_error` is set: `analyze` runs first so that none
  can happen, and a panic would only kill that thread, leaving the effect undrawn.
- **Blocking.** The export compositor waits for a pending compile and never draws a frame without
  its effect. The live view (`set_shader_fx_blocking(false)`) skips the effect until it lands, then
  recomposes the paused frame (`shader_fx_landed`).
- **Targets.** `image` effects run before the annotations and captions. `text` effects run on a
  transparent text layer, which is then drawn over the image. `both` effects run last. The document holds
  one effect at a time; a hand-written scene that overlaps several applies them in its order. Each pass copies its destination into
  `ann_copy` and repaints it with blending off. `draw_annotations` takes the target it opens its pass on, which is how the text layer
  receives the annotations; the layer is cleared in a pass of its own, since `draw_annotations`
  opens none when nothing is visible.
- **`ctx` comes from the frame geometry** and is in output uv: the pointer and the last four clicks
  (`effect_pointer`), the footage rect (`FrameGeometry::footage_quad`, bounding box under a tilt),
  the camera rect, the region's progress (over the whole pill in programme time when the app sends
  `programmeStartSec`/`programmeEndSec`), and programme time.
- **A hidden cursor still feeds effects.** `effect_pointer` places the pointer and the clicks as
  `plan_cursor` places the cursor, but whether or not the cursor is drawn: with *Show cursor* off,
  an effect still follows the mouse and still sees each click. Only the recording hiding the
  pointer, or a zoom leaving it out of frame, takes the pointer away.

## Scene contract

The app hands the native compositor a flat JSON description once per document
or settings change. The TypeScript producer is
[`buildSceneDescription`](../../src/native/sceneDescription.ts); the Rust
mirror is the `Scene` struct in
[`crates/compositor/src/scene.rs`](../../crates/compositor/src/scene.rs). Field renames are
camelCase on both sides (`#[serde(rename_all = "camelCase")]`), so the wire
format is the same names a TS caller already writes. Three fields the
contract insists on carrying as **fractions** of their reference box, not
pixels, because the native side rasterises the preview into a small
contain-fitted frame and the export at full output size:

- `effects.roundnessFrac` — of the output frame's short side.
- `layout.screenRadiusFrac`, `layout.webcamRadiusFrac` — of their own box's
  short side (the only way two halves of a block layout can agree on a
  radius).
- `annotation.x|y|w|h` and `annotation.text.fontSizeRel` — of the screen
  rect (annotations anchor to the screen box, not the output frame, and
  intentionally bypass the zoom transform).

The consumer is `Compositor::compose_frame`. It reads
the scene per frame, derives per-clip and per-frame values through
`Scene::for_clip_window`
([`scene.rs:436`](../../crates/compositor/src/scene.rs)) — which retains only the
regions whose `clipIndex` matches the clip being composed and which overlap
its source window — and only then issues GPU draws. Region visibility is
expressed as `[startSec, endSec)` intervals matched against `t = source_time`,
so a region straddling a clip boundary already arrives split per clip from
the TS `projectRegionsToSource` call. The struct's `#[serde(default)]`
fields (`webcamRect`, `screenRect`, `annotations`, `speedRegions`,
`cameraFullscreenRegions`, `layoutByClip`, `cropByClip`) keep older
payloads parseable so the addon's `require()` never breaks a saved project
mid-load.

## Audio

`audio.rs` ([`crates/compositor/src/audio.rs`](../../crates/compositor/src/audio.rs)) is the
single audio path for the export. Per clip, it opens the source container,
enumerates **every** audio stream (not just the first `av_find_best_stream`
returns), opens a `SwrContext` to convert each one to **planar f32, 48 kHz,
stereo** (the `AUDIO_OUTPUT_*` constants at the top of the file), and mixes
all streams into a single per-clip buffer by sample-aligned summation. The
alignment is the load-bearing detail: each track's first decoded frame
anchors its `origin_sec`, the seek is sized to the requested window, and
each track is recut to the same `[source_start_sec, source_end_sec)` —
pads in front for late-starting tracks, trims the pre-roll for early-decoded
ones — so a summing mixer is enough and a real mix matrix is not needed.

Speed regions apply after decode: `stretch_pcm_to_length` stretches each
speed sub-segment to its output frame count through a libavfilter
`abuffer → atempo… → abuffersink` graph built in-process
(`avfilter_atempo_stretch`). `atempo` only accepts a factor in
`[0.5, 100.0]`, so `atempo_factors` chains several instances whose product
is the requested speed (0.2 → `[0.5, 0.5, 0.8]`).

Three details of that graph are load-bearing:

- **The chain is pinned to flt — interleaved, not planar.** `af_atempo`
  advertises packed formats only (`U8/S16/S32/FLT/DBL`), so an `abuffer`
  pinned to the `fltp` that `decode_clip_audio` produces makes the
  negotiation insert an `aresample` and forces every output frame through
  a conversion. Asking for `flt` on both ends leaves no conversion filter
  in the graph at all; the interleaving is absorbed by the copy into and
  out of the frames, which happens either way.

- **The drain is interleaved with the feed.** `av_buffersrc_add_frame`
  does not pull the graph, so pushing a whole region before the first
  `av_buffersink_get_frame` would queue all of it in the buffersrc — half
  a gigabyte on a 20-minute stereo region, on top of the input slice and
  the output accumulator.

- **Two passes, because `atempo` does not render exactly `n / tempo`
  samples.** It falls short by a fixed amount per chain, independent of
  input length — measured on the pinned n8.1.2 build, ~217 samples for one
  stage and ~2 700 for four, i.e. up to 56 ms at 0.1×. The shortfall is a
  difference in rendered duration, not a held-back tail: pushing more
  input does not recover it. Filling it with zeros would leave a hard
  silence gap butt-joined to the next segment, since the equal-power
  crossfade covers clip boundaries only, never the per-segment
  concatenation. So the first pass measures the shortfall on the real
  content without keeping anything, and the second asks for
  `target + shortfall`, which lands the content on the target exactly; the
  surplus is truncated. Above 1× the shortfall is zero and the second pass
  is skipped.

The in-tree WSOLA stretcher remains as the fallback, taken whenever
`avfilter_atempo_stretch` returns `None`: the graph could not be built or
configured, a buffersrc/buffersink call failed, the sink negotiated a
format the drain does not read, or the corrected pass still came up short.
Every one of those paths logs its reason — a sudden multi-minute export
should not be silent about which branch it took. WSOLA shares its search
positions across channels from a mono down-mix, so the stereo image does
not wander between them. The move to `atempo` is a cost change, not a
quality one: on a 5-minute region, `atempo` takes 0.6 s at 1.25× and 4.9 s
at 0.25× (two passes) against WSOLA's 20 s and 55 s.

Across segments, `build_audio_concat_plan` sizes each segment's PCM by
**integer accumulation of the per-segment rounded sample count**, never
`round(cumulativeSec * sampleRate)` — that single change is what keeps A/V
locked across a long multi-clip timeline. `assemble_concatenated_pcm`
copies each segment into its planned slot, truncating a too-long buffer and
zero-padding a too-short one so a small decode over/under-run cannot shift
the timeline, and applies a short equal-power fade (`cos` on the tail,
`sin` on the head, `cos² + sin² = 1`) at every internal boundary to suppress
the click where two recordings meet butt-joined — without shifting timing,
so A/V stays locked to the independently retimed video.

The live preview does not use this path. `live.rs`
([`crates/compositor/src/live.rs`](../../crates/compositor/src/live.rs)) only handles video;
audio is decoded and mixed by `audio.rs` for the export run and not for the
on-screen view, so editing playback is silent against the exported file.

## Build

The crate links `libav*` (ffmpeg) via bindgen
([`build.rs`](../../crates/compositor/build.rs) /
[`wrapper_linux.h`](../../crates/compositor/wrapper_linux.h)). ffmpeg is not vendored in git:
`npm run fetch:ffmpeg:sdk` downloads the shared LGPL build into
`crates/thirdparty/ffmpeg-linux64-lgpl-shared`, and `build.rs` takes `FFMPEG_DIR` when it names
a usable tree (`include/` and `lib/`), that vendored location otherwise, so a bare `cargo check`
and a build through npm see the same tree.

`npm run build:native:compositor:linux`
([`scripts/build-linux-compositor-addon.mjs`](../../scripts/build-linux-compositor-addon.mjs))
builds `compositor-view-napi` and stages `compositor_view.node` under
`electron/native/bin/linux-<arch>/`. Two things there are load-bearing:

- **The shared libraries are found by RUNPATH.** glibc reads `LD_LIBRARY_PATH` once at process
  start, so nothing can be arranged after Electron is running. The addon is linked with
  `-rpath,$ORIGIN` and the six ffmpeg sonames it needs are copied next to it.
- **Those copies have every symbol renamed to `osff_*`**, so the addon cannot bind to the ffmpeg
  Chromium bundles. `OPENSCREEN_FFMPEG_SYMBOL_PREFIX` tells `build.rs` to generate the bindings
  against the renamed names.

The ffmpeg build must be **LGPL-shared** (`*-lgpl-shared`), not a GPL build: GPL pulls
x264/x265/xvid and would taint the app's MIT licence. That is also why the software encoders
are `libopenh264` and `libkvazaar`.

## Known gaps

- **Decode is software.** Every frame crosses system memory on its way to a texture, and a
  VAAPI or Vulkan-video decode path does not exist yet.
- **The software encoder has no usable rate control.** With `libopenh264` the requested bit rate
  is indicative only; `VideoEncoder::tune_openh264` in `pipeline_linux.rs` records what was
  measured and what was tried.
- **Software VP9 encoding is not supported.** A software VP9 encoder was
  implemented, measured too slow without a hardware VP9 path on the
  target GPU, and removed. The pipeline still encodes H.264 and
  H.265, but the dialog only ever asks for H.264 — see
  [export-pipeline.md](export-pipeline.md#output-formats-and-codecs). VP9 is
  not a runtime option.
- **Live preview is video-only** — `live.rs` does not decode or play audio.
  Editing playback is silent against the exported file; users hear sound
  only when the export runs. Documented in
  [preview.md](preview.md#known-gaps).