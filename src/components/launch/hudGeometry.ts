/**
 * Geometry for the HUD overlay window.
 *
 * The HUD lives in a transparent BrowserWindow whose size the renderer drives over
 * IPC. Measuring whatever is on screen against the viewport and growing to fit
 * closes a feedback loop: a native resize changes the viewport, viewport-sized
 * elements re-layout, the ResizeObserver fires again, and another resize goes out.
 * So everything that floats above the bar has a fixed width and a capped,
 * internally-scrolling height, and nothing here may depend on
 * `window.innerWidth/innerHeight`: that is the edge the loop closes on.
 * Screen-derived values (`screen.availHeight`) are fine — they don't change when
 * the window does.
 *
 * The HUD is not click-through, so room the bar does not need is a transparent
 * rectangle that intercepts desktop clicks. Its window follows the measured stack
 * — `openStackHeight` below — and resizes as a panel opens or closes. Only on X11,
 * though: a Wayland window cannot move itself, so it keeps room for the tallest
 * panel (`computeHudLinuxStack`). Tooltips are the one floating thing no
 * measurement sees, so they get a fixed floor (`HUD_TOOLTIP_STACK_HEIGHT`).
 */

/** Gap between the window's bottom edge and the bar's bottom edge. */
export const HUD_BAR_BOTTOM = 20;
/** Hard minimum breathing room on every edge, so drop shadows aren't clipped. */
export const HUD_EDGE_SLACK = 24;
/** Vertical gap between the bar and the popover stack floating above it. */
export const HUD_POPOVER_GAP = 8;
/**
 * The least room the window keeps above the bar while nothing is open.
 *
 * Tooltips are portalled and never part of the stack the renderer measures, so the
 * window cannot discover their height the way it discovers a popover's. Sized for
 * the tallest: four lines at the tooltip's 16px leading, plus its 6px padding on
 * each side, a 1px border on each side and the 8px gap to the bar
 * (4 × 16 + 12 + 2 + 8 = 86). A taller tooltip is moved back over the bar by
 * Radix's collision handling rather than resizing the window on every hover.
 */
export const HUD_TOOLTIP_STACK_HEIGHT = 86;
/** Gap between stacked floating elements (the panel, the toasts). */
export const HUD_STACK_GAP = 10;
/** Width of a HUD menu. */
export const HUD_POPOVER_WIDTH = 220;
/** Width of the device settings panel. */
export const HUD_MODAL_WIDTH = 360;
/**
 * Widest thing that can ever float above the bar. Always asked for, so a panel
 * appearing never changes the window's width.
 */
export const HUD_STACK_WIDTH = Math.max(HUD_POPOVER_WIDTH, HUD_MODAL_WIDTH);
/** Cap on any popover's height; past this it scrolls internally. */
export const HUD_POPOVER_MAX_HEIGHT = 320;
/** Floor for the popover cap on very short screens. */
export const HUD_POPOVER_MIN_HEIGHT = 140;
/**
 * Cap on the device-settings panel's height: the tallest floating surface, so it
 * is what a Wayland window keeps room for (`computeHudLinuxStack`). Its width
 * matches HUD_STACK_WIDTH so it never affects the window's width.
 */
export const HUD_MODAL_MAX_HEIGHT = 470;
export const HUD_MODAL_MIN_HEIGHT = 200;
/**
 * What the HUD asks room for above the bar, as `openStackHeight` and `toastsHeight`
 * for `computeHudWindowSize`.
 *
 * X11 hugs the measured stack: the window grows when a panel opens and the main process
 * moves it so the bar stays where it was. Wayland cannot do that. A client there can
 * neither set nor read its toplevel's position, and mutter keeps the top-left corner of a
 * window that resizes, so a window growing by a panel's height pushed the bottom-anchored
 * bar down by that height, under the dock or off screen, for as long as the panel was open
 * (v2.3.0-rc.1). On Wayland the window therefore keeps room for the tallest panel at all
 * times, `reserveHeight`, and fits the toasts inside it, so opening a panel or showing a
 * toast never resizes it. A toast that does not fit above an open panel overlaps the panel's
 * top instead: `toastLift` is the stack height the toasts sit on. That room still takes
 * clicks: the price of a bar that holds still.
 */
