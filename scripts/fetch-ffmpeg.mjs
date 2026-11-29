// Provisions ffmpeg for the Linux build, from BtbN's pinned LGPL release builds.
//
// Two artifacts, from the *same* pinned release tag/commit so they are always the
// same audited ffmpeg build:
//
//   - The "-shared" build, vendored as an SDK tree (include/ + lib/ + bin/) into
//     crates/thirdparty/ffmpeg-linux64-lgpl-shared. The compositor addon and the
//     PipeWire capture helper link against it, and the two native build scripts
//     stage its libraries and its ffmpeg CLI into electron/native/bin/linux-<arch>/.
//     `--sdk-only` fetches this and nothing else; it is what `build:linux` runs.
//
//   - The static ffmpeg CLI, vendored into electron/native/bin/linux-<arch>/ffmpeg.
//     A bench tool: nothing in a package needs it (see the --sdk-only note in main()).
//
// SUPPLY CHAIN. These binaries are shipped to every user, so nothing here floats:
//   - Pinned to an immutable dated release tag, never `latest` (which is an
//     alias that moves daily).
//   - Pinned to a *release-branch* build (n8.1.x), never the `N-…` master
//     snapshots BtbN also publishes. Master is not a release.
//   - SHA-256 verified before the archive is opened. Update PINNED together —
//     tag, asset name and digest are one unit.
//   Source approved by Etienne (2026-07-16). BtbN is linked from ffmpeg.org's
//   download page.
//
// LICENSING — the other thing this script exists to protect:
//   ffmpeg is LGPL *by default*. It becomes GPL only when built with
//   --enable-gpl (which pulls x264/x265) or --enable-nonfree (fdk-aac), and it
//   is all-or-nothing: one GPL component relicenses the whole binary, which
//   would contaminate this MIT app. We take BtbN's *-lgpl assets AND verify what
//   we got before vendoring. Never swap in a "gpl" asset for the extra encoders:
//   there is nothing in them we need — the hardware encoders are all LGPL.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

/**
 * Immutable dated tag. `latest` is an alias that moves — do not use it here.
 *
 * MUST be a **last-day-of-the-month** autobuild. Immutable is not the same as
 * permanent: BtbN keeps only ~15 days of daily autobuilds and prunes the rest,
 * retaining month-end builds long term. A daily tag therefore 404s about two
 * weeks after it is pinned, which breaks `npm run fetch:ffmpeg*` — and with it
 * `build:linux`. That has already happened twice: `autobuild-2026-07-15-14-01` (fixed in 81e05972)
 * and `autobuild-2026-07-30-13-32`, a Thursday.
 *
 * Check before re-pinning: `gh api repos/BtbN/FFmpeg-Builds/releases -q
 * '.[].tag_name'` — anything older than ~15 days that is still listed is a
 * month-end build, and only those are safe.
 */
const RELEASE_TAG = "autobuild-2026-07-31-14-10";
const BASE = `https://github.com/BtbN/FFmpeg-Builds/releases/download/${RELEASE_TAG}`;

/** Tag, asset and digest move together. Re-pin all three or none. */
const PINNED = {
	"linux-x64": {
		asset: "ffmpeg-n8.1.2-34-g9b6c8969e0-linux64-lgpl-8.1.tar.xz",
		sha256: "8c8b2897f2a8093ae2d985f7f1867d218451d4c567c1b2437f86a7c73a950b9f",
	},
	"linux-arm64": {
		asset: "ffmpeg-n8.1.2-34-g9b6c8969e0-linuxarm64-lgpl-8.1.tar.xz",
		sha256: "0c8716a94ac1fe22eb56e7a0cedd0f00c1d8fae712ec19973d679a7a87916743",
	},
};

/**
 * The "-shared" sibling of PINNED, from the *same* release tag and source
 * commit (n8.1.2-34-g9b6c8969e0) — same ffmpeg, just built with shared libraries
 * instead of static linking.
 *
 * Two consumers: the compositor addon and the pipewire-capture helper, whose
 * build scripts both link against `crates/thirdparty/ffmpeg-linux64-lgpl-shared`.
 */
