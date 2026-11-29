// electron-builder beforePack hook: refuse to package a compositor addon that is older than its
// Rust sources.
//
// `compositor_view.node` is an untracked build artifact, and plain `npm run build` does NOT rebuild
// it (only `build:linux` runs `build:native:compositor:linux`). So a bare `npm run build` — or a
// fresh worktree that inherited a copy from the main checkout — happily ships a `.node` built from
// whatever the sources looked like days ago.
//
// That failure is silent, which is what makes it worth a hard error. Scene fields the app sends are
// `#[serde(default)]` on the Rust side, so an addon predating a contract change does not reject the
// payload: it ignores the unknown key, takes the default, and falls back to older art. The feature
// simply does nothing, with no error in any log — it reads exactly like a bug in the TypeScript, and
// it has already cost one full false-trail investigation (custom cursor themes, 2026-07-27, where
// the shipped addon was 3 days older than the commit adding `cursorSprites`).
//
// ponytail: mtime comparison, not content hashing. A `git checkout` restamps source mtimes, so this
// can fire when the addon is actually fine. That trade is deliberate — the false positive costs one
// rebuild, the false negative ships a broken installer. Switch to hashing the sources into a stamp
// file next to the `.node` if branch-switching makes the noise annoying.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

// Everything the addon is compiled from. The shaders live under src/, so they are covered.
const SOURCE_PATHS = [
	"crates/compositor/src",
	"crates/compositor-view-napi/src",
	"crates/Cargo.toml",
	"crates/compositor/Cargo.toml",
	"crates/compositor-view-napi/Cargo.toml",
].map((p) => path.join(ROOT, p));

const FIX_LINUX =
	"Rebuild it with:\n\n    npm run build:native:compositor:linux\n\nor use `npm run build:linux`, which does that for you.";

const FIX_LINUX_HELPER =
	"Rebuild it with:\n\n    npm run build:native:linux\n\nor use `npm run build:linux`, which does that for you.";

/** Everything the PipeWire capture helper is compiled from. */
const HELPER_SOURCE_PATHS = [
	"electron/native/pipewire-capture/src",
	"electron/native/pipewire-capture/csrc",
	"electron/native/pipewire-capture/build.rs",
	"electron/native/pipewire-capture/Cargo.toml",
].map((p) => path.join(ROOT, p));

/**
 * Everything that has to be inside `electron/native/bin/linux-<arch>/` for the package to
 * work, keyed by what breaks when it is absent. A package built without one of these
 * ships silently — the preview and the export come up dead, with nothing in any log to
 * say why. That is precisely the failure mode the staleness check below was written to
 * prevent.
 *
 * `linux.extraResources` ships this directory wholesale (`filter: ["linux-*​/**"]`),
 * so "present here" is the same thing as "present in the installed app".
 *
 * Note the two ffmpeg sets, which is why `helper-ffmpeg/` is required separately below:
 * the `.so` files sitting directly in this directory are the compositor's copies,
 * with every symbol renamed to `osff_*` so the addon cannot bind to Chromium's
 * bundled ffmpeg. The helper needs the *unrenamed* originals, which is what the
 * `helper-ffmpeg/` subdirectory holds.
 */
