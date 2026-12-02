# Recording architecture

Recording is a session coordinated by Electron and carried out by a native capture helper. The recorder and HUD live in `src/components/launch/` and `src/hooks/useScreenRecorder.ts`; the helper lives in `electron/native/pipewire-capture/`. The recorder falls back to Chromium's display-media APIs only when the helper binary is missing.

## Lifecycle

```mermaid
flowchart LR
    H[HUD] --> S[Pick source]
    S --> C[Countdown]
    C --> R[Capture]
    R --> T[Stop]
    T --> F[Files on disk]
    F --> E[Editor opens]
```

The HUD starts and controls a recording, and the countdown gives the user time to prepare. Where the ScreenCast portal owns the sources — every Wayland session, and an X11 session whose portal answers — there is no in-app source selector: the desktop's portal picker takes its place. It is raised before the countdown, not during it — the helper negotiates the portal, reports `source-selected`, and then waits for `record` on stdin while the app counts down. An X11 session with no ScreenCast portal is captured directly, and there the in-app source selector chooses a display or window (`electron/recording/linuxCaptureBackend.ts` decides which of the two a session gets). Electron resolves the output paths, starts the helper, and records cursor telemetry alongside media. Stop finalizes the media and session files; the resulting paths are passed to the editor as recording assets.

