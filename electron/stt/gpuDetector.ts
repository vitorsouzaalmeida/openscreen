import path from "node:path";

import type { SttBackend } from "./transcriptionContract";

/**
 * Resolves the `whisper-stt-server` binary for the current host.
 *
 * whisper.cpp selects the actual backend at runtime (Vulkan, with a CPU fallback
 * when no GPU/driver is available), so this module does not probe for GPUs. It
 * only searches the standard locations for the binary.
 *
 * The *real* backend that ran is reported by the helper in its `/inference`
 * JSON `backend` field and is more accurate than any OS-side guess.
 */

/** Resolved locations for the `whisper-stt-server` binary on disk; null until probes complete. */
export interface ResolvedBinary {
	backend: SttBackend;
	path: string | null;
}

/**
 * The backend tag the binary starts under: the Vulkan build, which falls back to the
 * CPU at runtime. The helper's response corrects it.
 */
const DEFAULT_BACKEND: SttBackend = "whispercpp-vulkan";

/** One binary handles all backends via whisper.cpp's runtime device selection. */
const BINARY_NAME = "whisper-stt-server";

/**
 * Where to look for the binary, in priority order:
 *   1. `OPENSCREEN_WHISPER_SERVER_EXE` env override (debug builds)
 *   2. `<appPath>/electron/native/bin/linux-<arch>/whisper-stt-server` (dev `npm run
 *      dev` and `electron-builder --dir` unpacked staging)
 *   3. `<resourcesPath>/electron/native/bin/linux-<arch>/whisper-stt-server`
 *      (packaged build — natives live under `resources/`)
 *   4. `here/electron/native/bin/linux-<arch>/whisper-stt-server` (older checkout
 *      shape + bare-bones tests)
 *   5. `here/electron/native/bin/whisper-stt-server` (cross-arch fallthrough)
 */
export function candidateBinaryPaths(here: string = process.cwd()): string[] {
	const envPath = process.env.OPENSCREEN_WHISPER_SERVER_EXE?.trim();
	const appPath = readAppPath();
	const resourcePath = readResourcesPath();
	const under = (base: string) =>
		path.join(base, "electron", "native", "bin", `linux-${process.arch}`, BINARY_NAME);
	return [
		...(envPath ? [envPath] : []),
		...(appPath ? [under(appPath)] : []),
		...(resourcePath ? [under(resourcePath)] : []),
		under(here),
		path.join(here, "electron", "native", "bin", BINARY_NAME),
	];
}

/** Resolve `app.getAppPath()` lazily so this module stays importable from
 * contexts where Electron's `app` is not yet ready (e.g. unit tests). */
function readAppPath(): string | null {
	try {
		const { app } = require("electron") as typeof import("electron");
		return typeof app?.getAppPath === "function" ? app.getAppPath() : null;
	} catch {
		return null;
	}
}

/** Same lazy pattern for `process.resourcesPath` (it only exists when packaged). */
function readResourcesPath(): string | null {
	const candidate = process.resourcesPath;
	if (typeof candidate === "string" && candidate.length > 0) {
		return candidate;
	}
	return null;
}

/** First existing candidate → null if none. */
export async function resolveBinaryPath(here: string = process.cwd()): Promise<ResolvedBinary> {
	const { existsSync } = await import("node:fs");
	for (const candidate of candidateBinaryPaths(here)) {
		if (existsSync(candidate)) {
			return { backend: DEFAULT_BACKEND, path: candidate };
		}
	}
	return { backend: DEFAULT_BACKEND, path: null };
}
