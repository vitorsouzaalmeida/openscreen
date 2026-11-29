import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, ipcMain, screen } from "electron";
import { cameraPreviewBounds, resizedCameraPreviewBounds } from "../src/lib/cameraPreview";
import {
	fitEditorRect,
	loadEditorWindowState,
	resolveEditorCreation,
	saveEditorWindowState,
	shouldTrackEditorWindow,
	WAYLAND_MAXIMIZE_SETTLE_MS,
} from "./editorWindowState";
import {
	clampHudBoundsToWorkArea,
	HUD_WINDOW_MIN,
	type HudContentRect,
	hudBarAnchor,
	hudResizeBounds,
	NOTES_WINDOW_MIN_HEIGHT,
	notesWindowHeight,
	parseHudContentRect,
	sameRect,
} from "./hudWindowBounds";
import { shrinkOncePlaced, topEdgeOpeningHeight } from "./notesPlacement";
import { usesWaylandBackend } from "./wayland";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const APP_ROOT = path.join(__dirname, "..");
const VITE_DEV_SERVER_URL = process.env["VITE_DEV_SERVER_URL"];
const RENDERER_DIST = path.join(APP_ROOT, "dist");
const HEADLESS = process.env["HEADLESS"] === "true";

// Asset base URL for renderer (wallpapers, etc.). Packaged: extraResources copies
// public/wallpapers to resources/wallpapers. Unpackaged: <appRoot>/public/.
const ASSET_BASE_DIR = process.defaultApp
	? path.join(__dirname, "..", "public")
	: process.resourcesPath;
export const ASSET_BASE_URL_ARG = `--asset-base-url=${pathToFileURL(`${ASSET_BASE_DIR}${path.sep}`).toString()}`;

let hudOverlayWindow: BrowserWindow | null = null;

// The HUD's size in DIP, as last given: at creation, then by "hud-overlay-set-size".
// Every move re-applies this size, never one read back from the window: under fractional
// scaling the read-back can drift by a pixel or two on each read-modify-write.
let hudWindowSize = { width: 0, height: 0 };

/** The HUD's position, with its own size instead of the drifting read-back. */
function hudBounds(win: BrowserWindow): Electron.Rectangle {
	const [x, y] = win.getPosition();
	return { x, y, ...hudWindowSize };
}

/**
 * Applies size and position to a window created with `resizable: false` (the HUD, the camera
 * preview). That flag is published to the window manager as fixed min/max hints, and Mutter
 * then ignores the programmatic size change, so the hints are lifted around the call.
 */
function setUnresizableWindowBounds(win: BrowserWindow, next: Electron.Rectangle) {
	win.setResizable(true);
	win.setBounds(next, false);
	win.setResizable(false);
}

// The visible stack's rect inside the window (the bar plus anything open above it), as last
// measured by the renderer. Positioning ignores it: the HUD is never click-through, so a
// reserve overhanging the work area would swallow clicks on the panels and docks under it,
// and the whole window stays inside the work area instead. Notes is sized from it on Wayland
// (createNotesWindow). Null until the renderer's first measurement.
let hudStackRect: HudContentRect | null = null;

// Where the bar belongs: the window's bottom-centre on screen, set by the first resize. A
// re-clamp places the window from here, never from where it was last pushed: a popover
// opening near the top of the screen pushes the window down so the popover fits, and
// starting from the pushed window left the bar there once the popover closed, a little
// further down with each popover (#1136). Null until the first resize.
let hudBarHome: { x: number; y: number } | null = null;

/** Work area of the display the HUD is on. */
function hudWorkAreaFor(bounds: Electron.Rectangle): Electron.Rectangle {
	return screen.getDisplayMatching(bounds).workArea;
}

// Re-clamps the HUD into its work area. Skipped while minimized, where moving the window
// does nothing useful; "restore" runs it instead.
function reclampHud() {
	const win = hudOverlayWindow;
	if (!win || win.isDestroyed() || win.isMinimized()) return;

	const bounds = hudBounds(win);
	const workArea = hudWorkAreaFor(bounds);
	const next = hudBarHome
		? hudResizeBounds({
				bounds,
				anchor: hudBarHome,
				width: bounds.width,
				height: bounds.height,
				workArea,
			})
		: clampHudBoundsToWorkArea(bounds, workArea);
	if (!sameRect(next, bounds)) {
		setUnresizableWindowBounds(win, next);
	}
}

