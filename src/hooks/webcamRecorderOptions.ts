import { webcamBitrateForStream } from "./webcamCaptureTarget";

/** Keep webcam encoding independent of the screen recorder's codec preference. */
export function webcamRecorderOptions(
	stream: MediaStream | null,
	isTypeSupported: (mimeType: string) => boolean = (type) => MediaRecorder.isTypeSupported(type),
): MediaRecorderOptions {
	const mimeType = ["h264", "vp8", "vp9"]
		.map((codec) => `video/webm;codecs=${codec}`)
		.find(isTypeSupported);
	return {
		...(mimeType ? { mimeType } : {}),
		videoBitsPerSecond: webcamBitrateForStream(stream),
	};
}
