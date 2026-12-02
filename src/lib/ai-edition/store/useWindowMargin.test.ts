// @vitest-environment jsdom
//
// The window margin slider: what a drag shows, what it saves, and what one Ctrl+Z
// takes back. The margin is the clips' crop (document/windowMargin.ts), so a drag is
// many crop writes on screen and has to be one save and one undo step.

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { cropForWindowMargin } from "../../windowMargin";
import { type AxcutDocument, createEmptyDocument, parseDocumentFile } from "../schema";
import { useProjectStore } from "./projectStore";
import { clearHistory, undo } from "./undo";
import { past } from "./undoStack";
import { useWindowMargin } from "./useWindowMargin";

const bridgeMocks = vi.hoisted(() => ({ save: vi.fn() }));

vi.mock("@/native/client", () => ({
	nativeBridgeClient: { aiEdition: { save: bridgeMocks.save } },
}));

const WINDOW = { x: 0.02, y: 0.02, width: 0.96, height: 0.95 };

/** A window take as it opens: one clip, framed on its window. */
function windowTake(windowRect: typeof WINDOW | null = WINDOW): AxcutDocument {
	const empty = createEmptyDocument({ projectId: "proj_window", title: "Window take" });
	return parseDocumentFile({
		...empty,
		project: { ...empty.project, primaryAssetId: "asset_1" },
		assets: [
			{
				id: "asset_1",
				kind: "video",
				label: "take.mp4",
				originalPath: "/tmp/take.mp4",
				durationSec: 30,
				cameraTrack: null,
				...(windowRect ? { windowRect } : {}),
			},
		],
		timeline: {
			...empty.timeline,
			clips: [
				{
					id: "clip_1",
					assetId: "asset_1",
					sourceStartSec: 0,
					sourceEndSec: 30,
					timelineStartSec: 0,
					timelineEndSec: 30,
					origin: "system",
					...(windowRect ? { cropRegion: windowRect } : {}),
				},
			],
		},
	});
}

const cropOnScreen = () => useProjectStore.getState().document?.timeline.clips[0].cropRegion;

function open(document: AxcutDocument) {
	useProjectStore.setState({
		projectId: document.project.id,
		document,
		revision: 1,
		status: "ready",
		error: null,
	});
}

describe("useWindowMargin", () => {
	beforeEach(() => {
		useProjectStore.getState().clear();
		clearHistory();
		bridgeMocks.save.mockReset();
		bridgeMocks.save.mockImplementation(async (doc: AxcutDocument) => ({
			success: true,
			document: doc,
		}));
		open(windowTake());
	});

	afterEach(() => {
		clearHistory();
		vi.clearAllMocks();
	});

	it("reads a fresh window take as keeping none of its margin", () => {
		const { result } = renderHook(() => useWindowMargin());
		expect(result.current.margin).toBe(0);
	});

	it("has nothing to act on in a project without a measured window", () => {
		open(windowTake(null));
		const { result } = renderHook(() => useWindowMargin());
		expect(result.current.margin).toBeNull();
	});

	it("shows a drag without saving it", () => {
		const { result } = renderHook(() => useWindowMargin());

		act(() => result.current.setLive(0.25));
		act(() => result.current.setLive(0.5));

		expect(cropOnScreen()).toEqual(cropForWindowMargin(WINDOW, 0.5));
		expect(result.current.margin).toBeCloseTo(0.5, 6);
		expect(bridgeMocks.save).not.toHaveBeenCalled();
		expect(past).toHaveLength(0);
	});

	it("saves the drag once, as one step back to where it started", async () => {
		const { result } = renderHook(() => useWindowMargin());

		act(() => result.current.setLive(0.25));
		act(() => result.current.setLive(0.5));
		await act(async () => {
			await result.current.commit();
		});

		expect(bridgeMocks.save).toHaveBeenCalledTimes(1);
		expect(past).toHaveLength(1);
		expect(undo()).toBe(true);
		// Not 0.25, the last thing the drag passed through: the window alone.
		expect(cropOnScreen()).toEqual(WINDOW);
	});

	it("stores all of the margin as no crop, and comes back from it", async () => {
		const { result } = renderHook(() => useWindowMargin());

		act(() => result.current.setLive(1));
		expect(cropOnScreen()).toBeUndefined();
		expect(result.current.margin).toBe(1);

		act(() => result.current.setLive(0));
		expect(cropOnScreen()).toEqual(WINDOW);
	});

	it("does not hand a bare commit the base of a drag an edit has since buried", async () => {
		const { result } = renderHook(() => useWindowMargin());

		// A drag that never commits, then an edit of the user's that records its own step.
		act(() => result.current.setLive(0.5));
		const edited = useProjectStore.getState().document as AxcutDocument;
		await act(async () => {
			await useProjectStore
				.getState()
				.saveDocument(
					{ ...edited, project: { ...edited.project, title: "Renamed" } },
					{ history: true },
				);
		});
		expect(past).toHaveLength(1);

		// The click on the thumb: `SliderCell` commits from a bare mouseup.
		await act(async () => {
			await result.current.commit();
		});

		// One Ctrl+Z takes back the rename, not the rename and the drag before it.
		expect(undo()).toBe(true);
		expect(useProjectStore.getState().document?.project.title).toBe("Window take");
		expect(cropOnScreen()).toEqual(cropForWindowMargin(WINDOW, 0.5));
	});
});