// The work area can shrink under a HUD nobody is touching: a panel stops auto-hiding (or
// is revealed), a dock moves, the resolution or the scale changes. A bar parked at the
// bottom edge would then be left sitting on the panel. Re-clamp whenever the displays
// change, so the invariant the resize path maintains holds without user input too.
let isWatchingHudWorkArea = false;
function watchHudWorkAreaChanges() {
	if (isWatchingHudWorkArea) return;
	isWatchingHudWorkArea = true;

	screen.on("display-metrics-changed", reclampHud);
	screen.on("display-added", reclampHud);
	screen.on("display-removed", reclampHud);
}

// The bar is hidden, not minimized, because a Wayland client cannot bring a minimized
// window back. xdg-shell has set_minimized and no request to undo it, and Chromium's
// Wayland Show() returns early on a toplevel that still exists, so the tray's restore() and
// show() did nothing; focus() then asked for activation without a fresh token, which GNOME
// turns into an "is ready" notification while the bar stays minimized. hide() destroys the
// toplevel and show() maps a new one, which every compositor displays. The cost is the
// position: the compositor places the new toplevel itself. X11 takes the same path: there
// `skipTaskbar` already left a minimized HUD no taskbar entry, so the tray was its only way
// back anyway.
ipcMain.on("hud-overlay-hide", () => {
	if (hudOverlayWindow && !hudOverlayWindow.isDestroyed()) {
		hudOverlayWindow.hide();
	}
});

// Resize the HUD to fit its rendered content, anchored on the window's bottom-centre so a
// horizontal↔vertical flip resizes the window around the bar instead of moving it, and
// clamped into the work area. The renderer also sends the visible stack's rect inside the
// requested size; it is kept for Notes (see `hudStackRect`), not used for positioning.
//
// Applied in one shot rather than tweened: a resize only ever accompanies a discrete
// content change (orientation flip, a panel opening) that snaps anyway — tweening the
// window across 10 frames just meant 10 frames of the bar sitting at an offset that
// didn't match the content it was drawn with.
ipcMain.on("hud-overlay-set-size", (_event, width: number, height: number, content: unknown) => {
	// An empty size is refused too: it would be stored as the HUD's own size and re-applied by
	// every later move.
	if (
		!hudOverlayWindow ||
		hudOverlayWindow.isDestroyed() ||
		!Number.isFinite(width) ||
		!Number.isFinite(height) ||
		width <= 0 ||
		height <= 0
	) {
		return;
	}

	const bounds = hudBounds(hudOverlayWindow);
	hudStackRect = parseHudContentRect(content) ?? hudStackRect;
	hudBarHome ??= hudBarAnchor(bounds);
	const next = hudResizeBounds({
		bounds,
		anchor: hudBarHome,
		width,
		height,
		workArea: hudWorkAreaFor(bounds),
	});
	hudWindowSize = { width: next.width, height: next.height };

	if (!sameRect(next, bounds)) {
		setUnresizableWindowBounds(hudOverlayWindow, next);
	}
});

// The visible stack changed without a resize: a popover or notice opened above the bar.
ipcMain.on("hud-overlay-content", (_event, content: unknown) => {
	hudStackRect = parseHudContentRect(content) ?? hudStackRect;
});

/**
 * Frameless transparent HUD overlay, always-on-top, centred at the bottom of the
 * primary display.
 */