const LINUX_REQUIRED = [
	// L'effet de fond de caméra est le seul dont la présence dépend d'un binaire optionnel, et
	// son absence ne casse RIEN de visible : `Segmenter::load` refuse, le compositeur dessine la
	// webcam telle quelle, et le contrôle disparaît de l'éditeur. Un paquet livré sans elle est
	// donc silencieusement amputé — la panne exacte que cette garde existe pour attraper, et
	// celle qu'aucun test ne peut voir puisque tout se dégrade proprement.
	{
		match: (name) => name === "libonnxruntime.so",
		what: "the ONNX Runtime library the camera-background segmentation loads",
		breaks: "the camera-background control vanishes from the editor and every effect is a no-op",
		fix: "Stage it with:\n\n    npm run fetch:onnxruntime",
	},
	{
		match: (name) => name === "compositor_view.node",
		what: "the wgpu/Vulkan compositor addon",
		breaks: "the preview renders nothing and every export falls back to the no-op compositor",
		fix: FIX_LINUX,
	},
	// Une exigence par famille, plutôt qu'`atLeast: 5` sur une regex combinée. Le
	// compte total était satisfait par cinq copies versionnées d'une même
	// bibliothèque — libavcodec.so.58 à .62 laissées par un build précédent —
	// pendant qu'une autre manquait. Le paquet passait alors la garde et le
	// compositeur ne chargeait pas : exactement le mode de panne que cette garde
	// existe pour attraper.
	...["avcodec", "avformat", "avutil", "swresample", "swscale", "avfilter"].map((library) => ({
		match: (name) => new RegExp(`^lib${library}\\.so\\.\\d+$`).test(name),
		what: `the symbol-renamed lib${library} shared object the compositor links`,
		breaks: "the compositor addon cannot be loaded at all (ld.so error at require())",
		fix: FIX_LINUX,
	})),
	{
		match: (name) => name === "openscreen-pipewire-helper",
		what: "the PipeWire screen-capture helper",
		breaks: "Wayland capture is unavailable and cursor recording throws",
		fix: FIX_LINUX_HELPER,
	},
	{
		match: (name) => name === "ffmpeg",
		what: "the LGPL ffmpeg CLI (spawned for waveform peaks and STT audio extraction)",
		breaks: 'transcription fails in the editor, over MCP and in the CLI with "ffmpeg is missing"',
		fix: `${FIX_LINUX_HELPER}\n\nwhich stages the SDK's shared ffmpeg beside helper-ffmpeg/.`,
	},
	{
		match: (name) => name === "whisper-stt-server",
		what: "the whisper.cpp STT helper",
		breaks: "transcription and captions fail with a developer error shown to end users",
		fix: "Build it with:\n\n    npm run build:whisper-binaries",
	},
	{
		match: (name) => /^libggml.*\.so(\.\d+)*$/.test(name),
		what: "the ggml backend shared objects the STT helper links",
		breaks: "whisper-stt-server dies in ld.so before main(), so STT times out with no diagnostic",
		fix: "Build it with:\n\n    npm run build:whisper-binaries",
		atLeast: 1,
	},
];

/** electron-builder passes `context.arch` as a numeric enum; map it to our directory tag. */
function archTagFor(context) {
	const BY_INDEX = { 0: "ia32", 1: "x64", 2: "armv7l", 3: "arm64", 4: "universal" };
	const name = BY_INDEX[context?.arch];
	return name && name !== "universal" ? name : process.arch;
}

/**
 * The arch-tagged directory under electron/native/bin/ is what extraResources ships, so a
 * missing entry here is a missing entry in the installed app.
 */
function checkNativePayload({ dir, required, emptyDirFix }) {
	if (!fs.existsSync(dir)) {
		throw new Error(
			`Refusing to package: ${path.relative(ROOT, dir)} does not exist, so the package would ` +
				"ship with no native modules at all.\n\n" +
				emptyDirFix,
		);
	}

	const present = fs.readdirSync(dir);
	const missing = required.filter(
		(req) => present.filter((name) => req.match(name)).length < (req.atLeast ?? 1),
	);
	if (missing.length === 0) {
		return;
	}

	const detail = missing
		.map(
			(req) =>
				`  - ${req.what}\n      without it: ${req.breaks}\n      ${req.fix.replace(/\n+/g, " ")}`,
		)
		.join("\n");
	throw new Error(
		"Refusing to package an incomplete Linux payload.\n\n" +
			`  looked in: ${path.relative(ROOT, dir)}\n\n` +
			`Missing:\n${detail}\n\n` +
			"Every one of these fails silently or as an unactionable timeout in the installed\n" +
			"app, which is why this is a hard error at pack time rather than a warning.",
	);
}

