/**
 * The margin a window take is recorded with, and the crop that keeps some of it.
 *
 * A window that draws its own decorations draws its drop shadow in a margin
 * around itself, inside its own surface, and the compositor's stream is that
 * whole surface. H.264 has no alpha, so the margin is recorded as a black band
 * around the window. The capture helper measures where the visible window is
 * (`windowRect`, on the helper's `capture-started`) and the take keeps the band:
 * how much of it shows is the clip's ordinary crop, anywhere between the window
 * alone and the whole recorded picture.
 *
 * Nothing here can show MORE than was recorded. A crop lies inside the frame, so
 * the widest margin is the one the take has.
 */

/** A rectangle as fractions (0 to 1) of a recorded picture, from its top-left corner. */
export interface WindowRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Two fractions that close are the same pixel in any picture a take can be. */
const SAME_FRACTION = 1e-4;

/**
 * A rectangle read from a file or from another process, or `undefined` when it is
 * not one: every side finite, a real area, inside the picture, and less than all
 * of it. A rectangle that is the whole picture is a take with no margin, which is
 * described by having no rectangle.
 */
export function normalizeWindowRect(value: unknown): WindowRect | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Partial<Record<keyof WindowRect, unknown>>;
	const sides = [raw.x, raw.y, raw.width, raw.height];
	if (!sides.every((side) => typeof side === "number" && Number.isFinite(side))) return undefined;
	const [x, y, width, height] = sides as number[];
	if (x < 0 || y < 0 || width <= 0 || height <= 0) return undefined;
	if (x + width > 1 + SAME_FRACTION || y + height > 1 + SAME_FRACTION) return undefined;
	if (width >= 1 - SAME_FRACTION && height >= 1 - SAME_FRACTION) return undefined;
	return { x, y, width: Math.min(width, 1 - x), height: Math.min(height, 1 - y) };
}

/**
 * The crop that keeps `margin` of the recorded margin around the window: 0 is the
 * window alone, 1 is everything that was recorded. `null` is the whole picture,
 * the way a clip with no crop is stored.
 */
export function cropForWindowMargin(windowRect: WindowRect, margin: number): WindowRect | null {
	const kept = Math.min(1, Math.max(0, Number.isFinite(margin) ? margin : 0));
	if (kept >= 1) return null;
	const towardsWhole = (window: number, whole: number) => window + (whole - window) * kept;
	const left = towardsWhole(windowRect.x, 0);
	const top = towardsWhole(windowRect.y, 0);
	const right = towardsWhole(windowRect.x + windowRect.width, 1);
	const bottom = towardsWhole(windowRect.y + windowRect.height, 1);
	return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * How much of the recorded margin `crop` keeps, 0 to 1, or `null` when the crop
 * is not one of those: the user framed something else, and that is theirs to
 * keep. `undefined` is a clip with no crop, which keeps all of it.
 */
export function windowMarginOfCrop(
	windowRect: WindowRect,
	crop: WindowRect | null | undefined,
): number | null {
	if (!crop) return 1;
	// Each side of the crop says how far it is from the window to the edge of the
	// picture. A side the window already touches says nothing.
	const readings: number[] = [];
	const read = (cropSide: number, windowSide: number, whole: number) => {
		const span = whole - windowSide;
		if (Math.abs(span) < SAME_FRACTION) {
			return Math.abs(cropSide - windowSide) < SAME_FRACTION;
		}
		readings.push((cropSide - windowSide) / span);
		return true;
	};
	const onTheWindow =
		read(crop.x, windowRect.x, 0) &&
		read(crop.y, windowRect.y, 0) &&
		read(crop.x + crop.width, windowRect.x + windowRect.width, 1) &&
		read(crop.y + crop.height, windowRect.y + windowRect.height, 1);
	if (!onTheWindow || readings.length === 0) return null;
	const margin = readings[0];
	// A fraction of a fraction: the tolerance is the pixel's, over the thinnest margin.
	const thinnest = Math.min(
		...[
			windowRect.x,
			windowRect.y,
			1 - windowRect.x - windowRect.width,
			1 - windowRect.y - windowRect.height,
		].filter((side) => side >= SAME_FRACTION),
	);
	const tolerance = (2 * SAME_FRACTION) / thinnest;
	if (readings.some((reading) => Math.abs(reading - margin) > tolerance)) return null;
	if (margin < -tolerance || margin > 1 + tolerance) return null;
	return Math.min(1, Math.max(0, margin));
}