export function createHudOverlayWindow(): BrowserWindow {
	const primaryDisplay = screen.getPrimaryDisplay();
	const { workArea } = primaryDisplay;

	// Close to what the renderer asks for on its very first measurement, so the HUD
	// doesn't visibly resize itself the instant it becomes visible. The window hugs the
	// bar (the HUD is not click-through, so room above it would swallow desktop clicks
	// until the first measurement). See src/components/launch/hudGeometry.ts.
	// Wayland is the exception: the HUD cannot move its window there, so it keeps room
	// for the tallest panel.
	const wayland = usesWaylandBackend(app.commandLine, process.env);
	const windowWidth = 600;
	const windowHeight = wayland ? 560 : 190;

	const x = Math.floor(workArea.x + (workArea.width - windowWidth) / 2);
	const y = Math.floor(workArea.y + workArea.height - windowHeight - 5);

	const win = new BrowserWindow({
		width: windowWidth,
		height: windowHeight,
		// Min/max are intentionally loose: the renderer resizes to fit content via
		// "hud-overlay-set-size" (above), needed for the vertical tray to grow taller.
		minWidth: HUD_WINDOW_MIN.width,
		minHeight: HUD_WINDOW_MIN.height,
		x: x,
		y: y,
		frame: false,
		transparent: true,
		backgroundColor: "#00000000",
		resizable: false,
		alwaysOnTop: true,
		skipTaskbar: true,
		hasShadow: false,
		show: false, // shown via ready-to-show to avoid black rectangle flash
		webPreferences: {
			preload: path.join(__dirname, "preload.mjs"),
			additionalArguments: [ASSET_BASE_URL_ARG],
			nodeIntegration: false,
			contextIsolation: true,
			backgroundThrottling: false,
		},
	});

	// Show only once painted to avoid the black rectangle flash when a transparent
	// window is shown before its first paint.
	win.once("ready-to-show", () => {
		if (!HEADLESS) win.show();
	});

	win.webContents.on("did-finish-load", () => {
		win?.webContents.send("main-process-message", new Date().toLocaleString());
	});

	hudOverlayWindow = win;
	hudWindowSize = { width: windowWidth, height: windowHeight };
	watchHudWorkAreaChanges();
	// Display changes while minimized were skipped; catch up on the way back.
	win.on("restore", reclampHud);

	win.on("closed", () => {
		if (hudOverlayWindow === win) {
			hudOverlayWindow = null;
			// The next HUD is a new window: a rect measured in this one would misplace it.
			hudStackRect = null;
			hudBarHome = null;
		}
	});

	const query: Record<string, string> = { windowType: "hud-overlay" };
	if (wayland) query.hudWayland = "1";
	if (VITE_DEV_SERVER_URL) {
		win.loadURL(`${VITE_DEV_SERVER_URL}?${new URLSearchParams(query)}`);
	} else {
		win.loadFile(path.join(RENDERER_DIST, "index.html"), { query });
	}

	return win;
}

/**
 * Main editor window. Starts maximised with a hidden title bar; not
 * always-on-top and appears in the taskbar.
 *
 * `query` overrides the renderer's routing params. The export bench passes
 * windowType=bench so it runs under THIS window's webPreferences — same
 * preload, same sandbox, same backgroundThrottling:false — because a bench that
 * configures its own window measures a different app than the one we ship.
 */