function checkLinuxNativePayload(context) {
	const dir = path.join(ROOT, "electron", "native", "bin", `linux-${archTagFor(context)}`);
	checkNativePayload({
		dir,
		required: LINUX_REQUIRED,
		emptyDirFix: `${FIX_LINUX}\n\nThe capture helper and the STT helper are separate builds — see\ntechnical-documentation/engineering/build-and-packaging.md.`,
	});

	// Checked apart from LINUX_REQUIRED because "something named ffmpeg exists" is not the
	// property that matters — it has to be a directory holding the *unrenamed* libraries.
	// An empty one, or the wrong kind of entry, passes a name match and still ships a
	// helper that cannot start.
	const helperFfmpeg = path.join(dir, "helper-ffmpeg");
	const isDir = fs.existsSync(helperFfmpeg) && fs.statSync(helperFfmpeg).isDirectory();
	if (fs.existsSync(helperFfmpeg) && !isDir) {
		throw new Error(
			`Refusing to package: ${path.relative(ROOT, helperFfmpeg)} is a file, not a directory.\n\n` +
				"It should hold the PipeWire helper's unrenamed ffmpeg shared objects.\n" +
				"Delete it and re-run:\n\n    npm run build:native:linux",
		);
	}
	const libs = isDir
		? fs.readdirSync(helperFfmpeg).filter((name) => /^lib(av|sw)\w+\.so\.\d+$/.test(name))
		: [];
	if (libs.length === 0) {
		throw new Error(
			"Refusing to package an incomplete Linux payload.\n\n" +
				`  looked in: ${path.relative(ROOT, helperFfmpeg)}\n\n` +
				"Missing:\n  - the PipeWire helper's own ffmpeg shared objects\n" +
				"      without it: openscreen-pipewire-helper dies in ld.so, so capture never starts\n" +
				`      ${FIX_LINUX_HELPER.replace(/\n+/g, " ")}\n\n` +
				"These are deliberately not the copies one level up: those have every symbol\n" +
				"renamed to `osff_*` for the compositor addon, and the helper needs the originals.",
		);
	}

	checkLinuxSymbolVersionFloor(dir);
}

/**
 * The highest versioned symbol a shipped ELF may require, per version prefix.
 *
 * The failure a completeness check cannot see: the linker binds each symbol to the
 * newest version the BUILD machine offers, so the build image silently decides the
 * oldest distro the packages run on.
 * It works on every developer machine and in CI by construction, and only the target
 * distro tells the truth.
 *
 * Nothing in the source asks for any of it. Built on ubuntu-latest (24.04) the payload
 * needed GLIBC_2.38 for four `__isoc23_strto*` — glibc 2.38's C23 redirect of `strtol`
 * — GLIBCXX_3.4.32 for `_ZSt21ios_base_library_initv`, which GCC 13.2+ emits into every
 * translation unit that includes <iostream>, and GLIBC_2.35 for one `hypotf`, a symbol
 * that has existed since 2.2.5 and whose newest version Rust's f32::hypot simply took.
 *
 * That shipped: on Ubuntu 22.04, Debian 12 and RHEL 9, whisper-stt-server and the ggml
 * backends died in ld.so before main() (transcription and captions fail with a developer
 * error), and on RHEL 9 compositor_view.node failed require() as well (no preview, and
 * every export falls back to the no-op compositor). The app still LAUNCHES on all of
 * them — Electron itself only needs 2.25 — so it reads as a broken app rather than a
 * broken package, and nothing in any log says otherwise. No package format catches it
 * either: the deb/rpm/pacman `depends` lists are hand-written in electron-builder.json5,
 * and electron-builder passes fpm none of --rpm-autoreq*, so not even dnf generates the
 * `libc.so.6(GLIBC_2.38)` requirement that would have refused the install.
 *
 * The ceiling is what the OLDEST distro the README claims actually provides. Ubuntu
 * 22.04 is the binding one — glibc 2.35, libstdc++6 from GCC 12 — against Debian 12's
 * 2.36 with the same libstdc++. Raising any of these is a decision to drop a distro
 * from the README, not a build detail; a build meant for publishing has to be made
 * on that distro.
 */
const MAX_SYMBOL_VERSION = { GLIBC: "2.35", GLIBCXX: "3.4.30", CXXABI: "1.3.13" };

/**
 * The one supported way past the ceiling, for the one case it does not fit: a developer
 * on a distro newer than the floor, building a package for their own machine.
 *
 * Without it there is no way to get a .deb out of a working tree on, say, Ubuntu 24.04.
 * `npm run build:whisper-binaries` links whisper/ggml against the host's glibc, so the
 * guard refuses every local build and the only recourse is to push and wait for CI.
 * That is a real cost — it means nobody can test a packaging change without a round
 * trip — and it is what this exists to remove.
 *
 * `host` does NOT disable the check. It swaps the pinned ceiling for what this machine
 * actually provides, so a payload needing something even the host lacks still fails.
 * The guard keeps catching genuinely broken builds; it just stops pretending the
 * developer is on Ubuntu 22.04. What it gives up is the distro-floor promise, which is
 * exactly the promise a local build is not making.
 *
 * Refused outright under CI: an escape hatch that can reach a published artifact is not
 * an escape hatch, it is a hole. The runners are pinned to the floor, so they never
 * need it, and a release built with it set would be the bug this whole file prevents.
 */
