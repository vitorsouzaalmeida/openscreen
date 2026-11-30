import { describe, expect, it } from "vite-plus/test";
import {
	addHudToastsToStack,
	computeHudAvailableHeight,
	computeHudBarMaxHeight,
	computeHudLinuxStack,
	computeHudModalMaxHeight,
	computeHudPopoverMaxHeight,
	computeHudToastBottom,
	computeHudToastsHeight,
	computeHudTooltipClearance,
	computeHudWindowSize,
	HUD_BAR_BOTTOM,
	HUD_EDGE_SLACK,
	HUD_POPOVER_GAP,
	HUD_POPOVER_MAX_HEIGHT,
	HUD_POPOVER_MIN_HEIGHT,
	HUD_STACK_GAP,
	HUD_STACK_WIDTH,
	HUD_TOAST_LIFT,
	HUD_TOAST_VISIBLE,
	HUD_TOAST_WIDTH,
	HUD_TOOLTIP_STACK_HEIGHT,
	HUD_UNREPORTED_PANELS_ALLOWANCE,
} from "./hudGeometry";

const SCREEN = 1080;

/** The window LaunchWindow's measureHudSize asks for, with `open` the measured stack above
 *  the bar (gap included). */
function hudWindow(input: {
	wayland: boolean;
	barWidth: number;
	barHeight: number;
	availableHeight?: number;
	open?: number;
	toastsHeight?: number;
}) {
	const availableHeight = input.availableHeight ?? SCREEN;
	const stack = computeHudLinuxStack({
		wayland: input.wayland,
		openStackHeight: input.open ?? 0,
		toastsHeight: input.toastsHeight ?? 0,
		reserveHeight:
			HUD_POPOVER_GAP +
			Math.max(
				computeHudPopoverMaxHeight(input.barHeight, availableHeight),
				computeHudModalMaxHeight(input.barHeight, availableHeight),
			),
	});
	return computeHudWindowSize({
		barWidth: input.barWidth,
		barHeight: input.barHeight,
		availableHeight,
		...stack,
	});
}

describe("computeHudWindowSize", () => {
	it("counts a visible toast in the window height", () => {
		const input = { barWidth: 520, barHeight: 48, availableHeight: SCREEN, openStackHeight: 86 };
		const base = computeHudWindowSize({ ...input, toastsHeight: 0 });
		const withToast = computeHudWindowSize({ ...input, toastsHeight: 64 });
		// A toast floats above the whole stack, so it needs its own room: nothing else
		// would cover it.
		expect(withToast.height - base.height).toBe(HUD_STACK_GAP + 64);
	});

	it("hugs the measured open stack", () => {
		const { height } = computeHudWindowSize({
			barWidth: 400,
			barHeight: 56,
			availableHeight: SCREEN,
			openStackHeight: 308,
			toastsHeight: 0,
		});
		// No popover gap of its own: the measured height already includes the gap to
		// the bar.
		expect(height).toBe(HUD_BAR_BOTTOM + 56 + 308 + HUD_EDGE_SLACK);
	});

	it("keeps room for the widest floating panel even when the bar is narrow", () => {
		const { width } = hudWindow({ wayland: false, barWidth: 48, barHeight: 520 });
		expect(width).toBe(HUD_STACK_WIDTH + HUD_EDGE_SLACK * 2);
	});

	it("never asks for more height than the display's work area", () => {
		const shortScreen = 700;
		for (const wayland of [false, true]) {
			const { height } = hudWindow({
				wayland,
				barWidth: 48,
				barHeight: 560,
				availableHeight: shortScreen,
				open: 400,
			});
			expect(height).toBeLessThanOrEqual(shortScreen);
		}
	});
});

