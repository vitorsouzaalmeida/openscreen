import { describe, expect, it } from "vite-plus/test";
import { webcamRecorderOptions } from "./webcamRecorderOptions";

const camera = (width: number, height: number) =>
	({
		getVideoTracks: () => [{ getSettings: () => ({ width, height }) }],
	}) as unknown as MediaStream;

describe("webcam recorder options", () => {
	it("prefers H.264", () => {
		expect(webcamRecorderOptions(camera(1920, 1080), () => true).mimeType).toBe(
			"video/webm;codecs=h264",
		);
		expect(webcamRecorderOptions(null, () => true).mimeType).toBe("video/webm;codecs=h264");
	});

	it("negotiates another supported codec when H.264 is unavailable", () => {
		expect(webcamRecorderOptions(camera(1280, 720), (type) => type.endsWith("vp9")).mimeType).toBe(
			"video/webm;codecs=vp9",
		);
	});

	it("lets MediaRecorder negotiate when no explicit codec is supported", () => {
		expect(webcamRecorderOptions(null, () => false)).not.toHaveProperty("mimeType");
	});

	it("uses the delivered camera dimensions for bitrate", () => {
		expect(webcamRecorderOptions(camera(1920, 1080), () => true).videoBitsPerSecond).toBe(
			16_000_000,
		);
	});
});
