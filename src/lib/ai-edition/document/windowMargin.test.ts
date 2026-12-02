import { describe, expect, it } from "vite-plus/test";
import { cropForWindowMargin } from "../../windowMargin";
import { type AxcutDocument, createEmptyDocument, parseDocumentFile } from "../schema";
import { adoptWindowRect, setWindowMargin, windowMarginOf } from "./windowMargin";

const WINDOW = { x: 0.02, y: 0.02, width: 0.96, height: 0.95 };

/** One window take cut in two, and a clip of something else between them. */
function project(): AxcutDocument {
	const clip = (id: string, assetId: string, index: number) => ({
		id,
		assetId,
		sourceStartSec: index * 10,
		sourceEndSec: index * 10 + 5,
		timelineStartSec: index * 5,
		timelineEndSec: index * 5 + 5,
		origin: "user" as const,
	});
	const asset = (id: string) => ({
		id,
		kind: "video" as const,
		label: `${id}.mp4`,
		originalPath: `/tmp/${id}.mp4`,
		cameraTrack: null,
	});
	const empty = createEmptyDocument({ projectId: "proj_window", title: "Window margin" });
	return parseDocumentFile({
		...empty,
		assets: [asset("window"), asset("screen")],
		timeline: {
			...empty.timeline,
			clips: [clip("a", "window", 0), clip("b", "screen", 1), clip("c", "window", 2)],
		},
	});
}

const cropOf = (document: AxcutDocument, id: string) =>
	document.timeline.clips.find((clip) => clip.id === id)?.cropRegion;

describe("adoptWindowRect", () => {
	it("records the window on the take and frames the take's clips on it", () => {
		const adopted = adoptWindowRect(project(), "window", WINDOW);
		expect(adopted.assets.find((asset) => asset.id === "window")?.windowRect).toEqual(WINDOW);
		expect(cropOf(adopted, "a")).toEqual(WINDOW);
		expect(cropOf(adopted, "c")).toEqual(WINDOW);
		// The other take is not a window, and is not touched.
		expect(cropOf(adopted, "b")).toBeUndefined();
		expect(adopted.assets.find((asset) => asset.id === "screen")?.windowRect).toBeUndefined();
	});

	it("never replaces a crop that is already there", () => {
		const mine = { x: 0.2, y: 0.2, width: 0.5, height: 0.5 };
		const cropped = project();
		const withCrop = {
			...cropped,
			timeline: {
				...cropped.timeline,
				clips: cropped.timeline.clips.map((clip) =>
					clip.id === "a" ? { ...clip, cropRegion: mine } : clip,
				),
			},
		};
		expect(cropOf(adoptWindowRect(withCrop, "window", WINDOW), "a")).toEqual(mine);
	});

	it("survives the document's own parser", () => {
		const adopted = adoptWindowRect(project(), "window", WINDOW);
		expect(parseDocumentFile(JSON.parse(JSON.stringify(adopted)))).toEqual(adopted);
	});

	it("does nothing for an asset the project does not have", () => {
		const document = project();
		expect(adoptWindowRect(document, "gone", WINDOW)).toBe(document);
	});
});

describe("windowMarginOf", () => {
	it("is null without a window take to act on", () => {
		expect(windowMarginOf(project())).toBeNull();
	});

	it("is 0 for a fresh window take and follows the crop from there", () => {
		const adopted = adoptWindowRect(project(), "window", WINDOW);
		expect(windowMarginOf(adopted)).toBe(0);
		expect(windowMarginOf(setWindowMargin(adopted, 0.6))).toBeCloseTo(0.6, 6);
		expect(windowMarginOf(setWindowMargin(adopted, 1))).toBe(1);
	});

	it("is null once every clip of the take is cropped by hand", () => {
		const adopted = adoptWindowRect(project(), "window", WINDOW);
		const mine = { x: 0.2, y: 0.2, width: 0.5, height: 0.5 };
		const byHand = {
			...adopted,
			timeline: {
				...adopted.timeline,
				clips: adopted.timeline.clips.map((clip) =>
					clip.assetId === "window" ? { ...clip, cropRegion: mine } : clip,
				),
			},
		};
		expect(windowMarginOf(byHand)).toBeNull();
	});
});

describe("setWindowMargin", () => {
	it("sets every clip of the window take and no other", () => {
		const half = setWindowMargin(adoptWindowRect(project(), "window", WINDOW), 0.5);
		const expected = cropForWindowMargin(WINDOW, 0.5);
		expect(cropOf(half, "a")).toEqual(expected);
		expect(cropOf(half, "c")).toEqual(expected);
		expect(cropOf(half, "b")).toBeUndefined();
	});

	it("stores all of the margin as no crop at all", () => {
		const all = setWindowMargin(adoptWindowRect(project(), "window", WINDOW), 1);
		expect(cropOf(all, "a")).toBeUndefined();
		// And comes back from there: a clip with no crop still follows the window.
		expect(cropOf(setWindowMargin(all, 0), "a")).toEqual(WINDOW);
	});

	it("leaves a clip cropped by hand exactly as it is", () => {
		const adopted = adoptWindowRect(project(), "window", WINDOW);
		const mine = { x: 0.2, y: 0.2, width: 0.5, height: 0.5 };
		const mixed = {
			...adopted,
			timeline: {
				...adopted.timeline,
				clips: adopted.timeline.clips.map((clip) =>
					clip.id === "c" ? { ...clip, cropRegion: mine } : clip,
				),
			},
		};
		const moved = setWindowMargin(mixed, 0.3);
		expect(cropOf(moved, "c")).toEqual(mine);
		expect(cropOf(moved, "a")).toEqual(cropForWindowMargin(WINDOW, 0.3));
	});
});