const SHARED_PINNED = {
	"linux-x64": {
		asset: "ffmpeg-n8.1.2-34-g9b6c8969e0-linux64-lgpl-shared-8.1.tar.xz",
		sha256: "c882a80f06617149198a98a07a0880a7e881953ae9f9cb931f5be09a4f93caae",
	},
	"linux-arm64": {
		asset: "ffmpeg-n8.1.2-34-g9b6c8969e0-linuxarm64-lgpl-shared-8.1.tar.xz",
		sha256: "eec386482ac6799bb547b5f507dedd19ef6354eee0ca4ddb04bdd053d03c3cfb",
	},
};

/** Enabling any of these makes the whole binary GPL. Source: ffmpeg.org/legal.html. */
const GPL_LIBS = [
	"libx264",
	"libx265",
	"libxvid",
	"libxavs",
	"libxavs2",
	"libdavs2",
	"libvidstab",
	"librubberband",
	"libcdio",
	"frei0r",
	"avisynth",
];
/** Worse than GPL: these make the binary unredistributable at all. */
const NONFREE_LIBS = ["libfdk-aac", "libfdk_aac"];

/**
 * The hardware encoders we look for in a vendored build.
 *
 * REPORTED, NOT VERIFIED — and the distinction has bitten. Presence in
 * `-encoders` means the build was compiled with the wrapper; it says nothing
 * about whether the encoder RUNS on a given machine. The vendored builds list
 * `h264_vaapi` on Linux, yet on any host with libva < 2.21 (Ubuntu 24.04 LTS
 * included) it used to take the whole process down with SIGABRT rather than
 * return an error, because the implib trampoline `abort()`s on a symbol it
 * cannot resolve. See issues #552 and #576.
 *
 * So this list drives a log line and nothing else. The only evidence that an
 * encoder works is a frame going through it — `vaapi_encodes_from_an_exported_dmabuf`
 * in `crates/compositor/src/pipeline_linux.rs` is that evidence for the Linux
 * hardware path, and the export falls back to software whenever it is absent.
 */
const REPORTED_ENCODERS = ["h264_nvenc", "h264_vaapi"];

function run(cmd, args, opts = {}) {
	const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
	if (r.error) throw r.error;
	return r;
}

/**
 * Refuses to vendor anything that would relicense the app. This is the only
 * licence gate: nothing checks the binary again at runtime.
 */
function assertLgpl(exePath, extraEnv) {
	const problems = [];
	// A *shared* build's ffmpeg cannot resolve its own libav*.so without being told
	// where they are, and a binary that fails to start prints nothing — which this
	// function would read as "unrecognised licence" and refuse to vendor. The caller
	// passes LD_LIBRARY_PATH for those; static builds pass nothing.
	const opts = extraEnv ? { env: { ...process.env, ...extraEnv } } : {};

	// `ffmpeg -L` prints the licence TEXT. This is the authoritative statement:
	// an LGPL build says "GNU Lesser General Public License", a GPL one says
	// "GNU General Public License". Note there is NO "License:" line in
	// `-version` — only `configuration:`.
	const license = run(exePath, ["-hide_banner", "-L"], opts).stdout ?? "";
	if (!/Lesser General Public License/i.test(license)) {
		const what = /General Public License/i.test(license) ? "GPL" : "unrecognised licence";
		problems.push(`-L reports ${what}, not LGPL`);
	}

	// `-buildconf` lists the configure flags one per line; `-version` has them on
	// one `configuration:` line. Read both so a build that answers only one still
	// gets checked.
	const conf =
		(run(exePath, ["-hide_banner", "-buildconf"], opts).stdout ?? "") +
		(run(exePath, ["-hide_banner", "-version"], opts).stdout ?? "");
	for (const flag of ["--enable-gpl", "--enable-nonfree"]) {
		if (new RegExp(`(^|\\s)${flag}(\\s|$)`, "m").test(conf))
			problems.push(`configured with ${flag}`);
	}
	for (const lib of [...GPL_LIBS, ...NONFREE_LIBS]) {
		if (new RegExp(`(^|\\s)--enable-${lib}(\\s|$)`, "m").test(conf)) problems.push(`links ${lib}`);
	}

	// Belt and braces: whatever the flags claim, the binary must not actually
	// expose a GPL encoder.
	// `opts` here too: without it a SHARED build cannot resolve its own libav*.so,
	// prints nothing, and this check passes on an empty string — silently vouching
	// for exactly the binaries it exists to reject. Measured: 0 bytes without the
	// env, 229 encoders with it.
	const encoders = run(exePath, ["-hide_banner", "-encoders"], opts).stdout ?? "";
	for (const lib of ["libx264", "libx265"]) {
		if (new RegExp(`\\s${lib}\\s`).test(encoders)) problems.push(`exposes the ${lib} encoder`);
	}

	if (problems.length > 0) {
		throw new Error(
			"This ffmpeg is NOT an LGPL build and must not be shipped:\n" +
				`${problems.map((p) => `  - ${p}`).join("\n")}\n` +
				"Bundling it would relicense OpenScreen under the GPL.",
		);
	}
	const ver = run(exePath, ["-hide_banner", "-version"], opts).stdout ?? "";
	return ver.split("\n")[0]?.trim() ?? "";
}