const SYMBOL_FLOOR_MODE = process.env.OPENSCREEN_SYMBOL_FLOOR ?? "";

/** Dotted numeric compare, so 3.4.9 < 3.4.30 and 2.4 < 2.38 rather than by string. */
function compareVersions(a, b) {
	const left = a.split(".").map(Number);
	const right = b.split(".").map(Number);
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0);
	}
	return 0;
}

/**
 * The highest version an ELF needs per prefix, as `{ GLIBC: "2.38", GLIBCXX: "3.4.32" }`.
 *
 * Reads `.gnu.version_r` (the version NEEDS) and deliberately not `.gnu.version_d` (the
 * version DEFINITIONS): libc and libstdc++ define every version they ever shipped, so
 * reading definitions would report a bundled library as needing itself. Parsed here
 * rather than shelled out to readelf because binutils is not installed on every machine
 * that packages this.
 *
 * 64-bit little-endian only, which is every arch this ships (x86_64, aarch64).
 */
function neededSymbolVersions(file) {
	const b = fs.readFileSync(file);
	if (b.readUInt32BE(0) !== 0x7f454c46) throw new Error(`${file} is not an ELF binary`);
	if (b[4] !== 2 || b[5] !== 1) throw new Error(`${file} is not 64-bit little-endian ELF`);

	const shoff = Number(b.readBigUInt64LE(0x28));
	const shentsize = b.readUInt16LE(0x3a);
	const SHT_GNU_VERNEED = 0x6ffffffe;

	let section;
	for (let i = 0; i < b.readUInt16LE(0x3c); i++) {
		const sh = shoff + i * shentsize;
		if (b.readUInt32LE(sh + 4) !== SHT_GNU_VERNEED) continue;
		// sh_info is the Verneed count; sh_link is the string table these names live in.
		const strtabHeader = shoff + b.readUInt32LE(sh + 0x28) * shentsize;
		section = {
			offset: Number(b.readBigUInt64LE(sh + 0x18)),
			count: b.readUInt32LE(sh + 0x2c),
			strtab: Number(b.readBigUInt64LE(strtabHeader + 0x18)),
		};
		break;
	}
	// No such section means the binary needs no versioned symbols at all — legitimate
	// for a fully static one, and nothing to check either way.
	if (!section) return {};

	const nameAt = (at) =>
		b.subarray(section.strtab + at, b.indexOf(0, section.strtab + at)).toString("latin1");

	const highest = {};
	let verneed = section.offset;
	for (let i = 0; i < section.count; i++) {
		let vernaux = verneed + b.readUInt32LE(verneed + 8);
		for (let j = 0; j < b.readUInt16LE(verneed + 2); j++) {
			// "GLIBC_2.38" -> prefix GLIBC, version 2.38. Anything not shaped like that
			// (there is none in practice) is skipped rather than guessed at.
			const [, prefix, version] =
				/^(.+)_(\d+(?:\.\d+)*)$/.exec(nameAt(b.readUInt32LE(vernaux + 8))) ?? [];
			if (prefix && (!highest[prefix] || compareVersions(version, highest[prefix]) > 0)) {
				highest[prefix] = version;
			}
			vernaux += b.readUInt32LE(vernaux + 12);
		}
		verneed += b.readUInt32LE(verneed + 12);
	}
	return highest;
}

/**
 * The mirror of neededSymbolVersions: what a library DEFINES (SHT_GNU_VERDEF) rather
 * than what it asks for. Only used to read the host's own ceiling — a payload binary
 * defines nothing interesting.
 *
 * Same hand-rolled parse as above, and for the same reason: this file already refuses
 * to shell out to readelf, so that a missing binutils cannot turn the guard off.
 */
