# Native cursor diagnostics

These diagnostics inspect native cursor capture without requiring a complete record, edit, and export cycle. They run the capture helper by hand and read the cursor sidecar a take leaves, for checking samples, assets, hotspots and interaction events. The [cursor pipeline](../architecture/cursor.md) describes how the recorded data is rendered; this document focuses on the tools.

## Running the helper by hand

Build the capture helper when needed:

```bash
npm run build:native:linux
```

The build writes `electron/native/bin/linux-x64/openscreen-pipewire-helper` (or `linux-arm64`) and ends by running the non-interactive probe below.

Run it on a desktop session. **This raises the portal's source picker and streams until you stop it:**

```bash
OPENSCREEN_PIPEWIRE_DEBUG=1 electron/native/bin/linux-x64/openscreen-pipewire-helper '{"sampleIntervalMs":100}'
```

Pick a monitor in the dialog and move the mouse: `cursor-sample` lines with real coordinates should stream out. Type `stop` and press Enter, or Ctrl-D, to end it.

The helper prints newline-delimited JSON events on stdout: `ready`, `stream-started`, `cursor-sample`, `warning`, `error` and `debug`, each carrying `"schemaVersion": 1`. `ready` is emitted before the picker is raised, and `stream-started` marks the point where samples begin.

`OPENSCREEN_PIPEWIRE_DEBUG=1` additionally reports stream state transitions, the negotiated SPA buffer data type, the full list of metadata blocks that survived negotiation, and whether `SPA_META_Cursor` carries a sprite bitmap. Every line carries `timestampMs`, so a log shows how long the stream actually lived.

To exercise everything except the picker (dlopen, D-Bus, and the portal's cursor-mode check), run the probe:

```bash
electron/native/bin/linux-x64/openscreen-pipewire-helper '{"probeOnly":true}'
```

To run the app with a specific helper binary:

```bash
export OPENSCREEN_LINUX_CURSOR_HELPER_EXE=/path/to/openscreen-pipewire-helper
npm run dev
```

## Clicks

Wayland has no portal for mouse buttons, so the helper reads left-button presses from evdev (`/dev/input/event*`). A user with neither a udev `uaccess` rule for pointer devices nor membership in the `input` group has no readable device, and every sample's `interactionType` stays `"move"`. When a device is readable, the sample that coincides with a press is tagged `"click"`. `OPENSCREEN_DISABLE_CLICK_CAPTURE=1` turns the reading off entirely. On a direct X11 take the buttons come from XInput2 and need no access to `/dev/input`.

To inspect the click-bounce timing a sidecar's clicks produce, without opening the editor:

```bash
npm run inspect:cursor-click-bounce -- <video-or-cursor-json-path>
```

## Reading the sidecar

The cursor sidecar is stored beside the video as `<videoPath>.cursor.json`. A healthy native sidecar has `version: 2`, `provider: "native"`, a non-empty `assets` array, and `samples` with increasing `timeMs` values and normalized `cx`/`cy` positions. Native samples may reference an asset by `assetId`; the full bitmap is emitted once per unique asset. Click samples carry the interaction marker used by click-bounce rendering.

A position-only recording can legitimately report `provider: "none"` with an empty `assets` array. That means the helper delivered no cursor bitmap, or was unavailable; telemetry still supplies cursor position.

## What a healthy recording looks like

A sidecar should show non-zero sample and asset counts. In the preview, the cursor should remain attached to its hotspot while moving, switch assets when the system cursor changes, and remain within the captured surface when clipping is enabled.

For a full-path check, record a short clip, open it in the editor, and export it. Compare the preview and export around rapid cursor movement and clicks: both should use the same telemetry timing and cursor position, with click interaction visible when native click samples are present.

## Known limitations

- A window take in which the pointer never enters the window has no cursor data, and writes no sidecar: the compositor attaches the cursor to a window stream only while the window has the pointer. See [recording.md, Known gaps](../architecture/recording.md#known-gaps).
- Without read access to a pointer device, a Wayland take records no clicks: every sample is a move.
- A `no-cursor-metadata` warning means the stream negotiated without the cursor metadata block, so no cursor arrives in it.