describe("computeHudLinuxStack", () => {
	// A 567x56 bar on a 1080p GNOME display.
	const BAR = { width: 567, height: 56 };
	const available = computeHudAvailableHeight({ availHeight: SCREEN, height: SCREEN });
	const popoverMax = computeHudPopoverMaxHeight(BAR.height, available);
	const modalMax = computeHudModalMaxHeight(BAR.height, available);
	function linuxWindow(wayland: boolean, open: number, toastsHeight = 0) {
		return hudWindow({
			wayland,
			barWidth: BAR.width,
			barHeight: BAR.height,
			availableHeight: available,
			open,
			toastsHeight,
		});
	}
	const collapsed = 0;
	const languageMenu = HUD_POPOVER_GAP + popoverMax;
	const deviceSettings = HUD_POPOVER_GAP + modalMax;

	it("keeps the Wayland window one size whatever opens, so the bar never moves", () => {
		// Mutter keeps a resized window's top-left corner, so any change of height moves the
		// bottom-anchored bar by that much (the v2.3.0-rc.1 GNOME Wayland regression).
		const sizes = [
			linuxWindow(true, collapsed),
			linuxWindow(true, languageMenu),
			linuxWindow(true, deviceSettings),
			linuxWindow(true, collapsed, 64),
			linuxWindow(true, languageMenu, 64),
			linuxWindow(true, deviceSettings, 64),
		];
		for (const s of sizes) expect(s).toEqual(sizes[0]);
		expect(sizes[0].height).toBe(HUD_BAR_BOTTOM + BAR.height + deviceSettings + HUD_EDGE_SLACK);
	});

	it("still hugs the visible stack on X11, which can move the window back", () => {
		const bar = linuxWindow(false, collapsed);
		expect(bar.height).toBe(
			HUD_BAR_BOTTOM + BAR.height + HUD_TOOLTIP_STACK_HEIGHT + HUD_EDGE_SLACK,
		);
		expect(linuxWindow(false, deviceSettings).height).toBe(
			HUD_BAR_BOTTOM + BAR.height + deviceSettings + HUD_EDGE_SLACK,
		);
		expect(linuxWindow(false, collapsed, 64).height).toBe(bar.height + HUD_STACK_GAP + 64);
	});

	it("keeps a toast inside the Wayland window, over the top of a full-height panel", () => {
		const toasts = 64;
		const reserve = HUD_POPOVER_GAP + Math.max(popoverMax, modalMax);
		const lift = (open: number) =>
			computeHudLinuxStack({
				wayland: true,
				openStackHeight: open,
				toastsHeight: toasts,
				reserveHeight: reserve,
			}).toastLift;
		// Above the bar, or above a short panel, the toast sits where it does elsewhere.
		expect(lift(collapsed)).toBe(collapsed);
		expect(lift(languageMenu)).toBe(languageMenu);
		// Above Device settings it would leave the window: it overlaps the panel's top instead.
		const window = linuxWindow(true, deviceSettings, toasts);
		const toastTop = computeHudToastBottom(BAR.height + lift(deviceSettings)) + toasts;
		expect(lift(deviceSettings)).toBeLessThan(deviceSettings);
		expect(toastTop).toBeLessThanOrEqual(window.height - HUD_EDGE_SLACK);
	});

	it("grows on Wayland only when the stack outgrows the reserve", () => {
		const reserve = linuxWindow(true, collapsed).height;
		expect(linuxWindow(true, deviceSettings + 40).height).toBe(reserve + 40);
	});
});

describe("computeHudAvailableHeight", () => {
	// GNOME 46 Wayland, 1920x1080 at 100 %: Chromium's availHeight was the whole display, top
	// bar and dock included.
	const WAYLAND_1080P = { height: 1080, availHeight: 1080 };
	const GNOME_TOP_BAR = 32;
	// Ubuntu's dock at its largest icon size (64px), along the bottom edge.
	const LARGEST_UBUNTU_DOCK = 80;

	it("leaves room for the panels a Wayland session never reports", () => {
		expect(computeHudAvailableHeight(WAYLAND_1080P)).toBe(1080 - HUD_UNREPORTED_PANELS_ALLOWANCE);
	});

	it("trusts a work area the platform did report", () => {
		// X11 publishes the panels (_NET_WORKAREA), so availHeight already leaves them out.
		expect(computeHudAvailableHeight({ height: 1080, availHeight: 1048 })).toBe(1048);
	});

	it("budgets a vertical tray on Wayland that fits between GNOME's top bar and its dock", () => {
		// The vertical bar from the GNOME pass, 54x499. Budgeted on the reported 1080 its
		// window was taller than the room under the top bar, so its bottom controls stayed
		// off screen wherever it was dragged.
		const room = 1080 - GNOME_TOP_BAR - LARGEST_UBUNTU_DOCK;
		const tray = { wayland: true, barWidth: 54, barHeight: 499 };
		expect(
			hudWindow({ ...tray, availableHeight: WAYLAND_1080P.availHeight }).height,
		).toBeGreaterThan(room);

		const budget = computeHudAvailableHeight(WAYLAND_1080P);
		const { height } = hudWindow({ ...tray, availableHeight: budget });
		expect(height).toBeLessThanOrEqual(room);
		// Still room for the bar itself and a usable popover above it, and no internal scroll.
		expect(height).toBeGreaterThanOrEqual(
			HUD_BAR_BOTTOM + 499 + HUD_POPOVER_GAP + HUD_POPOVER_MAX_HEIGHT + HUD_EDGE_SLACK,
		);
		expect(computeHudBarMaxHeight(budget)).toBeGreaterThanOrEqual(499);
	});

	it("leaves the horizontal tray's window as it was", () => {
		const budget = computeHudAvailableHeight(WAYLAND_1080P);
		const tray = { wayland: true, barWidth: 528, barHeight: 54 };
		expect(hudWindow({ ...tray, availableHeight: budget })).toEqual(
			hudWindow({ ...tray, availableHeight: WAYLAND_1080P.availHeight }),
		);
	});
});