function definedSymbolVersions(file) {
	const b = fs.readFileSync(file);
	if (b.readUInt32BE(0) !== 0x7f454c46) throw new Error(`${file} is not an ELF binary`);
	if (b[4] !== 2 || b[5] !== 1) throw new Error(`${file} is not 64-bit little-endian ELF`);

	const shoff = Number(b.readBigUInt64LE(0x28));
	const shentsize = b.readUInt16LE(0x3a);
	const SHT_GNU_VERDEF = 0x6ffffffd;

	let section;
	for (let i = 0; i < b.readUInt16LE(0x3c); i++) {
		const sh = shoff + i * shentsize;
		if (b.readUInt32LE(sh + 4) !== SHT_GNU_VERDEF) continue;
		// sh_info is the Verdef count; sh_link is the string table these names live in.
		const strtabHeader = shoff + b.readUInt32LE(sh + 0x28) * shentsize;
		section = {
			offset: Number(b.readBigUInt64LE(sh + 0x18)),
			count: b.readUInt32LE(sh + 0x2c),
			strtab: Number(b.readBigUInt64LE(strtabHeader + 0x18)),
		};
		break;
	}
	if (!section) return {};

	const nameAt = (at) =>
		b.subarray(section.strtab + at, b.indexOf(0, section.strtab + at)).toString("latin1");

	const highest = {};
	let verdef = section.offset;
	for (let i = 0; i < section.count; i++) {
		// Verdef: vd_version(2) vd_flags(2) vd_ndx(2) vd_cnt(2) vd_hash(4) vd_aux(4) vd_next(4)
		let verdaux = verdef + b.readUInt32LE(verdef + 12);
		for (let j = 0; j < b.readUInt16LE(verdef + 6); j++) {
			// Verdaux: vda_name(4) vda_next(4). The first entry of the first Verdef is the
			// soname rather than a version, and it simply does not match the pattern.
			const [, prefix, version] =
				/^(.+)_(\d+(?:\.\d+)*)$/.exec(nameAt(b.readUInt32LE(verdaux))) ?? [];
			if (prefix && (!highest[prefix] || compareVersions(version, highest[prefix]) > 0)) {
				highest[prefix] = version;
			}
			verdaux += b.readUInt32LE(verdaux + 4);
		}
		verdef += b.readUInt32LE(verdef + 16);
	}
	return highest;
}

/**
 * What THIS machine provides, read from the libraries node itself is running against —
 * `process.report` gives their absolute paths, so there is nothing to guess at and no
 * `ldconfig` to parse. node links both of the ones that matter.
 */
function hostSymbolCeiling() {
	const providers = process.report
		.getReport()
		.sharedObjects.filter((so) => /\/lib(?:c|stdc\+\+)\.so\.6(?:\.\d+)*$/.test(so));

	const ceiling = {};
	for (const lib of providers) {
		for (const [prefix, version] of Object.entries(definedSymbolVersions(lib))) {
			if (!(prefix in MAX_SYMBOL_VERSION)) continue;
			if (!ceiling[prefix] || compareVersions(version, ceiling[prefix]) > 0) {
				ceiling[prefix] = version;
			}
		}
	}

	// Every prefix the pinned ceiling names has to come back, or the comparison below
	// would quietly skip one and pass a payload nobody checked.
	const missing = Object.keys(MAX_SYMBOL_VERSION).filter((prefix) => !ceiling[prefix]);
	if (missing.length > 0) {
		throw new Error(
			`OPENSCREEN_SYMBOL_FLOOR=host could not read ${missing.join(", ")} from this machine.\n\n` +
				`  looked in: ${providers.join(", ") || "(node reported no libc/libstdc++)"}\n\n` +
				"Unset the variable to check against the pinned floor instead.",
		);
	}
	return ceiling;
}

/**
 * The ceiling this run compares against, plus whether it is the pinned one. Validates
 * OPENSCREEN_SYMBOL_FLOOR here rather than at module load, so requiring this file (the
 * tests do) never throws over a stray value.
 */
function resolveSymbolCeiling() {
	if (SYMBOL_FLOOR_MODE === "") {
		return { ceiling: MAX_SYMBOL_VERSION, pinned: true };
	}
	// An unrecognised value is an error, never a silent "enforce" or a silent "waive":
	// a typo in the one variable that relaxes this guard must not decide either way.
	if (SYMBOL_FLOOR_MODE !== "host") {
		throw new Error(
			`OPENSCREEN_SYMBOL_FLOOR=${SYMBOL_FLOOR_MODE} is not a value this guard knows.\n\n` +
				'The only accepted value is "host": compare against this machine rather than the\n' +
				"oldest supported distro, for a package you are building to run locally.\n" +
				"Unset it to check against the pinned floor.",
		);
	}
	if (process.env.CI) {
		throw new Error(
			"OPENSCREEN_SYMBOL_FLOOR=host is refused under CI.\n\n" +
				"It exists so a developer on a newer distro can build a package for their own\n" +
				"machine; a released artifact built with it would not start on the distros the\n" +
				"README claims.",
		);
	}
	return { ceiling: hostSymbolCeiling(), pinned: false };
}

