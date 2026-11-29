// Where the HUD overlay window is allowed to sit.
//
// The HUD is a transparent, always-on-top, `skipTaskbar` window. It is never
// click-through, so anything of it left over a panel or a dock would swallow the
// clicks meant for them, and a bar pushed off screen has no taskbar entry to bring it
// back — the tray icon is the only way home. So the whole window stays inside the
// work area.
//
// Pure geometry on purpose: `screen` and the window are the caller's job, so the
// rules can be tested without an Electron runtime.

import {
	HUD_EDGE_SLACK,
	HUD_MODAL_MAX_HEIGHT,
	HUD_MODAL_MIN_HEIGHT,
	HUD_POPOVER_GAP,
	HUD_TOOLTIP_STACK_HEIGHT,
} from "../src/components/launch/hudGeometry";
import {
	clampRectToWorkArea,
	type DisplayWorkArea,
	type EditorWindowRect,
} from "./editorWindowState";

/** The Notes window's opening height, and the least it can be resized to. */
export const NOTES_WINDOW_HEIGHT = 540;
export const NOTES_WINDOW_MIN_HEIGHT = 400;

/**
 * Where the bar's top sits in the Wayland HUD window, from the window's top edge: the window
 * keeps the tallest panel's room above the bar (`computeHudLinuxStack`), so this is that room
 * plus the edge slack. Measured 503px on a 1080p GNOME desktop.
 */
export const WAYLAND_HUD_BAR_TOP = HUD_EDGE_SLACK + HUD_POPOVER_GAP + HUD_MODAL_MAX_HEIGHT;

/** Below this Notes is too short to read from: a screen with less room above the bar gets the bar covered. */
export const NOTES_WINDOW_FLOOR_HEIGHT = HUD_MODAL_MIN_HEIGHT;

/**
 * The height Notes settles at. On Wayland, Notes opens at the work area's top edge, which the
 * HUD's window cannot rise above (notesPlacement.ts), so the HUD's visible stack is at least
 * `stackTop` below Notes' top: the stack's top in the HUD window, as the renderer last reported
 * it. The room above the bar shrinks on a short screen or with the tall vertical bar, so the
 * reported top is used when there is one, and the full reserve's otherwise. Notes stops short of
 * the room the bar's tooltips take above it, so it covers neither; the user can make it taller.
 */
export function notesWindowHeight(wayland: boolean, stackTop: number | null = null): number {
	if (!wayland) return NOTES_WINDOW_HEIGHT;
	const clearOfBar = (stackTop ?? WAYLAND_HUD_BAR_TOP) - HUD_TOOLTIP_STACK_HEIGHT;
	return Math.floor(Math.max(NOTES_WINDOW_FLOOR_HEIGHT, Math.min(NOTES_WINDOW_HEIGHT, clearOfBar)));
}

/** The HUD's own floor, matching `minWidth`/`minHeight` at construction. */
export const HUD_WINDOW_MIN = { width: 120, height: 80 };

/**
 * The visible stack's rect relative to the window, as measured by the renderer:
 * the bar plus any popover or notice open above it. The viewport of the frameless
 * window is the whole window, so a `getBoundingClientRect()` is already in these
 * coordinates.
 */
export type HudContentRect = EditorWindowRect;

export function sameRect(a: EditorWindowRect, b: EditorWindowRect): boolean {
	return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Keeps the whole HUD window inside the work area of the display it is on. */
export function clampHudBoundsToWorkArea(
	bounds: EditorWindowRect,
	workArea: DisplayWorkArea,
): EditorWindowRect {
	return clampRectToWorkArea(bounds, workArea, HUD_WINDOW_MIN);
}

/**
 * Screen point of the bar's bottom-centre. The stack is centred in the window and ends
 * at its bottom edge, so it is the window's bottom-centre, a popover open above the bar
 * or not.
 */
export function hudBarAnchor(bounds: EditorWindowRect): { x: number; y: number } {
	return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height };
}

/**
 * Where a resize re-anchors the window: its bottom-centre stays under where it was, so
 * switching between the horizontal bar and the tall vertical tray, or a panel opening,
 * resizes the window around the bar instead of moving the bar. The result is kept
 * inside the work area, so a layout flip cannot strand the HUD off screen.
 *
 * `anchor`, when given, is where the bar belongs rather than where it is. A popover
 * opening near the top of the screen pushes the window down so the popover fits, and
 * placing from the anchor instead of the pushed window brings the bar back once it
 * closes (#1136).
 */
export function hudResizeBounds(input: {
	bounds: EditorWindowRect;
	/** The bar's home bottom-centre; null to keep it where it is now. */
	anchor?: { x: number; y: number } | null;
	width: number;
	height: number;
	workArea: DisplayWorkArea;
}): EditorWindowRect {
	const width = Math.max(1, Math.round(input.width));
	const height = Math.max(1, Math.round(input.height));

	const { x: anchorCenterX, y: anchorBottomY } = input.anchor ?? hudBarAnchor(input.bounds);

	return clampHudBoundsToWorkArea(
		{
			x: Math.round(anchorCenterX - width / 2),
			y: Math.round(anchorBottomY - height),
			width,
			height,
		},
		input.workArea,
	);
}

/**
 * Validates the stack rect arriving over IPC. Anything not shaped like a finite rect
 * with positive size is ignored.
 */
export function parseHudContentRect(raw: unknown): HudContentRect | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const { x, y, width, height } = rec;
	if (
		typeof x !== "number" ||
		typeof y !== "number" ||
		typeof width !== "number" ||
		typeof height !== "number"
	) {
		return null;
	}
	if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
	if (!(width > 0) || !Number.isFinite(width) || !(height > 0) || !Number.isFinite(height)) {
		return null;
	}
	return { x, y, width, height };
}