function reportEncoders(exePath) {
	const encoders = run(exePath, ["-hide_banner", "-encoders"]).stdout ?? "";
	const found = REPORTED_ENCODERS.filter((e) => new RegExp(`\\s${e}\\s`).test(encoders));
	const missing = REPORTED_ENCODERS.filter((e) => !found.includes(e));
	console.log(`  hardware encoders present (not verified): ${found.join(", ") || "(none)"}`);
	if (missing.length > 0) {
		// Not fatal, and deliberately so: which encoders a build EXPOSES is
		// separate both from which GPU the machine has and from whether the
		// encoder is usable there at all. The runtime probes regardless.
		console.log(`  not in this build: ${missing.join(", ")}`);
	}
}

function extract(archive, destDir) {
	fs.mkdirSync(destDir, { recursive: true });
	const r = run("tar", ["-xJf", path.basename(archive)], { cwd: destDir, stdio: "inherit" });
	if (r.status !== 0) throw new Error(`tar failed to extract ${path.basename(archive)}`);
}

/** BtbN archives nest everything under a versioned dir; find the exe wherever it landed. */
function findExe(dir, name) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			const hit = findExe(p, name);
			if (hit) return hit;
		} else if (entry.name === name) {
			return p;
		}
	}
	return null;
}

/**
 * Where the build-time SDK is vendored. The compositor addon's build script and
 * electron/native/pipewire-capture's build.rs both default to this exact path
 * (and honour FFMPEG_DIR when set), on x64 and arm64 alike.
 */
const SDK_DEST = path.join(ROOT, "crates", "thirdparty", "ffmpeg-linux64-lgpl-shared");

/**
 * Vendors the headers and libraries the compositor addon and the capture helper
 * link against at BUILD time, out of the archive we already downloaded and
 * verified, so the linked ffmpeg is identical to the one the licence check read.
 */
function vendorFfmpegSdk(tmp, dest, spec) {
	// BtbN nests bin/ include/ lib/ under one versioned dir; find it by its headers.
	const root = findDirContaining(tmp, "include");
	if (!root) {
		throw new Error(
			"No include/ directory inside the shared archive — cannot vendor the ffmpeg SDK.",
		);
	}
	fs.rmSync(dest, { recursive: true, force: true });
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	// `verbatimSymlinks` matters: BtbN ships lib/libavcodec.so ->
	// libavcodec.so.62.28.102. WITHOUT it, cpSync RESOLVES each link and writes an
	// absolute one pointing back into the extraction temp dir — which this function's
	// caller deletes immediately after, leaving every dev symlink dangling. The
	// headers then satisfy build.rs's assert while `-lavcodec` fails at link time,
	// which is exactly how this presented.
	fs.cpSync(root, dest, { recursive: true, verbatimSymlinks: true });
	// Last, so that a copy interrupted half-way is not taken for a vendored tree.
	fs.writeFileSync(path.join(dest, SDK_PIN_FILE), sdkPinOf(spec));
	console.log(`Vendored ffmpeg SDK (include/ + lib/) -> ${dest}`);
}