// Exported for scripts/before-pack.test.mjs and nothing else. The two refusals above
// are the only things standing between this escape hatch and a published package that
// starts on nobody's machine but the builder's, and they are reachable from a test
// without a payload to scan — so they are tested rather than trusted.
exports.__testing = {
	resolveSymbolCeiling,
	MAX_SYMBOL_VERSION,
	LINUX_REQUIRED,
	checkNativePayload,
};

/** Every ELF under `dir`, recursively — the helper's ffmpeg sits in a subdirectory. */
function elfFilesUnder(dir) {
	const found = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			found.push(...elfFilesUnder(full));
			continue;
		}
		if (!entry.isFile()) continue;
		// By magic, not by extension: the helpers, whisper-stt-server and ffmpeg have none.
		const magic = Buffer.alloc(4);
		const fd = fs.openSync(full, "r");
		try {
			fs.readSync(fd, magic, 0, 4, 0);
		} finally {
			fs.closeSync(fd);
		}
		if (magic.readUInt32BE(0) === 0x7f454c46) found.push(full);
	}
	return found;
}

/** Nothing we ship may need a newer glibc or libstdc++ than MAX_SYMBOL_VERSION allows. */
function checkLinuxSymbolVersionFloor(dir) {
	const scanned = elfFilesUnder(dir).map((file) => ({
		name: path.relative(dir, file),
		needs: neededSymbolVersions(file),
	}));

	// A guard that silently stops looking reports "clean" for the rest of the project's life.
	// Every dynamically linked binary in this payload needs versioned glibc symbols, so
	// finding none anywhere means the parser broke. Asserted across the scan rather than
	// per file, because a genuinely static binary legitimately has no .gnu.version_r.
	if (!scanned.some((entry) => entry.needs.GLIBC)) {
		throw new Error(
			`Refusing to package: read no glibc symbol versions from any of the ${scanned.length} ` +
				`ELF files in ${path.relative(ROOT, dir)}.\n\n` +
				"Every one of them links glibc, so this is a bug in neededSymbolVersions()\n" +
				"(scripts/before-pack.cjs), not a self-contained payload. Fix the parser — leaving\n" +
				"it is how packages that cannot start on the supported distros get shipped again.",
		);
	}

	// After the parser assertion on purpose: "does the pinned floor apply here" and "did
	// the scan work at all" are unrelated questions, and the second is how this guard
	// stays honest whichever ceiling it ends up using.
	const { ceiling, pinned } = resolveSymbolCeiling();
	if (!pinned) {
		// Loud, because a relaxed guard that says nothing is indistinguishable from a
		// guard that passed — and this one leaves a package that only runs here.
		console.log(
			`[before-pack] symbol-version ceiling taken from THIS MACHINE, not the pinned floor:\n` +
				`  ${Object.entries(ceiling)
					.map(([prefix, max]) => `${prefix}_${max}`)
					.join(", ")}  (pinned floor: ${Object.entries(MAX_SYMBOL_VERSION)
					.map(([prefix, max]) => `${prefix}_${max}`)
					.join(", ")})\n` +
				"  OPENSCREEN_SYMBOL_FLOOR=host is set. The package this produces may not start on\n" +
				"  the distros the README claims — do not publish it.",
		);
	}

	const offenders = scanned
		.map((entry) => ({
			name: entry.name,
			bad: Object.entries(ceiling)
				.filter(
					([prefix, max]) => entry.needs[prefix] && compareVersions(entry.needs[prefix], max) > 0,
				)
				.map(([prefix, max]) => `${prefix}_${entry.needs[prefix]} (max ${prefix}_${max})`),
		}))
		.filter((entry) => entry.bad.length > 0);
	if (offenders.length === 0) {
		return;
	}

	throw new Error(
		"Refusing to package binaries that need a newer glibc or libstdc++ than the oldest\n" +
			"supported distro provides.\n\n" +
			`  looked in: ${path.relative(ROOT, dir)}\n\n` +
			`${offenders.map((o) => `  - ${o.name} needs ${o.bad.join(", ")}`).join("\n")}\n\n` +
			"Almost certainly nothing asked for this: the linker binds each symbol to the newest\n" +
			"version the build machine offers, so this means something was built on a newer image\n" +
			"than the floor. On the target it dies in ld.so before main() or fails require(), while\n" +
			"the app still launches — so it reads as a broken app, and no package format catches it.\n\n" +
			"Build on the floor distro, ubuntu-22.04. To see which symbols pulled a version in:\n\n" +
			"    readelf -V <file>\n" +
			"    readelf -W --dyn-syms <file> | grep @GLIBC_2.38\n\n" +
			(pinned
				? "Building a package to run on THIS machine rather than to release? Set\n" +
					"OPENSCREEN_SYMBOL_FLOOR=host, which compares against your own glibc instead of\n" +
					"the floor. It is refused under CI, so it cannot reach a published artifact.\n\n"
				: "") +
			"Raising MAX_SYMBOL_VERSION drops a distro the README claims to support.",
	);
}

