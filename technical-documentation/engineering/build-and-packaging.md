# Build and packaging

OpenScreen builds its renderer, Electron main process, preload bridge, native helpers, and installers from the root npm scripts, `vite.config.ts`, `electron-builder.json5`, and the native projects under `electron/native/` and `crates/`. Nix provides a separate package and development shell.

## Commands

| Command | What it does |
|---|---|
| `vp dev` (`npm run dev`) | Starts Vite with the Electron plugin; builds and launches main/preload unless `NO_ELECTRON` is set. |
| `vp build` | Runs Vite only, with no type check. It produces `dist/` and `dist-electron/` but no installer. This is the Vite+ built-in, not the `build` script below. |
| `npm run build-vite` | Runs the type check (`vp check --no-fmt --no-lint`), then `vp build`. |
| `npm run build` (`vp run build`) | Runs the type check, Vite, then unrestricted `electron-builder`. This is the generic packaging command, but it does not build the native helpers. **Prefer `build:linux`** — see [Stale native artifacts](#stale-native-artifacts). |
| `npm run build:linux` | Fetches the FFmpeg SDK, builds the capture helper, `keytickd` and the compositor addon, fetches ONNX Runtime, checks TypeScript, runs Vite, then packages AppImage, Debian, pacman, and RPM artifacts without npm rebuild. Its explicit `--linux` target list overrides `linux.target` in `electron-builder.json5`, so a target added to the config alone is never built. |
| `vp run install:local` | Runs `scripts/install-local-linux.sh`: rebuilds the native binaries if the packaging guard refuses them, type-checks, builds, packs the pacman target alone and installs it over the local OpenScreen with `pacman -U`, stopping the running app only once the package exists. For a developer's own Arch machine: the package is checked against that machine's glibc, so it is not one to publish. Options follow the name (`--build-only`, `--native`, `--launch`, `-y`; `--help` lists them). |
| `npm run build:native:linux` | Uses Cargo and a C compiler to build the PipeWire capture helper, stages it with its own FFmpeg set under `electron/native/bin/linux-<arch>/`, and runs its non-interactive probe. |
| `npm run build:native:keytickd` | Uses Cargo to build the key timing service and stages it under `electron/native/bin/linux-<arch>/keytickd/`. |
| `npm run build:native:compositor:linux` | Uses Cargo and the shared FFmpeg SDK to build `compositor_view.node` and copy the FFmpeg libraries it links beside it. |
| `npm run build:whisper-binaries` | Runs the whisper.cpp CMake build and stages the speech-to-text executable plus ggml backend sidecars for the host. |
| `npm run fetch:ffmpeg:sdk` | Downloads the shared LGPL FFmpeg SDK the native builds link against, into `crates/thirdparty/ffmpeg-linux64-lgpl-shared`. |
| `npm run fetch:onnxruntime` | Downloads and stages the ONNX Runtime library the camera-background segmentation loads. |
| `nix build` | Builds the flake's default package with system Electron rather than electron-builder. |
| `nix develop` | Opens the Node/Electron/native-build/Playwright development shell defined by the flake. |

`vite.config.ts` uses `vite-plugin-electron` to compile `electron/main.ts` and `electron/preload.ts` into `dist-electron/` while Vite emits the renderer to `dist/`. The main `tsconfig.json` is strict, covers `src` and `electron`, and has `noEmit`; TypeScript is therefore a check while Vite performs emission. `build-vite` is the renderer/Electron-bundle build used when an installer is not needed, whereas `build` continues through electron-builder.

## AppImage updates

Packaging also requires `zsync` (`sudo apt-get install zsync`), which supplies `zsyncmake`. Each AppImage ships a `.zsync` sidecar for external tools such as AppImageUpdate, alongside the embedded blockmap and `latest-linux.yml` used by electron-updater.

`scripts/appimage-updates.cjs` fills the runtime's reserved `.upd_info` section without moving its appended filesystem. The `artifactBuildCompleted` hook removes the old blockmap, writes the update information, rebuilds the blockmap and replaces the artifact's update metadata **before** electron-builder schedules publication. It then generates `.zsync` from the final bytes; `afterAllArtifactBuild` includes that sidecar when publishing directly. Recheck the internal `appendBlockmap` helper and hook ordering when upgrading electron-builder from 26.15.3.

Stable builds use `gh-releases-zsync` with the upstream repository's `latest` channel. RCs still produce sidecars with explicit tagged download URLs, but leave external discovery empty: AppImageUpdate's `latest-all` can select a helper-only prerelease with no AppImage asset. RC updates continue through electron-updater.

## Native artifacts

A usable full package depends on generated artifacts that are not committed:

| Artifact | Build/staging path | Toolchain |
|---|---|---|
| PipeWire capture helper, its own FFmpeg set in `helper-ffmpeg/`, and the `ffmpeg` executable | `electron/native/bin/linux-<arch>/` | Rust (`cargo`), a C compiler, and the shared FFmpeg SDK from `fetch:ffmpeg:sdk` |
| `keytickd` key timing service | `electron/native/bin/linux-<arch>/keytickd/` | Rust |
| Whisper STT server and ggml/whisper backend libraries | `electron/native/bin/linux-<arch>/` | CMake plus host compiler; Vulkan SDK, CPU fallback, optional CUDA |
| Native compositor addon (wgpu) and the six FFmpeg libraries it links | `electron/native/bin/linux-<arch>/compositor_view.node` | Rust, libclang for bindgen, and the shared FFmpeg SDK |
| ONNX Runtime library | `electron/native/bin/linux-<arch>/` | Downloaded by `fetch:onnxruntime` from Microsoft's NuGet package. The package is a zip, so `unzip` must be installed |

Electron-builder copies the `electron/native/bin/linux-<arch>/` directory into each package. The compositor `.node` ships from inside that directory, beside the ffmpeg libraries it links against, and never travels through ASAR.

### The compositor addon must sit beside its ffmpeg libraries

The addon pulls in six ffmpeg libraries at `require()` time — `avcodec`, `avformat`, `avutil`, `swresample`, `swscale` and `avfilter`, the exact set `crates/compositor/build.rs` emits `cargo:rustc-link-lib` lines for. (`avfilter` is the newest of them: the speed-region time stretch runs through its `atempo` filter.) They are found by RUNPATH. glibc reads `LD_LIBRARY_PATH` once at process start, so no environment trick can work after Electron is already running; `scripts/build-linux-compositor-addon.mjs` therefore links the addon with `-rpath,$ORIGIN` and copies the six sonames next to it, which makes the `.node` self-contained wherever it is installed.

Those copies have every symbol renamed to `osff_*`, so the addon cannot bind to Chromium's bundled ffmpeg. The capture helper needs the unrenamed originals, which is what the `helper-ffmpeg/` subdirectory holds. `scripts/before-pack.cjs` refuses to package unless both sets are there.

`electron/native/bin/`, local native build directories, the compositor build output, models, and caches are gitignored. Rebuilding from a source checkout therefore requires the complete toolchain and third-party SDKs; running the generic `npm run build` alone does not manufacture missing native artifacts. Capture helper lookup and output conventions are documented in `electron/native/README.md`.

### Packages on a clean machine

1.9.1 fixed the symbol-version floor and shipped three sonames that nothing declared and nothing bundled: `libgbm.so.1` and `libasound.so.2`, needed by the Electron binary itself, so a clean Ubuntu 22.04 exited `127` before any window appeared; and `libgomp.so.1`, needed by all 32 ELFs of the STT stack, so the app started and only transcription died in `ld.so`.

The symbol-version guard could not have seen it. It checks how *new* the required symbols are, not whether the libraries carrying them are ever installed. And nothing else was watching: the `deb`/`rpm`/`pacman` `depends` lists are hand-written, and electron-builder passes fpm none of `--rpm-autoreq*`, so no package format derives its own requirements.

All three hid behind the same accident. Desktop metapackages pull every one of them, `libgomp1` only via `libfftw3-single3`, `libimagequant0` and `libsoxr0` — three peripheral media libraries no desktop actually needs. Every machine anyone tested on therefore had them.

The way to see this class of gap is to install a built package into a **bare container** of the target distro and run `ldd` over every ELF that ships: the build machine has more installed than the machines the package goes to, so a check that runs on it is not a check. The package names genuinely differ between distros. `libgomp.so.1` is `libgomp1` on Debian and `libgomp` on both Fedora and Arch, where it was split out of `gcc-libs` — a guess would have been wrong.

The AppImage declares nothing, so there is no `depends` list to get right. Its exposure is handled at the source, which is the layer to prefer anyway. Of the three sonames 1.9.2 chased, exactly one may be bundled, and `scripts/build-whisper-stt.sh` now does: `libgomp.so.1` is a self-contained runtime, it is absent from [the AppImage project's excludelist](https://github.com/AppImage/pkg2appimage/blob/master/excludelist), and the STT binaries already carry `RUNPATH=$ORIGIN:$ORIGIN/bin`, so a copy beside them is found before the system one — no `patchelf`, no `AppRun` wrapper. The other two are on that excludelist and say why: `libgbm.so.1` is "part of mesa" and speaks to the host's DRM stack, `libasound.so.2` loads the host's ALSA plugins and configuration. A bundled copy of either is worse than none.

**Which script does the copying is the interesting part.** It belongs to the build, not to packaging, because provenance is what makes the bundled copy correct: a published whisper build is made on `ubuntu-22.04`, the same floor `before-pack.cjs` enforces, so the library that ships comes from the same machine and the same glibc as the binaries that load it, and it travels with them. Copying it at packaging time instead would take it from whoever ran the build — and a 24.04 desktop's `libgomp` needs `GLIBC_2.38`, which the symbol-version guard then rejects, leaving a developer on a current distro unable to package at all.

That last consequence — a developer on a current distro unable to package at all — has a supported way out, because the alternative is that nobody on a current distro can test a packaging change at all. `OPENSCREEN_SYMBOL_FLOOR=host` swaps the pinned ceiling for what this machine's own `libc.so.6` and `libstdc++.so.6` *define*, read straight out of the libraries node is already running against, so there is no `ldconfig` to parse and no `binutils` to require.

```bash
OPENSCREEN_SYMBOL_FLOOR=host npm run build:linux
```

It relaxes the ceiling rather than removing the guard: a payload needing something even the host lacks still fails, and the parser assertion that keeps the scan honest runs either way. What it gives up is the distro-floor promise, which is the promise a local build is not making — so the build prints the ceiling it substituted and says not to publish the result. Any value other than `host` is an error rather than a silent enforce or a silent waive, and the variable is **refused outright when `CI` is set**: an escape hatch that can reach a published artifact is a hole. `scripts/before-pack.test.mjs` covers both refusals.

What remains host-supplied for the AppImage is the GTK/GLib/NSS stack, which no AppImage bundles — theme engines, GIO modules and pixbuf loaders all resolve against the host. `libvulkan.so.1` is already bundled at the AppImage root by electron-builder itself. For the Vulkan *driver*, which cannot be bundled, `d3d_linux::diagnose` names the Mesa package instead.

**One dependency class stays invisible to everything above**, and 1.9.3 adds it after #328: `xdg-desktop-portal`. Capture goes through it wherever it answers — on every Wayland session the helper has no other path — but a portal is a D-Bus service, so it appears in no `DT_NEEDED` entry and `ldd` will never name it however bare the container is. It hid behind the same metapackage accident as the three sonames, and it is now declared on `deb`, `rpm` and `pacman`. Declaring it is only half the fix: the frontend merely routes, and the ScreenCast implementation comes from a desktop-specific backend (`-gnome`, `-kde`, `-hyprland`, `-wlr`, `-gtk`) that no `depends` list here can choose without being wrong on half the machines. The other half is `portal.rs::portal_unavailable`, which names those backends in the error the user actually sees — the same answer `diagnose` gives for the Vulkan driver, and the only one that reaches the AppImage.

### Testing without the build machine's advantages

Every failure in this section shares one shape: **the machines we test on have more installed than the machines we ship to.** A developer box carries a full desktop and its metapackages; a build machine may carry a newer glibc than the distros the packages target. Nothing run on either can reveal an absence, so "it works here" is not evidence about anything, however many times it is repeated.

Three layers address it, and the order matters:

1. **Remove the dependency at the source.** A build made on the oldest supported distro cannot bind symbols the user does not have, and a runtime bundled beside the binary that loads it cannot be missing. This is the only layer that needs no testing at all, so prefer it whenever there is a choice.
2. **Prove it automatically.** Static analysis for absences that are known and enumerable: `before-pack.cjs` checks the payload and reads ELF symbol-version needs. It only ever knows about the mistakes already made.
3. **A bare container or a pristine VM of each target distro before a release.** The only layer that catches a failure nobody has thought of yet. Its entire value is what is *not* installed in it: never add a desktop metapackage or a toolchain, or it quietly becomes another machine that cannot tell you anything.

Expect the compositor to report its CPU backend there: a container or a VM has no real GPU, and lavapipe answering is correct, not a regression.

### Stale native artifacts

**Always package with `npm run build:linux`, not `npm run build`.**

`compositor_view.node` is gitignored, so it is whatever your last local Rust build produced. `npm run build` is the type check, `vp build`, the licence texts, then `electron-builder` — it never invokes `build:native:compositor:linux`. Only `build:linux` does. Two ways this bites:

- You edit `crates/compositor/`, then package with `npm run build`. The installer gets the addon from before your edit.
- You create a worktree. Git does not copy gitignored files, so the worktree has no addon until one is built or copied in — usually an old one from the main checkout.

A stale addon **fails silently rather than erroring**. Scene fields are `#[serde(default)]` on the Rust side, so an addon that predates a contract change does not reject the payload: it ignores the unknown key, takes the default, and falls back to older behaviour. Nothing appears in any log, and the symptom ("the feature does nothing") is indistinguishable from a TypeScript bug. This is not hypothetical — on 2026-07-27 a build shipped an addon three days older than the commit adding `cursorSprites`, custom cursor themes silently rendered as the built-in art, and the resulting investigation blamed the wrong layer entirely.

`scripts/before-pack.cjs` runs as electron-builder's `beforePack` hook and fails the build when the addon is older than `crates/compositor/src/`, `crates/compositor-view-napi/src/`, or either `Cargo.toml`. The fix it prints is:

```bash
npm run build:native:compositor:linux
```

The capture helper gets the same comparison, against `electron/native/pipewire-capture/`, and the fix it prints is `npm run build:native:linux`.

**It also asserts the payload is complete**, which is a stronger check than freshness. The hook reads `electron/native/bin/linux-<arch>/` — the directory `linux.extraResources` ships wholesale, so "present here" means "present in the installed app" — and refuses to package unless it holds all of:

| Required | Without it |
|---|---|
| `compositor_view.node` | preview and every export render nothing |
| `libavcodec/libavformat/libavutil/libavfilter/libswresample/libswscale.so.*` | the addon cannot load at all (`ld.so` error at `require()`) |
| `openscreen-pipewire-helper`, and `helper-ffmpeg/` | native screen capture and cursor recording are unavailable |
| `ffmpeg` | waveform peaks and transcription fail with "ffmpeg is missing" |
| `whisper-stt-server` | transcription and captions fail with a developer error shown to end users |
| `libggml*.so` | the helper dies in `ld.so` before `main()`; STT times out with no diagnostic |
| `libonnxruntime.so` | the camera-background control vanishes from the editor |

The check compares modification times, so `git checkout` (which restamps source files) can occasionally flag an addon that is genuinely fine. That trade is deliberate — a false alarm costs one rebuild, whereas a missed stale addon ships a broken installer. Run `node scripts/before-pack.cjs` on its own to see the verdict without packaging.

Diagnosing a suspected stale addon: serde embeds its field-name literals in the compiled binary, so `grep -c <newCamelCaseField> compositor_view.node` returning 0 means the binary predates that contract.

## ASAR layout and packaging optimization

`electron-builder.json5` configures package contents, file exclusions, and resource distribution. Several deliberate optimizations reduce installer payload size and eliminate redundant file copies.

### Node modules excluded from ASAR

All renderer application code and Electron main/preload entry points are pre-bundled by Vite into `dist/` and `dist-electron/`. The bundled main process relies solely on Node built-ins and `electron`. As a result, `node_modules/**` is excluded from `files` in `electron-builder.json5`, eliminating ~238 MB of redundant dependencies from `app.asar`.

### Asset deduplication and extraResources

Assets requiring direct filesystem access are distributed via `extraResources` rather than bundled inside `app.asar`:

- Dynamic scene assets (`wallpapers/`, `cursors/`) resolve via `ASSET_BASE_DIR` (`process.resourcesPath`) in the renderer and `sceneAssetBaseDirs()` in the main process.
- Background segmentation models (`dist/mediapipe/`) are placed in `resources/mediapipe/` for access by the segmentation worker.

These directories are excluded from `files` (`!dist/wallpapers/**`, `!dist/cursors/**`, `!dist/mediapipe/**`), avoiding ~17 MB of duplicate files inside the ASAR archive.

### Native addons ship outside ASAR

Native `.node` addons cannot be loaded directly from an ASAR archive. The native compositor addon (`compositor_view.node`) and ONNX Runtime libraries are colocated with their linked FFmpeg/shared libraries under `electron/native/bin/linux-<arch>/` and distributed via `extraResources`. Because no `.node` binary travels through `files`, `asarUnpack: ["**/*.node"]` is unnecessary.

### FFmpeg executable

`scripts/build-linux-pipewire-helper.mjs` stages the SDK's shared `ffmpeg` executable at `electron/native/bin/linux-<arch>/ffmpeg`, with its RUNPATH on `helper-ffmpeg/`. It is spawned at runtime by:
- `electron/media/audioPeaks.ts` (`getAudioPeaks`): waveform peak extraction for timeline audio.
- `electron/stt/extractAudio.ts`: 16 kHz mono WAV audio extraction for Whisper speech-to-text.
- `electron/media/extensionClip.ts`: silence padding generation for AI word extension clips.

### Locale pruning

Chromium packages ~55 locale `.pak` files, totaling over 20 MB of unneeded translations. OpenScreen is English-only, so `electronLanguages` is `["en-US"]`: that keeps `en-US.pak`, and `removeUnusedLanguagesIfNeeded` drops the rest.

### Documentation assets outside `public/`

Marketing and documentation assets (`demo.gif`, `preview*.png`) reside in `docs/assets/` rather than Vite's `public/` directory. This prevents Vite's dev server and build step from copying ~8 MB of documentation media into `dist/`.

Copies of the same three files also remain at their old `public/` paths, because external pages (directories, articles, awesome lists) hotlink `https://raw.githubusercontent.com/getopenscreen/openscreen/main/public/demo.gif` and friends, and moving them broke those images. Vite still copies them into `dist/`, so `electron-builder.json5` excludes `dist/demo.gif` and `dist/preview*.png` from the package. Reference `docs/assets/` from anything new; do not delete the `public/` copies.

`docs/assets/` is `export-ignore` in `.gitattributes`, so GitHub's source archives leave it out. Claude's plugin directory, which lists the plugin in `plugin/`, refuses a repository whose archive exceeds 50 MiB, and the duplicates were what pushed it over. If the archive grows past the limit again, measure it with `gh api repos/getopenscreen/openscreen/tarball/main | wc -c` and leave out more media that nothing builds from.

### Compression configuration

`electron-builder.json5` declares `compression: "normal"`. Setting `"maximum"` only increases build times for the AppImage target without meaningful size reductions.

## Packages and Nix

Electron-builder produces AppImage, `.deb`, `.pacman`, and `.rpm` targets. Each fpm target carries its own `depends` list, which *replaces* electron-builder's default rather than extending it; all three package formats therefore repeat that default verbatim before adding the Vulkan ICD (`mesa-vulkan-drivers`, `vulkan-swrast` on Arch) the native compositor needs. The RPM list also restores `libsecret`, which electron-builder includes in its `deb` default but omits from its `rpm` one, and which `safeStorage` needs to encrypt LLM credentials. The flake separately supports `x86_64-linux` and `aarch64-linux`, offers NixOS and Home Manager modules, and builds a wrapper around nixpkgs' system Electron. `nix/package.nix` runs Vite directly, installs `dist/`, `dist-electron/`, production npm dependencies, wallpapers, icons, and a desktop entry; it does not invoke electron-builder. The version comes from `package.json`; the npm dependency hash is refreshed by the release workflows in the same commit that bumps the version.

## Node and toolchain versions

`package.json#engines` and `.nvmrc` both pin Node.js `22.22.1`. The package manifest pins npm `10.9.4` through both `packageManager` and `engines.npm`. The Nix shell supplies Node 22.

TypeScript is `5.9.3`, Vite is `7.3.2`, Electron is `45.5.0`, and electron-builder is `26.8.1` in `package.json`. Native versions are controlled by their own toolchains and project files rather than a single repository-wide compiler version.
