// Provisions the ONNX Runtime shared library into
// electron/native/bin/linux-<arch>/, next to the compositor addon and the
// ffmpeg libraries. That directory is gitignored and shipped by electron-builder's
// extraResources, so this runs at build time rather than committing a 15-38 MB binary.
//
// WHY IT SHIPS: the native compositor segments the webcam subject on the CPU
// execution provider (crates/compositor/src/segmentation.rs), and `ort` is linked
// with `load-dynamic` — nothing is needed to BUILD, but at runtime
// `ensureOnnxRuntimeOnPath` (electron/native-bridge/services/compositorViewService.ts)
// walks this exact directory looking for the library and sets ORT_DYLIB_PATH to it.
// Without it `Segmenter::load` fails, the compositor logs one line and draws the
// webcam unsegmented — so the AI background cutout/blur/custom modes are simply off.
// Everything degrades; nothing breaks. That is why this script never fails a build.
//
// VERSION IS NOT FREE TO MOVE. crates/Cargo.toml pins `ort` with feature `api-NN`,
// which is the MINIMUM ONNX Runtime minor version the crate will accept — a lower
// one makes `GetApi` return null and `ort` panics rather than erroring. The pin here
// must satisfy that, and scripts/fetch-onnxruntime.test.mjs cross-checks the two so
// a bump on either side cannot land alone.
//
// SUPPLY CHAIN. This binary is shipped to every user, so nothing floats:
//   - Pinned to an immutable NuGet version, never `latest`.
//   - SHA-256 verified before the archive is opened.
//   - Only the plain CPU assets. The `gpu_cuda*` variants are 200-320 MB and pull
//     NVIDIA runtime dependencies we neither need nor may redistribute; the measured
//     decision to use the CPU EP is in
//     technical-documentation/engineering/webcam-segmentation.md.
//
// LICENSING: ONNX Runtime is MIT, which is compatible with this MIT app — but the
// archive is checked rather than trusted, the same way fetch-ffmpeg.mjs verifies
// ffmpeg's LGPL-ness instead of believing the asset name.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

/**
 * The pinned release. Bump it together with every sha256 below — a stale digest
 * fails loudly on the SHA-256 check before anything is extracted, which is the safe
 * direction to fail in.
 */
const VERSION = "1.27.1";

/**
 * Microsoft's own NuGet package of the release, for every target it covers.
 *
 * github.com/microsoft/onnxruntime and its release assets have returned 404 since
 * 2026-11-17. The NuGet package is the same release, Microsoft-signed, and a NuGet
 * version is immutable: once published, its bytes cannot be replaced, so the SHA-256
 * pin holds. One package carries every runtime, so each entry names its member by
 * path, and both entries pin the same archive digest.
 */
const NUGET = `https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/${VERSION}/microsoft.ml.onnxruntime.${VERSION}.nupkg`;

/** The exact name `ortLibName()` looks for in compositorViewService.ts. */
const LIB_NAME = "libonnxruntime.so";

/** Per-target: the upstream runtime slug, the archive's digest, and the library to lift out. */
const PINNED = {
	"linux-x64": {
		slug: "linux-x64",
		sha256: "9359e46eba4482ded00e678c98f22b68f51bb411d7934f5516d64050edfa3383",
		member: "runtimes/linux-x64/native/libonnxruntime.so",
	},
	"linux-arm64": {
		slug: "linux-aarch64",
		sha256: "9359e46eba4482ded00e678c98f22b68f51bb411d7934f5516d64050edfa3383",
		member: "runtimes/linux-arm64/native/libonnxruntime.so",
	},
};

const assetName = (spec) => `onnxruntime-${spec.slug}-${VERSION}.zip`;

/** Magic bytes the vendored library must start with. */
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];

function run(cmd, args, opts = {}) {
	return spawnSync(cmd, args, { stdio: "inherit", ...opts });
}

/** The NuGet package is a zip, which GNU tar does not read. */
function extract(archive, destDir) {
	fs.mkdirSync(destDir, { recursive: true });
	const r = run("unzip", ["-q", path.basename(archive)], { cwd: destDir });
	if (r.error) throw new Error(`unzip could not start: ${r.error.message}`);
	if (r.status !== 0) throw new Error(`unzip failed to extract ${path.basename(archive)}`);
}

/** Depth-first search for a file by exact basename. */
function find(dir, name) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			const hit = find(p, name);
			if (hit) return hit;
		} else if (entry.name === name) {
			return p;
		}
	}
	return null;
}

/**
 * Refuses anything that is not the MIT ONNX Runtime we pinned.
 *
 * Three independent checks, because the digest alone only proves we got the archive
 * we asked for — it says nothing about having lifted the RIGHT FILE out of it, which
 * is where a re-pin actually goes wrong (a renamed member silently vendors a 20 KB
 * provider stub, and the failure surfaces as "the effect does nothing" months later).
 *
 *   1. the archive's LICENSE really is MIT — asset names are not evidence;
 *   2. the library is an ELF binary;
 *   3. it carries the pinned version string, which is what `GetVersionString()`
 *      returns and what `ort` compares against its `api-NN` floor.
 */