An agent does not go through this lifecycle. `openscreen mcp` records in a hidden
runner of its own process, with no HUD and no countdown, and turns the take into a
project there: see [mcp-server.md](mcp-server.md#the-media-tools). It cannot start,
stop or wait for a take made at the HUD.

## The HUD

`LaunchWindow` is the recording controller. Its control row exposes recording, pause, source, microphone, system-audio, webcam, cursor, settings, and stop/restart actions through the HUD controls. The HUD is never click-through: `setIgnoreMouseEvents` is a no-op on Linux, so the window takes every click inside its bounds — which is why its drag region sits on the grab handle rather than on the transparent root, and why on X11 the window hugs the bar and stays inside the work area. *Hide recording bar* hides the window instead of minimizing it, because a Wayland client cannot bring a minimized window back; the tray maps a new one.

Nothing keeps the HUD out of a capture: Linux has no content protection, and the portal offers no way to leave an app window out of a monitor capture. The tray icon is the reliable way to refocus OpenScreen or stop a recording when the HUD is hidden.

## Presenter camera preview

The HUD camera has a draggable rounded rectangular self-view with show/hide and three width choices.
It shows the complete camera frame at the shared recording stream’s aspect ratio, including when resized.
Its preview button is hidden when the camera is off. The preview shares
`useScreenRecorder`'s stream and stops with its owning HUD; it does not acquire another camera.
`useFloatingCameraPreview` publishes small JPEG frames to the auxiliary window, with bounded
payloads and one IPC request in flight. Audio preference broadcasts in the HUD preserve
its resolved camera selection so the preview does not blink when audio is toggled.

The portal has no API to exclude an app window from a monitor capture. Preview is available
while idle and during native **window** recordings. Before opening the portal, the controller
hides it; only a confirmed `window` source allows it to return. Monitor, virtual, unknown, and
browser-fallback takes keep it hidden, including after show/hide requests. The HUD hides
the preview toggle until recording ends. The camera sidecar
continues recording normally. Supporting a visible preview during full-monitor capture
would require compositor-specific exclusion support; this implementation does not claim it.

## Capture backends

| Session | Backend | Code | Produces |
| --- | --- | --- | --- |
| A ScreenCast portal answers (every Wayland session, X11 where one runs) | PipeWire capture helper (Rust + C shim) driving the xdg-desktop-portal ScreenCast interface | `electron/native/pipewire-capture/` and `electron/native-bridge/capture/linuxNativeCaptureSession.ts` | H.264 MP4 screen/window video, PipeWire system/microphone audio, and cursor telemetry from one portal session; webcam stays an Electron sidecar |
| X11 with no ScreenCast portal | The same helper, capturing the selected X11 display or window directly | the same, with `electron/recording/linuxCaptureBackend.ts` choosing the backend | The same files; cursor shape comes from XFixes and mouse buttons from XInput2 |

The division is an invariant: the native helper owns capture, timing, and encoding; Electron owns session orchestration, output-path selection, persistence, and editor handoff. When the helper binary is absent, the recorder falls back to the Electron `getDisplayMedia` path, which is the one case where Electron still owns the media.

## Helper contract

A native session is a child process boundary. Electron starts the helper with one structured JSON request and sends runtime commands on stdin; `stop` finalizes the output. The helper emits newline-delimited JSON events on stdout.

| Contract field or behavior | |
| --- | --- |
| Schema | `schemaVersion: 1` |
| Source identity | Through the portal, **none, and none is possible**: see below. A direct X11 take carries the selected display's rectangle or the window id |
| Video | FPS and optional bitrate; dimensions come from what the compositor negotiates |
| Audio | System and microphone flags; the microphone is matched by PipeWire `node.description`, not by Chromium device id |
| Webcam | Electron sidecar attached to the session |
| Output | `screenPath`, session manifest, and a `.cursor.json` sidecar |
| Runtime control | stdin `record`, pause, resume and stop; NDJSON events on stdout |

### Why the portal takes no source identity

`org.freedesktop.portal.ScreenCast.SelectSources` takes exactly `(session, cursor_mode, types, multiple, restore_token, persist_mode)`. There is no window id, monitor id, or node id a caller may supply, so the compositor's own picker is the only thing that can choose a source — the app cannot ask for one and cannot override the answer. The helper reports what it was given back on `stream-started` as `sourceKind` (`"monitor"`, `"window"` or `"virtual"`); that reply is the only knowledge the app ever has about what is being recorded, and an absent `sourceKind` means unknown, not "monitor".

Three consequences follow, and all three were once bugs:

- **The HUD shows no source button where the portal owns the sources.** An in-app picker cannot steer the portal, and the one that existed raised a *second* portal dialog of its own through `desktopCapturer.getSources()` whose grant was then discarded — which is why choosing a window there changed nothing.
- **No portal restore token is persisted.** Replaying one used to suppress the picker on later runs. Because a token is bound to the source it was minted for, an approved monitor came back on every subsequent recording and the picker — the only source chooser Wayland offers — never reappeared, so "record this window" recorded the whole screen. Answering the picker each time is the cost of being able to choose at all.
- **A window stream is a monitor stream with a crop, and the cursor has to be measured against the crop.** mutter never renegotiates the format for a window: it pins the stream to the window's monitor and carves the window out through `SPA_META_VideoCrop`, which can move on any buffer as the window does. The encoder already reads through that rect (`Capture::read_origin`), so the file holds the window — but the portal reports the pointer in *stream* pixels, measured from the monitor's corner. Normalising it against the stream's dimensions therefore described a rectangle the file does not show, and the overlay drew the cursor offset by the crop origin and scaled by the ratio of monitor to window, in every window recording. `Capture::content_rect` is the rect the file actually holds, and `emit_sample` is the one place that turns a pointer into a fraction of it.

### A capture can be larger than the encoder takes

Under fractional scaling mutter renders a window stream at the scale rounded up. On a 3840×2160 monitor at 150%, which is 2560×1440 logical, the monitor stream is 3840×2160 and a window stream is 5120×2880, so a maximised window arrives 5120×2832: larger than the monitor it is on. Measured on a Radeon RX 6800 XT, no H.264 encoder opens at that size. `h264_vaapi` and `h264_vulkan` open at 4096×4096 and refuse anything wider, and libopenh264 stops at level 5.2, 36 864 macroblocks (it opens at 4096×2304 and refuses 4096×2320). The recording ended at its first frame with `avcodec_open2: Invalid argument`, for any window wider than 4096 stream pixels, which at that scale is 2048 logical.

`Backend::encodable_size` (`encoder.rs`) fits the captured size inside the limits of one backend, keeping its shape, and returns it unchanged when it already fits, so a take that worked before is the size it was. The fit is per backend because the limits differ and a fit is a resample: a 3840×2560 monitor is past libopenh264's level and inside what the GPU takes, and it must not be softened for a rung that is never reached. `VideoEncoder` is therefore given the capture's size and opens each rung at that rung's fit; the dmabuf route, which is VAAPI only, asks for the same fit ahead of the encoder to size the importer's output.

Only the file's picture is scaled, by the `scale_vaapi` stage that already crops on the dmabuf route and by swscale on the CPU route. The crop, the read origin and `content_rect` stay in stream pixels, so the cursor lands where it did. The helper says so once, as a `capture-scaled` warning, and `capture-started` reports the file's size.

The 4096 ceiling is a constant and not a question put to the driver. It is the measured limit of one GPU and the usual one for hardware H.264; a driver with a lower ceiling still fails at `avcodec_open2`, now with the size in the message.

### A window is recorded with its shadow margin, and the helper says where the window is

For a window, mutter's `SPA_META_VideoCrop` is the window's *buffer* (`meta_window_actor_get_buffer_bounds`: the whole surface, at 0,0). A client that draws its own decorations, such as GTK or libadwaita, draws its drop shadow inside that buffer, around the visible geometry it declares through `xdg_surface.set_window_geometry`. mutter knows that geometry and puts nothing in the stream that carries it. It clears the stream buffer to transparent before painting the window, so the shadow arrives with alpha below 255 and the margin beyond it with alpha 0. H.264 has no alpha, so all of it encodes as black: a band around the window, 25 px on each side of a libadwaita window at 100%.

The helper reads the answer out of the alpha channel of the first frame, before the encoder is opened (`window_bounds.rs`). The first fully opaque pixel from each side, along three scan lines that have to agree, is the window's edge. A frame in shared memory is read where it lies. A dmabuf is read back through EGL, once (`shim::read_back`): the zero-copy route still never reads a frame back to encode it. Everything is a measurement that can come back empty and never a guess. A translucent window, a format without alpha or a frame with nothing painted yields no rectangle, and the take is what it was before; a readback that fails is the `window-bounds-unreadable` warning and nothing else.

The same frame answers a second question. Under fractional scaling the crop and the paint can disagree: over shared memory mutter 51.1 paints the surface at the scale rounded up and reports the crop at the fractional one, so at 150% the crop names the top-left three quarters of the window and at 125% less than two thirds. The paint is the truth and its extent is the alpha's extent, so `CropScale` reads every crop of the stream by the factor between the two, and the helper says so once (`window-crop-corrected`). The paint has to start within `SHADOW_RIM` of the crop's corner, because a shadow fades to exactly zero some way inside its surface: ten pixels for a libadwaita window painted at 2x.

The margin stays in the file. `capture-started` carries `windowRect`, the visible window as fractions of the recorded picture, which survive the scale-to-fit above and the rounding to even sizes. `LinuxNativeCaptureSession` validates it where it enters the app (`normalizeWindowRect`) and hands it on with the take: the `.session.json` manifest, `run.done` for `openscreen record`, and from there `asset.windowRect` in the document. How much of the margin shows is then each clip's ordinary crop; see [document-model.md](document-model.md#a-window-takes-margin).

Electron resolves devices and paths before launching the helper. A helper error is reported explicitly; the browser-capture fallback is taken only when the helper binary is missing.

The microphone is chosen by name. The id the renderer holds is Chromium's, an opaque per-origin hash that names nothing outside the renderer, and on a PipeWire system the device's label is the node's `node.description`: the helper matches on that (`resolve_microphone_node`), and a label it cannot place records the session's default source.

## Output files and sidecars

The helper writes its screen video as a fragmented MP4, about one fragment a second (`FRAGMENT_OPTIONS` in `electron/native/pipewire-capture/src/encoder.rs`). A plain MP4 has no index until the writer's final call emits `moov`, so a helper that is killed before that leaves every captured frame on disk and no way to read them. Fragmenting does not stop a failure, it stops the failure from destroying the recording: what a dead helper leaves is recovered by `electron/recording/nativeCaptureSalvage.ts`, which cuts a torn tail back to the last whole fragment. A take killed in its first second keeps nothing, since the `moov` is delayed to the first fragment.

A session writes a screen video and a `.session.json` manifest. The webcam is a separate file the Electron recorder writes beside it. Audio that the helper captures is encoded into its screen output.

The helper mixes system audio and the microphone into one AAC track (`AudioMix` in `electron/native/pipewire-capture/src/capture.rs`), and its emit cursor is data-driven: `AudioEncoder::next_pts` is a running count of the samples handed to the encoder, advanced only when a block is encoded, and `AudioMix::pump` returns early when no input has any. Nothing in that code makes a chunk go out for every chunk of real time — what does is the tap. System audio here is the default sink's MONITOR, and PipeWire keeps delivering its buffers whether or not anything is playing, silence included. So the count advances at real time for as long as the take runs and the cursor cannot stall. That is a property of the capture source and not of the timeline code, which is the thing to know before moving the audio off the sink monitor: a source that gates silence would stall the count, so a take that began in silence would put its first sound at timestamp zero and come out shorter than the video (#406). The anchor half is a decision rather than an accident — the first video frame sets the epoch and clears the audio rings at that instant ("video frame 0 is now, so audio sample 0 is now too"), which is what keeps the pre-roll captured while the portal picker was up, an interval with no upper bound, from shifting the whole track earlier; `cargo test` covers it. The tail is covered by `Capture::finish`, which drains the rings and flushes the AAC encoder before the video flush, so the file ends with the take rather than with the last sound in it. What a mid-take overflow costs is bounded the same way: the ring drops its oldest samples and owes back silence of exactly that length, so the encoder falling two seconds behind leaves a gap where it happened instead of pulling every later sound earlier for the rest of the recording, and it is reported as `audio-dropped`. `npm run test:pw-audio-timeline:linux` measures it end to end — a tone played at a known instant, then the audio track's length against the video track's in the same file. Before it, the whole record that any of this held was one sentence in a commit message: a live 29-second capture whose 18-second tone came back as 18 seconds of steady signal, with the two streams ending 62 ms apart (video 29.100 s, audio 29.162 s). That 62 ms is also why the script allows 250 ms between the tracks: they do not come out of a single writer session — the video track ends at the last `advance()` and the audio track at everything the rings still held, plus AAC's final padded block.

Cursor samples are persisted as cursor telemetry rather than baked into editable-overlay recordings. The loader resolves the sidecar at `<videoPath>.cursor.json` or through the recording links; see [cursor.md](cursor.md) for the telemetry format and rendering path.

## Known gaps

- Wayland can produce no usable frames on the `getDisplayMedia` fallback because Chromium initializes Vulkan against the Ozone Wayland backend. The PipeWire helper path is unaffected.
- The compositor's source picker appears on every portal recording. That is deliberate — see "Why the portal takes no source identity" — but it is an interruption, and there is currently no way to reuse a previous choice without also making it impossible to change.
- Holding a portal session across the countdown means the compositor's "screen is being shared" indicator is up before recording begins. That is honest — access really has been granted — but the user can click it to revoke, or close the window they picked. The helper's exit surfaces as a rejected `waitUntilSourceSelected`; the session is not yet subscribed to the portal's `Session::Closed` signal, so a revocation is reported as a failed start rather than a specific message.
- A window take is framed on a rectangle, and a window's corners are round. `windowRect` is measured at the middle of each side, so at no margin a clip still shows a wedge of the black band in each corner, about 13 px across for a libadwaita window at 100%. The editor's default Roundness covers it; at a Roundness of 0 it shows. Nothing is measured for a translucent window (no opaque edge to find), on a compositor that does not clear the stream buffer to transparent, or for a take recorded before the helper measured it: those keep their band, and the editor's Crop tool removes it. The rectangle is measured once, on the first frame, so a window resized during the take is still framed where it started.
- A window take in which the pointer never enters the window has no cursor data. This was observed in the v2.1.0-rc.1 pass (GNOME 46). In a 22.8 s take of a terminal window, the pointer went only to the top-bar tray icon and its *Stop Recording* item, never over the window. The take logged `cursorSamples: 0` and wrote no `.cursor.json`. The two screen takes of the same session logged 1867 and 464. `stop-native-linux-recording` writes no sidecar for a take without samples, so the editor shows no Cursor facet for it. No `no-cursor-metadata` warning was logged, so the cursor metadata block was negotiated; no valid cursor arrived in it. The explanation comes from reading the mutter 46.2 source, and is consistent with this take. In `meta_screen_cast_window_stream_src_set_cursor_metadata`, mutter writes `SPA_META_Cursor` into a window stream only while `meta_window_has_pointer()` holds, meaning the pointer's actor is inside the window's. Otherwise it clears the metadata (`id = 0`). A take with the pointer *inside* the window has not been observed yet. Per that code, mutter then reports the pointer relative to the window buffer, and `emit_sample` records it against the same rectangle the file shows. So the gap would come from the compositor, not from the mapping.
