import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DesktopCapturerSource, WebContents } from "electron";
import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, screen, shell } from "electron";
import { DEFAULT_WEBCAM_QUALITY, type WebcamQualityId } from "../../src/hooks/webcamCaptureTarget";
import {
	type AxcutDocument,
	isAxcutDocumentFile,
	parseDocumentFile,
} from "../../src/lib/ai-edition/schema";
import type { ShaderEffectImageStore } from "../../src/lib/ai-edition/shaderEffects";
import { desktopSourceTimeoutMessage } from "../../src/lib/desktopSourceTimeout";
import { KEY_SOUND_SAMPLES, keySampleFile } from "../../src/lib/keystrokes/keySoundSamples";
import {
	type NativeLinuxCaptureSource,
	type NativeLinuxRecordingRequest,
	portalCursorMode,
} from "../../src/lib/nativeLinuxRecording";
import {
	type CursorCaptureMode,
	normalizeCursorCaptureMode,
	normalizeProjectMedia,
	normalizeRecordingSession,
	type ProjectMedia,
	type RecordedVideoAssetInput,
	type RecordingSession,
	type StoreRecordedSessionInput,
} from "../../src/lib/recordingSession";
import {
	AI_EDITION_OPEN_PROJECT_CHANNEL,
	type CursorRecordingData,
	type ProjectFileResult,
	type ProjectPathResult,
} from "../../src/native/contracts";
import { PRODUCT_NAME } from "../about";
import { DocumentService } from "../ai-edition/document-service";
import type { CursorTelemetryReader } from "../ai-edition/document-tools";
import { StylePresetService } from "../ai-edition/style-preset-service";
import { AppSettingsStore } from "../app-settings";
import { writeFileReplacing } from "../atomic-rename";
import { bringToFront } from "../bringToFront";
import { CameraPreviewController } from "../cameraPreview";
import { hideCountdownOverlay } from "../countdownOverlay";
import { isDiagnosticModeEnabled, mainLogFile } from "../diagnostics/main-log-file";
import { createZip } from "../diagnostics/zip";
import { mainT } from "../i18n";
import { getInstallChannel } from "../install-channel";
import { readKeySidecar } from "../keystrokes/keySidecar";
import { KeySoundsRecording } from "../keystrokes/keySoundsRecording";
import {
	DEFAULT_RECORDINGS_DIR,
	getRecordingsDirInfo,
	RECORDINGS_DIR,
	setRecordingsDir,
} from "../main";
import { EditorDocumentHost } from "../mcp/editor-document-host";
import { openVideoInHiddenWindow } from "../mcp/hidden-video";
import { createToolRunner, type McpToolDeps } from "../mcp/openscreen-mcp-server";
import { type AudioPeaksResult, getAudioPeaks, resolveFfmpeg } from "../media/audioPeaks";
import {
	readCursorRecordingFile as readCursorRecordingFileFrom,
	readCursorSidecar,
	readCursorTelemetryFile as readCursorTelemetryFileFrom,
} from "../media/cursorSidecar";
import { storeEffectImage } from "../media/effectImage";
import { findMediaLinksByFingerprint, registerMediaLinks } from "../media/mediaLinksRegistry";
import { relinkProjectMedia } from "../media/projectMediaRelinker";
import {
	DEFAULT_HOLD_SEC,
	ensureStillClip,
	IMAGE_EXTENSIONS,
	isImagePath,
	probeImageSize,
} from "../media/stillClip";
import { showOpenDialogOver, showSaveDialogOver } from "../messageBox";
import {
	isPortalCancelled,
	type LinuxCaptureSourceKind,
	LinuxNativeCaptureSession,
} from "../native-bridge/capture/linuxNativeCaptureSession";
import { createCursorRecordingSession } from "../native-bridge/cursor/recording/factory";
import { findLinuxCaptureHelperPath } from "../native-bridge/cursor/recording/pipeWireCursorRecordingSession";
import type { CursorRecordingSession } from "../native-bridge/cursor/recording/session";
import { CompositorViewService } from "../native-bridge/services/compositorViewService";
import {
	describeRecordingSource,
	enumerationIncludesSourceKind,
	mergeEnumeratedSources,
	resolveRecordingSource,
	restoreRecordingSourceAfterEnumeration,
	shouldEnumerateRecordingSources,
	shouldPersistSelectedSource,
} from "../recording-source-settings";
import { recordingStorageProblem } from "../recording/diskSpaceCheck";
import {
	linuxCaptureBackend,
	linuxPortalOwnsSources,
	resetLinuxCaptureBackendProbe,
	resolveX11CaptureSource,
} from "../recording/linuxCaptureBackend";
import { formatDuration } from "../recording/nativeCaptureSalvage";
import { removeEmptyCaptureOutput } from "../recording/removeEmptyCaptureOutput";
import { patchWebmDurationOnDisk } from "../recording/webm-duration";
import { reindexRecordingOnDisk } from "../recording/webm-seek-index";
import { getSttManager } from "../stt";
import { countToolCall } from "../usage-ping";
import { usesWaylandBackend } from "../wayland";
import {
	createCameraPreviewWindow,
	parkCameraPreviewWindow,
	resizeCameraPreviewWindow,
} from "../windows";
import { getSourcesByType, shouldEnumerateSourceTypesSeparately } from "./desktopSourceTypes";
import { registerNativeBridgeHandlers } from "./nativeBridge";
import { registerRecordingPrefsHandlers } from "./recordingPrefs";
import { RecordingStreamRegistry, registerRecordingStreamHandlers } from "./recordingStream";
import { type SelectSourceContext, selectSourceWithOwnership } from "./selectSourceOwnership";

const PROJECT_FILE_EXTENSION = "openscreen";
export const SHORTCUTS_FILE = path.join(app.getPath("userData"), "shortcuts.json");
const RECORDING_FILE_PREFIX = "recording-";
const RECORDING_SESSION_SUFFIX = ".session.json";
const ALLOWED_IMPORT_VIDEO_EXTENSIONS = new Set([
	".webm",
	".mp4",
	".mov",
	".avi",
	".mkv",
	".m4v",
	".wmv",
	".flv",
	".ts",
]);
// See the save-recorded-voiceover handler: an upper bound on renderer-supplied
// bytes written to disk, well past any plausible take.
const MAX_RECORDED_VOICEOVER_BYTES = 512 * 1024 * 1024;
// The bundled click-sound samples, staged for the compositor, which reads audio by path and not
// by renderer URL. These are the only names the staging handler accepts, and they match
// HIT_FILES in src/lib/ai-edition/clickSound.ts.
// The key sound samples (src/lib/ai-edition/keySound.ts) are staged the same way.
const CLICK_SOUND_DIR = path.join(app.getPath("userData"), "click-sfx");
const CLICK_SOUND_HIT_FILES: string[] = [
	"click-down.wav",
	"click-up.wav",
	...KEY_SOUND_SAMPLES.map(keySampleFile),
];
// A file of one of those names in this folder replaces the bundled sample, in the preview and
// in the export: how a user brings their own click and key sounds.
const SOUND_OVERRIDE_DIR = path.join(app.getPath("userData"), "sounds");
const MAX_CLICK_HIT_BYTES = 4 * 1024 * 1024;

/** The user's own sample for `name`, when they dropped a usable one in the sounds folder. */
async function soundOverridePath(name: string): Promise<string | null> {
	if (!CLICK_SOUND_HIT_FILES.includes(name)) return null;
	const candidate = path.join(SOUND_OVERRIDE_DIR, name);
	const stats = await fs.stat(candidate).catch(() => null);
	if (!stats?.isFile() || stats.size === 0 || stats.size > MAX_CLICK_HIT_BYTES) return null;
	return candidate;
}

// Enumeration walks every display and window and grabs a thumbnail of each, so it
// is allowed to be slow on a loaded machine. It is not allowed to be unbounded.
// Deliberately above the CLI runner's own 20s bound, so the more specific message
// there still wins for `openscreen sources`; this is the backstop for everything
// else that calls get-sources.
const GET_SOURCES_TIMEOUT_MS = 30_000;

/**
 * Reject if `work` has not settled within `ms`.
 *
 * The abandoned promise keeps running — there is no way to cancel a
 * desktopCapturer call — so this bounds the *wait*, not the work. That is the
 * whole available remedy: an unbounded await leaves a caller with no error and no
 * way out, which is strictly worse than a late failure it can report.
 */
function withDeadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		work,
		new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(message)), ms);
		}),
	]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/** The copy an effect's image gets in the recordings folder, sized upright as a still's is. */
const keepEffectImage: ShaderEffectImageStore = (file) =>
	storeEffectImage(file, RECORDINGS_DIR, (image) => {
		const ffmpeg = resolveFfmpeg();
		if (!ffmpeg) throw new Error("OpenScreen found no ffmpeg to read the image with.");
		return probeImageSize(ffmpeg, image);
	});

// Paths the user approved via file picker or project load (i.e. outside the default dirs).
const approvedPaths = new Set<string>();

function approveFilePath(filePath: string): void {
	approvedPaths.add(path.resolve(filePath));
}

// The default folder stays readable after the user picks another one: every take made
// before the change, and the projects that use them, are still there.
// ponytail: a custom folder left for another custom folder is not remembered. The editor's
// own projects still open (they grant what they declare); a v2 project file outside it
// does not. Keep a list of past folders if that ever matters.
function getAllowedReadDirs(): string[] {
	return [RECORDINGS_DIR, DEFAULT_RECORDINGS_DIR];
}

function isPathWithinDir(filePath: string, dirPath: string): boolean {
	const resolved = path.resolve(filePath);
	const resolvedDir = path.resolve(dirPath);
	return resolved === resolvedDir || resolved.startsWith(resolvedDir + path.sep);
}

function isPathAllowed(filePath: string): boolean {
	const resolved = path.resolve(filePath);
	if (approvedPaths.has(resolved)) return true;
	return getAllowedReadDirs().some((dir) => isPathWithinDir(resolved, dir));
}

function resolveApprovedVideoPath(videoPath?: string | null): string | null {
	const normalizedPath = normalizeVideoSourcePath(videoPath);
	if (!normalizedPath) {
		return null;
	}

	if (!hasAllowedImportVideoExtension(normalizedPath) || !isPathAllowed(normalizedPath)) {
		return null;
	}

	return normalizedPath;
}