function verify(libPath, licensePath) {
	const license = fs.readFileSync(licensePath, "utf8");
	if (!/^MIT License/m.test(license)) {
		throw new Error(
			`${path.basename(licensePath)} does not begin with "MIT License".\n` +
				"Refusing to vendor: ONNX Runtime is MIT and this app is MIT — a relicensed\n" +
				"upstream is a decision for a human, not a build script.",
		);
	}

	const buf = fs.readFileSync(libPath);
	if (!ELF_MAGIC.every((b, i) => buf[i] === b)) {
		const got = [...buf.subarray(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join(" ");
		throw new Error(
			`${path.basename(libPath)} is not an ELF binary (starts with ${got}).\n` +
				"The archive layout probably changed under the pin — check `member`.",
		);
	}

	// The version lives in the binary as a plain NUL-terminated string.
	if (!buf.includes(Buffer.from(`\0${VERSION}\0`, "latin1"))) {
		throw new Error(
			`${path.basename(libPath)} does not carry the version string ${VERSION}.\n` +
				"Either the pin and the digest disagree, or the wrong member was extracted.",
		);
	}

	return `MIT ONNX Runtime ${VERSION}, ELF, ${(buf.length / 1048576).toFixed(1)} MB`;
}

async function download(spec) {
	const asset = assetName(spec);
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openscreen-ort-"));
	console.log(`Downloading ${asset}\n  from v${VERSION}`);
	const res = await fetch(NUGET);
	if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText}`);
	const bytes = Buffer.from(await res.arrayBuffer());

	// Before opening it: is this the exact artifact we pinned?
	const got = crypto.createHash("sha256").update(bytes).digest("hex");
	if (got !== spec.sha256) {
		fs.rmSync(tmp, { recursive: true, force: true });
		throw new Error(
			`SHA-256 mismatch for ${asset}\n  expected ${spec.sha256}\n  got      ${got}\n` +
				"Refusing to extract. Either the pin is stale or the artifact changed under it.",
		);
	}
	console.log(`  sha256 ok (${(bytes.length / 1048576).toFixed(0)} MB)`);

	// The NuGet package is 135 MB: a failed extraction must not leave it behind.
	try {
		const archive = path.join(tmp, asset);
		fs.writeFileSync(archive, bytes);
		extract(archive, tmp);
	} catch (e) {
		fs.rmSync(tmp, { recursive: true, force: true });
		throw e;
	}
	return tmp;
}

/**
 * Where the fast path learns WHICH archive a staged library came from.
 *
 * The version string cannot tell two builds of one release apart: a library from
 * another archive of the same version carries the same `\01.27.1\0`, and a checkout
 * that staged it would keep hearing "Already present". `spec.sha256` is the ARCHIVE's
 * digest, so the staged file cannot be compared to it directly — this record ties the
 * two together.
 *
 * Beside the per-target directories rather than inside them: the `extraResources`
 * filter in electron-builder.json5 ships the contents of `linux-<arch>/` only.
 */
export const stampPathFor = (tag) =>
	path.join(ROOT, "electron", "native", "bin", `.onnxruntime-${tag}.json`);

const sha256Of = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Records that `dest` was vendored from the archive `spec` pins. */
export function writeStamp(dest, stamp, spec) {
	const record = { archive: spec.sha256, library: sha256Of(dest) };
	fs.writeFileSync(stamp, `${JSON.stringify(record, null, "\t")}\n`);
}

/** Why the library at `dest` is not the one `spec` pins, or null when it is. */
export function stagedMismatch(dest, stamp, spec) {
	let record;
	try {
		record = JSON.parse(fs.readFileSync(stamp, "utf8"));
	} catch {
		return "no record of the archive it came from";
	}
	if (record?.archive !== spec.sha256) return "vendored from a different archive";
	if (record.library !== sha256Of(dest)) return "replaced since it was vendored";
	return null;
}

async function main() {
	// `--target` provisions for another arch; without it the host is the target, which
	// is what every local build wants.
	const targetArg = process.argv.find((a) => a.startsWith("--target="));
	const tag = targetArg ? targetArg.slice("--target=".length) : `linux-${process.arch}`;

	const spec = PINNED[tag];
	if (!spec) {
		console.log(
			`No pinned ONNX Runtime for ${tag} — skipping. Have: ${Object.keys(PINNED).join(", ")}`,
		);
		return;
	}

	const binDir = path.join(ROOT, "electron", "native", "bin", tag);
	const dest = path.join(binDir, LIB_NAME);

	const stamp = stampPathFor(tag);

	if (fs.existsSync(dest) && !process.argv.includes("--force")) {
		// Re-verify rather than trusting the filename: this directory is gitignored
		// scratch space that a half-finished run, a hand copy or an older pin can leave
		// anything in — including the right version from the wrong archive.
		const why = stagedMismatch(dest, stamp, spec);
		if (!why) {
			console.log(`Already present: ${dest}`);
			console.log(
				`  ONNX Runtime ${VERSION} from ${assetName(spec)}, ${(fs.statSync(dest).size / 1048576).toFixed(1)} MB`,
			);
			console.log("Use --force to re-download.");
			return;
		}
		console.log(
			`Present but not the pinned ONNX Runtime ${VERSION} (${why}) — re-fetching: ${dest}`,
		);
	}

	const tmp = await download(spec);
	try {
		const lib = path.join(tmp, spec.member);
		if (!fs.existsSync(lib)) throw new Error(`${spec.member} not found inside ${assetName(spec)}`);
		const license = find(tmp, "LICENSE");
		if (!license) throw new Error(`LICENSE not found inside ${assetName(spec)}`);

		// Verify BEFORE vendoring: nothing unchecked reaches electron/native/bin,
		// where the packager would happily ship it.
		console.log("Verifying...");
		const banner = verify(lib, license);

		fs.mkdirSync(binDir, { recursive: true });
		fs.copyFileSync(lib, dest);
		fs.chmodSync(dest, 0o755);
		writeStamp(dest, stamp, spec);

		console.log(`  ${banner}`);
		console.log(`\nVendored -> ${dest}`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

// Only when run as a CLI — importing this from a test must not start downloading.
// realpath because Node resolves the entry point through symlinks before naming it.
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
	main().catch((err) => {
		console.error(`\n${err.message}`);
		process.exit(1);
	});
}
