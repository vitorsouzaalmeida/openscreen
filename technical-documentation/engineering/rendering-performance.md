# Rendering performance

This is the measurement record for preview fluidity and export speed, and the evidence that chose the current stack. The native compositor this record motivated is described in [../architecture/native-compositor.md](../architecture/native-compositor.md); the export architecture that consumes these measurements is in [../architecture/export-pipeline.md](../architecture/export-pipeline.md). The product surface the measurements describe is in [../architecture/overview.md](../architecture/overview.md); the decision narrative is in [../architecture/decisions.md](../architecture/decisions.md).

The reference machine is an AMD Ryzen 5 7520U laptop with the integrated Radeon 610M — deliberately the weak case. The export record below was taken on it under Ubuntu 24.04. The web-pipeline trail further down, [How we got here](#how-we-got-here--the-webcodecs-trail), predates the native compositor and was measured on the same laptop under its original Windows install: it is kept for the reasoning that retired the web pipeline, and none of its absolute numbers compares with the export record.

## The export path — 2026-10-02

The reference laptop on Ubuntu 24.04: wgpu over RADV (Mesa 25.2.8) on its **Radeon 610M, two compute units**, software H.264 decode, `h264_vaapi` encode from an exported dmabuf. Numbers are the [screen-recorder-benchmark](https://github.com/EtienneLescot/screen-recorder-benchmark) `full-demo` scenario (60 s of 1080p60, wallpaper, padding, radius, shadow, three zooms, motion blur, cursor trail, webcam), exported with `openscreen export`.

**2.0.0-rc.12 cost 2.43× the local ffmpeg floor (55.8 s) where the last published 1.11.0-rc.1 cost 1.12× (27.3 s).** Nothing in the export loop had changed — the export thread spends the same CPU time in both — the shader had.

### One pixel shader pays for its heaviest branch

`layer.wgsl` draws every layer through one `fs_main` that branches on `layer.mode`. The branch is uniform, so a wallpaper never *executes* the ray-traced cursor — but the register allocator sizes the whole shader for its worst path, and every draw runs at the occupancy that buys. `RADV_DEBUG=shaderstats` on the layer pixel shader:

| | VGPR | waves / SIMD | instructions |
|---|---:|---:|---:|
| 1.11.0-rc.1 | 32 | 32 | 1 967 |
| 2.0.0-rc.12 | 168 | 6 | 12 406 |
| 2.0 without modes 15–17 (cursor model, click impact, device frame) | 48 | 20 | 4 793 |
| … and without the tilted modes and the webcam background effect | 32 | 32 | 1 934 |

The three 3D models alone account for 48 → 168. They now compile into a second pipeline (`LAYER_MODELS`, prefixed to the source by `layer_source`), drawn only for the layers that use them; everything else goes through the flat one. Going further down to 32 VGPR measured no faster here — past ~20 waves the screen draw is bound by the memory it shares with the CPU decoder, not by latency hiding.

**Which pipeline a layer takes is decided by its mode, at the draw** (`LayerCB::needs_models`, read by `draw_layer`), not by the call site. The first version routed the three call sites known to draw a model and missed a fourth: a device frame's shadow is itself a mode-17 model (`device_shadow_cb` builds on `device_frame_cb`), and the flat pipeline drew nothing for it.

The GPU time per frame, from per-pass timestamps (`TIMESTAMP_QUERY_INSIDE_PASSES`, throwaway instrumentation):

| draw | 1.11.0-rc.1 | 2.0 split pipelines | after the fixes below |
|---|---:|---:|---:|
| wallpaper | 1.57 ms | 1.66 ms | drawn once, then copied |
| screen | 0.88 ms | 1.53 ms | 0.81–1.1 ms |
| shadow | 0.59 ms | 0.85 ms | 0.76 ms |
| cursor trail composite | 0.42 ms × 981 frames | 0.50 ms × 1 884 frames | 0.01 ms |

Three more fixes came out of that table, none of them changing a pixel — the export after all four is **byte-identical** to rc.12's (same MP4, same md5):

- **`select` evaluates both operands.** The screen's corner mask was `select(sd_round_rect(…), sd_screen_under_bar(…), mb.w > 0.5)`: three continuous-corner SDFs per pixel instead of one, ~90 ALU operations on 1.7 Mpx — 0.6 ms a frame on two CUs, which is the whole screen regression. A uniform `if` evaluates one. `sd_round_rect` also returns the plain box distance away from the corners now, where the exponent and the extent cancel out, so `exp2` and two divisions run only near them.
- **The cursor trail's composite redrew the whole output.** It now scissors to the union of the trail's quads.
- **A static background is the same picture every frame.** It is drawn once and copied into the render target afterwards (`bg_cache`), keyed on everything that decides it — clear colour, layer, blur amount, render size — and never kept for an animated one. Sampling the 3840 px wallpaper without mips cost more than the screen itself.

### What bounds it

Per frame on the export thread (`OPENSCREEN_EXPORT_PROFILE=1`, with the hardware sink's waits probed): decode 2.6 ms, compose submit 0.9 ms, then **waiting for the previous frame's GPU work 3.2 ms** before the encoder takes it. The loop is GPU-bound on this iGPU, so every GPU millisecond lands in the wall clock — which is why a shader change that a desktop GPU would absorb doubled the export here. The screen trail of the zoom transitions (mode 18, new in 2.0: an isolated render of the framed screen, then 8 taps of it) is the largest item left, 6 ms on each of the ~300 frames it runs.

| | 1.11.0-rc.1 | 2.0.0-rc.12 | 2.0 + fixes |
|---|---:|---:|---:|
| benchmark median | 30.9 s | 55.8 s | 30.2 s |
| × its local floor | 1.29 | 2.43 | 1.29 |

All three in one afternoon, with the editor open in the background (~40 % of a core, flagged by the harness), which the hardware floor barely feels and a CPU-heavy export does — hence 1.29 where the published 1.11.0-rc.1 figure, from a quiet machine, is 1.12.

**Reading the GPU on this machine:** ACO's statistics come out only when a pipeline is compiled, and Mesa's disk cache skips compilation for a shader it has seen — set `MESA_SHADER_CACHE_DISABLE=true` or the shader you are measuring prints nothing. Per-pass timestamps read back synchronously every frame disturb the clocks and the overlap with decode; trust the span of a frame and repeated wall-clock runs over a single draw's number.

## The GIF export path — 2026-10-07

[#952](https://github.com/getopenscreen/openscreen/issues/952) measured GIF at ~3 fps against ~84 for MP4 on the reference laptop. Measured here with `export_gif` end to end on a generated clip: `testsrc2`, 6 s at 60 fps, exported at 864×480 and 15 fps (90 frames), dithered, release build, on a Ryzen 7 5800X (8 cores, 16 threads). The reference laptop was not measured.

### Where the time goes

| Stage, 90 frames | Time | Share |
|---|---:|---:|
| readback | 0.25 s | 1.5 % |
| palette (median cut, every 30 frames) | 0.08 s | 0.5 % |
| nearest-colour mapping + Floyd-Steinberg | 15.48 s | 92 % |
| LZW + write | 0.77 s | 4.6 % |
| **wall** | **16.79 s** | |

**The readback is not the dominant cost**, contrary to the slice-1 brief below: 2–3 ms per frame. The mapping was a brute-force scan of all 256 palette entries per pixel, which the code assumed would autovectorize. It did not: 172 ms per frame. Undithered, it was still 112 ms.

### What changed

| Step | Dithered | Undithered |
|---|---:|---:|
| before | 15.4 s (5.8 fps) | 10.0 s (9.0 fps) |
| nearest search pruned on a red-sorted palette | 4.4 s (20.5 fps) | 3.4 s (26.5 fps) |
| mapping and LZW on a worker pool | 0.49 s (184 fps) | 0.44 s (205 fps) |

- **Pruned search.** The palette is sorted by red and the scan walks out from the pixel's red value, stopping once the red distance alone exceeds the best full distance. Sorting on the widest-spread channel instead was slower on this clip (4.5 s against 2.9 s of mapping).
- **Worker pool.** The export thread decodes, composes, reads back and builds the palette; `available_parallelism()` workers map and LZW-encode; frames are written back in order. With 1, 2, 4, 8 and 16 workers: 3.9, 2.0, 1.13, 0.68 and 0.49 s.

**The output did not change.** Every row above exports a byte-identical GIF, checked by hash. That needed one fix first: the median cut sorted `HashMap` entries with a stable sort, so ties kept the map's random per-process order and no two exports of the same project were byte-identical.

## Shader effects — 2026-10-14

An agent-written effect (`crates/compositor/src/shader_fx.rs`, [docs/shader-effects.md](../../docs/shader-effects.md)) adds one full-frame pass per active region: a copy of the render target into `ann_copy`, then the effect. Measured with the `shader_fx_tier_calibration` bench (`OPENSCREEN_FX_BENCH=1`, release) on an RTX 4070 Ti: the extra time per composed frame of an effect that reads `frame()` N times, best of five runs of 200 frames.

| `frame()` reads | Tier | 1080p | 4K |
|---:|---|---:|---:|
| 1 | light | +0.030 ms | +0.138 ms |
| 8 | light | +0.061 ms | +0.211 ms |
| 32 | medium | +0.137 ms | +0.606 ms |
| 128 | heavy | +0.539 ms | +2.365 ms |
| 512 | very heavy | +2.133 ms | +8.805 ms |

- **The cost is linear in the reads,** about 4 µs per read at 1080p and 17 µs at 4K, over a fixed 0.03 ms (1080p) for the copy and the pass. It is the texture bandwidth that pays, which is why the tiers count reads.
- **The export does not notice a light effect:** 180 frames at 1752×1080 took 520 ms without, 523 ms with the spike's effect, and 521 ms with a heavier one. The preview held the source's 30 fps either way.
- **On lavapipe, the CPU fallback,** the same bench (`compositor_linux::tests::shader_fx_tier_calibration`, release, best of three runs of 5 frames, WSL on 16 threads) gives about 1.4 ms per read at 1080p, 350 times the RTX:

| `frame()` reads | Tier | 1080p | 4K |
|---:|---|---:|---:|
| none (the frame alone) | | 7.5 ms | 29.5 ms |
| 1 | light | +3.2 ms | +13.4 ms |
| 8 | light | +11.2 ms | +44.4 ms |
| 32 | medium | +42.1 ms | +159 ms |
| 128 | heavy | +234 ms | +958 ms |
| 512 | very heavy | +1 035 ms | +5 068 ms |

- **The tiers keep their order on lavapipe,** but without a GPU a light effect already doubles the frame. The pipeline is ready 18 ms after `set_scene` there, module and driver compile included.

- **Not measured yet:** the Radeon 610M.

## How we got here — the WebCodecs trail

> **This section is history.** It records the measurements that killed the browser-based export pipeline and motivated the native one. The code it describes is **gone**: `src/lib/exporter/videoExporter.ts`, `src/bench/runBench.ts` and the `npm run bench:export` script were deleted with the web MP4 pipeline. It is kept because it is the evidence for [why the compositor, not the encoder, was the wall](#the-wall-is-the-compositor) — which is the entire reason `crates/compositor/` exists — and because the [measurement hazards](#measurement-hazards) it uncovered still apply to any new benchmark here.
>
> One piece of it is still live: the Canvas2D compositor described under [The fix, and what it bought](#the-fix-and-what-it-bought) survives in `src/lib/exporter/frameRenderer.ts`, which now serves **GIF export only** — GIF has no native encoder yet.

### Bench methodology (of the deleted harness)

`npm run bench:export` (`scripts/bench-export.mjs` + `src/bench/runBench.ts`) opened the real editor window — same `webPreferences`, preload, sandbox — loads a real saved project through the same bridge the editor uses, and calls `exportAxcutDocument` (`ExportDialog`'s entry point). React is skipped, so nothing renders alongside.

Arms interleave A/B/A/B; same-arm spread is reported; a run above **10 %** spread declares itself VOID. Two earlier runs were discarded because battery and thermal drift (up to 62 % spread) inverted the conclusion. Treat any un-gated benchmark on this hardware as noise.

**This machine is not reproducible.** The same arm, same project, same settings has measured **44.0, 36.8, 32.3, 31.8, 22.2 and 11.9 fps** across sessions; the 11.9 run reported 0 % spread over its two samples and did not survive a re-run 40 minutes later (22.2). **Only within-run ratios transfer between machines, never absolute times.** A stable measurement is not a true one.

### M1 — the starting pipeline

Export ran at **~8 fps** (94.6 s for a 9.1 s clip). 90 % of wall time sat in `encodeWait` (blocked on the encoder queue). The conclusion drawn at the time was *"the encoder is the wall."* It was wrong — see M4 and [What the numbers mean](#what-the-numbers-mean).

### M2 — native ffmpeg, fed from the renderer

A bundled LGPL ffmpeg with the AMD hardware encoder (`h264_amf`) measured **165 fps** encoding pre-materialised frames. So it was wired in: composite in the renderer → copy pixels to CPU → IPC to the main process → pipe into ffmpeg. End-to-end, same project:

| arm | wall | fps | readback time |
|---|---:|---:|---:|
| WebCodecs (status quo) | 38.5 s | **36.9** | 0.16 s |
| native ffmpeg | 80.8 s | 17.5 | **55.2 s** |

**2.1× slower.** ffmpeg itself consumed frames faster than WebCodecs (`encodeWait` −29 %, `flush` −94 %) — the loss is entirely the **descent**: `copyTo()` measured 1.43 ms in an isolated probe but **38.9 ms** inside the real loop (the probe hit an idle GPU; the loop forces a pipeline stall — see [Measurement hazards](#measurement-hazards)).

### M3 — the ceiling arm

To bound every "make the crossing cheaper" idea at once (removing the sandbox, shared memory, zero-copy IPC): descend every frame and **throw it away** — no IPC, no encoder, no muxer, no audio. Result: **40.5 fps**, against **44.0 fps** for WebCodecs *doing the whole export including writing the file*. The descent alone, with nothing behind it, loses to the complete shipping pipeline. Every architecture that routes frames through renderer CPU RAM is dead on this machine, and none of them had to be built.

### M4 — the layer bench

Rebuild the pipeline layer by layer, measure each addition (same project, 1080p60):

| layer | fps | ms/frame | Δ ms |
|---|---:|---:|---:|
| L0 — decode + encode only | **213** | 4.7 | — |
| L1 — + flat background, scale, webcam | 111 | 9.0 | **+4.3** |
| L2 — + wallpaper image | 75 | 13.3 | **+4.3** |
| L4 — + rounded corners | 68 | 14.7 | +1.4 |
| L5 — + drop shadow | 53 | 18.9 | **+4.2** |
| L6 — + circular webcam mask | 52 | 19.2 | +0.3 |
| L7 — + animated zoom | (see [L7 row](#the-l7-row-and-the-shadow-cache-2026-07-17)) | | |

**The full WebCodecs decode→encode loop runs at 213 fps** on this machine. The encoder was never slow.

### M5 — the composite-ceiling re-measurement (2026-07-17)

A second derivation, on `proj_a7468696` (2 assets, 2 clips, webcam; MP4/1080p/60/H.264; 1418 frames), three arms in one run, each adding one stage to the one above:

| arm | ms/frame | what it does |
|---|---:|---|
| `composite-ceiling` | **24.6** | decode + composite, nothing downstream |
| `readback-ceiling` | **24.6** | the same + a full `copyTo()` |
| `webcodecs` | 31.1 | the same + encode + mux + file |

**Adding the entire GPU→CPU descent moves the wall by 0.03 ms/frame.** The compositor is **79 %** of the export; the encoder is **4.5 %**.

### Gate G0 — passed 2026-07-17

The premise under test: a fence (`gl.finish()`) after compositing, before the `encodeWait` timer starts, collapses `encodeWait` if the wall is the compositor.

Reference machine, real bench harness, four arms interleaved, 2 runs each, effects `shadow,blur,radius`, 1080p60, 820 frames. Project: `proj_5b3ac6bc` ("Recording 15/07/2026 18:38:53") — **not** the record's `os_parity`, which was found destroyed by the [data-loss bug](#known-gaps). This project is heavier than the record's: two clips, both with a visible webcam track — absolute numbers are therefore not comparable with M1–M4; the arm-vs-arm attribution, which is all G0 claims, is.

| arm | wall | fps | spread | encodeWait total | fence total |
|---|---:|---:|---:|---:|---:|
| webcodecs-legacy | 83.3 s | 9.8 | 5 % | 58 305 ms | — |
| webcodecs-legacy-fence | 64.4 s | 12.8 | 8 % | **3 181 ms** | 44 538 ms |
| webcodecs | 56.6 s | 14.6 | 5 % | 32 368 ms | — |
| webcodecs-fence | 50.1 s | 16.4 | 9 % | **3 013 ms** | 28 199 ms |

Per frame (820 frames): legacy `encodeWait` 71.1 → **3.9 ms** (×18 collapse), the difference reappearing under `fence` (54.3 ms/frame); shipping compositor 39.5 → **3.7 ms** (×10.7), `fence` 34.4 ms/frame. `encode` itself is ~0.03 ms/frame.

**G0 confirmed.** `encodeWait` was billing the compositor's GPU execution; the encoder's own residual wait is ~3.7–3.9 ms/frame on this machine. The wall is the compositor — here even more so than M4 estimated, because this project composites a webcam bubble on every frame of both clips.

Two findings G0 did not set out to test:

- **The fenced arms are FASTER end-to-end** (legacy −23 %, shipping −11 %). Draining the GPU once per frame beats letting Chromium queue unboundedly — deep uncontrolled pipelining is actively harmful here. The "pipeline, don't await" rule needs the nuance: **bounded in-flight work, not maximal**.
- **The compositor changes are confirmed in-run**: legacy 9.8 → shipping 14.6 fps (+49 %) on a project whose per-frame webcam compositing the changes never touched.

### The L7 row and the shadow cache (2026-07-17)

Same machine, same harness, `--clip=4` (122 frames), 4 runs per arm plus one discarded warm-up, four arms interleaved. **Spread 2–4 %** — the run is valid. All arms fenced, so the compositor's cost is billed to `fence` and not to the encoder. Shadow is isolated by *pairs*: an arm's twin sets `shadowIntensity: 0`, because omitting the effect still renders the project's own.

| arm | camera | shadow | wall | ms/frame |
|---|---|---|---:|---:|
| webcodecs-fence | still | on | 4144 ms | 34.0 |
| webcodecs-fence-noshadow | still | off | 3990 ms | 32.7 |
| webcodecs-fence-zoom | moving | on | 5835 ms | 47.8 |
| webcodecs-fence-zoom-noshadow | moving | off | 4659 ms | 38.2 |

Shadow cache: **0.8 % miss** with a still camera (121 hits / 1 miss), **54.1 % miss** during the zoom (56 / 66) — byte-identical across all four runs, so the miss rate is a property of the timeline, not of the machine.

The arithmetic, per frame:

| item | cost |
|---|---:|
| shadow, cache HOLDING (still camera) | **1.3 ms** |
| shadow, cache MISSING (moving camera) | **16.7 ms** |
| everything else the zoom adds (motion-blur filter, transform) | ~10.1 ms |
| a still frame, all in | 34.0 ms |
| a moving frame, all in | ~59 ms |

So the shadow cache is doing exactly what it was built for — it takes the shadow to ~0 on still frames — and it cannot help on a moving one, by construction. On a moving frame the shadow alone costs half again as much as the *entire rest* of the compositor (16.7 vs 32.7 ms). It is the single largest per-frame item there.

#### What the 16.7 ms is

A cache miss is two stacked things: the three chained gaussians, and the full-frame Canvas2D plumbing feeding them (silhouette copy, `source-in` fill, filtered blit — 2 Mpx each). They have different fixes, so they were priced apart with a third arm that runs the whole miss path with the filter chain switched off (`openscreen.shadowNoFilter` — renders no shadow; diagnostic only). Both arms fenced, 122 frames, 66 of them missing the cache, two independent runs:

| arm | run A | run B |
|---|---:|---:|
| zoom + shadow | 3668 ms | 4086 ms |
| zoom + shadow, no gaussians | 2734 ms | 2964 ms |
| zoom, no shadow at all | 2513 ms | 2730 ms |
| **⇒ gaussians** | **934 ms** | **1122 ms** |
| **⇒ plumbing** | **221 ms** | **234 ms** |

**The gaussian chain is ~81 % of the miss** (~14.2 ms per moving frame, against ~3.3 ms of plumbing). Run B is VOID on its own spread gate (31 %; the machine had been benching continuously for ten minutes and was drifting) — but it is reported because the two runs agree on the *ratio* (4.2 : 1 and 4.8 : 1) while disagreeing on the absolute, which is exactly what interleaved arms under drift should do. **A 4 : 1 ratio does not turn over inside that noise.**

**So: touching less of the frame recovers ~3 ms; the fix has to be the filter.** The CSS `drop-shadow` is `feGaussianBlur` on SourceAlpha, and the SVG filter spec defines that blur, for the project's radii, as three successive box blurs of a specified width. Reimplementing that cascade in a shader is the same algorithm on a different device — not an approximation. Box blurs are separable and O(1) per pixel; this is the cheap case on a GPU.

That claim is falsifiable and must be falsified before it is built: the spike is a GPU pass rendering the same silhouette, pixel-diffed against the Canvas2D output. If they do not match, the claim is wrong. Skia's real path may not follow the spec's letter.

#### The moving-camera decision

The product question — "how much of a typical timeline has a MOVING camera" — is the user's, not the bench's. **Answered, 2026-07-17 (product owner): a moving camera is the norm.** Screen presentations carry zooms by nature; the webcam is commonly set to resize reactively *during* those zooms; and Full Camera animates the webcam across the whole stage.

### The standalone POC (`poc/`) — 2026-07-17

`poc/` — its own directory, its own server, no Electron, no app code, nothing imported from the existing compositor. Two real recordings (screen + webcam), one layout, animated: two eased zooms with a focus point, and a layout move where the webcam grows from a docked circle into a panel, its shape morphing through the same SDF. Decode and mux via mediabunny, composite in WGSL, out to a watchable mp4. The layout, the easings and the effects are written from zero — the point was to prove the paradigm reconstructs the product, not to reuse what exists.

**Measured by the product owner, on a visible window, interleaved A/B, one discarded warm-up round, 4-second exports at 1080p on an AMD RDNA-3 iGPU:**

| arm | cruise | spread | runs |
|---|---:|---:|---|
| optimised | **85.1 fps** | 6 % | 88.9 / 84.0 / 85.1 |
| naive | 46.3 fps | 35 % | 46.3 / 53.8 / 37.5 |

**+84 % — it roughly doubles.** Read honestly: the naive arm's 35 % spread makes the *size* loose (85.1 against its best run is +58 %, against its worst +127 %); the direction and the order of magnitude are not in doubt. The optimised arm is steady at 6 % because it does less work, so it has less to vary.

Against the shipping compositor (different project — the comparison is an order of magnitude, not a measurement): 29.5 fps on a still frame, ~17 fps while the camera moves. The POC is 3–5× that, and it does not slow down when the camera moves, because there is no cache to miss.

**85 fps at 1080p is past 60.** That is the preview-fluidity target, reachable on the *weakest* machine in the fleet, with room over.

The three changes that produced the 84 %:

- **The background was recomputing a constant.** 16 gradient evaluations per pixel per frame, 210 times, for an image that never changes. Baked into a texture once at init; the frame reads one texel. This is *not* the shadow cache in disguise, and the difference is the whole argument: a cache guesses its input has not changed and needs a key to find out. A constant has no input.
- **The shadow ran everywhere.** 12 taps on every pixel, including under the opaque video and far outside the rect where the answer is zero. Every tap lands within `spread` of the pixel, so the box grown by spread bounds where any tap can hit, and the box shrunk by spread bounds where all of them do — Minkowski sums with the tap disc, the same number by arithmetic rather than by twelve samples.
- **The frame was drawn as one fullscreen triangle with `if`s.** It paid for every pixel of every effect and threw most of it away. Now each element is a quad sized to its own rect: the rasterizer runs the fragment shader only where the element is and clips what leaves the stage, in fixed function, with no branch. A zoomed recording is 2.7× the stage — two thirds of it is off-screen and now costs nothing. Plus CPU culling from the rects the pure-function `evaluate` already produced: when the recording covers the stage (every zoom), the background and its shadow are not drawn at all; an off-stage webcam is not drawn at all.

The trail ends here: the native compositor replaced all of it.

## Measurement hazards

### A baseline you built yourself is not a control

The most expensive mistake in this record, and it passed every gate the harness has. An entry-point change measured **−17.2 %** against what was called "before" — three cycles, closing drift 0.9990, byte-identical output, MAD of 6 ms. Every check green. The "before" was **a variant of the same branch**, rebuilt from an incremental `dist/`. Measured again against `origin/main` built clean, the same change was worth **−0.1 %**, and the 3.9 s it claimed to remove turned out to be absent from the *shipped, unmodified* application too — 4208 ms in the morning, 481 ms in the evening, same binary, most likely memory pressure on an 8 GiB machine.

Two rules follow, and the second is the one that would have caught it:

- **The control comes from the base branch**, built clean (`rm -rf dist dist-electron`), never from a variant of the branch under test. Drift and output equality cannot detect this, because both legs are equally wrong.
- **Verify the two artefacts actually differ before measuring.** One attempt at this comparison packaged the *same* main-process bundle twice — identical content-hashed filename in both `.asar` — and dutifully reported "no difference" for twenty minutes of machine time. One `md5` would have caught it.

### An assertion that cannot fail is worse than none

An output-equality check once compared **nothing** for two whole experiments: the vendored ffmpeg never loaded, `2>/dev/null` swallowed the loader error, and `md5` returned `d41d8cd98f00b204…` — the hash of the empty string, identical on every arm, so every comparison "passed". Such a check has to refuse that specific hash and be exercised against a control file known to differ.

The same shape bit the renderer instrumentation twice over: `vite.config.ts` compiles with `drop_console: true`, so `console.*` probes are stripped from production bundles, and renderer console output does not reach stderr at all without `ELECTRON_ENABLE_LOGGING=1`. Two independent silences, each making the other look like the cause.

### Asynchronous GPU APIs

When code calls a draw function, the GPU hasn't drawn anything yet — the call just *queues* work and returns immediately. The work actually executes later, and its cost lands on **whichever operation first needs the result** (the "sync point"). Consequence: a timer around a draw call measures ~0 ms even if the draw costs 15 ms, and the 15 ms shows up in some *other* stage's timer. Three confident wrong conclusions in this project came from exactly this: the `render` timer (1.7 ms submission vs 14.5 ms execution), the pipe probe (489 MB/s "≈3 %" — frames materialised *outside* the loop), and the `copyTo` probe (1.43 ms idle vs 38.9 ms in-loop).

**Rule for any new benchmark in this project:** *what sync point am I including, and does the real loop include the same one?* If the probe does not force the work the real loop forces, it cannot price the cost of connecting the component.

The same trap produced three disguises of one wall in this pipeline: an `encodeWait` at "90 % of wall", a "readback" of 32 seconds, and a "descent" of 38.9 ms/frame. One wall, three names. **This retires "≈13 ms/frame of Chromium overhead on a path we do not control"**: it is our compositor, and we control all of it. Trust the ceiling arms, not `StageTimings`.

### Warm-up rounds, sustained vs burst regime

- **First export pays for shader compilation, decoder setup and JIT** (9.3 s vs 5.6/6.6/5.8 s for its own repeats) and lands on whichever arm ran first: a 60 % same-arm spread that voided two runs by itself. **One discarded warm-up per arm brings the spread to 2–4 %.**
- Battery and thermal drift has inverted conclusions on this hardware — up to 62 % spread on two earlier runs. Un-gated benchmarks on this hardware are noise.
- **A hidden tab is a throttled tab**, and Chromium escalates the longer it stays hidden. Same code, same machine, one session: 58.3 → 42.8 → 35.5 → 6.0 fps, and an A/B that reported 6.0 on *both* arms with a 401 % spread. The harness refuses to run when `document.hidden`. **Nothing measured from an agent-driven browser pane is admissible; the numbers in this document were taken by a human, on a visible window.**

### Clock-read placement

- A canvas in the document is presented every frame — 35 ms/frame of compositing an export never does. The render target is an OffscreenCanvas.
- `getSample(t)` per frame is a seek per frame: 122 ms/frame, three times everything else combined, on a long-GOP screen recording. Forward streams: 0.6 ms/frame.
- The harness leaked its GPU device, and six back-to-back runs decayed 19.9 → 8.6 → 7.5 fps during the very A/B meant to settle a question.

### Per-loop fps measured an empty loop, not throughput

`submit()` is non-blocking; encode is awaited only on backpressure. Under the pipeline the loop does not wait for the work — so a SLOWER composite blocks the loop LESS and reads FASTER. The naive POC arm reported 588 fps, 5× the optimised arm's, doing more work. Throughput is frames ÷ wall until they are actually composited, encoded and muxed (`finalize()` forces completion); that is the metric the harness now computes. The product owner caught this from the numbers alone.

The same artifact produced a first, larger encoder-pipelining "gain" (+205 %) that disappeared under the corrected throughput metric.

### Average fps is not cruise fps

The first frames of a 4-second export cost 358/113/28/350 ms — 10.3 ms/frame of drag, and the mean lands 26 % under the real rate. **Cruise = median of the last three quarters.**

### The instruments cost 17 %

`onSubmittedWorkDone()` per frame is a fence that forbids decode/composite/encode from overlapping; `mapAsync()` for the GPU timestamps is a sync per frame. Both are switchable, and the harness measures itself: instrumented 35.5 fps vs clean 42.8. The phase breakdown attributes; it does not price.

### Spread thresholds

- Same-arm spread above **10 %** declares the run VOID. The reference machine has voided runs at 31 % spread (B.1) and 35 % spread (naive POC arm) for real reasons; the run is still reported when the *ratio* survives the noise.
- A single 0 % spread is a warning sign, not reassurance. The 11.9 fps run above reported 0 % spread over two samples and did not survive 40 minutes later (22.2 fps).

### Bench-methodology traps

- `--effects` is per-session, not per-arm. Two effects A/B'd across two sessions is a cross-session comparison — the mistake this bench exists to prevent. Effects are now per-arm (`addEffects`), so an effect is A/B'd inside ONE interleaved run.
- The `zoom` effect injected `depth: "medium"`; `ZOOM_DEPTH_SCALES` keys on 1–6, so the lookup returned `undefined` and **the zoom never ran** — every previous zoom arm reported a clean number for an effect that did nothing. The injected region is now parsed through `zoomRegionSchema` — the pipeline's own contract.
- Saved projects carry no appearance at all (`shadowIntensity` defaults to 0), so whole effects never execute; "fixing" the shadow on a default project measures exactly zero. The `zoom` effect matters beyond its own cost: it is the only effect that changes geometry per frame, so it is what invalidates a geometry-keyed cache. **A parity test without it passes with a broken cache key**, because nothing ever asks the cache to invalidate.
- `app.getGPUFeatureStatus()` from a windowless script reports everything `disabled_software`. Probe with a real window.
- `new VideoFrame(canvas)` is lazy. Timing the constructor measures nothing.
- `-encoders` lists what was compiled in, not what the machine can run. A portable build lists nvenc/qsv/vaapi everywhere, whatever the machine holds. A one-frame smoke encode is the only way to settle it — and the unit tests passed *because the fixtures encoded the same wrong assumption as the code*.
- Electron cannot transfer an ArrayBuffer renderer→main. The transfer list takes `MessagePort[]`; transferring a buffer silently drops the whole message ([electron#34905](https://github.com/electron/electron/issues/34905)) — it works renderer→renderer.
- `Buffer.from(typedArray)` copies. Wrapping (`Buffer.from(buf.buffer, byteOffset, byteLength)`) measured +31 %.
- A stale `dist-electron` bundle runs the *previous* main process against the new renderer. It read as "export IPC not registered" once and as "the bench flag does nothing" once. The bench now refuses to run against one.
- A second instance of the same build quits silently: the lock keys on the `userData` path, so another dev build already running makes a launch exit 0 and report nothing. The installed app resolves the same `userData` path, so it conflicts too.

## What the numbers mean

> This is the conclusion the whole WebCodecs trail exists to establish, and it is why `crates/compositor/` was built. It holds on the shipped path too, in the same shape: heavy configs are composite-bound at ~84 % 3d-engine utilisation while the encoder ceiling sits far above at ~210 fps (see [What bounds it](#what-bounds-it)). The file references below are to code that has since been deleted.

### The wall is the compositor

```
compositing (L1→L6):        14.5 ms
encoder (h264_amf, alone):   6.1 ms
                            ───────
                            20.6 ms  →  48.5 fps
observed WebCodecs export:  20.7 ms  →  48.4 fps      ← the numbers close
```

Confirmed by the M5 re-measurement on a different project: `composite-ceiling` 24.6 ms, `readback-ceiling` 24.6 ms (the descent adds **0.03 ms/frame**), `webcodecs` 31.1 ms. The compositor is **79 %** of the export; the encoder is **4.5 %**.

**Why it hid:** `new VideoFrame(canvas)` is lazy and `encoder.encode()` is the first operation that forces the GPU/canvas work to finish (`src/lib/exporter/videoExporter.ts:477–519`). So the compositor's 14.5 ms was **billed to the encoder's timer**. The `render` timer (1.7 ms) measured *submission*, not execution.

### What the compositor was rebuilding per frame

| what it did | what the data was | wasted work | source | measured |
|---|---|---|---|---:|
| three chained `drop-shadow` over 2.07 Mpx of video, every frame | `drop-shadow` reads **only the alpha channel**. The video is opaque and masked by a rounded rect — its alpha *is* the rounded-rect silhouette. The result depends only on `(x, y, w, h, radius, intensity)`, not on a single video pixel. | the video pixels, 2.07 Mpx of them, blurred three times | `frameRenderer.ts:1045` (dup at `:533`) | **~30 ms/frame** (M2 + M5 re-measurement: **43.5 ms** isolated, spread 3–4 %) |
| the wallpaper — a static image — cleared, re-blurred (`blur(6px)`) and re-blitted every frame | it never changes; blur it once at init | 1418 re-blurs for an image loaded once | `frameRenderer.ts:1007–1017` | ~5 ms/frame (M5 re-measurement: **17.9 ms** isolated) |
| a `BlurFilter` that is **always zero** (all four writes to `.blur` in the export path set 0) sits permanently in `videoContainer.filters` | dead filter | forces Pixi into render-to-texture + a full-screen pass per filter, per frame; plus a GL texture is created and destroyed per frame | `frameRenderer.ts:235/238/240`, `:409–415` | the L1 +4.3 ms delta (zoom-blur cost the same data path) |
| the rounded-rect mask retessellated per frame | identical from frame to frame | `clear()` / `roundRect()` / `fill()` over the same geometry | `frameRenderer.ts:769–771` | the L4 +1.4 ms delta |

The radius change is ~free — it draws inside a pass that already exists (M5 re-measurement: radius 13.3 ms/frame isolated vs 17.9 ms/frame for blur, vs 43.5 ms/frame for shadow; the radius number is the cost of the pass, not the cost of the radius change).

### The structural conclusions that follow

- **(a) The frame is a pure function of `(document, t)`.** Extract `evaluate: (Document, t) → FrameState`, where `FrameState = { sourceTimes, rects, transforms, velocity, maskParams, shadowGeom, activeCaptions, annotations }`. CPU, microseconds, testable without a GPU. Parity lives here: preview and export call the *same* `evaluate`, so they cannot drift on layout, easing, timing, or reveal logic. (The geometry code already exists, smeared across `compositeLayout.ts`, `zoomTransform.ts`, `updateAnimationState` — this is an extraction, not a rewrite.)
- **(b) The compositor is tiny.** The full feature set compiles to: 4 textures (screen · webcam · background · glyph/annotation atlas), 1 uniform block (~200 bytes: rects, matrices, velocity, radii, shadow params, mask selector, reveal progress), 2 passes (P1: directional motion blur, only when `|velocity| > 0`; P2: composite, one draw call; P3: 3D rotation, folds into P2's vertex stage), caches (wallpaper 1×, shadow per-geometry, masks per-shape, caption rasters per-segment, cursor sprites 1×). Any 2015-class GPU runs this in **< 2 ms** at 1080p. Text is the one thing that stays CPU-rasterised (glyphs → offscreen → texture, cached per segment, raster only the caption's ~1920×200 rect).
- **(c) Only two seams matter.** With (a) at ~0 ms and (b) at ≤ 2 ms, the architecture is decided by two data handoffs: S1: decoded frame → compositor texture (decode → GPU); S2: composited target → encoder (GPU → encode). **Every measured disaster in this project happened at a seam.** The design rule: both seams stay on the GPU device and are crossed exactly once per frame. The web platform's S1 (`VideoFrame` → texture import) and S2 (`VideoFrame(canvas)` → `VideoEncoder`) are the designed fast paths and are what L0's 213 fps already includes.

## The fix, and what it bought

> The Canvas2D/Pixi compositor this rebuilt no longer exists. `crates/compositor/` replaced it on the MP4 path first, then on the GIF path, when GIF export moved to the native exporter and `src/lib/exporter/frameRenderer.ts` was deleted. The caches and the byte-identical parity gate below are history.

### The change

The compositor was rebuilt to classify by what invalidates a cache, not by layer:

| never | on geometry | every frame |
|---|---|---|
| wallpaper blur | drop shadow, rounded mask, video texture | video, cursor, webcam, annotations |

Concretely:

- Pre-blur wallpaper at init; per-frame draw = plain blit with `globalCompositeOperation='copy'` (`frameRenderer.ts:1007–1017`).
- Shadow: render the same 3-filter chain **once per geometry** onto a white rounded-rect silhouette, cache by `(rect, radius, intensity)`, per-frame = 2 `drawImage` (`:1045` and `:533`). The silhouette is taken from `videoCanvas`'s own alpha (`drawImage` + `source-in` over black), so nothing has to stay in sync as layout code evolves; the shadow output is `silhouette OVER shadow`, so drawing `videoCanvas` on top covers the silhouette exactly, **including the anti-aliased corners**.
- Delete the always-zero `BlurFilter`; attach `motionBlurFilter` only when `velocity > 0` (pattern: `pixiCursorRenderer.ts:568`) (`:235/238/240`).
- Reuse one GL texture, stop create/destroy per frame (pattern: `threeDPass.ts`) (`:409–415`).
- Rebuild mask only on layout change (`:769–771`).
- `clearRect(w,h)` before a `drawImage(w,h)` that covers the canvas is two full-frame passes where `globalCompositeOperation = "copy"` is one.

**Do not** replace the shadow with an SDF/`smoothstep` approximation: the cascaded falloff is exact-cached instead, because this codebase has already been burned twice by shadow-falloff/corner-AA approximations (see the comments in `threeDPass.ts`). The separately-falsifiable shadow-on-GPU spike (three successive box blurs in a shader, pixel-diffed against the Canvas2D output) is a separate item — see [Known gaps](#known-gaps).

### The measured delta

Within-run ratios only (this machine is not reproducible):

| run | before | after | ratio |
|---|---:|---:|---:|
| `composite-ceiling`, shadow+radius | 39.45 ms/frame | 20.22 | **1.95×** |
| `webcodecs`, blur+shadow+radius | 67 717 ms | 33 707 | **2.01×** |
| `webcodecs`, shadow+radius | 63 825 ms | 39 839 | **1.60×** |

**Output is byte-identical.** Same timeline, same encoder, old compositor vs new → the files are identical byte for byte, SSIM 1.000000 across all 1418 frames. Not a pixel moved.

Gate G0 measured the in-run effect: legacy 9.8 → shipping 14.6 fps (+49 %) on a project whose per-frame webcam compositing the changes never touched. The L7 row confirms the ceiling: compositor cache hits at 0.8 % miss on a still camera, so the shadow drops to ~1.3 ms/frame there.

## The WebCodecs bench (retired)

> Retired with the pipeline it measured. `src/bench/runBench.ts` is deleted and `npm run bench:export` is no longer a script in `package.json`; `scripts/bench-export.mjs` is deleted along with its runner. No harness replaces it in this tree. The design rules below — interleaved arms, spread gates, ratios-only, gated parity — are what any replacement has to keep, which is why they are recorded.

### Command

```bash
# retired — the runner this drove no longer exists
npm run bench:export -- --project=<id|title> --arms=webcodecs,native --runs=2 --effects=shadow,blur
```

`scripts/bench-export.mjs` + `src/bench/runBench.ts`. It **simulated nothing**: it opened the real editor window (same `webPreferences`, preload and sandbox), loaded a real saved project through the same bridge the editor uses, and called `exportAxcutDocument` — `ExportDialog`'s own entry point. Only React was skipped, so nothing rendered alongside the export.

It exists because driving this through the UI cost ~5 minutes a run and kept injecting confounds: one A/B ran with DevTools open on **one arm only**; another ran on a laptop at 5 % battery whose SoC budget drifted 26 % *between the two arms* — enough to invert the conclusion.

### Arms

Arms set `localStorage` flags read at runtime, so one app session measures every arm against one document: `webcodecs`, `native`, `*-legacy` (the pre-2026-07-17 compositor, for attribution), `composite-ceiling` (render only), `readback-ceiling` (render + `copyTo`, discard).

### Fixture

`--effects=shadow,blur,radius,zoom` patches an in-memory **copy** of the document; nothing reaches disk. Saved projects carry no appearance at all (`shadowIntensity` defaults to **0**), so whole effects never execute — "fixing" the shadow on a default project measures exactly zero. The `zoom` effect matters beyond its own cost: it is the only effect that changes geometry per frame, so it is what invalidates a geometry-keyed cache. **A parity test without it passes with a broken cache key**, because nothing ever asks the cache to invalidate.

### Parity is gated, not argued

Unit tests never look at a pixel. The `native*` arms write real files: export the same timeline through the same encoder with each compositor, then `cmp` and `ffmpeg -lavfi ssim`. Every compositor change above cleared it byte-for-byte. **"Obviously equivalent" is what this pipeline keeps punishing** — gate it.

### Ratios only

**Only within-run ratios transfer between machines, never absolute times.** Arms interleave (A, B, A, B), and the bench reports same-arm spread and declares itself VOID above 10 %. A stable measurement is not a true one — see [Measurement hazards](#measurement-hazards) for the full set of traps this bench exists to prevent.

## Rejected routes

### Tauri / a separate native core

**What it was.** OpenScreen, but on Tauri, with the compositor in a Rust core. **What the measurement said.** It is not Node vs Rust, and not Electron vs Tauri. Neither the language nor the shell forces the descent — **the browser engine does.** The compositor is Pixi/WebGL/Canvas2D inside Chromium's renderer, and Chromium exposes its GPU textures to nobody. Tauri's webview on Windows is Chromium (WebView2): composite in the webview under Tauri and you pay the identical descent. Zero descent requires the compositor to stop being a web canvas and become the project's own GPU code, owning the same device as the encoder. That is reachable **from Electron too** — an N-API addon, or a native sidecar. **The shell is a consequence, not a cause**; it earns its place on bundle size and memory, never on this measurement. What would actually force the shell question is the preview: once the compositor is native, the preview must come from it too, or the product ships two compositors and loses the parity that is its entire value. Hardware findings (measured 2026-07-17, bundled ffmpeg, reference laptop): GPU decode → GPU encode, no descent, no compositing = 234 fps; Vulkan is a dead end for the encoder here (the driver exposes `video_decode_queue` only, no encode queue; AMF refuses to initialise from a Vulkan device — *"not supported"*, explicitly); `scale_d3d11` fails to create its texture (`80070057`) on every format tried; d3d11 → OpenCL `hwmap` fails on NV12's UV plane. So **the ffmpeg CLI cannot express GPU-composite → GPU-encode on this hardware** — a limit of its filter plumbing, not of the GPU. **One-line reason not to re-propose:** the engine forces the descent, not the shell; the same engine runs under Tauri.

### Native ffmpeg encode driven from the renderer

**What it was.** M2 above: composite in the Chromium renderer, copy pixels to CPU, IPC to the main process, pipe into a bundled LGPL ffmpeg with the AMD hardware encoder. **What the measurement said.** **2.1× SLOWER end-to-end** (38.5 s → 80.8 s, spread 3–4 %). ffmpeg itself consumed frames faster than WebCodecs (`encodeWait` −29 %, `flush` −94 %) — but WebCodecs encodes straight off the GPU texture and never brings a frame to the CPU. The M3 ceiling arm bounds the related "sandbox: false, direct pipe" variant: with the crossing at exactly zero (frames descended then discarded: no IPC, no ffmpeg, no muxer) the pipeline still lost, **while WebCodecs was also writing the file**. It does not even remove the crossing — it swaps a structured clone (~390 MB/s) for a pipe write (~500 MB/s), ~1.2× on one leg, bought by giving up the sandbox that guards demux/decode of untrusted media. Phase-4 GPU BGRA→NV12 packing cannot rescue either: the descent measured 6.7 ms fixed + 3.9 ms/MB (257 MB/s marginal — a sync, not a copy), so NV12 halves it and still lands at parity at best. Worker + OffscreenCanvas buys UI responsiveness, not speed; the main thread was never the throughput limit. A previous attempt to keep the composited texture on the GPU side (`a31cf49` → reverted `e6cbb45`) was implemented, measured, reverted: it moved the work, left the synchronisation where it was. **One-line reason not to re-propose:** WebCodecs encodes straight off the GPU texture and never brings a frame to the CPU; adding a descent to a wall that was already there.

### Encoder pipelining

**What it was.** Keep the encoder queue full (queue depth ≥ 2) so the compositor and the encoder overlap, rather than awaiting each frame. **What the measurement said.** C.3 (2026-07-17, reference iGPU, corrected throughput metric, interleaved A/B, spread 7–11 %, so real): encoder queue depth 4 (buffered / pipelined) **49 fps**; encoder queue depth 1 (serialised, await each frame) **79 fps**. **Pipelining is 38 % SLOWER here, not faster.** The likely cause is that an integrated GPU shares one memory bus between the WebGPU compositor and the fixed-function H.264 encoder: overlapping them makes them contend for bandwidth, where serialising lets each have it in full per turn. A first, larger "gain" from pipelining — +205 % — was the empty-loop artifact (see [Measurement hazards](#measurement-hazards)), not real. The native twin on the D3D11 path confirms: 3d 84 % + codec 61 % = 145 % over the same window, so the GPU already pipelines the stages across frames on its own; a no-op SRV-cache trial that reduced CPU overhead moved neither bound. **One-line reason not to re-propose:** a loss on the target integrated GPU; default is serialise on iGPU, keep the pipeline path behind a `queueDepth` override for discrete-GPU machines (a discrete-GPU run is owed — see [Known gaps](#known-gaps)).

### Software VP9

**What it was.** `libvpx-vp9` software encode as a fallback for the absence of a hardware VP9 encoder. **What the measurement said.** Correct output, no hardware VP9 encoder on the target reference machine (the AMD iGPU encodes H.264 and HEVC, not VP9). It is the only VP9 path available on this hardware, but it is far too slow for either preview or export — the gap to the hardware H.264 path the product actually uses is several orders of magnitude, and no in-house benchmark number survives the question of what it would buy. **One-line reason not to re-propose:** with no hardware VP9 to fall back on, software VP9 cannot reach the frame rate the product requires.

## Known gaps

- **The split shaders were measured on one AMD iGPU.** [The export path section](#the-export-path--2026-10-02) reads the register counts on RADV for that one machine; an Intel iGPU and a discrete GPU are still owed.
- **The fixture media is not versioned, and its cursor track has no provenance entry.** `crates/fixture/fixture.json` documents the exact `-c copy` cuts for `screen.mp4` and `webcam.mp4`, but says nothing about `screen.cursor.json`, which the cursor config needs.
- **One bench fixture is still corrupt, from a bug since fixed.** Two concurrent saves used to be able to interleave and truncate a project file, which destroyed at least two real ones (a valid JSON prefix followed by the tail of a longer version). `proj_de6ffaaa` (`os_parity`) is still in that state — 4006 bytes, 3485 of them valid JSON — with a byte-exact backup beside it (`*.corrupt-backup-20260716`); recovery is mechanical (truncate to the 3485-byte prefix). The bug itself is gone: `DocumentService` now serialises saves through a per-project write queue and writes atomically (unique temp file → `fsync` → rename), which is why Gate G0 was run on `proj_5b3ac6bc` instead. The reference project for M1–M4 is `proj_a7468696`.
- **A discrete-GPU and Intel QSV run is owed** (G3). Every number in this record is from a single iGPU laptop. A hybrid-GPU laptop (Intel iGPU + NVIDIA dGPU; AMD APU + AMD dGPU) is the case that must be measured and adapter-pinned before any native number is trusted there: if decode, composite and encode land on **different** adapters, the single-device zero-copy assumption breaks and a cross-adapter copy through system RAM / PCIe is forced — a descent in disguise, reintroducing exactly the wall this architecture removes.
- **Shadow-on-GPU spike.** Reimplement the exact 3-pass cascade (the SVG `feGaussianBlur` for the project's radii) in a shader, pixel-diffed against the Canvas2D output. Falsifiable: if the GPU and Canvas2D outputs do not match, the claim is wrong. Skia's real path may not follow the spec's letter. The product call (2026-07-17) that a moving camera is the norm is what makes this the remaining lever on heavy timelines.
- **Software VP9 under any target hardware is not measured** — it is recorded as a refuted route, not as a benchmarked number.
- **The "moving camera is the norm" product call** is the product owner's standing answer, not a measurement. The L7 row's 0.8 % / 54.1 % cache-miss split is the bench's answer; the user's call is what determines what fraction of a typical timeline exercises the moving-camera path. The decision the call enables — the unified GPU-resident compositor — is recorded in [../architecture/decisions.md](../architecture/decisions.md).
- **The "average fps vs cruise fps" correction** lives in the harness, not in the bench UI: cruise = median of the last three quarters. The same metric is reported everywhere.
