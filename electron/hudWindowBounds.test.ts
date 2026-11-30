import { describe, expect, it } from "vite-plus/test";
import { HUD_TOOLTIP_STACK_HEIGHT } from "../src/components/launch/hudGeometry";
import {
	clampHudBoundsToWorkArea,
	hudBarAnchor,
	hudResizeBounds,
	NOTES_WINDOW_FLOOR_HEIGHT,
	NOTES_WINDOW_HEIGHT,
	notesWindowHeight,
	parseHudContentRect,
	WAYLAND_HUD_BAR_TOP,
} from "./hudWindowBounds";

// 1920x1080 with a 48px panel at the bottom: the work area stops above it.
const WORK_AREA = { x: 0, y: 0, width: 1920, height: 1032 };

// The X11 HUD at rest: a 600x190 window hugging the bar, parked at the bottom of the
// work area (see hudGeometry.ts).
const WINDOW = { x: 660, y: 842, width: 600, height: 190 };

describe("hud work-area clamp", () => {
	it("leaves a window that is inside the work area alone", () => {
		expect(clampHudBoundsToWorkArea(WINDOW, WORK_AREA)).toEqual(WINDOW);
	});

	it("brings a window sitting on the bottom panel back above it", () => {
		const next = clampHudBoundsToWorkArea({ ...WINDOW, y: 900 }, WORK_AREA);
		expect(next.y + next.height).toBe(WORK_AREA.height);
	});

	it("respects a panel layout with bars on two sides", () => {
		// GNOME-classic style: a top panel and a left dock, so the work area is
		// inset from both the top and the left.
		const linux = { x: 64, y: 32, width: 1856, height: 1048 };
		const next = clampHudBoundsToWorkArea({ ...WINDOW, x: -400, y: -400 }, linux);
		expect(next.x).toBe(linux.x);
		expect(next.y).toBe(linux.y);
	});

	it("is idempotent, so a re-clamp on every display change cannot creep", () => {
		const once = clampHudBoundsToWorkArea({ ...WINDOW, y: 4000 }, WORK_AREA);
		expect(clampHudBoundsToWorkArea(once, WORK_AREA)).toEqual(once);
	});
});

describe("hud resize bounds", () => {
	it("keeps the bar's bottom-centre anchored across a layout flip", () => {
		// Horizontal bar flipped to the tall vertical tray: the window resizes around
		// its bottom-centre, where the bar is.
		const next = hudResizeBounds({
			bounds: WINDOW,
			width: 180,
			height: 520,
			workArea: WORK_AREA,
		});
		expect(hudBarAnchor(next)).toEqual(hudBarAnchor(WINDOW));
		expect(next).toMatchObject({ width: 180, height: 520 });
	});

	it("cannot strand the HUD off screen when it grows past the top edge", () => {
		const atTop = { ...WINDOW, y: 0 };
		const next = hudResizeBounds({
			bounds: atTop,
			width: 600,
			height: 660,
			workArea: WORK_AREA,
		});
		expect(next.y).toBe(WORK_AREA.y);
		expect(next.y + next.height).toBeLessThanOrEqual(WORK_AREA.y + WORK_AREA.height);
	});

	it("is the identity when the size does not change", () => {
		const next = hudResizeBounds({
			bounds: WINDOW,
			width: WINDOW.width,
			height: WINDOW.height,
			workArea: WORK_AREA,
		});
		expect(next).toEqual(WINDOW);
	});

	it("never hands a fractional coordinate to the window", () => {
		// An odd width puts the centred window on a half pixel.
		const next = hudResizeBounds({
			bounds: { x: 0, y: 0, width: 600, height: 190 },
			anchor: { x: 0.4, y: 190 },
			width: 1,
			height: 190,
			workArea: { x: -100, y: -100, width: 2000, height: 2000 },
		});
		expect(Number.isInteger(next.x)).toBe(true);
		expect(Number.isInteger(next.y)).toBe(true);
	});
});

