import { afterEach, describe, expect, it } from "vite-plus/test";
import { candidateBinaryPaths } from "./gpuDetector";

describe("gpuDetector", () => {
	afterEach(() => {
		delete process.env.OPENSCREEN_WHISPER_SERVER_EXE;
	});

	it("candidateBinaryPaths surfaces the arch-tagged bin dir under the repo root, then the bare one", () => {
		const here = "/fake/repo";
		expect(candidateBinaryPaths(here)).toEqual([
			`${here}/electron/native/bin/linux-${process.arch}/whisper-stt-server`,
			`${here}/electron/native/bin/whisper-stt-server`,
		]);
	});

	it("candidateBinaryPaths prepends env override when set", () => {
		process.env.OPENSCREEN_WHISPER_SERVER_EXE = "/custom/path/whisper-stt-server";
		const here = "/fake/repo";
		const paths = candidateBinaryPaths(here);
		expect(paths[0]).toBe("/custom/path/whisper-stt-server");
		delete process.env.OPENSCREEN_WHISPER_SERVER_EXE;
	});

	it("candidateBinaryPaths honours OPENSCREEN_WHISPER_SERVER_EXE when set", () => {
		process.env.OPENSCREEN_WHISPER_SERVER_EXE = "/custom/path/whisper-stt-server";
		const paths = candidateBinaryPaths("/fake/repo");
		expect(paths[0]).toBe("/custom/path/whisper-stt-server");
	});
});
