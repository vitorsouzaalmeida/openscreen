// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@/contexts/I18nContext", () => {
	const translate = (key: string) => key;
	return { useScopedT: () => translate };
});

vi.mock("sonner", () => ({
	toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

// The browser pipeline's MediaRecorder, cut down to what Restart touches: a stop that
// fires "stop", and a take already streamed to disk.
vi.mock("./recorderHandle", () => ({
	createRecorderHandle: vi.fn(() => {
		const recorder = Object.assign(new EventTarget(), {
			state: "recording" as RecordingState,
			stop: () => undefined,
		});
		recorder.stop = () => {
			recorder.state = "inactive";
			recorder.dispatchEvent(new Event("stop"));
		};
		return {
			recorder,
			recordedBlobPromise: Promise.resolve(new Blob()),
			isStreaming: () => true,
			discard: async () => undefined,
		};
	}),
}));

import { toast } from "sonner";
import { createRecorderHandle } from "./recorderHandle";
import { useScreenRecorder } from "./useScreenRecorder";

type ElectronAPI = Window["electronAPI"];
type RecorderView = { result: { current: ReturnType<typeof useScreenRecorder> } };

const SOURCE = { id: "screen:0:0", name: "Screen 1", display_id: "1", thumbnail: "" };

let api: Record<string, ReturnType<typeof vi.fn>>;

function stubElectronAPI() {
	api = {
		getRecordingPrefs: vi.fn(async () => null),
		getSelectedSource: vi.fn(async () => SOURCE),
		showCountdownOverlay: vi.fn(async () => true),
		setCountdownOverlayValue: vi.fn(async () => true),
		hideCountdownOverlay: vi.fn(async () => true),
		setRecordingState: vi.fn(async () => ({ success: true })),
		discardCursorTelemetry: vi.fn(),
		isNativeLinuxCaptureAvailable: vi.fn(async () => ({ success: true, available: true })),
		prepareNativeLinuxRecording: vi.fn(async () => ({ success: false })),
		cancelNativeLinuxPrepare: vi.fn(async () => ({ success: true })),
		startNativeLinuxRecording: vi.fn(async () => ({ success: true, recordingId: 7 })),
		stopNativeLinuxRecording: vi.fn(async () => ({ success: true, discarded: true })),
	};
	window.electronAPI = api as unknown as ElectronAPI;
}

/** A machine without the capture helper: the browser pipeline records. */
function stubBrowserCapture() {
	stubElectronAPI();
	api.isNativeLinuxCaptureAvailable.mockResolvedValue({
		success: true,
		available: false,
		reason: "missing-helper",
	});
	const videoTrack = {
		stop: vi.fn(),
		applyConstraints: vi.fn(async () => undefined),
		getSettings: () => ({ width: 1920, height: 1080, frameRate: 60 }),
	};
	const getUserMedia = vi.fn(async () => ({
		getTracks: () => [videoTrack],
		getVideoTracks: () => [videoTrack],
		getAudioTracks: () => [],
	}));
	Object.defineProperty(navigator, "mediaDevices", {
		configurable: true,
		value: { getUserMedia },
	});
	vi.stubGlobal(
		"MediaStream",
		class {
			private tracks: unknown[] = [];
			addTrack(track: unknown) {
				this.tracks.push(track);
			}
			getTracks() {
				return this.tracks;
			}
			getAudioTracks() {
				return [];
			}
		},
	);
	vi.stubGlobal("MediaRecorder", { isTypeSupported: () => true });
	return getUserMedia;
}

/** Runs every pending timer and microtask; `waitFor` would poll the faked timers. */
async function settle(ms = 0) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}

/** Through the 3 s countdown into a running take. */
async function startTake(view: RecorderView) {
	await settle();
	await act(async () => {
		view.result.current.toggleRecording();
	});
	await settle(3_500);
	expect(view.result.current.recording).toBe(true);
}

async function restart(view: RecorderView) {
	await act(async () => {
		await view.result.current.restartRecording();
	});
	await settle();
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.mocked(toast.error).mockClear();
	vi.mocked(createRecorderHandle).mockClear();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	Reflect.deleteProperty(navigator, "mediaDevices");
});

// Restart discards the take before the next one is asked for. When that one does not
// start, the take is gone and the user has to be told (#995).
describe("browser take start reservation", () => {
	it("does not construct a recorder when the main process refuses the take", async () => {
		const capture = stubBrowserCapture();
		api.setRecordingState.mockResolvedValue({
			success: false,
			error: "An update is being installed",
		});
		const view = renderHook(() => useScreenRecorder());
		await settle();
		await act(async () => {
			await view.result.current.startRecordingImmediately();
		});
		expect(view.result.current.recording).toBe(false);
		expect(createRecorderHandle).not.toHaveBeenCalled();
		expect(toast.error).toHaveBeenCalledWith("An update is being installed");
		const stream = await capture.mock.results[0].value;
		expect(stream.getTracks()[0].stop).toHaveBeenCalled();
	});

	it("releases the claim when recorder construction fails", async () => {
		stubBrowserCapture();
		vi.mocked(createRecorderHandle).mockImplementationOnce(() => {
			throw new Error("recorder failed");
		});
		const view = renderHook(() => useScreenRecorder());
		await settle();
		await act(async () => {
			await view.result.current.startRecordingImmediately();
		});
		expect(view.result.current.recording).toBe(false);
		expect(api.setRecordingState).toHaveBeenCalledWith(false);
		expect(api.setRecordingState.mock.calls[0]).toEqual([
			true,
			undefined,
			expect.any(String),
			true,
		]);
		expect(api.setRecordingState.mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(createRecorderHandle).mock.invocationCallOrder[0],
		);
	});

	it("stops a retained handle and waits for its blob before discarding failed startup", async () => {
		stubBrowserCapture();
		const recorder = Object.assign(new EventTarget(), {
			state: "recording" as RecordingState,
			stop: vi.fn(() => {
				recorder.state = "inactive";
			}),
		});
		vi.spyOn(recorder, "addEventListener").mockImplementationOnce(() => {
			throw new Error("later setup failed");
		});
		let finishBlob: ((blob: Blob) => void) | undefined;
		const failed = {
			recorder: recorder as unknown as MediaRecorder,
			recordedBlobPromise: new Promise<Blob>((resolve) => {
				finishBlob = resolve;
			}),
			isStreaming: () => true,
			discard: vi.fn(async () => undefined),
		};
		vi.mocked(createRecorderHandle).mockReturnValueOnce(failed);
		const view = renderHook(() => useScreenRecorder());
		await settle();
		await act(async () => {
			await view.result.current.startRecordingImmediately();
		});
		expect(recorder.stop).toHaveBeenCalledOnce();
		expect(failed.discard).not.toHaveBeenCalled();
		finishBlob?.(new Blob());
		await settle();
		expect(failed.discard).toHaveBeenCalledOnce();
		expect(api.setRecordingState).toHaveBeenCalledWith(false);
		expect(view.result.current.recording).toBe(false);
	});
});

describe("useScreenRecorder Restart that does not start a new take", () => {
	it("says the take was discarded on the native path when the portal picker is dismissed", async () => {
		stubElectronAPI();
		const view = renderHook(() => useScreenRecorder());
		await startTake(view);

		api.startNativeLinuxRecording.mockResolvedValue({
			success: false,
			error: "Error: the screen share was cancelled",
		});
		await restart(view);

		expect(api.stopNativeLinuxRecording).toHaveBeenCalledWith(true);
		expect(api.startNativeLinuxRecording).toHaveBeenCalledTimes(2);
		expect(view.result.current.recording).toBe(false);
		expect(toast.error).toHaveBeenCalledWith("recording.restartFailed");
	});

	it("says nothing more on the native path when the new take starts", async () => {
		stubElectronAPI();
		const view = renderHook(() => useScreenRecorder());
		await startTake(view);

		await restart(view);

		expect(view.result.current.recording).toBe(true);
		expect(toast.error).not.toHaveBeenCalledWith("recording.restartFailed");
	});

	it("says the take was discarded on the browser pipeline when capture fails", async () => {
		const getUserMedia = stubBrowserCapture();
		const view = renderHook(() => useScreenRecorder());
		await startTake(view);

		getUserMedia.mockRejectedValue(new Error("Could not start video source"));
		await restart(view);

		expect(api.discardCursorTelemetry).toHaveBeenCalled();
		expect(getUserMedia).toHaveBeenCalledTimes(2);
		expect(view.result.current.recording).toBe(false);
		expect(toast.error).toHaveBeenCalledWith("recording.restartFailed");
	});

	it("says nothing more on the browser pipeline when the new take starts", async () => {
		const getUserMedia = stubBrowserCapture();
		const view = renderHook(() => useScreenRecorder());
		await startTake(view);

		await restart(view);

		expect(getUserMedia).toHaveBeenCalledTimes(2);
		expect(view.result.current.recording).toBe(true);
		expect(toast.error).not.toHaveBeenCalledWith("recording.restartFailed");
	});
});

describe("fallback preview suspension", () => {
	it("restores availability when capture resolves after its countdown was cancelled", async () => {
		const getUserMedia = stubBrowserCapture();
		api.prepareCameraPreviewCapture = vi.fn(async () => 17);
		api.restoreCameraPreviewCapture = vi.fn(async () => undefined);
		const captured = await getUserMedia();
		let finishCapture: ((stream: typeof captured) => void) | undefined;
		getUserMedia.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishCapture = resolve;
				}),
		);
		const view = renderHook(() => useScreenRecorder());
		await settle();
		await act(async () => view.result.current.toggleRecording());
		await settle(3500);
		expect(api.prepareCameraPreviewCapture).toHaveBeenCalledOnce();
		expect(api.restoreCameraPreviewCapture).not.toHaveBeenCalled();
		// Replace the pending start with a new countdown, then cancel that countdown.
		await act(async () => view.result.current.toggleRecording());
		await settle();
		await act(async () => view.result.current.cancelRecording());
		await act(async () => finishCapture?.(captured));
		await settle();
		expect(view.result.current.recording).toBe(false);
		expect(api.restoreCameraPreviewCapture).toHaveBeenCalledWith(17);
		expect(captured.getTracks()[0].stop).toHaveBeenCalled();
	});
});