/**
 * The file, at the root of a vendored SDK tree, that names the pinned archive the tree
 * came out of.
 *
 * It is what lets a second run skip the download: the tree's name,
 * `ffmpeg-linux64-lgpl-shared`, says nothing about the build it holds. Without the file
 * every `build:linux` fetched the same 54 MB again and wrote the headers anew, and since
 * cargo compares their dates, the capture helper was compiled again on each run although
 * nothing had changed.
 *
 * A tree with no such file, or with another pin's, is vendored again: that is how a
 * re-pin reaches a machine that already has the previous build.
 */
const SDK_PIN_FILE = ".openscreen-ffmpeg-pin";

const sdkPinOf = (spec) => `${RELEASE_TAG} ${spec.asset} ${spec.sha256}\n`;

function sdkIsFromPin(dest, spec) {
	try {
		return fs.readFileSync(path.join(dest, SDK_PIN_FILE), "utf8") === sdkPinOf(spec);
	} catch {
		return false;
	}
}

/** First directory at or under `dir` that has a child named `name`. */
function findDirContaining(dir, name) {
	if (fs.existsSync(path.join(dir, name))) return dir;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const hit = findDirContaining(path.join(dir, entry.name), name);
		if (hit) return hit;
	}
	return null;
}

/** Every shared ffmpeg library (`libavcodec.so.62`, …) anywhere under `dir`. */
function findSharedLibs(dir) {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...findSharedLibs(p));
		} else if (/\.so(\.\d+)*$/.test(entry.name.toLowerCase())) {
			out.push(p);
		}
	}
	return out;
}