export function createEditorWindow(query: Record<string, string> = {}): BrowserWindow {
	const wayland = usesWaylandBackend(app.commandLine, process.env);
	const persist = shouldTrackEditorWindow(query);
	const loaded = persist ? loadEditorWindowState(app.getPath("userData")) : null;
	const saved = loaded
		? {
				...fitEditorRect(loaded, screen.getDisplayMatching(loaded).workArea, wayland),
				maximized: loaded.maximized,
			}
		: null;
	const creation = resolveEditorCreation({
		isBench: query.windowType === "bench",
		saved,
		wayland,
	});

	const win = new BrowserWindow({
		...creation.bounds,
		minWidth: 800,
		minHeight: 600,
		// Seamless titlebar: the app's own topbar IS the titlebar (it already carries the
		// logo, the title and a drag region), with the native Window Controls Overlay —
		// which keeps the system close/maximise semantics instead of re-implementing them
		// as HTML buttons. Its colours are the app's --bg and --muted
		// (src/styles/design-tokens.css): the app is dark-only, so they never change.
		titleBarStyle: "hidden",
		titleBarOverlay: { color: "#0b0d0e", symbolColor: "#8f979c", height: 46 },
		transparent: false,
		resizable: true,
		alwaysOnTop: false,
		skipTaskbar: false,
		title: "OpenScreen",
		backgroundColor: "#0b0d0e",
		show: false, // shown via ready-to-show to avoid white flash on first load
		webPreferences: {
			preload: path.join(__dirname, "preload.mjs"),
			additionalArguments: [ASSET_BASE_URL_ARG],
			nodeIntegration: false,
			contextIsolation: true,
			webSecurity: false,
			backgroundThrottling: false,
			// Media track lists: the preview's hidden <video> and <audio> deselect their video
			// track, so Chromium stops decoding pictures the native compositor already draws
			// (`dropVideoTrack` in VirtualPreview.tsx).
			enableBlinkFeatures: "AudioVideoTracks",
		},
	});

	const inNormalState = () => !win.isMaximized() && !win.isMinimized() && !win.isFullScreen();
	// Under Wayland, Electron 41's getNormalBounds() is wrong while the window is maximized: it
	// takes the restored widget bounds, which carry the client-side shadow, and subtracts the
	// *maximized* frame insets (none) instead of the restored ones. Each close while maximized
	// so wrote the normal rect back 30×41 px larger and 15×10 px up-left — on GNOME 46,
	// {271,0,1410,1080} came back as {256,-10,1440,1121}. getBounds() read in the normal state
	// is exact, so the last such reading is what gets saved there. The window is still in its
	// normal state here, before any maximize.
	let lastNormalBounds = win.getBounds();
	const trackNormalBounds = () => {
		if (!win.isDestroyed() && inNormalState()) lastNormalBounds = win.getBounds();
	};

	// Under Wayland the maximize waits until the compositor has mapped and focused the window,
	// or it sticks (WAYLAND_MAXIMIZE_SETTLE_MS). Until then the window still counts as
	// maximized for the saved state, so closing it early does not forget the choice.
	let maximizePending = creation.maximize && creation.deferMaximize;
	if (maximizePending) {
		win.once("maximize", () => {
			maximizePending = false;
		});
		win.once("focus", () => {
			setTimeout(() => {
				if (!maximizePending || win.isDestroyed()) return;
				maximizePending = false;
				if (inNormalState()) win.maximize();
			}, WAYLAND_MAXIMIZE_SETTLE_MS);
		});
	} else if (creation.maximize) {
		win.maximize();
	}

	if (creation.persist) {
		// `resized` and `moved` never fire on Linux; `resize` does, mid-drag included.
		if (wayland) win.on("resize", trackNormalBounds);
		const persistState = () => {
			if (win.isDestroyed()) return;
			if (wayland) trackNormalBounds();
			const rect = wayland ? lastNormalBounds : win.getNormalBounds();
			const bounds = fitEditorRect(rect, screen.getDisplayMatching(rect).workArea, wayland);
			saveEditorWindowState(app.getPath("userData"), {
				x: bounds.x,
				y: bounds.y,
				width: bounds.width,
				height: bounds.height,
				maximized: win.isMaximized() || maximizePending,
			});
		};
		win.on("moved", persistState);
		win.on("resized", persistState);
		win.on("close", persistState);
	}

	// The editor renders its own File/Edit/View menu bar in the custom titlebar,
	// so hide the native menu bar (it stays reachable via Alt).
	win.setAutoHideMenuBar(true);

	// Show only once painted to avoid a white flash on cold Vite start.
	win.once("ready-to-show", () => {
		if (!HEADLESS) win.show();
	});

	// Inject dark background before any React paint so the sub-titlebar area never
	// flashes white on a cold Vite load.
	win.webContents.on("dom-ready", () => {
		win.webContents.insertCSS("html, body, #root { background: #0b0d0e !important; }").catch(() => {
			// Best-effort cosmetic; ignore if the page is mid-teardown.
		});
	});

	win.webContents.on("did-finish-load", () => {
		win?.webContents.send("main-process-message", new Date().toLocaleString());
	});

	const routing = { windowType: "editor", ...query };
	if (VITE_DEV_SERVER_URL) {
		win.loadURL(`${VITE_DEV_SERVER_URL}?${new URLSearchParams(routing).toString()}`);
	} else {
		win.loadFile(path.join(RENDERER_DIST, "index.html"), { query: routing });
	}

	return win;
}