describe("hud bar home (#1136)", () => {
	/** The window with a panel of `height` open above the bar: taller by the panel and its gap. */
	const sizeWith = (height: number) => ({
		width: WINDOW.width,
		height: WINDOW.height + 8 + height,
	});
	/** A resize as windows.ts runs it once the bar has a home: placed from home. */
	const placeFromHome = (
		bounds: typeof WINDOW,
		size: { width: number; height: number },
		home: { x: number; y: number },
	) => hudResizeBounds({ bounds, anchor: home, ...size, workArea: WORK_AREA });

	it("puts the bar back where it was once a panel that pushed it closes", () => {
		// The bar near the top of the screen, the window's bottom edge at y 390.
		const dropped = { ...WINDOW, y: 200 };
		const home = hudBarAnchor(dropped);

		// Device settings (470 px) has no room above the bar: the window moves down to fit it…
		const open = placeFromHome(dropped, sizeWith(470), home);
		expect(open.y).toBe(WORK_AREA.y);
		expect(hudBarAnchor(open).y).toBeGreaterThan(home.y);
		// …and back once it closes, rather than staying where the panel left it.
		const closed = placeFromHome(open, WINDOW, home);
		expect(closed).toEqual(dropped);

		// A second panel pushes from home, not from where the first left the window.
		const again = placeFromHome(closed, sizeWith(320), home);
		expect(placeFromHome(again, WINDOW, home)).toEqual(dropped);
	});

	it("leaves a bar with room above it where it is when a panel opens", () => {
		const home = hudBarAnchor(WINDOW);
		const open = placeFromHome(WINDOW, sizeWith(470), home);
		expect(hudBarAnchor(open)).toEqual(home);
	});
});

describe("hud content rect parsing", () => {
	it("accepts a measured rect", () => {
		expect(parseHudContentRect({ x: 185.5, y: 612, width: 560, height: 64 })).toEqual({
			x: 185.5,
			y: 612,
			width: 560,
			height: 64,
		});
	});

	it("rejects garbage, non-finite and non-positive input", () => {
		expect(parseHudContentRect(null)).toBeNull();
		expect(parseHudContentRect("560x64")).toBeNull();
		expect(parseHudContentRect({ x: 0, y: 0, width: Number.NaN, height: 64 })).toBeNull();
		expect(parseHudContentRect({ x: 0, y: 0, width: 0, height: 64 })).toBeNull();
		expect(parseHudContentRect({ x: 0, y: 0, width: 560 })).toBeNull();
	});
});

describe("Notes opening height (GNOME Wayland)", () => {
	it("keeps its height where the app places its own windows", () => {
		expect(notesWindowHeight(false)).toBe(NOTES_WINDOW_HEIGHT);
	});

	it("ends above the HUD bar and its tooltips when both start at the work area's top edge", () => {
		// Notes opens at the top edge (notesPlacement.ts); the HUD's top is at that edge or below.
		expect(notesWindowHeight(true) + HUD_TOOLTIP_STACK_HEIGHT).toBeLessThanOrEqual(
			WAYLAND_HUD_BAR_TOP,
		);
		// What it replaces: at 540px Notes reached into the bar even from the same corner.
		expect(NOTES_WINDOW_HEIGHT).toBeGreaterThan(WAYLAND_HUD_BAR_TOP);
	});

	it("follows the bar when the HUD reports less room above it", () => {
		// A 600px screen leaves the bar 374px below the HUD's top (CodeRabbit on #1586).
		expect(notesWindowHeight(true, 374)).toBe(374 - HUD_TOOLTIP_STACK_HEIGHT);
		expect(notesWindowHeight(true, 900)).toBe(NOTES_WINDOW_HEIGHT);
		expect(notesWindowHeight(true, 503.6)).toBe(417);
	});

	it("stops at a readable floor on a screen too short for it", () => {
		expect(notesWindowHeight(true, 120)).toBe(NOTES_WINDOW_FLOOR_HEIGHT);
	});
});