export function computeHudLinuxStack(input: {
	wayland: boolean;
	/** Measured stack above the bar (gap, open panel), 0 when nothing is open. */
	openStackHeight: number;
	toastsHeight: number;
	/** Gap plus the tallest panel's cap: what the window keeps above the bar on Wayland. */
	reserveHeight: number;
}): { openStackHeight: number; toastsHeight: number; toastLift: number } {
	if (!input.wayland) {
		return {
			openStackHeight: Math.max(HUD_TOOLTIP_STACK_HEIGHT, input.openStackHeight),
			toastsHeight: input.toastsHeight,
			toastLift: input.openStackHeight,
		};
	}
	const toastBlock = input.toastsHeight > 0 ? HUD_STACK_GAP + Math.ceil(input.toastsHeight) : 0;
	const openStackHeight = Math.max(input.reserveHeight, input.openStackHeight);
	return {
		openStackHeight,
		toastsHeight: 0,
		toastLift: Math.max(0, Math.min(input.openStackHeight, openStackHeight - toastBlock)),
	};
}
/** Floor for the window itself, in case the bar measures as ~nothing. */
export const HUD_MIN_WINDOW_WIDTH = 220;
/**
 * Room left for desktop panels the platform never reported: GNOME's 32px top bar plus a
 * bottom dock at Ubuntu's largest icon size, with some to spare.
 */
export const HUD_UNREPORTED_PANELS_ALLOWANCE = 128;

/**
 * The height the HUD budgets its window against: the work area, as the platform reports it.
 *
 * Wayland reports none. No protocol tells a client where the shell's panels are, so
 * Chromium's `screen.availHeight` there is the display's full height, even on a GNOME
 * desktop whose top bar and dock take part of it. The vertical tray asks for more than it
 * can have, so on a 1080p display it was granted all 1080px: a window that cannot fit below
 * GNOME's top bar, so the bottom of the bar (Open Studio, Hide, Quit) stayed off screen
 * wherever it was dragged. The compositor also resizes a Wayland window from its top-left
 * corner, so every flip to vertical pushed the bar down under the dock, and mutter moves a
 * resized window back into the work area only when it fits there. Budgeted below the
 * display's height, the window fits: it can be dragged fully on screen, and mutter puts a
 * flipped tray back on screen by itself when the window was inside the work area before.
 *
 * Only when nothing was reported: on X11 the panels are in `availHeight` already.
 */
export function computeHudAvailableHeight(screen: { availHeight: number; height: number }): number {
	if (screen.availHeight >= screen.height) {
		return Math.max(0, screen.availHeight - HUD_UNREPORTED_PANELS_ALLOWANCE);
	}
	return screen.availHeight;
}

export interface HudSize {
	width: number;
	height: number;
}

export interface HudSizeInput {
	barWidth: number;
	barHeight: number;
	/** Work-area height of the display, NOT the window height. */
	availableHeight: number;
	/**
	 * Height the window keeps above the bar, the gap to the bar included: see
	 * `computeHudLinuxStack`. The HUD is not click-through, so empty room intercepts
	 * desktop clicks; the window has to shrink again when a panel closes.
	 */
	openStackHeight: number;
	/** Height of the toast stack on screen, 0 when none. */
	toastsHeight: number;
}

/** Room left above the bar for whatever is floating there. */
function stackRoom(barHeight: number, availableHeight: number): number {
	return availableHeight - HUD_BAR_BOTTOM - barHeight - HUD_POPOVER_GAP - HUD_EDGE_SLACK * 2;
}

/**
 * How tall a popover may be given the room left above the bar. The vertical tray
 * can be several hundred pixels tall, so on a short screen the popover has to
 * give way rather than push the window off the top of the display.
 */
export function computeHudPopoverMaxHeight(barHeight: number, availableHeight: number): number {
	const room = stackRoom(barHeight, availableHeight);
	return Math.round(Math.min(HUD_POPOVER_MAX_HEIGHT, Math.max(HUD_POPOVER_MIN_HEIGHT, room)));
}

/** Same, for the taller device-settings panel. */
export function computeHudModalMaxHeight(barHeight: number, availableHeight: number): number {
	const room = stackRoom(barHeight, availableHeight);
	return Math.round(Math.min(HUD_MODAL_MAX_HEIGHT, Math.max(HUD_MODAL_MIN_HEIGHT, room)));
}

