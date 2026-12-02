import { describe, expect, it } from "vite-plus/test";
import { normalizeRecordingSession } from "./recordingSession";

describe("normalizeRecordingSession", () => {
	const windowRect = { x: 0.02, y: 0.02, width: 0.96, height: 0.95 };

	// The manifest is read back through this whitelist every time a take is opened,
	// so a field it does not name is a field the editor never sees.
	it("keeps where the window is in a window take", () => {
		const session = normalizeRecordingSession({
			screenVideoPath: "/recordings/take.mp4",
			createdAt: 1,
			windowRect,
		});
		expect(session?.windowRect).toEqual(windowRect);
	});

	it("drops a window rectangle a manifest got wrong", () => {
		const session = normalizeRecordingSession({
			screenVideoPath: "/recordings/take.mp4",
			createdAt: 1,
			windowRect: { x: 0, y: 0, width: 2, height: 1 },
		});
		expect(session).toEqual({ screenVideoPath: "/recordings/take.mp4", createdAt: 1 });
	});

	it("reads a manifest from before the window was measured as it always did", () => {
		expect(
			normalizeRecordingSession({
				screenVideoPath: "/recordings/take.mp4",
				createdAt: 1,
				cursorCaptureMode: "editable-overlay",
			}),
		).toEqual({
			screenVideoPath: "/recordings/take.mp4",
			createdAt: 1,
			cursorCaptureMode: "editable-overlay",
		});
	});
});
