import { describe, expect, it, vi } from "vite-plus/test";
import { offersEditableCursor } from "./editableCursorAvailability";

const answer = (available: boolean, success = true) => vi.fn(async () => ({ success, available }));

describe("offersEditableCursor", () => {
	it("offers it only when the native helper answers yes", async () => {
		const probe = answer(true);
		expect(await offersEditableCursor({ isNativeLinuxCaptureAvailable: probe })).toBe(true);
		expect(probe).toHaveBeenCalledTimes(1);
	});

	// Without the helper the browser records, and it always draws the system cursor into the
	// video: switching to the editable cursor restores nothing, so it is not offered.
	it("hides it when the helper is missing, or its answer is no", async () => {
		expect(await offersEditableCursor({ isNativeLinuxCaptureAvailable: answer(false) })).toBe(
			false,
		);
		expect(await offersEditableCursor({ isNativeLinuxCaptureAvailable: answer(true, false) })).toBe(
			false,
		);
	});

	it("hides it when the probe itself fails", async () => {
		const failing = vi.fn(async () => {
			throw new Error("ipc down");
		});
		expect(await offersEditableCursor({ isNativeLinuxCaptureAvailable: failing })).toBe(false);
	});

	// A build with no preload (the browser shim) has no probe to ask.
	it("offers it when there is no probe to ask", async () => {
		expect(await offersEditableCursor(undefined)).toBe(true);
		expect(await offersEditableCursor({})).toBe(true);
	});
});