/** Tallest the bar itself is allowed to get before it scrolls internally. */
export function computeHudBarMaxHeight(availableHeight: number): number {
	return Math.round(
		Math.max(
			HUD_POPOVER_MIN_HEIGHT,
			availableHeight -
				HUD_BAR_BOTTOM -
				HUD_POPOVER_GAP -
				HUD_POPOVER_MIN_HEIGHT -
				HUD_EDGE_SLACK * 2,
		),
	);
}

/** The smallest window that shows everything without clipping. */
export function computeHudWindowSize(input: HudSizeInput): HudSize {
	const stackWidth = Math.max(Math.ceil(input.barWidth), HUD_STACK_WIDTH);
	const width = Math.max(HUD_MIN_WINDOW_WIDTH, stackWidth + HUD_EDGE_SLACK * 2);

	// Toasts float above the whole stack, so they need room whenever one is on
	// screen: that room has to be asked for explicitly or the window cuts the
	// toast off.
	const toastBlock = input.toastsHeight > 0 ? HUD_STACK_GAP + Math.ceil(input.toastsHeight) : 0;
	// `openStackHeight` already contains the gap to the bar.
	const stackBlock = Math.max(0, Math.ceil(input.openStackHeight));
	const rawHeight =
		HUD_BAR_BOTTOM + Math.ceil(input.barHeight) + stackBlock + toastBlock + HUD_EDGE_SLACK;

	// The main process clamps the whole window to the work area, so clamp here too:
	// otherwise the caller would record an allocation the window never actually
	// got, then skip a resize it genuinely needs later on.
	const ceiling = input.availableHeight > 0 ? input.availableHeight : Number.POSITIVE_INFINITY;

	return { width, height: Math.min(rawHeight, ceiling) };
}

/** Sonner's toast width (its TOAST_WIDTH), which a centred toast takes whatever it says. */
export const HUD_TOAST_WIDTH = 356;
/** How far sonner lifts each toast behind the front one in its collapsed stack (its GAP). */
export const HUD_TOAST_LIFT = 14;
/** How many toasts sonner shows at once (its VISIBLE_TOASTS_AMOUNT). */
export const HUD_TOAST_VISIBLE = 3;

/**
 * Where the HUD's toasts sit: their bottom edge this far above the window's bottom edge,
 * which is above the whole stack (the bar and anything open over it).
 *
 * Sonner's default corner of the window is where the bar is, so a toast covered Record,
 * Pause and Stop, and since sonner holds a toast while the pointer is over it, it stayed as
 * long as the user was reaching for the controls under it (#1149). Above the stack is
 * where the other floating surfaces go anyway, in either orientation.
 */
export function computeHudToastBottom(stackHeight: number): number {
	return HUD_BAR_BOTTOM + Math.ceil(stackHeight) + HUD_STACK_GAP;
}

/**
 * Height of sonner's collapsed stack: the front toast, plus one lift per toast behind it.
 * Zero when nothing is up, or before sonner has measured the front toast.
 */
export function computeHudToastsHeight(frontHeight: number, count: number): number {
	if (count <= 0 || !(frontHeight > 0)) return 0;
	return Math.ceil(frontHeight) + (Math.min(count, HUD_TOAST_VISIBLE) - 1) * HUD_TOAST_LIFT;
}

/**
 * The stack plus the toasts floating above it: what has to stay on screen. Both are centred
 * on the window, so only the width and the height grow.
 */
export function addHudToastsToStack(stack: HudSize, toastsHeight: number): HudSize {
	if (toastsHeight <= 0) return stack;
	return {
		width: Math.max(stack.width, HUD_TOAST_WIDTH),
		height: stack.height + HUD_STACK_GAP + Math.ceil(toastsHeight),
	};
}

/**
 * How far past its trigger a tooltip has to sit to clear the BAR, on the side it opens.
 *
 * Radix places a tooltip against the small trigger, but the bar is the surface the eye sees. It
 * pads the button (8px from the button's top edge to the bar's), and a vertical bar widens to
 * fit the timer while recording (Pause, Restart and Cancel then sit about 28px inside its right
 * edge). Both ate into the tooltip's gap, so it overlapped the bar. Measured at the moment the
 * tooltip opens, it holds for either orientation and either state.
 */
export function computeHudTooltipClearance(
	trigger: { top: number; right: number },
	bar: { top: number; right: number },
	side: "top" | "right",
): number {
	const inset = side === "top" ? trigger.top - bar.top : bar.right - trigger.right;
	return Math.max(0, Math.round(inset));
}