/**
 * Floating source-selector window for picking a screen or window to record.
 * Frameless and transparent.
 */
export function createSourceSelectorWindow(): BrowserWindow {
	const { width, height } = screen.getPrimaryDisplay().workAreaSize;

	const win = new BrowserWindow({
		width: 680,
		height: 580,
		minHeight: 420,
		maxHeight: 680,
		x: Math.round((width - 680) / 2),
		y: Math.round((height - 580) / 2),
		frame: false,
		resizable: false,
		alwaysOnTop: true,
		transparent: true,
		backgroundColor: "#00000000",
		webPreferences: {
			preload: path.join(__dirname, "preload.mjs"),
			additionalArguments: [ASSET_BASE_URL_ARG],
			nodeIntegration: false,
			contextIsolation: true,
		},
	});

	if (VITE_DEV_SERVER_URL) {
		win.loadURL(VITE_DEV_SERVER_URL + "?windowType=source-selector");
	} else {
		win.loadFile(path.join(RENDERER_DIST, "index.html"), {
			query: { windowType: "source-selector" },
		});
	}

	return win;
}

/**
 * Centered transparent countdown overlay that sits above the HUD during
 * recording pre-roll.
 */
export function createCountdownOverlayWindow(): BrowserWindow {
	const { workArea } = screen.getPrimaryDisplay();
	const overlayWidth = 420;
	const overlayHeight = 260;

	const win = new BrowserWindow({
		width: overlayWidth,
		height: overlayHeight,
		minWidth: overlayWidth,
		maxWidth: overlayWidth,
		minHeight: overlayHeight,
		maxHeight: overlayHeight,
		x: Math.round(workArea.x + (workArea.width - overlayWidth) / 2),
		y: Math.round(workArea.y + (workArea.height - overlayHeight) / 2),
		frame: false,
		resizable: false,
		alwaysOnTop: true,
		skipTaskbar: true,
		focusable: false,
		transparent: true,
		backgroundColor: "#00000000",
		hasShadow: false,
		show: false,
		webPreferences: {
			preload: path.join(__dirname, "preload.mjs"),
			additionalArguments: [ASSET_BASE_URL_ARG],
			nodeIntegration: false,
			contextIsolation: true,
			backgroundThrottling: false,
		},
	});

	win.setIgnoreMouseEvents(true);

	if (VITE_DEV_SERVER_URL) {
		win.loadURL(VITE_DEV_SERVER_URL + "?windowType=countdown-overlay");
	} else {
		win.loadFile(path.join(RENDERER_DIST, "index.html"), {
			query: { windowType: "countdown-overlay" },
		});
	}

	return win;
}

let cameraPreviewWindow: BrowserWindow | null = null;

export function getCameraPreviewWindow(): BrowserWindow | null {
	return cameraPreviewWindow && !cameraPreviewWindow.isDestroyed() ? cameraPreviewWindow : null;
}

/** The camera stream belongs to the HUD; this window only displays preview frames. */
export function createCameraPreviewWindow(): BrowserWindow {
	const initialBounds = () => cameraPreviewBounds(screen.getPrimaryDisplay().workArea);
	const win = new BrowserWindow({
		...initialBounds(),
		title: "OpenScreen - Camera Preview",
		hasShadow: false,
		frame: false,
		transparent: true,
		backgroundColor: "#00000000",
		resizable: false,
		maximizable: false,
		minimizable: false,
		alwaysOnTop: true,
		skipTaskbar: true,
		show: false,
		webPreferences: {
			preload: path.join(__dirname, "preload.mjs"),
			additionalArguments: [ASSET_BASE_URL_ARG],
			nodeIntegration: false,
			contextIsolation: true,
			backgroundThrottling: false,
		},
	});
	win.once("ready-to-show", () => win.setBounds(initialBounds()));
	cameraPreviewWindow = win;
	win.on("closed", () => {
		if (cameraPreviewWindow === win) cameraPreviewWindow = null;
	});
	if (VITE_DEV_SERVER_URL) {
		win.loadURL(VITE_DEV_SERVER_URL + "?windowType=camera-preview");
	} else {
		win.loadFile(path.join(RENDERER_DIST, "index.html"), {
			query: { windowType: "camera-preview" },
		});
	}
	return win;
}

