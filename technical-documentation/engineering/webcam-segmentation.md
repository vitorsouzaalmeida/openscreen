# Webcam background segmentation

Where the AI cutout/blur/custom-background feature stands, and the measurement that settled how
it runs.

Companion to [rendering-performance.md](rendering-performance.md): the same rules govern
every number quoted here, within-run ratios first.

## The principle at stake

One decision already in force bounds this feature:

> **Compositing and encoding run in one native engine**, shared by live preview and export.
> — [decisions.md](../architecture/decisions.md)

The shader is the pixel SSOT. Preview and export are identical because they run *the same code*,
not because two implementations are kept in step by hand.

## What ships today

The camera is segmented **inside the native compositor**, on the same device that composites
it, and the mask reaches the pixel shader as a texture. Preview and export run the same code,
so they are identical by construction rather than by two implementations kept in step.

| stage | where |
|---|---|
| capture | `Compositor::capture_webcam_rgb` renders the webcam NV12 into a 256x144 RGBA target and reads it back |
| inference | `segmentation.rs`, ONNX Runtime CPU EP, own thread, 30 Hz, `intra_op_num_threads = 2` — **except during export**, see below |
| upload | `Compositor::set_webcam_mask`, from the render thread, into an R8 texture written by `Queue::write_texture` |
| composite | `fs_main` in `layer.wgsl`, `@binding(4)`, branch on `fx.z` |

**Same code is not the same as same pixels.** Running one implementation makes preview and export
agree on *what* is drawn; it does not by itself make them agree on *when* the mask is computed, and
that is where the invariant was actually lost. The live path is cadenced on the wall clock
(`should_run(Instant::now())`, 30 Hz) and infers on a worker thread — both right for a preview that
must never block. `render_timeline` renders frames as fast as the machine decodes, with no relation
to real time, and under that regime the same two choices are defects:

- the number of output frames one mask covers follows machine speed and momentary load, so **two
  exports of one project do not produce the same pixels**;
- the opening frames are composed before the worker's first mask exists, and
  `.filter(|_| mask.is_some())` turns the effect off entirely for them, so **the camera's real
  background is baked into the file** — the one thing the transparent mode exists to prevent.

`set_segmentation_deterministic(true)`, which `render_timeline` sets around its frame loop, swaps
both: one inference **per frame**, run **synchronously** on the render thread, so frame N carries a
mask computed from frame N's own camera image. It costs roughly 3 ms per frame, which an export can
afford and a preview cannot. That is the entire difference between the two modes — shader, model
and composite are identical.

The model is `public/mediapipe/selfie_segmentation/selfie_segmentation_landscape.onnx`, derived
from the vendored `.tflite` by `scripts/convert-selfie-segmentation-to-onnx.py`. Its path is
resolved by the **main process** in `resolveSceneAssetPaths`, the same place the wallpaper and
the cursor sprites are resolved: the renderer asks for an effect and knows nothing about the
disk.

Everything is inert until both a mode and a mask exist. No effect requested means no capture, no
inference and no upload — the feature costs exactly zero when off. A model that fails to load
turns the effect off with one log line rather than failing the frame.

**`ort` panics rather than erroring when its library is missing** — `load_dynamic::init(&path)
.expect("Failed to load ONNX Runtime dylib")` in `ort/src/lib.rs`. Without a guard, a build whose
ONNX Runtime was never staged would take down the render thread on the first frame with an effect
instead of degrading. `Segmenter::load` therefore checks `runtime_available()` before touching the
API at all, and wraps the session build in `catch_unwind` for the case where the file is present
but will not load. The first version of these tests failed on a machine with no library
rather than skipping.

### What this replaced

MediaPipe used to run in the renderer, and the layer had **two compositors**: a DOM `<canvas>`
in preview, and a composite baked into a video track for export. That is gone — the JS solution,
its two ~5.6 MB WASM builds, the `@mediapipe/selfie_segmentation` dependency, the export
pre-render and the `write-derived-media` IPC it needed. The `.tflite` files stay because the
`.onnx` is derived from them.

It also removes the limitation that made transparent export impossible: the mask is a texture,
not an alpha channel, so nothing has to survive a codec that cannot carry one.

## Staging the runtime

`scripts/fetch-onnxruntime.mjs`, wired into `build:linux`. The
crate links `ort` with `load-dynamic`, so nothing is needed to *build*; at runtime
`ensureOnnxRuntimeOnPath` looks for the library next to the addon in `electron/native/bin/linux-<arch>/`,
the convention `whisper-stt` already uses. The script downloads the pinned upstream release,
verifies its SHA-256 **before** unpacking, checks the archive's own LICENSE really is MIT, and
lifts out exactly one file.

**The version is not free to move.** `crates/Cargo.toml` gives `ort` the feature `api-27`, which is
the minimum minor version it accepts — below it `GetApi` returns null and `ort` *panics* rather
than erroring. `scripts/fetch-onnxruntime.test.mjs` cross-checks the two pins, in both directions,
so a bump on either side cannot land alone. That coupling crosses a language boundary and is
invisible in review; it is the only thing standing between an `ort` bump and a render thread dying
on the first frame with an effect.

What it costs, measured on the 1.27.1 artifact rather than estimated: `libonnxruntime.so` is 23.7 MB.