// Attach the parent window only when valid, to avoid passing a destroyed BrowserWindow to dialogs.
function hasAllowedImportVideoExtension(filePath: string): boolean {
	return ALLOWED_IMPORT_VIDEO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

// Imported audio (issue #350). Kept separate from the video set so the two
// pickers stay honest — an audio picker must not approve a video path and vice
// versa. A SUBSET of SUPPORTED_AUDIO_EXTENSIONS in the document service, which
// also accepts `.webm`: that gate is told the kind by its caller, while this one
// only has the extension to go on and `.webm` is far more often a video.
const ALLOWED_IMPORT_AUDIO_EXTENSIONS = new Set([
	".mp3",
	".wav",
	".m4a",
	".aac",
	".flac",
	".ogg",
	".oga",
	".opus",
]);

function hasAllowedImportAudioExtension(filePath: string): boolean {
	return ALLOWED_IMPORT_AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

// Video OR audio. The type-specific pickers stay honest (see the audio set's
// comment), but the generic media READS — peaks, binary, file-info, chunk — serve
// whichever kind the document points at, so they must accept both. Gating them on
// video alone dropped every imported audio path once `approvedPaths` was empty
// (a project reopen), and the waveform was lost for good (issue #350).
function hasAllowedImportMediaExtension(filePath: string): boolean {
	return hasAllowedImportVideoExtension(filePath) || hasAllowedImportAudioExtension(filePath);
}

// Shared core behind the media path approvers. `hasAllowedExtension` is the ONLY
// thing that differs between video and audio imports, so it is the single knob:
// an already-approved path passes regardless, otherwise the extension gate,
// optional trusted-dir confinement, and a stat check decide whether to approve.
async function approveReadableMediaPath(
	filePath: string | null | undefined,
	hasAllowedExtension: (p: string) => boolean,
	trustedDirs?: string[],
): Promise<string | null> {
	const normalizedPath = normalizeVideoSourcePath(filePath);
	if (!normalizedPath) {
		return null;
	}

	if (isPathAllowed(normalizedPath)) {
		return normalizedPath;
	}

	if (!hasAllowedExtension(normalizedPath)) {
		return null;
	}

	// With trustedDirs (e.g. project load), only auto-approve paths inside them so a
	// malicious project file can't approve reads to arbitrary locations.
	if (trustedDirs) {
		const resolved = path.resolve(normalizedPath);
		const withinTrusted = trustedDirs.some((dir) => isPathWithinDir(resolved, dir));
		if (!withinTrusted) {
			return null;
		}
	}

	try {
		const stats = await fs.stat(normalizedPath);
		if (!stats.isFile()) {
			return null;
		}
	} catch {
		return null;
	}

	approveFilePath(normalizedPath);
	return normalizedPath;
}

function approveReadableVideoPath(
	filePath?: string | null,
	trustedDirs?: string[],
): Promise<string | null> {
	return approveReadableMediaPath(filePath, hasAllowedImportVideoExtension, trustedDirs);
}

function approveReadableAudioPath(
	filePath?: string | null,
	trustedDirs?: string[],
): Promise<string | null> {
	return approveReadableMediaPath(filePath, hasAllowedImportAudioExtension, trustedDirs);
}

/**
 * A path a generic read may use — and NOT a way to obtain one.
 *
 * `approveReadableMediaPath` grants approval to any existing file with a media extension.
 * Behind a picker or a document load that is the point; behind `read-binary-file` it meant
 * the renderer could name any media file on the machine and have its bytes handed back,
 * which is a capability no generic handler should carry (CWE-200).
 *
 * Approval is granted in exactly three places now: the recordings directory, a file the user
 * picked, and the assets a loaded project declares (`approveDocumentMedia`). Everything else
 * spends one.
 */
function readableApprovedPath(filePath?: string | null): string | null {
	const normalizedPath = normalizeVideoSourcePath(filePath);
	if (!normalizedPath) return null;
	if (!isPathAllowed(normalizedPath)) return null;
	// The extension check stays: an approval granted for a recording must not become a way
	// to read the project file, the log, or anything else sitting beside it.
	if (!hasAllowedImportMediaExtension(normalizedPath)) return null;
	return normalizedPath;
}

/** Grant the media a loaded project declares. The document is the app's own file, and this
 *  is what the picker's approval decays into once the app restarts. */
/**
 * `trustedDirs`, when given, confines the grant to media inside them: a project file read from
 * an arbitrary path gets the same rule as a v2 project (`getApprovedProjectSession`). Without
 * it, as for the editor's own projects, every declared path is granted.
 */
function approveDocumentMedia(document: AxcutDocument, trustedDirs?: string[]): void {
	const trusted = (filePath: string) =>
		!trustedDirs || trustedDirs.some((dir) => isPathWithinDir(filePath, dir));
	for (const asset of document.assets ?? []) {
		const media = normalizeVideoSourcePath(asset.originalPath);
		if (media && hasAllowedImportMediaExtension(media) && trusted(media)) approveFilePath(media);
		const camera = normalizeVideoSourcePath(asset.cameraTrack?.sourcePath);
		if (camera && hasAllowedImportMediaExtension(camera) && trusted(camera)) {
			approveFilePath(camera);
		}
	}
}

function resolveRecordingOutputPath(fileName: string): string {
	const trimmed = fileName.trim();
	if (!trimmed) {
		throw new Error("Invalid recording file name");
	}

	const parsedPath = path.parse(trimmed);
	const hasTraversalSegments = trimmed.split(/[\\/]+/).some((segment) => segment === "..");
	const isNestedPath =
		parsedPath.dir !== "" ||
		path.isAbsolute(trimmed) ||
		trimmed.includes("/") ||
		trimmed.includes("\\");
	if (hasTraversalSegments || isNestedPath || parsedPath.base !== trimmed) {
		throw new Error("Recording file name must not contain path segments");
	}

	return path.join(RECORDINGS_DIR, parsedPath.base);
}

function isValidDurationMs(value: number | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Finalize one recording file: flush/close the stream if it was streamed, else write
 * the buffered bytes (short recording or stream failed to open). Returns whether it was
 * streamed, so the caller knows if the WebM duration needs patching on disk.
 */
async function finalizeRecordingFile(
	registry: RecordingStreamRegistry,
	fileName: string,
	filePath: string,
	videoData?: ArrayBuffer,
): Promise<boolean> {
	const streamed = await registry.finalize(fileName);
	if (!streamed && videoData && videoData.byteLength > 0) {
		await fs.writeFile(filePath, Buffer.from(videoData));
	}
	return streamed;
}

/**
 * Give a finalized recording a usable container, by whichever route works.
 *
 * MediaRecorder omits the `Duration` header, so without repair the editor sees
 * `duration = Infinity` and cannot scale its timeline.
 *
 * Two routes, in order of quality:
 *   1. A full container remux through libavformat's matroska muxer. The muxer derives `Duration` from
 *      the real packet timestamps rather than from the renderer's wall-clock
 *      measurement, and writes `Cues`/`SeekHead` on the way past.
 *   2. The EBML header patch, which splices the caller's `durationMs` into the
 *      Info section. Used whenever the remux is unavailable (no addon, or a `.node`
 *      predating it) or fails.
 *
 * Both rewrite the file exactly once, so route 1 is not the more expensive one —
 * it is the same I/O for a strictly better result. Either way a failure leaves
 * the original file intact; a recording is never lost to a failed repair.
 */
async function repairRecordingContainer(filePath: string, durationMs: number): Promise<void> {
	const reindexed = await reindexRecordingOnDisk(filePath);
	if (reindexed.reindexed) {
		console.info(
			`[recording] re-muxed ${path.basename(filePath)}: ${reindexed.packets} packets, ` +
				`${reindexed.streams} streams, ${reindexed.wallS.toFixed(3)}s`,
		);
		return;
	}
	await patchWebmDurationOnDisk(filePath, durationMs);
}

async function getApprovedProjectSession(
	project: unknown,
	projectFilePath?: string,
): Promise<RecordingSession | null> {
	if (!project || typeof project !== "object") {
		return null;
	}

	const rawProject = project as { media?: unknown; videoPath?: unknown };
	const media: ProjectMedia | null =
		normalizeProjectMedia(rawProject.media) ??
		(typeof rawProject.videoPath === "string"
			? {
					screenVideoPath: normalizeVideoSourcePath(rawProject.videoPath) ?? rawProject.videoPath,
				}
			: null);

	if (!media) {
		return null;
	}

	// Only auto-approve media within the project's dir or the recordings folders, so a crafted
	// project file can't approve reads to arbitrary locations.
	const trustedDirs = getAllowedReadDirs();
	if (projectFilePath) {
		trustedDirs.push(path.dirname(path.resolve(projectFilePath)));
	}

	// Packed/portable projects: when the stored absolute path no longer exists
	// (project moved to another machine or directory), fall back to a file with
	// the same basename next to the project file (see `openscreen pack`).
	const resolveWithSiblingFallback = async (mediaPath: string): Promise<string> => {
		if (!projectFilePath) return mediaPath;
		const exists = await fs
			.stat(mediaPath)
			.then((stats) => stats.isFile())
			.catch(() => false);
		if (exists) return mediaPath;
		const sibling = path.join(
			path.dirname(path.resolve(projectFilePath)),
			path.basename(mediaPath),
		);
		const siblingExists = await fs
			.stat(sibling)
			.then((stats) => stats.isFile())
			.catch(() => false);
		return siblingExists ? sibling : mediaPath;
	};

	const screenVideoPath = await approveReadableVideoPath(
		await resolveWithSiblingFallback(media.screenVideoPath),
		trustedDirs,
	);
	if (!screenVideoPath) {
		throw new Error("Project references an invalid or unsupported screen video path");
	}

	const webcamVideoPath = media.webcamVideoPath
		? await approveReadableVideoPath(
				await resolveWithSiblingFallback(media.webcamVideoPath),
				trustedDirs,
			)
		: undefined;
	if (media.webcamVideoPath && !webcamVideoPath) {
		throw new Error("Project references an invalid or unsupported webcam video path");
	}

	return webcamVideoPath
		? { screenVideoPath, webcamVideoPath, createdAt: Date.now() }
		: { screenVideoPath, createdAt: Date.now() };
}

type SelectedSource = {
	name: string;
	id?: string;
	display_id?: string;
	[key: string]: unknown;
};

type AttachNativeWebcamRecordingInput = {
	screenVideoPath?: string;
	recordingId?: number;
	webcam?: RecordedVideoAssetInput;
	cursorCaptureMode?: CursorCaptureMode;
	/**
	 * Webcam clip duration (ms), head start included. A streamed webcam file carries
	 * no Duration header and the renderer no longer holds the blob to patch, so the
	 * main process repairs the container on disk with this value.
	 */
	durationMs?: number;
	/** See {@link ProjectMedia.webcamOffsetMs}. */
	webcamOffsetMs?: number;
};

let selectedSource: SelectedSource | null = null;
let selectedDesktopSource: DesktopCapturerSource | null = null;
let lastEnumeratedSources = new Map<string, DesktopCapturerSource>();
const selectSourceGeneration = { value: 0 };
let currentProjectPath: string | null = null;
let currentRecordingSession: RecordingSession | null = null;

// Durable source of truth for the mic/camera/system-audio/cursor/source
// choices a user makes in the editor's Rec-mode stage, so the HUD window's
// useScreenRecorder (a separate renderer, own process, own React tree) picks
// up those choices instead of silently reverting to its own defaults when
// startNewRecording() switches windows. Persisted in AppSettingsStore and
// broadcast on change; not project content.
export interface RecordingPrefs {
	micEnabled: boolean;
	micDeviceId: string | null;
	/**
	 * The microphone's LABEL, carried beside its id because the native Windows
	 * helper selects by name and Chromium selects by id.
	 *
	 * Without it, a HUD rebuilt for a new recording restored the id and had to
	 * re-derive the name from its own `enumerateDevices()` — which needs a full
	 * getUserMedia permission round-trip first, and an auto-started recording
	 * beat it. The request then went out with no name at all, and the helper
	 * answers that by recording the default input instead of the microphone the
	 * user picked (getopenscreen/openscreen#404).
	 */
	micDeviceName: string | null;
	camEnabled: boolean;
	camDeviceId: string | null;
	/** Camera label paired with the preferred id for restart-safe resolution. */
	camDeviceName: string | null;
	/** Capture resolution for the camera. See WEBCAM_QUALITY_PRESETS. */
	camQuality: WebcamQualityId;
	systemAudioEnabled: boolean;
	cursorCaptureMode: CursorCaptureMode;
	/** Whether a fresh take gets automatic zooms on import. Persisted; defaults on. */
	autoZoomEnabled: boolean;
	/** Record key press timing with the take (Linux, key timing service). Defaults off. */
	keySoundsEnabled: boolean;
}
const defaultRecordingPrefs: RecordingPrefs = {
	micEnabled: false,
	micDeviceId: null,
	micDeviceName: null,
	camEnabled: false,
	camDeviceId: null,
	camDeviceName: null,
	camQuality: DEFAULT_WEBCAM_QUALITY,
	systemAudioEnabled: false,
	cursorCaptureMode: "editable-overlay",
	autoZoomEnabled: true,
	keySoundsEnabled: false,
};

/** Key press timing for takes (Linux). Inert wherever the timing service is absent. */
const keySounds = new KeySoundsRecording();

// Cached source from the user's pick. Used by setDisplayMediaRequestHandler in main.ts for cursor-free capture.
export function getSelectedDesktopSource(): DesktopCapturerSource | null {
	return selectedDesktopSource;
}
let currentVideoPath: string | null = null;

function normalizePath(filePath: string) {
	return path.resolve(filePath);
}

function normalizeVideoSourcePath(videoPath?: string | null): string | null {
	if (typeof videoPath !== "string") {
		return null;
	}

	const trimmed = videoPath.trim();
	if (!trimmed) {
		return null;
	}

	if (/^file:\/\//i.test(trimmed)) {
		try {
			return fileURLToPath(trimmed);
		} catch {
			// Fall through and keep best-effort string path below.
		}
	}

	return trimmed;
}

function isTrustedProjectPath(filePath?: string | null) {
	if (!filePath || !currentProjectPath) {
		return false;
	}
	return normalizePath(filePath) === normalizePath(currentProjectPath);
}

const CURSOR_SAMPLE_INTERVAL_MS = 33;
const MAX_CURSOR_SAMPLES = 60 * 60 * 30; // 1 hour @ 30Hz

let cursorRecordingSession: CursorRecordingSession | null = null;
let pendingCursorRecordingData: CursorRecordingData | null = null;
/**
 * What the user must hear about the last native take, keyed by the file it was kept
 * in: that it ended before it was stopped, or that it lost its audio. Handed to
 * whatever opens that recording next — the editor or the CLI — because the HUD that
 * ran the stop closes as the editor opens.
 */
let nativeRecordingWarning: { screenVideoPath: string; message: string } | null = null;
let linuxNativeCaptureSession: LinuxNativeCaptureSession | null = null;
/**
 * The Linux capture helper spawned last, kept after its take ends, until the next one
 * starts, for Save Diagnostics' `helperOutput.linux`. A prepare that was cancelled
 * counts, since its picker answer is what a report about it needs.
 */
let lastLinuxCaptureSession: LinuxNativeCaptureSession | null = null;
let linuxNativeCaptureRecordingId: number | null = null;
let linuxNativeCaptureCursorMode: CursorCaptureMode = "editable-overlay";
/** What the portal granted for the running capture, for the tray's label. */
let linuxNativeCaptureSourceLabel: string | null = null;
/**
 * A portal session negotiated ahead of the countdown, waiting to be armed.
 *
 * Held here rather than in the renderer because the helper is a child process of
 * THIS process: a renderer that reloads, or a countdown abandoned without a
 * cancel, would otherwise leak a live ScreenCast session — the compositor's
 * "screen is being shared" indicator with nothing recording behind it.
 */
let preparedLinuxCapture: {
	session: LinuxNativeCaptureSession;
	outputPath: string;
	/** What the helper was actually spawned with. See [`captureSettingsOf`]. */
	request: NativeLinuxRecordingRequest;
} | null = null;
/**
 * Identifies the prepare that is still waiting on the picker.
 *
 * The slot above is only filled AFTER an await with no upper bound — a human is
 * reading a dialog. For that whole window it is null, so without this token a
 * cancel would find nothing to cancel and a second prepare would find nothing to
 * supersede: the first session would then assign itself afterwards and stay
 * alive, holding a ScreenCast grant and the compositor's sharing indicator with
 * nothing recording behind it.
 */
let preparingLinuxCaptureToken: symbol | null = null;

/**
 * Claims the prepared session when it matches the recording about to start.
 *
 * A mismatch means the prepare was for a recording that never happened, so it is
 * discarded rather than reused: arming it would record against the wrong output
 * path, and leaving it would strand a portal session.
 */
function takePreparedLinuxSession(
	outputPath: string,
	request: NativeLinuxRecordingRequest,
): LinuxNativeCaptureSession | null {
	const prepared = preparedLinuxCapture;
	if (!prepared) {
		return null;
	}
	preparedLinuxCapture = null;
	if (prepared.outputPath !== outputPath) {
		console.warn("[native-linux] discarding a prepared session for a different recording");
		prepared.session.discard();
		return null;
	}
	// EVERY CAPTURE SETTING IS FIXED AT SPAWN. `arm()` only writes `record`, so a
	// prepared helper is already running with the audio and cursor settings it
	// was created with — and the HUD does not lock its controls during the
	// countdown, so the user really can change them in between. Reusing the
	// session would record one thing while the app believed another, including
	// the cursor mode that decides whether the editor draws its own pointer.
	if (captureSettingsOf(prepared.request) !== captureSettingsOf(request)) {
		console.info("[native-linux] settings changed during the countdown; renegotiating");
		prepared.session.discard();
		return null;
	}
	return prepared.session;
}

/** The request fields baked into the helper's spawn arguments, canonicalised. */
function captureSettingsOf(request: NativeLinuxRecordingRequest): string {
	return JSON.stringify({
		fps: request.video?.fps ?? null,
		bitrate: request.video?.bitrate ?? null,
		system: request.audio?.system?.enabled ?? false,
		microphone: request.audio?.microphone?.enabled ?? false,
		deviceName: request.audio?.microphone?.deviceName ?? null,
		gain: request.audio?.microphone?.gain ?? null,
		cursor: normalizeCursorCaptureMode(request?.cursor?.mode) ?? "editable-overlay",
	});
}

/** Tears down a prepared-but-unarmed session, e.g. an abandoned countdown. */
function discardPreparedLinuxCapture(reason: string) {
	// Invalidate any negotiation still in flight, so the session it is about to
	// produce is discarded on arrival instead of stranded.
	preparingLinuxCaptureToken = null;
	if (!preparedLinuxCapture) {
		return;
	}
	console.info(`[native-linux] discarding the prepared capture: ${reason}`);
	preparedLinuxCapture.session.discard();
	preparedLinuxCapture = null;
}

/**
 * Names what the portal handed over, for the tray tooltip.
 *
 * There is no window title to show: the ScreenCast portal reports a kind and a
 * PipeWire node id, never a name. Reporting the kind is the most that can be
 * said honestly, and an unknown kind stays unknown — calling it "Screen" would
 * be the same guess that put a window's name on a full-screen recording.
 */
function linuxSourceLabel(kind?: LinuxCaptureSourceKind): string {
	switch (kind) {
		case "window":
			return mainT("common", "recordingSource.window");
		case "monitor":
			return mainT("common", "recordingSource.screen");
		case "virtual":
			return mainT("common", "recordingSource.virtual");
		default:
			return mainT("common", "recordingSource.unknown");
	}
}
/**
 * NO PORTAL RESTORE TOKEN IS KEPT, AND THAT IS DELIBERATE.
 *
 * A token used to be persisted here so the compositor's picker would not appear
 * on every recording. It is gone because it made "record this window" record the
 * whole screen instead. A restore token is bound to the source it was minted
 * for, so once any monitor had been approved the portal restored that monitor on
 * every later run and stopped raising the picker at all — and `SelectSources`
 * has no parameter naming a source, so the app could not ask for anything else.
 * On Wayland the picker IS the source chooser; suppressing it left the user with
 * no way to change what they were recording.
 *
 * Answering the picker each time is the cost of being able to choose at all.
 */

// ponytail: the sidecar readers used to live here, ~150 lines of parsing wedged
// between the capture state machine and the asset-path helpers, reachable only
// through IPC. They now live in `electron/media/cursorSidecar.ts` — Node-pure,
// injectable, testable — because the agent needed to read the same file and
// could not import an IPC handler. What is left here is the binding of
// `RECORDINGS_DIR` (an `app.getPath` at main-module scope) to those readers.
//
// ponytail: a FUNCTION, not a captured object. `main.ts` imports this module and
// this module imports `RECORDINGS_DIR` back from it, so at the moment this file
// is evaluated that binding is still in its temporal dead zone — reading it here
// threw `Cannot access 'RECORDINGS_DIR' before initialization` and the app died
// before its first window. Every call site is already inside a handler, i.e.
// long after both modules finished loading.
//
// The media-links registry stays in the DEFAULT folder whichever folder takes are written
// to, here and at every other registry call: the links registered before the user picked
// another folder must still be found after it.
const cursorSidecarOptions = () => ({ recordingsDir: DEFAULT_RECORDINGS_DIR });

const readCursorRecordingFile = (targetVideoPath: string) =>
	readCursorRecordingFileFrom(targetVideoPath, cursorSidecarOptions());

const readCursorTelemetryFile = (targetVideoPath: string) =>
	readCursorTelemetryFileFrom(targetVideoPath, cursorSidecarOptions());

/**
 * The agent's door onto cursor telemetry — the last mile of D-TELEM.
 *
 * ponytail: `resolveApprovedVideoPath` is not ceremony. The asset path comes
 * from the DOCUMENT rather than from the model, but the document is a file on
 * disk that the user (or a future import path) can put anything in, and the
 * sidecar path is DERIVED from it. Reusing the same allow-list the video loaders
 * use means a crafted `originalPath` cannot walk this into reading an arbitrary
 * JSON file. A refused path yields "unavailable", not "no-sidecar": we did not
 * look, and the model must not report otherwise.
 */
const agentCursorTelemetryReader: CursorTelemetryReader = {
	probe: async ({ originalPath }) => {
		const approved = resolveApprovedVideoPath(originalPath);
		if (!approved) return false;
		return (await readCursorSidecar(approved, cursorSidecarOptions())).found;
	},
	read: async ({ assetId, originalPath }) => {
		const approved = resolveApprovedVideoPath(originalPath);
		if (!approved) {
			return {
				status: "unavailable",
				assetId,
				note: "The asset's file is outside the folders this app may read, so its cursor sidecar was not opened.",
			};
		}
		const sidecar = await readCursorSidecar(approved, cursorSidecarOptions());
		if (!sidecar.found) return { status: "no-sidecar", assetId };
		return { status: "ok", assetId, samples: sidecar.data.samples };
	},
};

function resolveAssetBasePath() {
	try {
		if (app.isPackaged) {
			const assetPath = path.join(process.resourcesPath, "assets");
			return pathToFileURL(`${assetPath}${path.sep}`).toString();
		}
		const assetPath = path.join(app.getAppPath(), "public", "assets");
		return pathToFileURL(`${assetPath}${path.sep}`).toString();
	} catch (err) {
		console.error("Failed to resolve asset base path:", err);
		return null;
	}
}

function getSelectedSourceBounds() {
	const cursor = screen.getCursorScreenPoint();
	const sourceDisplayId = Number(selectedSource?.display_id);
	const sourceDisplay = Number.isFinite(sourceDisplayId)
		? (screen.getAllDisplays().find((display) => display.id === sourceDisplayId) ?? null)
		: null;
	return (sourceDisplay ?? screen.getDisplayNearestPoint(cursor)).bounds;
}

async function startCursorRecording(recordingId?: number) {
	// On Linux the native capture helper already produces cursor samples, from
	// the SAME portal session that produces the pixels. Spawning the cursor-only
	// helper alongside it would open a SECOND portal session — and since
	// SelectSources may be called once per session, that means a second picker
	// in front of the user, for a stream nothing consumes. The double prompt is
	// precisely what the native path exists to remove.
	if (linuxNativeCaptureSession) {
		return;
	}

	if (cursorRecordingSession) {
		pendingCursorRecordingData = await cursorRecordingSession.stop();
		cursorRecordingSession = null;
	}

	pendingCursorRecordingData = null;
	cursorRecordingSession = createCursorRecordingSession({
		getDisplayBounds: getSelectedSourceBounds,
		maxSamples: MAX_CURSOR_SAMPLES,
		sampleIntervalMs: CURSOR_SAMPLE_INTERVAL_MS,
		startTimeMs:
			typeof recordingId === "number" && Number.isFinite(recordingId) ? recordingId : undefined,
	});

	try {
		await cursorRecordingSession.start();
	} catch (error) {
		console.error("Failed to start cursor recording session:", error);
		cursorRecordingSession = null;
	}
}

async function stopCursorRecording() {
	if (!cursorRecordingSession) {
		return;
	}

	try {
		pendingCursorRecordingData = await cursorRecordingSession.stop();
	} catch (error) {
		console.error("Failed to stop cursor recording session:", error);
		pendingCursorRecordingData = null;
	} finally {
		cursorRecordingSession = null;
	}
}

async function writePendingCursorTelemetry(videoPath: string) {
	const telemetryPath = `${videoPath}.cursor.json`;
	if (pendingCursorRecordingData && pendingCursorRecordingData.samples.length > 0) {
		await fs.writeFile(telemetryPath, JSON.stringify(pendingCursorRecordingData, null, 2), "utf-8");
	}
	pendingCursorRecordingData = null;
}

// P4 — proactively seeds the media-links registry for a fresh recording so
// its camera/cursor-telemetry links can still be found later even if the
// screen video is moved, renamed, or imported into a different project.
// Best-effort: a registry write hiccup must never fail the recording flow.
async function registerRecordingMediaLinks(
	screenVideoPath: string,
	options: {
		webcamVideoPath?: string;
		webcamOffsetMs?: number;
		cursorCaptureMode?: CursorCaptureMode;
	},
) {
	try {
		const cursorTelemetryPath = `${screenVideoPath}.cursor.json`;
		const hasCursorTelemetry = await fs
			.access(cursorTelemetryPath, fsConstants.F_OK)
			.then(() => true)
			.catch(() => false);
		await registerMediaLinks(DEFAULT_RECORDINGS_DIR, screenVideoPath, {
			...(options.webcamVideoPath ? { webcamVideoPath: options.webcamVideoPath } : {}),
			...(options.webcamVideoPath && Number.isFinite(options.webcamOffsetMs)
				? { webcamOffsetMs: options.webcamOffsetMs }
				: {}),
			...(hasCursorTelemetry ? { cursorTelemetryPath } : {}),
			...(options.cursorCaptureMode ? { cursorCaptureMode: options.cursorCaptureMode } : {}),
		});
	} catch (error) {
		console.warn("[media-links] failed to register recording links:", error);
	}
}

function setCurrentRecordingSessionState(session: RecordingSession | null) {
	currentRecordingSession = session;
	currentVideoPath = session?.screenVideoPath ?? null;
}

function getSessionManifestPathForVideo(videoPath: string) {
	const parsedPath = path.parse(videoPath);
	const baseName = parsedPath.name.endsWith("-webcam")
		? parsedPath.name.slice(0, -"-webcam".length)
		: parsedPath.name;
	return path.join(parsedPath.dir, `${baseName}${RECORDING_SESSION_SUFFIX}`);
}

async function loadRecordedSessionForVideoPath(
	videoPath: string,
): Promise<RecordingSession | null> {
	try {
		const manifestPath = getSessionManifestPathForVideo(videoPath);
		if (!isPathAllowed(manifestPath)) {
			const parsedVideoPath = path.parse(videoPath);
			if (!isPathWithinDir(path.resolve(manifestPath), parsedVideoPath.dir)) {
				return null;
			}
		}

		const content = await fs.readFile(manifestPath, "utf-8");
		const session = normalizeRecordingSession(JSON.parse(content));
		if (!session) {
			return null;
		}

		const normalizedVideoPath = normalizePath(videoPath);
		const matchesScreen = normalizePath(session.screenVideoPath) === normalizedVideoPath;
		const matchesWebcam =
			typeof session.webcamVideoPath === "string" &&
			normalizePath(session.webcamVideoPath) === normalizedVideoPath;
		if (!matchesScreen && !matchesWebcam) {
			return null;
		}

		if (!isPathAllowed(session.screenVideoPath)) {
			const approvedScreen = await approveReadableVideoPath(session.screenVideoPath, [
				path.dirname(manifestPath),
				RECORDINGS_DIR,
			]);
			if (!approvedScreen) {
				return null;
			}
			session.screenVideoPath = approvedScreen;
		}

		if (session.webcamVideoPath && !isPathAllowed(session.webcamVideoPath)) {
			const approvedWebcam = await approveReadableVideoPath(session.webcamVideoPath, [
				path.dirname(manifestPath),
				RECORDINGS_DIR,
			]);
			if (!approvedWebcam) {
				session.webcamVideoPath = undefined;
			} else {
				session.webcamVideoPath = approvedWebcam;
			}
		}

		approveFilePath(session.screenVideoPath);
		if (session.webcamVideoPath) {
			approveFilePath(session.webcamVideoPath);
		}
		return session;
	} catch (error) {
		const nodeError = error as NodeJS.ErrnoException;
		if (nodeError.code !== "ENOENT") {
			console.error("Failed to restore recording session manifest:", error);
		}
		return null;
	}
}

// P4 — resolves the camera (and cursor-telemetry path, though callers that
// only care about the camera can ignore it) for a screen-recording video,
// trying the cheap path-adjacency sidecar first (handles "just recorded" and
// pre-existing recordings) and falling back to the fingerprint registry
// (handles the file having been moved/renamed/imported from elsewhere).
// `videoPath` must already be normalized + approved by the caller.
async function resolveMediaLinksForVideo(videoPath: string): Promise<{
	webcamVideoPath?: string;
	webcamOffsetMs?: number;
	cursorTelemetryPath?: string;
	resolvedVia: "sidecar" | "fingerprint" | "none";
}> {
	const session = await loadRecordedSessionForVideoPath(videoPath);
	const cursorTelemetryPath = `${videoPath}.cursor.json`;
	const hasCursorTelemetry = await fs
		.access(cursorTelemetryPath, fsConstants.F_OK)
		.then(() => true)
		.catch(() => false);

	if (session?.webcamVideoPath || hasCursorTelemetry) {
		// Opportunistic backfill so the link survives a later move even if this
		// recording predates the registry, or if its sidecar doesn't travel with it.
		await registerMediaLinks(DEFAULT_RECORDINGS_DIR, videoPath, {
			...(session?.webcamVideoPath ? { webcamVideoPath: session.webcamVideoPath } : {}),
			...(session?.webcamVideoPath && Number.isFinite(session.webcamOffsetMs)
				? { webcamOffsetMs: session.webcamOffsetMs }
				: {}),
			...(hasCursorTelemetry ? { cursorTelemetryPath } : {}),
		}).catch((error) => console.warn("[media-links] backfill failed:", error));

		return {
			...(session?.webcamVideoPath
				? {
						webcamVideoPath: session.webcamVideoPath,
						webcamOffsetMs: session.webcamOffsetMs ?? 0,
					}
				: {}),
			...(hasCursorTelemetry ? { cursorTelemetryPath } : {}),
			resolvedVia: "sidecar",
		};
	}

	try {
		const links = await findMediaLinksByFingerprint(DEFAULT_RECORDINGS_DIR, videoPath);
		if (links?.webcamVideoPath || links?.cursorTelemetryPath) {
			let webcamVideoPath = links.webcamVideoPath;
			if (webcamVideoPath && !isPathAllowed(webcamVideoPath)) {
				webcamVideoPath =
					(await approveReadableVideoPath(webcamVideoPath, getAllowedReadDirs())) ?? undefined;
			}
			return {
				...(webcamVideoPath ? { webcamVideoPath, webcamOffsetMs: links.webcamOffsetMs ?? 0 } : {}),
				...(links.cursorTelemetryPath ? { cursorTelemetryPath: links.cursorTelemetryPath } : {}),
				resolvedVia: "fingerprint",
			};
		}
	} catch (error) {
		console.warn("[media-links] fingerprint lookup failed:", error);
	}

	return { resolvedVia: "none" };
}

/**
 * Writes the diagnostic bundle a bug report needs, as a `.zip`: `diagnostic.json` with
 * app/OS facts, the capture helper's raw stdout/stderr and the tail of the main
 * process's log, next to that log's files whole (`main.log`, and `main.old.log` once it
 * has rotated), which reach back into earlier launches. Shared by the renderer's IPC call and
 * the menu/tray "Save Diagnostics" entry point in main.ts, which has no
 * renderer-side `projectState`/`logs` to offer and does not need to.
 */
export async function exportDiagnosticFile(payload: {
	error: string;
	stack?: string;
	projectState: unknown;
	logs: string[];
}) {
	const { filePath, canceled } = await dialog.showSaveDialog({
		title: "Save Diagnostic File",
		defaultPath: `openscreen-diagnostic-${Date.now()}.zip`,
		filters: [{ name: "ZIP", extensions: ["zip"] }],
	});

	if (canceled || !filePath) return { success: false, canceled: true };

	const HELPER_OUTPUT_MAX_BYTES = 64 * 1024;
	const MAIN_PROCESS_LOGS_MAX_BYTES = 256 * 1024;
	const tail = (s: string, max: number) => (s.length <= max ? s : s.slice(s.length - max));
	// Read before `logFileError` below, so a failed read is reported in the same bundle.
	const logFiles = mainLogFile.readFiles();

	const diagnostic = {
		timestamp: new Date().toISOString(),
		appVersion: app.getVersion(),
		platform: process.platform,
		arch: process.arch,
		// The same fact the About box leads with, and for the same reason: it is what
		// explains why a copy does or does not offer an update check. This file is the
		// artifact users actually attach, so it must not be the one that omits it.
		channel: getInstallChannel(),
		osRelease: os.release(),
		osVersion: os.version(),
		totalMemoryMB: Math.round(os.totalmem() / 1024 / 1024),
		nodeVersion: process.versions.node,
		electronVersion: process.versions.electron,
		chromeVersion: process.versions.chrome,
		error: payload.error,
		stack: payload.stack,
		projectState: payload.projectState,
		recentLogs: payload.logs,
		helperOutput: {
			linux: tail(lastLinuxCaptureSession?.helperOutput ?? "", HELPER_OUTPUT_MAX_BYTES),
		},
		mainProcessLogs: mainLogFile.readTail(MAIN_PROCESS_LOGS_MAX_BYTES),
		logFile: mainLogFile.filePath,
		logFileError: mainLogFile.lastError,
	};

	try {
		const json = Buffer.from(JSON.stringify(diagnostic, null, 2), "utf-8");
		await fs.writeFile(filePath, createZip([{ name: "diagnostic.json", data: json }, ...logFiles]));
		return { success: true, path: filePath };
	} catch (error) {
		console.error("Failed to write diagnostic file:", error);
		return { success: false, error: String(error) };
	}
}

export function registerIpcHandlers(
	createEditorWindow: () => void,
	createSourceSelectorWindow: () => BrowserWindow,
	createCountdownOverlayWindow: () => BrowserWindow,
	createNotesWindowWrapper: () => BrowserWindow,
	getMainWindow: () => BrowserWindow | null,
	getSourceSelectorWindow: () => BrowserWindow | null,
	getNotesWindow: () => BrowserWindow | null,
	getCountdownOverlayWindow?: () => BrowserWindow | null,
	onRecordingStateChange?: (recording: boolean, sourceName: string, preparing?: boolean) => void,
	_switchToHud?: () => void,
) {
	/** The HUD is recording a take. Set by `setAppRecording` only. */
	let appRecording = false;
	/**
	 * Every start and stop of a take goes through here: the browser path's `set-recording-state`
	 * and the native paths, which start and stop in this process. The tray shows it.
	 */
	const setAppRecording = (recording: boolean, sourceName: string, preparing = false) => {
		appRecording = recording;
		if (!recording && !preparing) cameraPreview.setCaptureAllowed(true);
		onRecordingStateChange?.(recording, sourceName, preparing);
	};
	const appSettings = new AppSettingsStore(app.getPath("userData"));
	const broadcastSelectedSource = (source: SelectedSource | null) => {
		for (const window of BrowserWindow.getAllWindows()) {
			if (!window.isDestroyed()) {
				window.webContents.send("selected-source-changed", source);
			}
		}
	};
	const sameSelectedSource = (left: SelectedSource | null, right: SelectedSource | null) =>
		left?.id === right?.id && left?.name === right?.name && left?.display_id === right?.display_id;

	/** The sources the pickers list, in their order. */
	async function getSourcesForPickers(opts: Electron.SourcesOptions) {
		// desktopCapturer.getSources can never settle where the GL stack cannot be
		// reached -- a container, a CI runner, a host whose ANGLE fails to
		// initialise. Bounded here rather than per-caller because every caller has
		// the same exposure and none of them can cancel this call: the CLI runners
		// (`sources`, `record`) and the GUI pickers (SourceSelector, RecStage) all
		// await it, and a renderer-side race would only stop *waiting* while this
		// keeps running and its reply goes to nobody. Rejecting is what turns an
		// indefinite spinner into the pickers' existing error branch.
		// How long it actually took, under the existing diagnostic flag. That
		// duration is what showed the headless hang (#462) to be bimodal -- ~17ms
		// or never -- and so not a threshold problem; see desktopSourceTypes.ts.
		const startedAt = Date.now();
		const diagnostic = isDiagnosticModeEnabled();
		let sources: Awaited<ReturnType<typeof desktopCapturer.getSources>>;
		try {
			sources = await withDeadline(
				getSourcesByType(
					opts,
					(typeOpts) => desktopCapturer.getSources(typeOpts),
					shouldEnumerateSourceTypesSeparately(process.env),
				),
				GET_SOURCES_TIMEOUT_MS,
				desktopSourceTimeoutMessage(GET_SOURCES_TIMEOUT_MS),
			);
		} catch (error) {
			if (diagnostic) {
				// The reason, not an assumption about it: this catch also sees a
				// getSources that rejected on its own, well inside the deadline, and
				// calling that a timeout would point the next reader at the wrong thing.
				// The deadline error carries its own wording.
				const reason = error instanceof Error ? error.message : String(error);
				console.info(
					`[get-sources] failed after ${Date.now() - startedAt}ms (types=${(opts?.types ?? []).join(",")}): ${reason}`,
				);
			}
			throw error;
		}
		if (diagnostic) {
			console.info(
				`[get-sources] returned ${sources.length} source(s) in ${Date.now() - startedAt}ms (types=${(opts?.types ?? []).join(",")})`,
			);
		}
		lastEnumeratedSources = mergeEnumeratedSources(lastEnumeratedSources, sources, opts?.types);
		const previousSelectedSource = selectedSource;
		const currentLive = selectedSource?.id
			? sources.find((source) => source.id === selectedSource?.id)
			: null;
		if (currentLive) {
			selectedSource = {
				id: currentLive.id,
				name: currentLive.name,
				display_id: currentLive.display_id,
			};
			selectedDesktopSource = currentLive;
		} else if (enumerationIncludesSourceKind(opts?.types, selectedSource?.id)) {
			selectedSource = null;
			selectedDesktopSource = null;
			const restored = resolveRecordingSource(appSettings.getSnapshot().lastSource, sources, {
				waylandPortal: await linuxPortalOwnsSources(findLinuxCaptureHelperPath(), process.env),
			});
			if (restored) {
				selectedSource = {
					id: restored.id,
					name: restored.name,
					display_id: restored.display_id,
				};
				selectedDesktopSource = lastEnumeratedSources.get(restored.id) ?? null;
			}
		}
		if (!sameSelectedSource(previousSelectedSource, selectedSource)) {
			broadcastSelectedSource(selectedSource);
		}
		return sources.map((source) => ({
			id: source.id,
			name: source.name,
			display_id: source.display_id,
			thumbnail: source.thumbnail ? source.thumbnail.toDataURL() : null,
			appIcon: source.appIcon ? source.appIcon.toDataURL() : null,
		}));
	}
	ipcMain.handle("get-sources", (_, opts) => getSourcesForPickers(opts));

	const selectSourceContext: SelectSourceContext<DesktopCapturerSource> = {
		generation: selectSourceGeneration,
		getSelected: () => ({ source: selectedSource, live: selectedDesktopSource }),
		setSelected: (source, live) => {
			selectedSource = source;
			selectedDesktopSource = live;
		},
		getCached: (id) => lastEnumeratedSources.get(id) ?? null,
		replaceCache: (sources) => {
			lastEnumeratedSources = new Map(sources.map((candidate) => [candidate.id, candidate]));
		},
	};

	async function selectSource(source: SelectedSource, options?: { persist?: boolean }) {
		const next = await selectSourceWithOwnership(
			selectSourceContext,
			{ id: source.id, name: source.name, display_id: source.display_id },
			options,
			{
				getSources: () =>
					desktopCapturer.getSources({
						types: ["screen", "window"],
						thumbnailSize: { width: 0, height: 0 },
						fetchWindowIcons: true,
					}),
				persist: (live) => {
					appSettings.setLastSource(describeRecordingSource(live as Required<SelectedSource>));
				},
				broadcast: broadcastSelectedSource,
				shouldPersist: shouldPersistSelectedSource,
			},
		);
		if (next) {
			const sourceSelectorWin = getSourceSelectorWindow();
			if (sourceSelectorWin) {
				sourceSelectorWin.close();
			}
		}
		return next;
	}
	ipcMain.handle("select-source", (_, source: SelectedSource, options?: { persist?: boolean }) =>
		selectSource(source, options),
	);

	ipcMain.handle("get-selected-source", async () => {
		const previousSelectedSource = selectedSource;
		if (await linuxPortalOwnsSources(findLinuxCaptureHelperPath(), process.env)) {
			selectedSource = null;
			selectedDesktopSource = null;
			if (!sameSelectedSource(previousSelectedSource, null)) {
				broadcastSelectedSource(null);
			}
			return null;
		}
		const lastSource = appSettings.getSnapshot().lastSource;
		const liveSelected =
			selectedSource?.id != null
				? {
						id: selectedSource.id,
						name: selectedSource.name,
						display_id: selectedSource.display_id ?? "",
					}
				: null;
		if (!shouldEnumerateRecordingSources(liveSelected, lastSource)) {
			return selectedSource;
		}
		const sources = await withDeadline(
			desktopCapturer.getSources({
				types: ["screen", "window"],
				thumbnailSize: { width: 0, height: 0 },
				fetchWindowIcons: false,
			}),
			GET_SOURCES_TIMEOUT_MS,
			`Desktop source restoration did not return within ${GET_SOURCES_TIMEOUT_MS}ms.`,
		);
		const decision = restoreRecordingSourceAfterEnumeration({
			selectedBefore: liveSelected,
			selectedAfter:
				selectedSource?.id != null
					? {
							id: selectedSource.id,
							name: selectedSource.name,
							display_id: selectedSource.display_id ?? "",
						}
					: null,
			lastSourceBefore: lastSource,
			lastSourceAfter: appSettings.getSnapshot().lastSource,
			sources,
		});
		if (!decision.apply) {
			return selectedSource;
		}
		lastEnumeratedSources = new Map(sources.map((source) => [source.id, source]));
		const restored = decision.restored;
		selectedDesktopSource = restored ? (lastEnumeratedSources.get(restored.id) ?? null) : null;
		selectedSource = restored
			? { id: restored.id, name: restored.name, display_id: restored.display_id }
			: null;
		if (!sameSelectedSource(previousSelectedSource, selectedSource)) {
			broadcastSelectedSource(selectedSource);
		}
		return selectedSource;
	});

	const recordingPrefs = registerRecordingPrefsHandlers(
		defaultRecordingPrefs,
		getMainWindow,
		() => BrowserWindow.getAllWindows(),
		(previous, next) => {
			// The key timing service's password prompt is answered when the toggle turns on,
			// never over a take. A toggle the service cannot honour goes back off, with the
			// reason, instead of staying on and recording nothing.
			if (!previous.keySoundsEnabled && next.keySoundsEnabled) {
				void keySounds.authorize().then((answer) => {
					if (answer === "ok") return;
					recordingPrefs.set({ keySoundsEnabled: false });
					for (const window of BrowserWindow.getAllWindows()) {
						if (!window.isDestroyed()) {
							window.webContents.send("key-sounds-unavailable", answer);
						}
					}
				});
			}
		},
	);

	ipcMain.handle("get-key-sounds-status", () => keySounds.status());

	ipcMain.handle("get-key-recording", async (_, videoPath?: string) => {
		const targetVideoPath = resolveApprovedVideoPath(
			videoPath ?? currentRecordingSession?.screenVideoPath,
		);
		if (!targetVideoPath) return null;
		return readKeySidecar(targetVideoPath, { recordingsDir: DEFAULT_RECORDINGS_DIR });
	});

	// Asked before every take starts. A disk that fills up mid-take used to be found only
	// when the take was saved, and the take was lost with it.
	ipcMain.handle("check-recording-storage", async () => {
		const problem = await recordingStorageProblem(RECORDINGS_DIR);
		if (!problem) return { success: true };
		if (problem.kind === "unavailable") {
			return {
				success: false,
				error: mainT("dialogs", "recording.folderUnavailable", { path: RECORDINGS_DIR }),
			};
		}
		const availableMb = Math.max(0, Math.floor(problem.availableBytes / (1024 * 1024)));
		return {
			success: false,
			error: mainT("dialogs", "recording.lowDiskSpace", { availableMb }),
		};
	});

	ipcMain.handle("get-recordings-dir", () => getRecordingsDirInfo());

	// The folder comes from the native picker, never from the renderer: everything in it
	// becomes readable through the media handlers.
	ipcMain.handle("choose-recordings-dir", async (event) => {
		const result = await showOpenDialogOver(BrowserWindow.fromWebContents(event.sender), {
			title: mainT("dialogs", "fileDialogs.selectRecordingsFolder"),
			defaultPath: RECORDINGS_DIR,
			properties: ["openDirectory", "createDirectory"],
		});
		if (result.canceled || result.filePaths.length === 0) {
			return { success: false, canceled: true };
		}
		try {
			return { success: true, path: await setRecordingsDir(result.filePaths[0]) };
		} catch (error) {
			console.error("Failed to switch recordings folder:", error);
			return { success: false, message: String(error) };
		}
	});

	ipcMain.handle("reset-recordings-dir", async () => {
		try {
			return { success: true, path: await setRecordingsDir(null) };
		} catch (error) {
			console.error("Failed to reset recordings folder:", error);
			return { success: false, message: String(error) };
		}
	});

	/** The selection the direct X11 backend records; the portal path takes none. */
	async function linuxX11Source(): Promise<{ source?: NativeLinuxCaptureSource }> {
		const helperPath = findLinuxCaptureHelperPath();
		if (!helperPath || (await linuxCaptureBackend(helperPath, process.env)) !== "x11") return {};
		return { source: resolveX11CaptureSource(selectedSource, screen.getAllDisplays()) };
	}

	ipcMain.handle("open-source-selector", async () => {
		// Nothing to open on Wayland WHEN THE NATIVE HELPER IS THERE. The selector's
		// own `desktopCapturer.getSources()` raises a portal dialog — a SECOND
		// one, for a session that is thrown away — and whatever it returns cannot
		// reach the helper, because `SelectSources` has no parameter naming a
		// source. Refusing keeps that dialog from appearing at all.
		//
		// Without the helper the recorder falls back to Chromium's capture, which
		// DOES consume a source id, so the picker has to stay reachable there or
		// that path could never start.
		if (await linuxPortalOwnsSources(findLinuxCaptureHelperPath(), process.env)) {
			return { opened: false, reason: "portal-owns-selection" };
		}

		const sourceSelectorWin = getSourceSelectorWindow();
		if (sourceSelectorWin) {
			sourceSelectorWin.focus();
			return { opened: true };
		}
		createSourceSelectorWindow();
		return { opened: true };
	});

	const cameraPreview = new CameraPreviewController(
		createCameraPreviewWindow,
		resizeCameraPreviewWindow,
		usesWaylandBackend(app.commandLine, process.env) ? parkCameraPreviewWindow : undefined,
		(owner) => BrowserWindow.fromWebContents(owner),
	);
	// destroy() bypasses the preview close-to-hide handler during application shutdown.
	app.on("before-quit", () => cameraPreview.dispose());
	ipcMain.handle("camera-preview:configure", (event, enabled: unknown, visible: unknown) => {
		if (
			event.sender !== getMainWindow()?.webContents ||
			new URL(event.sender.getURL()).searchParams.get("windowType") !== "hud-overlay"
		)
			return;
		cameraPreview.configure(event.sender, enabled === true, visible === true);
	});
	ipcMain.handle("camera-preview:prepare-capture", (event) => {
		if (event.sender === getMainWindow()?.webContents) {
			return cameraPreview.prepareCapture();
		}
	});
	ipcMain.handle("camera-preview:restore-capture", (event, token: unknown) => {
		if (
			event.sender === getMainWindow()?.webContents &&
			!appRecording &&
			!linuxNativeCaptureSession
		) {
			cameraPreview.restoreCapture(token);
		}
	});
	ipcMain.handle("camera-preview:frame", (event, jpeg: unknown, aspectRatio: unknown) =>
		cameraPreview.frame(event.sender, jpeg, aspectRatio),
	);
	ipcMain.handle("camera-preview:hide", (event) => cameraPreview.hide(event.sender));
	ipcMain.handle("camera-preview:resize", (event, diameter: unknown) =>
		cameraPreview.resize(event.sender, diameter),
	);

	ipcMain.handle("open-notes", async () => {
		const notesWindow = getNotesWindow();
		if (notesWindow) {
			bringToFront(notesWindow);
			return { opened: true };
		}

		createNotesWindowWrapper();
		return { opened: true };
	});

	ipcMain.handle("switch-to-editor", () => {
		// createEditorWindow already closes the current mainWindow (the HUD) before
		// opening the editor. Closing it here too double-closes, leaving ghost
		// transparent windows and compounding the HUD shadow each cycle.
		createEditorWindow();
	});

	ipcMain.handle("switch-to-hud", () => {
		_switchToHud?.();
		return { success: true };
	});

	/** The editor's Record button: over to the HUD, which starts the take by itself. */
	function startNewRecording() {
		_switchToHud?.();
		const hudWindow = getMainWindow();
		if (hudWindow && !hudWindow.isDestroyed()) {
			const sendAutoStart = () => hudWindow.webContents.send("hud-auto-start-recording");
			if (hudWindow.webContents.isLoading()) {
				hudWindow.webContents.once("did-finish-load", sendAutoStart);
			} else {
				sendAutoStart();
			}
		}
	}
	ipcMain.handle("start-new-recording", () => {
		startNewRecording();
		return { success: true };
	});

	// Counts the countdowns that showed the overlay, so a Linux hide still waiting on its cleared
	// frame can tell that a newer countdown has taken the overlay over (`countdownOverlay.ts`).
	let countdownOverlayShows = 0;
	ipcMain.handle("countdown-overlay-show", async (_, value: number, runId: number) => {
		countdownOverlayShows += 1;
		const overlayWindow = getCountdownOverlayWindow?.() ?? createCountdownOverlayWindow();
		if (overlayWindow.isDestroyed()) {
			return;
		}

		// Wait for the first frame before showing, else Chromium flashes a black
		// rectangle because it hasn't rendered any pixels yet.
		if (overlayWindow.webContents.isLoading()) {
			await new Promise<void>((resolve) => {
				overlayWindow.once("ready-to-show", resolve);
			});
		}

		if (!overlayWindow.isVisible()) {
			overlayWindow.showInactive();
		}

		overlayWindow.webContents.send("countdown-overlay-value", value, runId);
	});

	ipcMain.handle("countdown-overlay-set-value", (_, value: number, runId: number) => {
		const overlayWindow = getCountdownOverlayWindow?.();
		if (!overlayWindow || overlayWindow.isDestroyed()) {
			return;
		}

		overlayWindow.webContents.send("countdown-overlay-value", value, runId);
	});

	// Resolves once the overlay is hidden, and the renderer starts the take only then: on Linux
	// that is after a frame without the digit has been painted, so the capture cannot record it.
	ipcMain.handle("countdown-overlay-hide", async (_, runId: number) => {
		const overlayWindow = getCountdownOverlayWindow?.();
		if (!overlayWindow || overlayWindow.isDestroyed()) {
			return;
		}

		const showsAtHide = countdownOverlayShows;
		await hideCountdownOverlay(overlayWindow, runId, {
			isSuperseded: () => countdownOverlayShows !== showsAtHide,
		});
	});

	ipcMain.handle("is-native-linux-capture-available", async () => {
		const helperPath = findLinuxCaptureHelperPath();
		return helperPath
			? {
					success: true,
					available: true,
					helperPath,
					backend: await linuxCaptureBackend(helperPath, process.env),
				}
			: { success: true, available: false, reason: "missing-helper" };
	});

	/**
	 * Raises the compositor's picker and stops there, holding the grant.
	 *
	 * Best-effort by contract: every failure returns `success: false` rather than
	 * throwing, because the caller's fallback is simply to start normally and get
	 * the picker after its countdown — the behaviour that shipped before this
	 * existed. Nothing downstream may depend on a prepare having succeeded.
	 */
	ipcMain.handle(
		"prepare-native-linux-recording",
		async (_, request: NativeLinuxRecordingRequest) => {
			if (linuxNativeCaptureSession) {
				return { success: false, reason: "already-recording" };
			}
			discardPreparedLinuxCapture("superseded by a new prepare");
			const token = Symbol("prepare-native-linux-recording");
			preparingLinuxCaptureToken = token;

			try {
				const helperPath = findLinuxCaptureHelperPath();
				if (!helperPath) {
					return { success: false, reason: "missing-helper" };
				}
				// A prepare only raises the portal's picker ahead of the countdown. Direct X11
				// has none, and a helper spawned now would record the source selected now
				// rather than the one selected when the take starts.
				if ((await linuxCaptureBackend(helperPath, process.env)) === "x11") {
					return { success: false, reason: "no-portal-picker" };
				}
				const recordingId =
					typeof request?.recordingId === "number" && Number.isFinite(request.recordingId)
						? request.recordingId
						: Date.now();
				const outputPath = path.join(RECORDINGS_DIR, `${RECORDING_FILE_PREFIX}${recordingId}.mp4`);
				const cursorCaptureMode =
					normalizeCursorCaptureMode(request?.cursor?.mode) ?? "editable-overlay";

				await fs.mkdir(RECORDINGS_DIR, { recursive: true });

				// Ahead of the picker and the countdown: a connection that still owes the key
				// timing service its prompt gets it now, not over the first frames.
				if (recordingPrefs.get().keySoundsEnabled) {
					await keySounds.authorize();
				}

				const session = new LinuxNativeCaptureSession({
					outputPath,
					cursorMode: portalCursorMode(cursorCaptureMode),
					fps: request.video.fps,
					...(request.video.bitrate ? { bitrate: request.video.bitrate } : {}),
					audio: {
						system: { enabled: request.audio.system.enabled },
						microphone: {
							enabled: request.audio.microphone.enabled,
							...(request.audio.microphone.deviceName
								? { deviceName: request.audio.microphone.deviceName }
								: {}),
							gain: request.audio.microphone.gain,
						},
					},
					maxCursorSamples: MAX_CURSOR_SAMPLES,
					deferStart: true,
				});
				lastLinuxCaptureSession = session;

				cameraPreview.setCaptureAllowed(false);
				await session.start();
				// The picker is up now. No timeout: a human is reading a dialog.
				await session.waitUntilSourceSelected();

				// Cancelled or superseded while the picker was up. Discard rather
				// than assign: this grant is for a recording nobody is waiting for
				// any more, and keeping it would leave the sharing indicator on.
				if (preparingLinuxCaptureToken !== token) {
					session.discard();
					return { success: false, reason: "cancelled" };
				}
				preparingLinuxCaptureToken = null;

				cameraPreview.setCaptureAllowed(session.grantedSourceKind === "window");
				preparedLinuxCapture = { session, outputPath, request };
				return {
					success: true,
					recordingId,
					sourceKind: session.grantedSourceKind ?? null,
				};
			} catch (error) {
				console.warn("Could not prepare the native Linux capture:", error);
				// The portal may have come or gone since the probe.
				resetLinuxCaptureBackendProbe();
				// A newer prepare or take owns the session and the preview suspension now:
				// a stale failure must not discard the one or lift the other.
				const superseded =
					(preparingLinuxCaptureToken !== null && preparingLinuxCaptureToken !== token) ||
					preparedLinuxCapture !== null ||
					linuxNativeCaptureSession !== null;
				if (!superseded) {
					discardPreparedLinuxCapture("prepare failed");
					cameraPreview.setCaptureAllowed(true);
				}
				// The renderer drops the whole start on this one: falling back to a
				// normal start would count down and raise the picker a second time.
				if (isPortalCancelled(error)) return { success: false, reason: "portal-cancelled" };
				return { success: false, error: String(error) };
			}
		},
	);

	/** Drops a prepared session, e.g. when the countdown was cancelled. */
	ipcMain.handle("cancel-native-linux-prepare", async () => {
		discardPreparedLinuxCapture("cancelled by the renderer");
		if (!linuxNativeCaptureSession && !appRecording) cameraPreview.setCaptureAllowed(true);
		return { success: true };
	});

	ipcMain.handle(
		"start-native-linux-recording",
		async (_, request: NativeLinuxRecordingRequest) => {
			let outputPath: string | null = null;
			try {
				if (linuxNativeCaptureSession) {
					return { success: false, error: "Native Linux capture is already running." };
				}
				if (!findLinuxCaptureHelperPath()) {
					return { success: false, error: "Native Linux capture helper is not available." };
				}

				const recordingId =
					typeof request?.recordingId === "number" && Number.isFinite(request.recordingId)
						? request.recordingId
						: Date.now();
				outputPath = path.join(RECORDINGS_DIR, `${RECORDING_FILE_PREFIX}${recordingId}.mp4`);
				const cursorCaptureMode =
					normalizeCursorCaptureMode(request?.cursor?.mode) ?? "editable-overlay";

				await fs.mkdir(RECORDINGS_DIR, { recursive: true });

				// A session prepared before the countdown, if there was one. Taking
				// it here rather than requiring it is what keeps every caller
				// working: a path that never prepared still gets a full start
				// below, just with the picker after its countdown instead of
				// before. Nothing has to know which path it is on.
				const prepared = takePreparedLinuxSession(outputPath, request);
				const session =
					prepared ??
					new LinuxNativeCaptureSession({
						...(await linuxX11Source()),
						outputPath,
						cursorMode: portalCursorMode(cursorCaptureMode),
						fps: request.video.fps,
						...(request.video.bitrate ? { bitrate: request.video.bitrate } : {}),
						audio: {
							system: { enabled: request.audio.system.enabled },
							microphone: {
								enabled: request.audio.microphone.enabled,
								...(request.audio.microphone.deviceName
									? { deviceName: request.audio.microphone.deviceName }
									: {}),
								gain: request.audio.microphone.gain,
							},
						},
						maxCursorSamples: MAX_CURSOR_SAMPLES,
						// Held until `arm()` below, which waits for the picker to leave the
						// screen: with no countdown in between (Restart), frame 0 showed it.
						deferStart: true,
					});
				lastLinuxCaptureSession = session;

				console.info("[native-linux] starting capture", {
					outputPath,
					prepared: Boolean(prepared),
					cursor: { mode: cursorCaptureMode },
					audio: request.audio,
					video: request.video,
				});

				if (!prepared) {
					cameraPreview.setCaptureAllowed(false);
					await session.start();
					// Blocks until the user answers the portal picker, which has no
					// upper bound. On this path the countdown has already run.
					await session.waitUntilSourceSelected();
				}
				cameraPreview.setCaptureAllowed(session.grantedSourceKind === "window");
				// Before the capture is armed, so a prompt still owed is not in the take.
				await keySounds.begin(recordingPrefs.get().keySoundsEnabled);
				// Idempotent, and a no-op for a session that was not deferred.
				session.arm();
				await session.waitUntilCapturing();

				linuxNativeCaptureSession = session;
				linuxNativeCaptureRecordingId = recordingId;
				// A helper that dies mid-take drives the renderer's own stop:
				// the HUD stops counting and the editor opens on what was recorded.
				session.onInterrupted = () => {
					const hudWindow = getMainWindow();
					if (hudWindow && !hudWindow.isDestroyed()) {
						hudWindow.webContents.send("stop-recording-from-tray");
					}
				};
				// The portal may lack EMBEDDED and get METADATA instead (#1357): the
				// pointer is then not in the pixels, so the editor has to draw it.
				linuxNativeCaptureCursorMode =
					session.cursorMode === "metadata" ? "editable-overlay" : cursorCaptureMode;

				// The portal's answer, not an in-app selection — on Wayland there
				// is none to have. This used to read `selectedSource || { name:
				// "Screen" }`, so the tray confidently displayed the name of a
				// window the capture had never been told about.
				linuxNativeCaptureSourceLabel = linuxSourceLabel(session.grantedSourceKind);
				setAppRecording(true, linuxNativeCaptureSourceLabel);

				return { success: true, recordingId, path: outputPath };
			} catch (error) {
				console.error("Failed to start native Linux recording:", error);
				await keySounds.cancel();
				resetLinuxCaptureBackendProbe();
				cameraPreview.setCaptureAllowed(true);
				linuxNativeCaptureSession = null;
				linuxNativeCaptureRecordingId = null;
				linuxNativeCaptureCursorMode = "editable-overlay";
				// The helper opens its mp4 on the first frame, before it reports capture
				// started, so an encoder that failed there leaves it empty.
				if (outputPath) {
					await removeEmptyCaptureOutput(outputPath);
				}
				if (isPortalCancelled(error)) return { success: false, cancelled: true };
				return { success: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
	);

	ipcMain.handle("pause-native-linux-recording", async () => {
		if (!linuxNativeCaptureSession) {
			return { success: false, error: "Native Linux capture is not running." };
		}
		linuxNativeCaptureSession.pause();
		return { success: true };
	});

	ipcMain.handle("resume-native-linux-recording", async () => {
		if (!linuxNativeCaptureSession) {
			return { success: false, error: "Native Linux capture is not running." };
		}
		linuxNativeCaptureSession.resume();
		return { success: true };
	});

	ipcMain.handle("stop-native-linux-recording", async (_, discard?: boolean) => {
		const session = linuxNativeCaptureSession;
		const recordingId = linuxNativeCaptureRecordingId ?? Date.now();
		const cursorCaptureMode = linuxNativeCaptureCursorMode;

		if (!session) {
			return { success: false, error: "Native Linux capture is not running." };
		}

		try {
			if (discard) {
				session.discard();
				const discarded = path.join(RECORDINGS_DIR, `${RECORDING_FILE_PREFIX}${recordingId}.mp4`);
				await Promise.all([
					fs.rm(discarded, { force: true }),
					fs.rm(`${discarded}.cursor.json`, { force: true }),
					keySounds.cancel(discarded),
				]);
				return { success: true, discarded: true };
			}

			let result: Awaited<ReturnType<LinuxNativeCaptureSession["stop"]>>;
			try {
				result = await session.stop();
			} catch (error) {
				// A Stop the user asked for fails as before, with the helper's reason.
				if (!session.interrupted) {
					throw error;
				}
				// The raw reason is in the log; the user is told what happened to the take.
				console.error("Failed to stop native Linux recording:", error);
				return { success: false, error: mainT("dialogs", "recording.captureLost") };
			}
			// Worded here, never from the helper's text (its warnings are diagnostics).
			result.warning =
				[
					result.interrupted
						? mainT("dialogs", "recording.captureInterrupted", {
								duration: formatDuration(result.durationMs / 1000),
							})
						: undefined,
					result.audioLost ? mainT("dialogs", "recording.audioLost") : undefined,
				]
					.filter(Boolean)
					.join("\n\n") || undefined;
			nativeRecordingWarning = result.warning
				? { screenVideoPath: result.path, message: result.warning }
				: null;

			// The helper collects cursor samples itself, from the same portal
			// session that produced the pixels, so there is no separate sampler
			// to stop and no clock offset to correct — the two are one recording.
			if (cursorCaptureMode === "editable-overlay" && result.cursor.samples.length > 0) {
				await fs.writeFile(
					`${result.path}.cursor.json`,
					JSON.stringify(result.cursor, null, 2),
					"utf-8",
				);
			}

			// Key timing was gathered outside the helper, on the wall clock: it is put on the
			// take's clock here, with the same zero and the same pauses as the cursor's. A
			// failure costs the take its key sounds, never the take.
			const { startMs, pauseRanges } = session.recordingClock;
			const keyRecording = await keySounds
				.finish(result.path, startMs, pauseRanges)
				.catch((error) => {
					console.warn("[key-sounds] could not save key timing:", error);
					return null;
				});

			const session_: RecordingSession = {
				screenVideoPath: result.path,
				createdAt: recordingId,
				cursorCaptureMode,
				...(result.windowRect ? { windowRect: result.windowRect } : {}),
			};
			setCurrentRecordingSessionState(session_);
			currentProjectPath = null;

			const sessionManifestPath = path.join(
				RECORDINGS_DIR,
				`${path.parse(result.path).name}${RECORDING_SESSION_SUFFIX}`,
			);
			await fs.writeFile(sessionManifestPath, JSON.stringify(session_, null, 2), "utf-8");
			await registerRecordingMediaLinks(result.path, { cursorCaptureMode });

			console.info("[native-linux] capture stored", {
				path: result.path,
				frames: result.frames,
				droppedFrames: result.droppedFrames,
				durationMs: result.durationMs,
				videoEncoder: result.videoEncoder,
				cursorSamples: result.cursor.samples.length,
				keySamples: keyRecording?.samples.length ?? 0,
			});

			return {
				success: true,
				path: result.path,
				session: session_,
				...(result.warning ? { warning: result.warning } : {}),
				message: "Native Linux recording session stored successfully",
			};
		} catch (error) {
			console.error("Failed to stop native Linux recording:", error);
			return { success: false, error: String(error) };
		} finally {
			// A stop that failed before the key timing was saved must still stop the listening.
			await keySounds.cancel();
			linuxNativeCaptureSession = null;
			linuxNativeCaptureRecordingId = null;
			linuxNativeCaptureCursorMode = "editable-overlay";
			const stoppedLabel = linuxNativeCaptureSourceLabel ?? linuxSourceLabel();
			linuxNativeCaptureSourceLabel = null;
			setAppRecording(false, stoppedLabel);
		}
	});

	// On-disk write streams for in-progress recordings, keyed by output file name.
	// Chunks append as they arrive so the renderer never buffers the full video (#616).
	// Declared here because both the webcam attach below and store-recorded-session
	// finalize through the same registry.
	const recordingStreams = new RecordingStreamRegistry();
	registerRecordingStreamHandlers(ipcMain, recordingStreams, resolveRecordingOutputPath);

	/**
	 * Writes a browser-recorded webcam clip next to a natively-recorded screen
	 * video and rewrites the session manifest to include both.
	 *
	 * The capture helper leaves the camera to the renderer's `MediaRecorder`:
	 * opening the device a second time from the helper would fight the preview
	 * for an exclusive claim, and buys nothing that the screen capture needs.
	 */
	const attachNativeWebcamRecording = async (payload: AttachNativeWebcamRecordingInput) => {
		try {
			{
				const screenVideoPath = normalizeVideoSourcePath(payload.screenVideoPath);
				if (!screenVideoPath || !isPathWithinDir(screenVideoPath, RECORDINGS_DIR)) {
					return {
						success: false,
						error: "Native Linux webcam attachment requires a recording output path.",
					};
				}

				await fs.access(screenVideoPath, fsConstants.R_OK);

				if (!payload.webcam?.fileName) {
					return {
						success: false,
						error: "Native Linux webcam attachment is missing video data.",
					};
				}

				const webcamVideoPath = resolveRecordingOutputPath(payload.webcam.fileName);
				// A streamed webcam arrives with an empty buffer: its bytes are already on
				// disk, so close the stream and keep the file rather than writing it here.
				// Nothing multi-gigabyte crosses IPC or gets flattened into one Buffer (#253).
				const webcamStreamed = await finalizeRecordingFile(
					recordingStreams,
					payload.webcam.fileName,
					webcamVideoPath,
					payload.webcam.videoData,
				);
				// Mirrors finalizeRecordingFile's own condition, so this fires exactly when
				// it wrote nothing and the session would point at a file that isn't there.
				if (
					!webcamStreamed &&
					!(payload.webcam.videoData && payload.webcam.videoData.byteLength > 0)
				) {
					return {
						success: false,
						error: "Native Linux webcam attachment is missing video data.",
					};
				}
				// Streamed files lack the WebM Duration header, which the editor needs to
				// scale its timeline. Best-effort: a failed repair leaves the clip intact.
				if (webcamStreamed && isValidDurationMs(payload.durationMs)) {
					await repairRecordingContainer(webcamVideoPath, payload.durationMs);
				}

				const createdAt =
					typeof payload.recordingId === "number" && Number.isFinite(payload.recordingId)
						? payload.recordingId
						: Date.now();
				const cursorCaptureMode = normalizeCursorCaptureMode(payload.cursorCaptureMode);
				const webcamOffsetMs = Number.isFinite(payload.webcamOffsetMs)
					? payload.webcamOffsetMs
					: undefined;
				// This rewrites the manifest the stop handler wrote for the same take,
				// so what that one knew about the screen recording has to be carried
				// across: the renderer never held it to send it back.
				const windowRect =
					currentRecordingSession?.screenVideoPath === screenVideoPath
						? currentRecordingSession.windowRect
						: undefined;
				const session: RecordingSession = {
					screenVideoPath,
					webcamVideoPath,
					createdAt,
					...(webcamOffsetMs !== undefined ? { webcamOffsetMs } : {}),
					...(cursorCaptureMode ? { cursorCaptureMode } : {}),
					...(windowRect ? { windowRect } : {}),
				};
				setCurrentRecordingSessionState(session);
				currentProjectPath = null;

				const sessionManifestPath = path.join(
					RECORDINGS_DIR,
					`${path.parse(screenVideoPath).name}${RECORDING_SESSION_SUFFIX}`,
				);
				await fs.writeFile(sessionManifestPath, JSON.stringify(session, null, 2), "utf-8");
				await registerRecordingMediaLinks(screenVideoPath, {
					webcamVideoPath,
					webcamOffsetMs,
					cursorCaptureMode,
				});

				return {
					success: true,
					path: screenVideoPath,
					session,
					message: "Native Linux webcam recording attached successfully",
				};
			}
		} catch (error) {
			console.error("Failed to attach native Linux webcam recording:", error);
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	};

	ipcMain.handle(
		"attach-native-linux-webcam-recording",
		(_, payload: AttachNativeWebcamRecordingInput) => attachNativeWebcamRecording(payload),
	);

	ipcMain.handle("store-recorded-session", async (_, payload: StoreRecordedSessionInput) => {
		try {
			return await storeRecordedSessionFiles(payload);
		} catch (error) {
			console.error("Failed to store recording session:", error);
			return {
				success: false,
				message: "Failed to store recording session",
				error: String(error),
			};
		}
	});

	async function storeRecordedSessionFiles(payload: StoreRecordedSessionInput) {
		const createdAt =
			typeof payload.createdAt === "number" && Number.isFinite(payload.createdAt)
				? payload.createdAt
				: Date.now();
		const cursorCaptureMode = normalizeCursorCaptureMode(payload.cursorCaptureMode);
		const screenVideoPath = resolveRecordingOutputPath(payload.screen.fileName);
		const screenStreamed = await finalizeRecordingFile(
			recordingStreams,
			payload.screen.fileName,
			screenVideoPath,
			payload.screen.videoData,
		);

		let webcamVideoPath: string | undefined;
		let webcamStreamed = false;
		if (payload.webcam) {
			webcamVideoPath = resolveRecordingOutputPath(payload.webcam.fileName);
			webcamStreamed = await finalizeRecordingFile(
				recordingStreams,
				payload.webcam.fileName,
				webcamVideoPath,
				payload.webcam.videoData,
			);
		}

		// MediaRecorder occasionally produces a 0-byte file
		// when the display stream is captured but no frames are produced (the
		// streaming WriteStream was opened but never received any chunks). Detect
		// the bad file here so the recording fails loudly instead of opening the
		// editor on a file the <video> element can't decode. The WebM EBML header
		// alone is ~33 bytes; 1KB rules out a header-only file with no frames.
		const MIN_VALID_BYTES = 1024;
		try {
			const screenStat = await fs.stat(screenVideoPath);
			if (screenStat.size < MIN_VALID_BYTES) {
				await fs.unlink(screenVideoPath).catch(() => undefined);
				if (webcamVideoPath) {
					await fs.unlink(webcamVideoPath).catch(() => undefined);
				}
				return {
					success: false,
					message: `Screen recording is empty (${screenStat.size} bytes). The screen capture did not produce any frames — this can happen when the display source changes during recording. Try recording again.`,
				};
			}
		} catch (statError) {
			// file missing is fatal; any other stat error is non-fatal, the
			// editor will surface the load error on its own.
			if ((statError as NodeJS.ErrnoException).code === "ENOENT") {
				return {
					success: false,
					message: "Screen recording file is missing on disk.",
				};
			}
		}

		// Streamed files lack the WebM Duration header (renderer no longer holds the
		// blob), so repair the container on disk for the editor's seek bar and timeline.
		// Best-effort, independent per file, so they run together.
		if (isValidDurationMs(payload.durationMs)) {
			const patches: Promise<unknown>[] = [];
			if (screenStreamed) {
				patches.push(repairRecordingContainer(screenVideoPath, payload.durationMs));
			}
			if (webcamStreamed && webcamVideoPath) {
				patches.push(repairRecordingContainer(webcamVideoPath, payload.durationMs));
			}
			await Promise.all(patches);
		}

		const webcamOffsetMs =
			webcamVideoPath && Number.isFinite(payload.webcamOffsetMs)
				? payload.webcamOffsetMs
				: undefined;
		const session: RecordingSession = webcamVideoPath
			? {
					screenVideoPath,
					webcamVideoPath,
					createdAt,
					...(webcamOffsetMs !== undefined ? { webcamOffsetMs } : {}),
					...(cursorCaptureMode ? { cursorCaptureMode } : {}),
				}
			: { screenVideoPath, createdAt, ...(cursorCaptureMode ? { cursorCaptureMode } : {}) };
		// Sidecar BEFORE the session is published, as the native stop path already
		// does it. Publishing first opens a window where `getCurrentRecordingSession` hands
		// the editor a take whose `.cursor.json` is not on disk yet, and the editor's
		// fresh-take auto-zoom reads that file the moment it imports -- an empty read there
		// is indistinguishable from a take with no click, so the zooms are silently
		// skipped.
		await writePendingCursorTelemetry(screenVideoPath);
		setCurrentRecordingSessionState(session);
		currentProjectPath = null;

		const sessionManifestPath = path.join(
			RECORDINGS_DIR,
			`${path.parse(payload.screen.fileName).name}${RECORDING_SESSION_SUFFIX}`,
		);
		await fs.writeFile(sessionManifestPath, JSON.stringify(session, null, 2), "utf-8");
		await registerRecordingMediaLinks(screenVideoPath, {
			webcamVideoPath,
			webcamOffsetMs,
			cursorCaptureMode,
		});

		return {
			success: true,
			path: screenVideoPath,
			session,
			message: "Recording session stored successfully",
		};
	}

	ipcMain.handle("store-recorded-video", async (_, videoData: ArrayBuffer, fileName: string) => {
		try {
			return await storeRecordedSessionFiles({
				screen: { videoData, fileName },
				createdAt: Date.now(),
			});
		} catch (error) {
			console.error("Failed to store recorded video:", error);
			return {
				success: false,
				message: "Failed to store recorded video",
				error: String(error),
			};
		}
	});

	ipcMain.handle("get-recorded-video-path", async () => {
		try {
			if (currentRecordingSession?.screenVideoPath) {
				return { success: true, path: currentRecordingSession.screenVideoPath };
			}

			const files = await fs.readdir(RECORDINGS_DIR);
			const videoFiles = files.filter(
				(file) => file.endsWith(".webm") && !file.endsWith("-webcam.webm"),
			);

			if (videoFiles.length === 0) {
				return { success: false, message: "No recorded video found" };
			}

			const latestVideo = videoFiles.sort().reverse()[0];
			const videoPath = path.join(RECORDINGS_DIR, latestVideo);

			return { success: true, path: videoPath };
		} catch (error) {
			console.error("Failed to get video path:", error);
			return { success: false, message: "Failed to get video path", error: String(error) };
		}
	});

	ipcMain.handle(
		"set-recording-state",
		async (
			_,
			recording: boolean,
			recordingId?: number,
			cursorCaptureMode?: CursorCaptureMode,
			reserveOnly?: boolean,
		) => {
			const source = selectedSource || { name: "Screen" };
			if (recording) {
				// Claim the take synchronously, before cursor setup yields to an updater.
				setAppRecording(recording, source.name, true);
				if (reserveOnly) return { success: true };
			}
			const normalizedCursorCaptureMode =
				normalizeCursorCaptureMode(cursorCaptureMode) ?? "editable-overlay";
			if (recording && normalizedCursorCaptureMode === "editable-overlay") {
				await startCursorRecording(recordingId);
			} else {
				await stopCursorRecording();
			}

			setAppRecording(recording, source.name);
			return { success: true };
		},
	);

	ipcMain.handle("get-cursor-telemetry", async (_, videoPath?: string) => {
		const targetVideoPath = resolveApprovedVideoPath(
			videoPath ?? currentRecordingSession?.screenVideoPath,
		);
		if (!targetVideoPath) {
			return { success: true, samples: [] };
		}

		return readCursorTelemetryFile(targetVideoPath);
	});

	// Protocol allowlist. `shell.openExternal` hands the string to the OS handler,
	// so `file:`, `ms-msdt:`, a UNC path, or any registered custom scheme is a
	// launch primitive — the renderer runs with webSecurity:false and now renders
	// model-generated content, so "the renderer is trusted" is not a strong enough
	// premise to skip this. http/https/mailto is everything the app actually opens.
	const EXTERNAL_URL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

	ipcMain.handle("open-external-url", async (_, url: string) => {
		try {
			const parsed = new URL(url);
			if (!EXTERNAL_URL_PROTOCOLS.has(parsed.protocol)) {
				console.warn(`Refused to open external URL with protocol ${parsed.protocol}`);
				return { success: false, error: `Unsupported URL protocol: ${parsed.protocol}` };
			}
			await shell.openExternal(parsed.toString());
			return { success: true };
		} catch (error) {
			console.error("Failed to open URL:", error);
			return { success: false, error: String(error) };
		}
	});

	// Return base path for assets so renderer can resolve file:// paths in production
	ipcMain.handle("get-asset-base-path", () => {
		return resolveAssetBasePath();
	});

	ipcMain.handle(
		"pick-export-save-path",
		async (event, fileName: string, exportFolder?: string) => {
			try {
				const isGif = fileName.toLowerCase().endsWith(".gif");
				const filters = isGif
					? [{ name: mainT("dialogs", "fileDialogs.gifImage"), extensions: ["gif"] }]
					: [{ name: mainT("dialogs", "fileDialogs.mp4Video"), extensions: ["mp4"] }];

				// Prefer the user's last export folder if it still exists, else ~/Downloads.
				// Validate here because the renderer can't stat the filesystem.
				let defaultDir = app.getPath("downloads");
				if (exportFolder) {
					try {
						const stats = await fs.stat(exportFolder);
						if (stats.isDirectory()) {
							defaultDir = exportFolder;
						}
					} catch (err) {
						console.warn(
							`Could not access remembered export folder "${exportFolder}", falling back to Downloads:`,
							err,
						);
					}
				}
				const dialogOptions: Electron.SaveDialogOptions = {
					title: isGif
						? mainT("dialogs", "fileDialogs.saveGif")
						: mainT("dialogs", "fileDialogs.saveVideo"),
					defaultPath: path.join(defaultDir, fileName),
					filters,
					properties: ["createDirectory", "showOverwriteConfirmation"],
				};
				const result = await showSaveDialogOver(
					BrowserWindow.fromWebContents(event.sender),
					dialogOptions,
				);

				if (result.canceled || !result.filePath) {
					return { success: false, canceled: true, message: "Export canceled" };
				}

				return { success: true, path: path.normalize(result.filePath) };
			} catch (error) {
				console.error("Failed to show save dialog:", error);
				return {
					success: false,
					message: "Failed to show save dialog",
					error: String(error),
				};
			}
		},
	);

	ipcMain.handle("write-export-to-path", async (_, videoData: ArrayBuffer, filePath: string) => {
		try {
			// Sanity-check the path: the renderer is trusted (contextIsolation on), but a
			// stale-state bug shouldn't be able to clobber arbitrary files.
			if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
				return { success: false, message: "Invalid path" };
			}
			const lower = filePath.toLowerCase();
			if (![".mp4", ".gif", ".wav", ".m4a"].some((extension) => lower.endsWith(extension))) {
				return { success: false, message: "Invalid file type" };
			}

			const normalizedPath = path.normalize(filePath);
			// Staged and renamed over the destination: a failed write keeps the file already
			// there, such as the export a silent remux rewrites (#1104), and a replaced file
			// keeps its permissions.
			await writeFileReplacing(normalizedPath, Buffer.from(videoData));

			return {
				success: true,
				path: normalizedPath,
				message: "Video exported successfully",
			};
		} catch (error) {
			console.error("Failed to write exported video:", error);
			return {
				success: false,
				message: "Failed to save exported video",
				error: String(error),
			};
		}
	});

	// The media tab imports VIDEO (it arranges clips), and images as the still clip
	// made from them. Audio is imported from the timeline toolbar instead (issue
	// #350) — see `open-audio-file-picker` below.
	ipcMain.handle("open-video-file-picker", async (event) => {
		try {
			const dialogOptions: Electron.OpenDialogOptions = {
				title: mainT("dialogs", "fileDialogs.selectVideoOrImage"),
				defaultPath: RECORDINGS_DIR,
				filters: [
					{
						name: mainT("dialogs", "fileDialogs.videoAndImageFiles"),
						extensions: [
							"webm",
							"mp4",
							"mov",
							"avi",
							"mkv",
							"m4v",
							"wmv",
							"flv",
							"ts",
							...IMAGE_EXTENSIONS.map((ext) => ext.slice(1)),
						],
					},
					{ name: mainT("dialogs", "fileDialogs.allFiles"), extensions: ["*"] },
				],
				properties: ["openFile"],
			};
			const result = await showOpenDialogOver(
				BrowserWindow.fromWebContents(event.sender),
				dialogOptions,
			);

			if (result.canceled || result.filePaths.length === 0) {
				return { success: false, canceled: true };
			}

			const picked = result.filePaths[0];
			if (isImagePath(picked)) {
				const still = await ensureStillClip(picked, DEFAULT_HOLD_SEC, RECORDINGS_DIR).catch(
					(error: Error) => error,
				);
				if (still instanceof Error) return { success: false, message: still.message };
				approveFilePath(still.path);
				currentProjectPath = null;
				return { success: true, path: still.path, name: path.basename(picked) };
			}

			const normalizedPath = await approveReadableVideoPath(picked);
			if (!normalizedPath) {
				return {
					success: false,
					message: "Selected file is not a supported readable video file",
				};
			}

			currentProjectPath = null;
			return {
				success: true,
				path: normalizedPath,
			};
		} catch (error) {
			console.error("Failed to open file picker:", error);
			return {
				success: false,
				message: "Failed to open file picker",
				error: String(error),
			};
		}
	});

	// Import an external audio file (voiceover / BGM / SFX) — issue #350. Driven by
	// the timeline's "Add audio" tool: audio is a timeline overlay (like an
	// annotation), not a media-tab clip, so it has its own audio-only picker and the
	// renderer adds it as a kind:"audio" asset + track at the playhead.
	ipcMain.handle("open-audio-file-picker", async (event) => {
		try {
			const dialogOptions: Electron.OpenDialogOptions = {
				title: mainT("dialogs", "fileDialogs.selectAudio"),
				defaultPath: RECORDINGS_DIR,
				filters: [
					{
						name: mainT("dialogs", "fileDialogs.audioFiles"),
						extensions: ["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus"],
					},
					{ name: mainT("dialogs", "fileDialogs.allFiles"), extensions: ["*"] },
				],
				properties: ["openFile"],
			};
			const result = await showOpenDialogOver(
				BrowserWindow.fromWebContents(event.sender),
				dialogOptions,
			);

			if (result.canceled || result.filePaths.length === 0) {
				return { success: false, canceled: true };
			}

			const normalizedPath = await approveReadableAudioPath(result.filePaths[0]);
			if (!normalizedPath) {
				return {
					success: false,
					message: "Selected file is not a supported readable audio file",
				};
			}

			return {
				success: true,
				path: normalizedPath,
			};
		} catch (error) {
			console.error("Failed to open audio file picker:", error);
			return {
				success: false,
				message: "Failed to open audio file picker",
				error: String(error),
			};
		}
	});

	// In-editor voiceover recording: the renderer hands over the raw MediaRecorder
	// blob (webm/opus) and gets back the path it landed at, under the recordings
	// dir so it lives with the project's other media and survives relaunches.
	ipcMain.handle("save-recorded-voiceover", async (_event, data: ArrayBuffer) => {
		try {
			if (!(data instanceof ArrayBuffer) || data.byteLength === 0) {
				return { success: false, message: "Empty recording" };
			}
			// A cap, because this writes renderer-supplied bytes straight to disk. An
			// hour of Opus is a few tens of MB, so 512 MB is far past any real take
			// and still refuses a runaway or malformed payload before it is buffered.
			if (data.byteLength > MAX_RECORDED_VOICEOVER_BYTES) {
				return { success: false, message: "Recording too large" };
			}
			await fs.mkdir(RECORDINGS_DIR, { recursive: true });
			const fileName = `voiceover-${new Date().toISOString().replace(/[:.]/g, "-")}.webm`;
			const target = path.join(RECORDINGS_DIR, fileName);
			await fs.writeFile(target, Buffer.from(data));
			return { success: true, path: target };
		} catch (error) {
			console.error("Failed to save recorded voiceover:", error);
			return {
				success: false,
				message: "Failed to save recorded voiceover",
				error: String(error),
			};
		}
	});

	// The two click-sound samples the editor ships (src/lib/ai-edition/clickSound.ts). The
	// compositor reads its audio from the filesystem, not from a renderer URL, so the bundled
	// bytes are staged here once and the absolute path handed back. Renderer bytes like the
	// recorded voiceover, but with nothing to sanitise: the name is checked against the two the
	// app knows, so the payload cannot steer where anything lands.
	ipcMain.handle("stage-click-sound-hit", async (_event, name: string, data: ArrayBuffer) => {
		try {
			if (!CLICK_SOUND_HIT_FILES.includes(name)) {
				return { success: false, message: `Unknown click hit ${name}` };
			}
			if (!(data instanceof ArrayBuffer) || data.byteLength === 0) {
				return { success: false, message: "Empty click hit" };
			}
			if (data.byteLength > MAX_CLICK_HIT_BYTES) {
				return { success: false, message: "Click hit too large" };
			}
			// The user's own sample of that name wins: the compositor reads it where it lies.
			const override = await soundOverridePath(name);
			if (override) return { success: true, path: override };
			const target = path.join(CLICK_SOUND_DIR, name);
			await fs.mkdir(CLICK_SOUND_DIR, { recursive: true });
			// Written fresh each time rather than checked for existence: the file the app shipped
			// is the one the compositor must hear, and an update may have changed it.
			await fs.writeFile(target, Buffer.from(data));
			return { success: true, path: target };
		} catch (error) {
			console.error("Failed to stage click sound hit:", error);
			return { success: false, message: "Failed to stage click sound hit", error: String(error) };
		}
	});

	// The user's replacement for one bundled sample, for the preview to play what the export
	// will mix. Null when there is none, which is the usual case.
	ipcMain.handle("read-sound-override", async (_event, name: string) => {
		try {
			const override = await soundOverridePath(name);
			if (!override) return null;
			const bytes = await fs.readFile(override);
			return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
		} catch {
			return null;
		}
	});

	ipcMain.handle("reveal-in-folder", async (_, filePath: string) => {
		try {
			// showItemInFolder returns nothing, it throws on error
			shell.showItemInFolder(filePath);
			return { success: true };
		} catch (error) {
			console.error(`Error revealing item in folder: ${filePath}`, error);
			// Fall back to opening the directory if revealing fails (file moved/deleted
			// after export, or a path showItemInFolder rejects).
			try {
				const openPathResult = await shell.openPath(path.dirname(filePath));
				if (openPathResult) {
					// openPath returned an error message
					return { success: false, error: openPathResult };
				}
				return { success: true, message: "Could not reveal item, but opened directory." };
			} catch (openError) {
				console.error(`Error opening directory: ${path.dirname(filePath)}`, openError);
				return { success: false, error: String(error) };
			}
		}
	});

	ipcMain.handle("read-binary-file", async (_, filePath: string) => {
		try {
			const normalizedPath = readableApprovedPath(filePath);
			if (!normalizedPath) {
				return {
					success: false,
					message: "File path is not approved or is not a supported video file",
				};
			}

			const data = await fs.readFile(normalizedPath);
			return {
				success: true,
				data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
				path: normalizedPath,
			};
		} catch (error) {
			console.error("Failed to read binary file:", error);
			return {
				success: false,
				message: "Failed to read binary file",
				error: String(error),
			};
		}
	});

	// Stat an approved video file. Used to decide whether a recording is small
	// enough to slurp via read-binary-file, or large enough that it must be
	// streamed in chunks (Node's fs.readFile caps a single read at 2 GiB, so any
	// recording above that can never be loaded whole — see read-file-chunk).
	ipcMain.handle("get-readable-file-info", async (_, filePath: string) => {
		try {
			const normalizedPath = readableApprovedPath(filePath);
			if (!normalizedPath) {
				return {
					success: false,
					message: "File path is not approved or is not a supported video file",
				};
			}

			const stat = await fs.stat(normalizedPath);
			return {
				success: true,
				size: stat.size,
				mtimeMs: stat.mtimeMs,
				path: normalizedPath,
			};
		} catch (error) {
			console.error("Failed to stat file:", error);
			return {
				success: false,
				message: "Failed to stat file",
				error: String(error),
			};
		}
	});

	// Waveform peaks for a timeline clip, decoded natively (see media/audioPeaks).
	// The renderer's own pipelines take ~12s on a 32-minute recording because they
	// decode the whole track in Chromium; ffmpeg does the same work in ~2s off the
	// UI process, and the result is cached on disk so it is paid once per file.
	// `peaks: null` means "no native path available" — the caller falls back to
	// its own decoding rather than losing the waveform.
	ipcMain.handle(
		"get-audio-peaks",
		async (_, filePath: string, durationSec: number): Promise<AudioPeaksResult> => {
			try {
				// Same approval gate as every other read of a renderer-supplied path.
				const normalizedPath = readableApprovedPath(filePath);
				if (!normalizedPath) {
					return { success: false, message: "File path is not approved" };
				}
				const peaks = await getAudioPeaks(normalizedPath, durationSec);
				return { success: true, peaks };
			} catch (error) {
				// A clip with no audio track lands here. Degrade quietly: the renderer
				// draws no waveform, which is correct, and logs its own warning.
				return { success: false, message: String(error) };
			}
		},
	);

	// The loudness-normalisation gain the export applies to a voice file, measured by the
	// compositor over the whole file and cached there, so the preview plays the voice at the
	// level the export writes it. `gainDb: 0` whenever there is nothing to apply — no addon, a
	// file with no audio, a failed read — which is the preview as it played before.
	const loudnessService = new CompositorViewService();
	ipcMain.handle(
		"get-loudness-gain",
		async (
			_,
			filePath: string,
		): Promise<{ success: boolean; gainDb: number; message?: string }> => {
			try {
				// Same approval gate as every other read of a renderer-supplied path.
				const normalizedPath = readableApprovedPath(filePath);
				if (!normalizedPath) {
					return { success: false, gainDb: 0, message: "File path is not approved" };
				}
				return {
					success: true,
					gainDb: (await loudnessService.loudnessGainDb(normalizedPath)) ?? 0,
				};
			} catch (error) {
				return { success: false, gainDb: 0, message: String(error) };
			}
		},
	);

	// Cap renderer-requested chunk sizes so a buggy or compromised renderer
	// cannot make the main process allocate an arbitrarily large buffer.
	const MAX_IPC_CHUNK_BYTES = 64 * 1024 * 1024;

	// Read a byte range [offset, offset+length) from an approved video file.
	// Lets the renderer stream a >2 GiB recording into OPFS one chunk at a time
	// instead of materialising the whole file in memory, which fs.readFile cannot
	// do (2 GiB cap) and a 16 GB machine cannot hold for multi-GB recordings.
	ipcMain.handle("read-file-chunk", async (_, filePath: string, offset: number, length: number) => {
		try {
			const normalizedPath = readableApprovedPath(filePath);
			if (!normalizedPath) {
				return {
					success: false,
					message: "File path is not approved or is not a supported video file",
				};
			}
			if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(length) || length <= 0) {
				return { success: false, message: "Invalid chunk range" };
			}
			if (length > MAX_IPC_CHUNK_BYTES) {
				return { success: false, message: "Requested chunk size exceeds limit" };
			}

			const handle = await fs.open(normalizedPath, "r");
			try {
				const buffer = Buffer.allocUnsafe(length);
				const { bytesRead } = await handle.read(buffer, 0, length, offset);
				return {
					success: true,
					data: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + bytesRead),
					bytesRead,
				};
			} finally {
				await handle.close();
			}
		} catch (error) {
			console.error("Failed to read file chunk:", error);
			return {
				success: false,
				message: "Failed to read file chunk",
				error: String(error),
			};
		}
	});

	ipcMain.handle(
		"save-project-file",
		async (event, projectData: unknown, suggestedName?: string, existingProjectPath?: string) => {
			return saveProjectFile(
				projectData,
				suggestedName,
				existingProjectPath,
				BrowserWindow.fromWebContents(event.sender),
			);
		},
	);

	async function saveProjectFile(
		projectData: unknown,
		suggestedName?: string,
		existingProjectPath?: string,
		parent?: BrowserWindow | null,
	): Promise<ProjectFileResult> {
		try {
			const trustedExistingProjectPath = isTrustedProjectPath(existingProjectPath)
				? existingProjectPath
				: null;

			if (trustedExistingProjectPath) {
				await fs.writeFile(
					trustedExistingProjectPath,
					JSON.stringify(projectData, null, 2),
					"utf-8",
				);
				currentProjectPath = trustedExistingProjectPath;
				return {
					success: true,
					path: trustedExistingProjectPath,
					message: "Project saved successfully",
				};
			}

			const safeName = (suggestedName || `project-${Date.now()}`).replace(/[^a-zA-Z0-9-_]/g, "_");
			const defaultName = safeName.endsWith(`.${PROJECT_FILE_EXTENSION}`)
				? safeName
				: `${safeName}.${PROJECT_FILE_EXTENSION}`;

			const dialogOptions: Electron.SaveDialogOptions = {
				title: mainT("dialogs", "fileDialogs.saveProject"),
				defaultPath: path.join(RECORDINGS_DIR, defaultName),
				filters: [
					{
						name: mainT("dialogs", "fileDialogs.openscreenProject"),
						extensions: [PROJECT_FILE_EXTENSION],
					},
					{ name: "JSON", extensions: ["json"] },
				],
				properties: ["createDirectory", "showOverwriteConfirmation"],
			};
			const result = await showSaveDialogOver(parent, dialogOptions);

			if (result.canceled || !result.filePath) {
				return {
					success: false,
					canceled: true,
					message: "Save project canceled",
				};
			}

			await fs.writeFile(result.filePath, JSON.stringify(projectData, null, 2), "utf-8");
			currentProjectPath = result.filePath;

			return {
				success: true,
				path: result.filePath,
				message: "Project saved successfully",
			};
		} catch (error) {
			console.error("Failed to save project file:", error);
			return {
				success: false,
				message: "Failed to save project file",
				error: String(error),
			};
		}
	}

	ipcMain.handle("load-project-file", async (event, projectFolder?: string) => {
		return loadProjectFile(projectFolder, BrowserWindow.fromWebContents(event.sender));
	});

	async function loadProjectFile(
		projectFolder?: string,
		parent?: BrowserWindow | null,
	): Promise<ProjectFileResult> {
		try {
			// Default to the projects directory, where the editor actually stores
			// openable project files (one `.openscreen` per project). Prefer the user's
			// last opened-project folder if given and still valid; only fall back to
			// RECORDINGS_DIR if the projects dir doesn't exist yet (fresh install).
			// Validate here because the renderer can't stat the filesystem.
			const projectsDir = path.join(app.getPath("userData"), "projects");
			let defaultDir = RECORDINGS_DIR;
			try {
				const stats = await fs.stat(projectsDir);
				if (stats.isDirectory()) defaultDir = projectsDir;
			} catch {
				// projects dir not created yet — keep RECORDINGS_DIR fallback.
			}
			if (projectFolder) {
				try {
					const stats = await fs.stat(projectFolder);
					if (stats.isDirectory()) {
						defaultDir = projectFolder;
					}
				} catch (err) {
					// Stat can fail if the folder was moved/deleted (expected) or on a
					// permission error (worth surfacing). We fall back either way, but log it.
					console.warn(
						`Could not access remembered project folder "${projectFolder}", falling back to default:`,
						err,
					);
				}
			}
			const dialogOptions: Electron.OpenDialogOptions = {
				title: mainT("dialogs", "fileDialogs.openProject"),
				defaultPath: defaultDir,
				filters: [
					{
						name: mainT("dialogs", "fileDialogs.openscreenProject"),
						// All projects are `.openscreen`; `.axcut` is kept only so files
						// written by older builds (pre-migration) still show up.
						extensions: [PROJECT_FILE_EXTENSION, "axcut"],
					},
					{ name: "JSON", extensions: ["json"] },
					{ name: mainT("dialogs", "fileDialogs.allFiles"), extensions: ["*"] },
				],
				properties: ["openFile"],
			};
			const result = await showOpenDialogOver(parent, dialogOptions);

			if (result.canceled || result.filePaths.length === 0) {
				return { success: false, canceled: true, message: "Open project canceled" };
			}

			const filePath = result.filePaths[0];
			const content = await fs.readFile(filePath, "utf-8");
			const project = await relinkProjectMedia(JSON.parse(content), DEFAULT_RECORDINGS_DIR);
			currentProjectPath = filePath;
			let session: RecordingSession | null = null;
			try {
				session = await getApprovedProjectSession(project, filePath);
			} catch (sessionError) {
				console.warn(
					"[loadProjectFile] Could not approve session paths, proceeding without session:",
					sessionError,
				);
			}
			setCurrentRecordingSessionState(session);

			return {
				success: true,
				path: filePath,
				project,
				storedProjectId: aiEditionDocuments.storedProjectId(filePath),
			};
		} catch (error) {
			console.error("Failed to load project file:", error);
			return {
				success: false,
				message: "Failed to load project file",
				error: String(error),
			};
		}
	}

	ipcMain.handle("load-project-file-from-path", async (_event, filePath: string) => {
		return loadProjectFileFromPath(filePath);
	});

	async function loadProjectFileFromPath(filePath: string): Promise<ProjectFileResult> {
		try {
			if (!filePath || typeof filePath !== "string") {
				return { success: false, message: "Invalid file path" };
			}
			// Validate extension and readability
			if (path.extname(filePath).toLowerCase() !== `.${PROJECT_FILE_EXTENSION}`) {
				return { success: false, message: "Not an Openscreen project file" };
			}
			const stats = await fs.stat(filePath).catch(() => null);
			if (!stats?.isFile()) {
				return { success: false, message: "File not found" };
			}
			const content = await fs.readFile(filePath, "utf-8");
			const project = await relinkProjectMedia(JSON.parse(content), DEFAULT_RECORDINGS_DIR);
			currentProjectPath = filePath;
			// A document the editor saved grants the media it declares, within the same trusted
			// dirs as a legacy v2 project below: the recordings dir and the project's own dir.
			// This file came from an arbitrary path, not from the editor's projects dir.
			if (isAxcutDocumentFile(project)) {
				try {
					approveDocumentMedia(parseDocumentFile(project), [
						...getAllowedReadDirs(),
						path.dirname(path.resolve(filePath)),
					]);
				} catch {
					// Not a valid document: nothing is granted, and the caller reports the parse error.
				}
			}

			// Approve session paths but tolerate failures (e.g. video moved outside trusted
			// dirs) so the project still loads and the renderer can show "video not found".
			let session: import("../../src/lib/recordingSession").RecordingSession | null = null;
			try {
				session = await getApprovedProjectSession(project, filePath);
			} catch (sessionError) {
				console.warn(
					"[loadProjectFileFromPath] Could not approve session paths, proceeding without session:",
					sessionError,
				);
			}
			setCurrentRecordingSessionState(session);
			return {
				success: true,
				path: filePath,
				project,
				storedProjectId: aiEditionDocuments.storedProjectId(filePath),
			};
		} catch (error) {
			console.error("Failed to load project file from path:", error);
			return {
				success: false,
				message: "Failed to load project file",
				error: String(error),
			};
		}
	}

	ipcMain.handle("load-current-project-file", async () => {
		return loadCurrentProjectFile();
	});

	async function loadCurrentProjectFile(): Promise<ProjectFileResult> {
		try {
			if (!currentProjectPath) {
				return { success: false, message: "No active project" };
			}

			const content = await fs.readFile(currentProjectPath, "utf-8");
			const project = JSON.parse(content);
			setCurrentRecordingSessionState(await getApprovedProjectSession(project, currentProjectPath));
			return {
				success: true,
				path: currentProjectPath,
				project,
			};
		} catch (error) {
			console.error("Failed to load current project file:", error);
			return {
				success: false,
				message: "Failed to load current project file",
				error: String(error),
			};
		}
	}

	ipcMain.handle("set-current-video-path", async (_, path: string) => {
		return setCurrentVideoPath(path);
	});

	ipcMain.handle("set-current-recording-session", (_, session: RecordingSession | null) => {
		const normalizedSession = normalizeRecordingSession(session);
		setCurrentRecordingSessionState(normalizedSession);
		currentVideoPath = normalizedSession?.screenVideoPath ?? null;
		currentProjectPath = null;
		return { success: true, session: currentRecordingSession };
	});

	ipcMain.handle("get-current-recording-session", () => {
		if (!currentRecordingSession) {
			return { success: false };
		}
		const warning =
			nativeRecordingWarning?.screenVideoPath === currentRecordingSession.screenVideoPath
				? nativeRecordingWarning.message
				: undefined;
		return { success: true, session: currentRecordingSession, ...(warning ? { warning } : {}) };
	});

	// returns the webcam path (if any) for a given screen video by
	// reading its sibling session.json — drives the cameraTrack auto-link on
	// `addAsset` in the new editor's project store.
	ipcMain.handle(
		"find-recording-camera",
		async (
			_event,
			videoPath: string,
		): Promise<{
			success: boolean;
			webcamVideoPath?: string;
			offsetMs?: number;
			error?: string;
		}> => {
			try {
				const normalized = normalizeVideoSourcePath(videoPath);
				if (!normalized || !isPathAllowed(normalized)) {
					return { success: false, error: "Video path has not been approved" };
				}
				const resolution = await resolveMediaLinksForVideo(normalized);
				if (!resolution.webcamVideoPath) {
					return { success: false, error: "No camera attached to this recording" };
				}
				return {
					success: true,
					webcamVideoPath: resolution.webcamVideoPath,
					offsetMs: resolution.webcamOffsetMs ?? 0,
				};
			} catch (err) {
				return {
					success: false,
					error: err instanceof Error ? err.message : String(err),
				};
			}
		},
	);

	async function setCurrentVideoPath(path: string): Promise<ProjectPathResult> {
		const normalizedPath = normalizeVideoSourcePath(path);
		if (!normalizedPath || !isPathAllowed(normalizedPath)) {
			return {
				success: false,
				message: "Video path has not been approved",
			};
		}

		const restoredSession = await loadRecordedSessionForVideoPath(normalizedPath);
		if (restoredSession) {
			setCurrentRecordingSessionState(restoredSession);
		} else {
			setCurrentRecordingSessionState({
				screenVideoPath: normalizedPath,
				createdAt: Date.now(),
			});
		}
		currentProjectPath = null;
		return { success: true, path: currentVideoPath ?? normalizedPath };
	}

	ipcMain.handle("get-current-video-path", () => {
		return getCurrentVideoPathResult();
	});

	function getCurrentVideoPathResult(): ProjectPathResult {
		return currentVideoPath ? { success: true, path: currentVideoPath } : { success: false };
	}

	ipcMain.handle("clear-current-video-path", () => {
		return clearCurrentVideoPath();
	});

	function clearCurrentVideoPath(): ProjectPathResult {
		currentVideoPath = null;
		currentProjectPath = null;
		setCurrentRecordingSessionState(null);
		return { success: true };
	}

	ipcMain.handle("get-shortcuts", async () => {
		try {
			const data = await fs.readFile(SHORTCUTS_FILE, "utf-8");
			return JSON.parse(data);
		} catch {
			return null;
		}
	});

	ipcMain.handle("save-shortcuts", async (_, shortcuts: unknown) => {
		try {
			await fs.writeFile(SHORTCUTS_FILE, JSON.stringify(shortcuts, null, 2), "utf-8");
			return { success: true };
		} catch (error) {
			console.error("Failed to save shortcuts:", error);
			return { success: false, error: String(error) };
		}
	});

	ipcMain.handle(
		"save-diagnostic",
		async (_, payload: { error: string; stack?: string; projectState: unknown; logs: string[] }) =>
			exportDiagnosticFile(payload),
	);

	// Same one-instance rule: the service serialises its writes per instance. The folder is
	// in Documents, not userData, because presets are files users are meant to find and share.
	const stylePresets = new StylePresetService(
		path.join(app.getPath("documents"), `${PRODUCT_NAME} Presets`),
	);

	// One instance each, not one per call. DocumentService serialises saves of a
	// project through a per-INSTANCE queue (see its writeProject comment — this
	// race destroyed two real project files), so a second instance means a second
	// queue racing for the same path: temp+rename still keeps the file valid, but
	// a save can land under a concurrent one and be silently lost.
	const aiEditionDocuments = new DocumentService(
		path.join(app.getPath("userData"), "projects"),
		DEFAULT_RECORDINGS_DIR,
		approveDocumentMedia,
		() => stylePresets.newProjectAppearance(),
	);

	// What `openscreen mcp` serves to the MCP client the user runs (Claude Code, Codex…),
	// on any project: the open one through the editor, the rest through the same
	// DocumentService instance as every other save (see above for why there is only one).
	// Built here because this is where the tools' dependencies live; the headless CLI
	// shares this function and serves them on stdio, and `main.ts` answers its calls on
	// the app's channel (app-channel.ts).
	const mcpToolDeps: McpToolDeps = {
		transport: "app",
		host: new EditorDocumentHost(ipcMain),
		projects: aiEditionDocuments,
		cursor: agentCursorTelemetryReader,
		cameraSegmentation: () => loudnessService.probeSegmentation(),
		checkShaderEffect: (code, params, image) =>
			loudnessService.checkShaderEffect(code, params, image),
		storeEffectImage: keepEffectImage,
		stylePresets: () => stylePresets.list(),
		// The editor's own engine, in this process: `openscreen mcp` transcribes without the app.
		transcribe: (request) => getSttManager().transcribe(request),
		version: app.getVersion(),
		// importMedia: the editor's own probe, and the grant a picked file gets, so the editor
		// can play a file a client imported into the project it has open.
		openVideo: openVideoInHiddenWindow,
		approveMedia: (filePath) => {
			const media = normalizeVideoSourcePath(filePath);
			if (media && hasAllowedImportMediaExtension(media)) approveFilePath(media);
		},
		makeStill: (imagePath, holdSec) => ensureStillClip(imagePath, holdSec, RECORDINGS_DIR),
		// The tool's name and nothing of the call, for the daily count to carry.
		onToolCall: (name) => countToolCall(app.getPath("userData"), getInstallChannel(), name),
	};
	// One runner, so one queue and one checkpoint store, for every `openscreen mcp` the
	// app answers through its channel (app-channel.ts, started by main.ts).
	const mcpRunTool = createToolRunner(mcpToolDeps);

	// The editor says which project it holds, so `openscreen mcp`, a process of its own
	// that cannot ask it, refuses to edit that project behind its back (#1138).
	// Only the window that set the marker clears it, so an older window going away
	// never unmarks the project a newer one holds.
	let markedBy: WebContents | null = null;
	const watchedEditors = new WeakSet<WebContents>();
	ipcMain.on(AI_EDITION_OPEN_PROJECT_CHANNEL, (event, projectId: unknown) => {
		const id = typeof projectId === "string" ? projectId : null;
		if (id === null && markedBy !== null && markedBy !== event.sender) return;
		markedBy = id === null ? null : event.sender;
		aiEditionDocuments.markOpenInEditor(id);
		if (watchedEditors.has(event.sender)) return;
		watchedEditors.add(event.sender);
		event.sender.once("destroyed", () => {
			if (markedBy !== event.sender) return;
			markedBy = null;
			aiEditionDocuments.markOpenInEditor(null);
		});
	});

	registerNativeBridgeHandlers({
		getCurrentProjectPath: () => currentProjectPath,
		getCurrentVideoPath: () => currentVideoPath,
		saveProjectFile,
		loadProjectFile,
		loadCurrentProjectFile,
		loadProjectFileFromPath,
		setCurrentVideoPath,
		getCurrentVideoPathResult,
		clearCurrentVideoPath,
		resolveAssetBasePath,
		resolveVideoPath: (videoPath?: string | null) =>
			normalizeVideoSourcePath(videoPath ?? currentVideoPath),
		loadCursorRecordingData: readCursorRecordingFile,
		loadCursorTelemetry: readCursorTelemetryFile,
		getAiEditionDocuments: () => aiEditionDocuments,
		getRecordingsDirs: () => ({
			dirs: getAllowedReadDirs(),
			registryDir: DEFAULT_RECORDINGS_DIR,
		}),
		getStylePresets: () => stylePresets,
	});

	// `openscreen mcp` serves the same tools on stdio, from the CLI process.
	return {
		mcpAppChannel: { deps: mcpToolDeps, runTool: mcpRunTool },
		agentServices: {
			mcpToolDeps,
			documents: aiEditionDocuments,
			// getFrames without an export: this process's compositor renders them.
			renderFrames: loudnessService.renderFrames.bind(loudnessService),
			// The reader the export runner's auto zoom reads through.
			readCursorTelemetry: async (videoPath: string) =>
				(await readCursorTelemetryFile(videoPath)).samples,
		},
	};
}