export function resizeCameraPreviewWindow(
	win: BrowserWindow,
	width: number,
	aspectRatio: number,
): void {
	const bounds = win.getBounds();
	setUnresizableWindowBounds(
		win,
		resizedCameraPreviewBounds(
			bounds,
			screen.getDisplayMatching(bounds).workArea,
			width,
			aspectRatio,
		),
	);
}

/**
 * Hides the camera preview without unmapping it: 1×1, where its margins leave nothing to draw.
 * For Wayland, where an unmapped preview is placed anew when it comes back (see
 * CameraPreviewController); resizeCameraPreviewWindow brings it back to size.
 */
export function parkCameraPreviewWindow(win: BrowserWindow): void {
	setUnresizableWindowBounds(win, { ...win.getBounds(), width: 1, height: 1 });
}

// Frameless Notes Window for taking notes during a recording.
export function createNotesWindow(): BrowserWindow {
	const wayland = usesWaylandBackend(app.commandLine, process.env);
	// Read again when the Wayland window shrinks: the HUD may report a new stack top meanwhile.
	const notesSize = () => {
		const height = notesWindowHeight(wayland, hudStackRect?.y ?? null);
		return {
			size: { width: 400, height },
			min: { width: 360, height: Math.min(NOTES_WINDOW_MIN_HEIGHT, height) },
			max: { width: 640, height: 720 },
		};
	};
	const { size, min, max } = notesSize();
	const win = new BrowserWindow({
		width: size.width,
		// On Wayland it opens taller than the screen, so mutter can only put it at the top edge,
		// clear of the HUD bar, and shrinks once placed (notesPlacement.ts).
		height: wayland
			? topEdgeOpeningHeight(screen.getAllDisplays().map((d) => d.bounds.height))
			: size.height,
		minWidth: min.width,
		minHeight: min.height,
		...(wayland ? {} : { maxWidth: max.width, maxHeight: max.height }),
		title: "OpenScreen - Notes",
		backgroundColor: "#0b0d0e",
		resizable: true,
		alwaysOnTop: true,
		skipTaskbar: false,
		show: false,
		webPreferences: {
			preload: path.join(__dirname, "preload.mjs"),
			additionalArguments: [ASSET_BASE_URL_ARG],
			nodeIntegration: false,
			contextIsolation: true,
			backgroundThrottling: false,
		},
	});

	// Match the editor: no native menu bar (reachable via Alt).
	win.setAutoHideMenuBar(true);

	win.once("ready-to-show", () => {
		win.show();
		if (wayland) shrinkOncePlaced(win, notesSize);
	});

	if (VITE_DEV_SERVER_URL) {
		win.loadURL(VITE_DEV_SERVER_URL + "?showNotes=true");
	} else {
		win.loadFile(path.join(RENDERER_DIST, "index.html"), {
			query: { showNotes: "true" },
		});
	}

	return win;
}

/** A hidden window running one of the CLI runners (src/cli/): `openscreen <command>`, or a
 *  media tool of `openscreen mcp`. */
export function createRunnerWindow(windowType: string): BrowserWindow {
	const win = new BrowserWindow({
		width: 1280,
		height: 720,
		show: false,
		webPreferences: {
			preload: path.join(__dirname, "preload.mjs"),
			additionalArguments: [ASSET_BASE_URL_ARG],
			nodeIntegration: false,
			contextIsolation: true,
			// Same relaxation as the editor window: exporters load recording media
			// via file:// URLs.
			webSecurity: false,
			backgroundThrottling: false,
		},
	});

	if (VITE_DEV_SERVER_URL) {
		win.loadURL(`${VITE_DEV_SERVER_URL}?windowType=${windowType}`);
	} else {
		win.loadFile(path.join(RENDERER_DIST, "index.html"), { query: { windowType } });
	}
	return win;
}
