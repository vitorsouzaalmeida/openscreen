import { describe, expect, it } from "vite-plus/test";
import { cropForWindowMargin, normalizeWindowRect, windowMarginOfCrop } from "./windowMargin";

// The take that started this: Firefox at 150%, a 2904x2460 picture with the
// window 2800x2354 at (52, 48).
const FIREFOX = { x: 52 / 2904, y: 48 / 2460, width: 2800 / 2904, height: 2354 / 2460 };

describe("normalizeWindowRect", () => {
	it("keeps a rectangle inside the picture", () => {
		expect(normalizeWindowRect(FIREFOX)).toEqual(FIREFOX);
	});

	it("refuses what is not a rectangle inside the picture", () => {
		expect(normalizeWindowRect(undefined)).toBeUndefined();
		expect(normalizeWindowRect("0,0,1,1")).toBeUndefined();
		expect(normalizeWindowRect({ x: 0.1, y: 0.1, width: 0.8 })).toBeUndefined();
		expect(normalizeWindowRect({ x: 0.1, y: 0.1, width: Number.NaN, height: 0.5 })).toBeUndefined();
		expect(normalizeWindowRect({ x: -0.1, y: 0, width: 0.5, height: 0.5 })).toBeUndefined();
		expect(normalizeWindowRect({ x: 0.5, y: 0, width: 0.6, height: 0.5 })).toBeUndefined();
		expect(normalizeWindowRect({ x: 0, y: 0, width: 0, height: 0.5 })).toBeUndefined();
	});

	it("reads a window that is the whole picture as no margin at all", () => {
		expect(normalizeWindowRect({ x: 0, y: 0, width: 1, height: 1 })).toBeUndefined();
	});
});

describe("cropForWindowMargin", () => {
	it("is the window alone at 0 and the whole picture at 1", () => {
		expect(cropForWindowMargin(FIREFOX, 0)).toEqual(FIREFOX);
		expect(cropForWindowMargin(FIREFOX, 1)).toBeNull();
	});

	it("keeps the same share of the margin on every side", () => {
		const half = cropForWindowMargin(FIREFOX, 0.5);
		expect(half).not.toBeNull();
		if (!half) return;
		// 52 px of margin on the left and right, 48 above, 58 below: half of each.
		expect(half.x * 2904).toBeCloseTo(26, 6);
		expect(half.y * 2460).toBeCloseTo(24, 6);
		expect((1 - half.x - half.width) * 2904).toBeCloseTo(26, 6);
		expect((1 - half.y - half.height) * 2460).toBeCloseTo(29, 6);
	});

	it("never asks for more than was recorded", () => {
		expect(cropForWindowMargin(FIREFOX, 3)).toBeNull();
		expect(cropForWindowMargin(FIREFOX, -1)).toEqual(FIREFOX);
		expect(cropForWindowMargin(FIREFOX, Number.NaN)).toEqual(FIREFOX);
	});
});

describe("windowMarginOfCrop", () => {
	it("reads back the margin a crop was made with", () => {
		for (const margin of [0, 0.1, 0.25, 0.5, 0.73, 1]) {
			expect(windowMarginOfCrop(FIREFOX, cropForWindowMargin(FIREFOX, margin))).toBeCloseTo(
				margin,
				6,
			);
		}
	});

	it("reads a clip with no crop as keeping all of the margin", () => {
		expect(windowMarginOfCrop(FIREFOX, undefined)).toBe(1);
		expect(windowMarginOfCrop(FIREFOX, null)).toBe(1);
	});

	it("leaves a crop the user framed by hand alone", () => {
		// The left half of the picture.
		expect(windowMarginOfCrop(FIREFOX, { x: 0, y: 0, width: 0.5, height: 1 })).toBeNull();
		// Inside the window: a detail of the page.
		expect(windowMarginOfCrop(FIREFOX, { x: 0.3, y: 0.3, width: 0.3, height: 0.3 })).toBeNull();
		// The window with one side nudged by ten pixels.
		expect(
			windowMarginOfCrop(FIREFOX, { ...FIREFOX, width: FIREFOX.width - 10 / 2904 }),
		).toBeNull();
	});

	it("survives the rounding a crop goes through in a project file", () => {
		// "three path publish" stored its hand-made crop to six decimals.
		const stored = { x: 0.017906, y: 0.019512, width: 0.964187, height: 0.956911 };
		expect(windowMarginOfCrop(FIREFOX, stored)).toBeCloseTo(0, 2);
	});

	it("reads a window flush against one side of the picture from the other sides", () => {
		const flush = { x: 0, y: 0.02, width: 0.97, height: 0.95 };
		expect(windowMarginOfCrop(flush, cropForWindowMargin(flush, 0.4))).toBeCloseTo(0.4, 6);
		// A crop that leaves the flush side is not on the window.
		expect(windowMarginOfCrop(flush, { x: 0.1, y: 0.02, width: 0.87, height: 0.95 })).toBeNull();
	});
});