**Stage it before running the Rust tests.** Without a library on
`ORT_DYLIB_PATH`, `runtime_available()` is false and every segmentation test returns early — the
suite goes green having exercised no inference at all, which is exactly how the
`ort`-panics-when-absent bug got in.

`onnxruntime-node` was considered and rejected: 296 MB unpacked, which would roughly triple the
installer for providers we do not use.

## Settled: ONNX Runtime CPU EP, 256x144, 30 Hz, two threads

[Round 3](https://github.com/getopenscreen/openscreen/pull/493#issuecomment-5416849856) measured
four arms under contention, on a Radeon 610M under Windows, with DirectML as the GPU execution
provider. The result is not the margin, it is the shape:

| arm | ratio vs compositor alone | added ms/frame |
|---|---:|---:|
| control (pacing only, no inference) | 0.999 | — |
| DirectML, 256x144 | 0.897 | +1.03 |
| DirectML, 128x80 | 0.932 | +0.51 |
| **CPU EP, 256x144** | **0.943** | **+0.47** |
| CPU EP, 128x80 | 0.941 | +0.47 |

**DirectML's cost scales with pixels; the CPU EP's does not.** The CPU EP sits at +0.47 ms at
both resolutions, so **the CPU EP at full resolution is cheaper than DirectML ever gets even at
reduced resolution**. Against a 9.03 ms compositor frame, that is ~5 %.

**Thread count must be pinned.** On this 4-core box a default ORT session takes every core and
produces a p95 of **24.9 ms** — a dropped frame every time it fires. `intra_op_num_threads = 2`
is within 8 % of the best p10 with less than half the tail, and leaves two cores to the
compositor. Never ship the default.

**Resolution stays at 256x144.** IoU 0.949 flattered 128x80: as a PiP it is indistinguishable,
but with the camera fullscreen the mask is upscaled ~15x and soft-edge pixels go 3.1 % -> 8.1 %,
hair collapses into a ramp and the silhouette picks up a halo. 192x112 would be the safe reduced
option — but since the CPU EP is flat across resolution, there is no reason to reduce at all.

### Why this is the real prize

Choosing the CPU EP is not a latency decision, it is an architectural one:

- no GPU execution provider means no interop between the inference runtime and the compositor's
  device;
- nothing new in packaging;
- the mask comes back as a 36 KB CPU buffer and goes in as an ordinary texture **upload**,
  never a readback;
- "ONNX Runtime has no Vulkan execution provider" stops mattering when no GPU provider is needed.

### Still open

- **Two questions on the wgpu backend.** The export path is already CPU-heavy, so
  giving two cores to inference may bite differently there — that was the original open point and
  it remains unmeasured. The capture adds a second: it is a synchronous readback on a
  preview path that already blocks on one, which is a *GPU*-side cost the CPU-EP argument above
  says nothing about. Both are runs nobody has done.
- `allow_spinning = false` on the CPU thread pool, the obvious next contention knob.
- fp16/int8, reopened by round 2 and interacting with the provider choice now settled.

## The wgpu backend

**wgpu 24 + WGSL.** `layer.wgsl` and `blur.wgsl` are compiled at
runtime by naga; there is no SPIR-V toolchain to reuse and no raw `VkDevice` exposed. That never
had to be solved: ONNX Runtime with a GPU EP is vendor-locked and unshippable to unknown
hardware, and the CPU EP made the question moot.

Capture, upload and composite all run on the one wgpu device the compositor already shares with
the encoder. Two things are specific to it. `copy_texture_to_buffer` demands a `bytes_per_row`
aligned to 256, so the capture pads its stride and depads on read — at 256x144 the padding is
nil, which is exactly why the depad has a test of its own at a width that needs it. And the
capture is a **second synchronous readback on the preview path**, which already pays one at
depth 1 (`live.rs`); it uses `WaitForSubmissionIndex` and not `Maintain::Wait`, the regression
`ReadbackRing`'s header records. That added cost is the one number the capture could regress and
it is **not yet measured** — see *Still open*.

`libonnxruntime.so` colliding with the protobuf and abseil symbols Chromium carries is a
packaging concern to keep in mind. The compositor crate itself is unaffected — it links
`ort` with `load-dynamic` and resolves the library at runtime.

What the implementation settled:

- **`make_bind` resolves the mask itself**, rather than every call site passing it. It already
  builds one bind group per draw and the layout requires binding 4, so the mask is bound on every
  draw and `dummy_view()` is the fallback in the one place that decides.
- **The capture readback is its own thing, not another entry on `ReadbackRing`.** The ring exists
  to *avoid* waiting; the capture must wait, because the frame it reads is the worker's input for
  this tick. What it borrows from the ring is the lesson, not the code:
  `WaitForSubmissionIndex`, never `Maintain::Wait`.
- **`pump_segmentation` is called behind a scene check in `compose_frame`, not only inside
  itself.** `nv12_srvs` *allocates* two `TextureView`s per call, so reaching the function at all
  would cost two allocations a frame on every project that has no effect. The feature has to cost
  zero when it is off, and here that is a call-site property.
- **`Queue::write_texture` for the mask, and it is not subject to the 256-byte rule.** That rule
  is `copy_texture_to_buffer`'s.
