import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { portalOwnsSourceSelection } from "./nativeLinuxRecording";

function probe(available: boolean | Error) {
	return {
		isNativeLinuxCaptureAvailable: vi.fn(async () => {
			if (available instanceof Error) {
				throw available;
			}
			return { success: true, available };
		}),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("portalOwnsSourceSelection", () => {
	it("keeps in-app and CLI source selection for the direct X11 backend", async () => {
		await expect(
			portalOwnsSourceSelection({
				isNativeLinuxCaptureAvailable: async () => ({
					success: true,
					available: true,
					backend: "x11",
				}),
			}),
		).resolves.toBe(false);
	});
	/**
	 * The regression. The recorder asks this question in two places — before the
	 * countdown and before capture — and the countdown's gate was missed, so the
	 * HUD offered no way to pick a source and then refused to record without one.
	 */
	it("is true when the native helper is available", async () => {
		await expect(portalOwnsSourceSelection(probe(true))).resolves.toBe(true);
	});

	it("is false without the helper, where the browser fallback needs a source id", async () => {
		await expect(portalOwnsSourceSelection(probe(false))).resolves.toBe(false);
	});

	it("keeps the gate when the availability check fails", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {
			// Expected: the failure is reported, not swallowed silently.
		});

		await expect(portalOwnsSourceSelection(probe(new Error("IPC is gone")))).resolves.toBe(false);
	});

	it("keeps the gate when the helper reports failure rather than availability", async () => {
		await expect(
			portalOwnsSourceSelection({
				isNativeLinuxCaptureAvailable: async () => ({ success: false, available: true }),
			}),
		).resolves.toBe(false);
	});
});
