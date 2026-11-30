<p align="center">
  <img src="public/openscreen.png" alt="OpenScreen Logo" width="64" />
</p>

# <p align="center">OpenScreen</p>

<p align="center"><strong>A Linux desktop app for recording your screen and turning the result into polished product demos and walkthroughs.</strong></p>

<p align="center">
  <img src="docs/assets/demo.gif" alt="Editing a recording in OpenScreen: one click changes the background, a click's sound is switched off on the Clicks lane, and a stretch of the recorded cursor is drawn again by dragging its path on the preview" width="100%" />
</p>

This is a personal fork of [getopenscreen/openscreen](https://github.com/getopenscreen/openscreen). It runs on Linux only, on X11 and on Wayland, and has no published builds: it is built from source.

## Features

- Record one window or the whole screen, with the microphone and the system's sound.
- Webcam recorded as its own layer: picture-in-picture at eight positions, with size, shape, roundness, mirroring, crop, a blurred or removed background, and segments where the camera fills the frame.
- Zooms, planned automatically on the recorded clicks or placed by hand, with adjustable depth and position, a focus that can follow the cursor, and an optional 3D tilt or orbit.
- The pointer is recorded as data and drawn by the editor: size, smoothing, themes, click effects and click sounds. A stretch of its path can be drawn again by hand on the preview.
- Clicks and Keys lanes on the timeline show every click and key press of the take, and each one's sound can be switched off. Key press sounds come from the timing of the keys, never from which key was pressed.
- Captions transcribed on the device, with no upload, and an editable transcript you can cut the video from.
- Backgrounds: wallpapers, solid colours, gradients or your own image, with animation and blur. Padding, rounded corners, shadow, device frames and motion blur.
- Style presets: save a look and apply it to another project.
- On the timeline: trim, crop, speed changes, audio tracks and recorded voiceover, shader effects, and annotations (text with animation presets, arrows, images, blur).
- Customizable keyboard shortcuts.
- Export to MP4 or GIF in several aspect ratios and resolutions, rendered by a native compositor on the GPU (Vulkan), with a CPU fallback.

## Editing with your own AI agent

OpenScreen has no chat panel and takes no API key. Instead its executable serves an MCP server on stdio, which Claude Code, Codex, Cursor or any other MCP client starts for itself. Through it an agent records a take, edits the project (cuts, zooms, speed changes, annotations, camera framing, captions and their translation), looks at frames of the result and exports it. An edit to the project open in the editor appears there live and undoes with Ctrl+Z.

In Claude Code, where `<executable>` is the app's executable (`/opt/Openscreen/openscreen` after `vp run install:local`):

```bash
claude mcp add openscreen -- "<executable>" mcp
```

The skills in [`plugin/skills/`](plugin/skills) teach an agent to make a whole demo video with those tools: capture, motion, effects, sound, review and delivery.

## Command-line interface

The same executable is a CLI for scripts and agents: record the screen, edit the `.openscreen` project as JSON, and render an MP4 or a GIF with the editor's own export, with no window and NDJSON output under `--json`.

```bash
openscreen record --duration 20 --project demo.openscreen --json
openscreen export demo.openscreen -o demo.mp4 --json
```

From a source checkout, `npm run cli -- <command>` runs the same commands. See the [CLI reference](docs/cli.md).

## Building from source

The toolchain is [Vite+](https://viteplus.dev/guide/) (`vp`, or `npx vp` without the global CLI) on Node 22 and npm.

```bash
vp install             # dependencies
vp dev                 # dev build: Vite and the Electron window
vp run install:local   # Arch: build a pacman package and install it
```

The native helpers are separate Rust binaries with their own build scripts. [Build and packaging](technical-documentation/engineering/build-and-packaging.md) covers them, and [`technical-documentation/`](technical-documentation/README.md) the architecture.

## License

[MIT](./LICENSE).