/** Newest mtime under `target` (file or directory), or 0 if it does not exist. */
function newestMtimeMs(target) {
	let stat;
	try {
		stat = fs.statSync(target);
	} catch {
		return 0;
	}
	if (!stat.isDirectory()) {
		return stat.mtimeMs;
	}
	let newest = 0;
	for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
		newest = Math.max(newest, newestMtimeMs(path.join(target, entry.name)));
	}
	return newest;
}

// `label` is a full noun ("wgpu/Vulkan compositor addon", "PipeWire capture helper"): this
// guards artifacts that are not all compositor addons.
function checkArtifactFreshness(addon, fix, label, sources) {
	if (!fs.existsSync(addon)) {
		throw new Error(
			`Refusing to package: the ${label} is missing.\n\n  expected: ${addon}\n\n${fix}`,
		);
	}

	const addonMs = fs.statSync(addon).mtimeMs;
	const stale = sources
		.map((source) => ({ source, ms: newestMtimeMs(source) }))
		.filter((entry) => entry.ms > addonMs);
	if (stale.length === 0) {
		return;
	}

	const newest = stale.reduce((a, b) => (a.ms > b.ms ? a : b));
	throw new Error(
		`Refusing to package a stale ${label}.\n\n` +
			`  addon: ${path.relative(ROOT, addon)}\n` +
			`  addon built: ${new Date(addonMs).toISOString()}\n` +
			`  newer source: ${path.relative(ROOT, newest.source)} (${new Date(newest.ms).toISOString()})\n\n` +
			"Packaging this would silently ship an addon that ignores newer scene fields\n" +
			"(they are #[serde(default)], so it falls back instead of erroring).\n\n" +
			fix,
	);
}

// electron-builder.json5 ships this as resources/THIRD-PARTY-LICENSES.txt, but for a missing
// extraResources source electron-builder only logs "file source doesn't exist" and packages
// without it. A packaging path that skipped `npm run licenses:generate` would ship an installer
// with no licence texts for the code it bundles, silently. The generator writes nothing when cargo
// cannot list the addon's crates, and never fails over a missing licence file, so only absence is
// refused here.
const THIRD_PARTY_LICENSES = path.join(ROOT, "build-licenses", "THIRD-PARTY-LICENSES.txt");

function checkThirdPartyLicenses() {
	if (!fs.existsSync(THIRD_PARTY_LICENSES)) {
		throw new Error(
			"Refusing to package without the third-party licence texts.\n\n" +
				`  expected: ${THIRD_PARTY_LICENSES}\n\n` +
				"Generate them with:\n\n    npm run licenses:generate\n\n" +
				"or use `npm run build:linux`, which does that for you.",
		);
	}
}

function checkPackage(context) {
	checkThirdPartyLicenses();
	const tag = `linux-${archTagFor(context)}`;
	const dir = path.join(ROOT, "electron", "native", "bin", tag);
	checkLinuxNativePayload(context);
	checkArtifactFreshness(
		path.join(dir, "compositor_view.node"),
		FIX_LINUX,
		"wgpu/Vulkan compositor addon",
		SOURCE_PATHS,
	);
	checkArtifactFreshness(
		path.join(dir, "openscreen-pipewire-helper"),
		FIX_LINUX_HELPER,
		"PipeWire capture helper",
		HELPER_SOURCE_PATHS,
	);
	return tag;
}

exports.default = async function beforePack(context) {
	checkPackage(context);
};

// Runnable on its own for debugging: `node scripts/before-pack.cjs`
if (require.main === module) {
	try {
		const tag = checkPackage({ arch: undefined });
		console.log(`Linux native payload complete in electron/native/bin/${tag}, addon up to date.`);
	} catch (err) {
		console.error(err.message);
		process.exit(1);
	}
}