describe("computeHudPopoverMaxHeight", () => {
	it("caps at the design height when there is plenty of room", () => {
		expect(computeHudPopoverMaxHeight(48, SCREEN)).toBe(HUD_POPOVER_MAX_HEIGHT);
	});

	it("gives way to a tall vertical tray rather than pushing off screen", () => {
		const tall = computeHudPopoverMaxHeight(620, 800);
		expect(tall).toBeLessThan(HUD_POPOVER_MAX_HEIGHT);
		expect(tall).toBeGreaterThanOrEqual(HUD_POPOVER_MIN_HEIGHT);
	});

	it("never returns a height a popover couldn't be usable at", () => {
		expect(computeHudPopoverMaxHeight(2000, 800)).toBe(HUD_POPOVER_MIN_HEIGHT);
	});
});

describe("computeHudTooltipClearance", () => {
	it("clears the padding above a button in a horizontal bar", () => {
		expect(
			computeHudTooltipClearance({ top: 508, right: 300 }, { top: 500, right: 900 }, "top"),
		).toBe(8);
	});

	it("clears a vertical bar that widened to show the timer, not just the trigger", () => {
		// Idle: the bar hugs its 34px buttons. Recording: the timer makes it about 28px wider than
		// the Pause, Restart and Cancel buttons, which stay where they were.
		const idle = computeHudTooltipClearance({ top: 0, right: 92 }, { top: 0, right: 100 }, "right");
		const recording = computeHudTooltipClearance(
			{ top: 0, right: 72 },
			{ top: 0, right: 100 },
			"right",
		);
		expect(idle).toBe(8);
		expect(recording).toBe(28);
	});

	it("never pulls a tooltip toward the trigger", () => {
		expect(computeHudTooltipClearance({ top: 495, right: 0 }, { top: 500, right: 0 }, "top")).toBe(
			0,
		);
	});
});

describe("computeHudBarMaxHeight", () => {
	it("leaves room below the screen height for a popover", () => {
		const max = computeHudBarMaxHeight(SCREEN);
		expect(max).toBeLessThan(SCREEN);
		expect(max + HUD_BAR_BOTTOM + HUD_POPOVER_GAP + HUD_POPOVER_MIN_HEIGHT).toBeLessThanOrEqual(
			SCREEN,
		);
	});
});

describe("HUD toasts", () => {
	it("sit above the whole stack, not in the corner where the bar is (#1149)", () => {
		// The bar alone, then the bar with a popover open over it.
		expect(computeHudToastBottom(56)).toBe(HUD_BAR_BOTTOM + 56 + HUD_STACK_GAP);
		expect(computeHudToastBottom(56 + HUD_POPOVER_GAP + 300)).toBe(
			HUD_BAR_BOTTOM + 56 + HUD_POPOVER_GAP + 300 + HUD_STACK_GAP,
		);
		// A vertical bar is tall: the toasts clear all of it.
		expect(computeHudToastBottom(480.4)).toBe(HUD_BAR_BOTTOM + 481 + HUD_STACK_GAP);
	});

	it("take the front toast's height plus one lift per toast behind it, up to sonner's three", () => {
		expect(computeHudToastsHeight(0, 0)).toBe(0);
		expect(computeHudToastsHeight(64, 0)).toBe(0);
		// Not measured by sonner yet.
		expect(computeHudToastsHeight(0, 2)).toBe(0);
		expect(computeHudToastsHeight(Number.NaN, 2)).toBe(0);
		expect(computeHudToastsHeight(63.5, 1)).toBe(64);
		expect(computeHudToastsHeight(64, 2)).toBe(64 + HUD_TOAST_LIFT);
		expect(computeHudToastsHeight(64, 7)).toBe(64 + (HUD_TOAST_VISIBLE - 1) * HUD_TOAST_LIFT);
	});

	it("count in the rect kept on screen, as wide as a toast over a narrow vertical bar", () => {
		expect(addHudToastsToStack({ width: 48, height: 480 }, 0)).toEqual({ width: 48, height: 480 });
		expect(addHudToastsToStack({ width: 48, height: 480 }, 64)).toEqual({
			width: HUD_TOAST_WIDTH,
			height: 480 + HUD_STACK_GAP + 64,
		});
		expect(addHudToastsToStack({ width: 600, height: 56 }, 64)).toEqual({
			width: 600,
			height: 56 + HUD_STACK_GAP + 64,
		});
	});
});