/** Downloads `spec.asset`, verifies its pinned SHA-256, and extracts it into a fresh temp dir. */
async function downloadAndExtract(spec) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openscreen-ffmpeg-"));
	const url = `${BASE}/${spec.asset}`;
	console.log(`Downloading ${spec.asset}\n  from ${RELEASE_TAG}`);
	const res = await fetch(url);
	if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText}`);
	const bytes = Buffer.from(await res.arrayBuffer());

	// Before opening it: is this the exact artifact we pinned?
	const got = crypto.createHash("sha256").update(bytes).digest("hex");
	if (got !== spec.sha256) {
		throw new Error(
			`SHA-256 mismatch for ${spec.asset}\n  expected ${spec.sha256}\n  got      ${got}\n` +
				"Refusing to extract. Either the pin is stale or the artifact changed under it.",
		);
	}
	console.log(`  sha256 ok (${(bytes.length / 1048576).toFixed(0)} MB)`);

	const archive = path.join(tmp, spec.asset);
	fs.writeFileSync(archive, bytes);
	extract(archive, tmp);
	return tmp;
}

/**
 * Vendors the build-time SDK from the *shared* build: include/, lib/ and the
 * shared ffmpeg CLI, into SDK_DEST.
 *
 * Nothing is copied into `electron/native/bin/linux-<arch>/` here. That directory
 * is owned by the two native build scripts: build-linux-compositor-addon.mjs puts
 * SYMBOL-RENAMED (osff_*) copies of the libraries there so the addon cannot bind
 * to Chromium's ffmpeg, and build-linux-pipewire-helper.mjs stages unrenamed ones
 * in `helper-ffmpeg/` for the helper's `$ORIGIN/helper-ffmpeg` RUNPATH. Dropping a
 * third, unrenamed set beside them would overwrite the renamed ones under identical
 * filenames and break the addon at load time.
 */
async function fetchSdk(tag) {
	const spec = SHARED_PINNED[tag];
	if (!spec) {
		throw new Error(
			`No shared-ffmpeg pin for ${tag}. Have: ${Object.keys(SHARED_PINNED).join(", ")}`,
		);
	}

	if (sdkIsFromPin(SDK_DEST, spec) && !process.argv.includes("--force")) {
		console.log(
			`\nffmpeg SDK already vendored from ${spec.asset}\n  in ${SDK_DEST}. Use --force to re-vendor.`,
		);
		return;
	}

	console.log(`\nFetching the shared ffmpeg build (${tag})...`);
	const tmp = await downloadAndExtract(spec);
	try {
		const exe = findExe(tmp, "ffmpeg");
		if (!exe) throw new Error(`ffmpeg not found inside ${spec.asset} (needed to verify licence)`);
		fs.chmodSync(exe, 0o755);

		// Same source commit as the static build, but configure flags are a
		// separate BtbN job — verify this artifact's licence independently
		// rather than assuming it matches.
		console.log("Verifying licence (shared build)...");
		// BtbN lays the tree out as <versioned>/bin/ffmpeg + <versioned>/lib/*.so.
		const banner = assertLgpl(exe, {
			LD_LIBRARY_PATH: path.join(path.dirname(exe), "..", "lib"),
		});
		console.log(banner);

		if (findSharedLibs(tmp).length === 0) {
			throw new Error(`No shared ffmpeg libraries found inside ${spec.asset}`);
		}

		vendorFfmpegSdk(tmp, SDK_DEST, spec);
		console.log("LGPL verified: safe to ship with an MIT app.");
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

async function main() {
	const tag = `linux-${process.arch}`;

	const spec = PINNED[tag];
	if (!spec) {
		console.error(`No pinned asset for ${tag}. Have: ${Object.keys(PINNED).join(", ")}`);
		process.exit(1);
	}

	const binDir = path.join(ROOT, "electron", "native", "bin", tag);
	const dest = path.join(binDir, "ffmpeg");

	// `--sdk-only` skips the standalone static ffmpeg CLI and vendors just the
	// build-time SDK, which is what `build:linux` uses.
	//
	// The static CLI is ~110 MB and `linux.extraResources` has no exclusion for it,
	// so a package built after a plain `npm run fetch:ffmpeg` carries it.
	//
	// The app does need A CLI: waveform peaks and native STT audio extraction spawn
	// one. Packages ship the SHARED build's CLI instead (~0.5 MB, out of the SDK this
	// flag vendors), staged at `<binDir>/ffmpeg` by build-linux-pipewire-helper.mjs
	// beside the libraries it links. Without this flag, that staged file is
	// overwritten by the static one.
	if (process.argv.includes("--sdk-only")) {
		console.log(`Skipping the standalone ffmpeg CLI (--sdk-only).`);
		await fetchSdk(tag);
		return;
	}

	if (fs.existsSync(dest) && !process.argv.includes("--force")) {
		console.log(`Already present: ${dest}`);
		console.log(assertLgpl(dest));
		reportEncoders(dest);
		console.log("LGPL verified. Use --force to re-download.");
	} else {
		const tmp = await downloadAndExtract(spec);
		try {
			const found = findExe(tmp, "ffmpeg");
			if (!found) throw new Error(`ffmpeg not found inside ${spec.asset}`);

			// Verify the licence BEFORE vendoring: a GPL binary must never reach
			// electron/native/bin, where the packager would happily ship it.
			console.log("Verifying licence...");
			const banner = assertLgpl(found);

			fs.mkdirSync(binDir, { recursive: true });
			fs.copyFileSync(found, dest);
			fs.chmodSync(dest, 0o755);

			console.log(`\n${banner}`);
			reportEncoders(dest);
			console.log(`\nVendored -> ${dest}`);
			console.log("LGPL verified: safe to ship with an MIT app.");
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	}

	await fetchSdk(tag);
}

main().catch((err) => {
	console.error(`\n${err.message}`);
	process.exit(1);
});
