import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	blockedFromInstalling,
	checkForSelfUpdate,
	downloadSelfUpdate,
	installSelfUpdate,
} from "./auto-updater";

const mocks = vi.hoisted(() => ({
	// Deliberately initialised to electron-updater's DEFAULTS, so a test asserting they are
	// false proves our configuration ran rather than reading a value that was never touched.
	autoUpdater: {
		autoDownload: true,
		autoInstallOnAppQuit: true,
		logger: {} as unknown,
		checkForUpdates: vi.fn(),
		downloadUpdate: vi.fn(),
		quitAndInstall: vi.fn(),
	},
	app: {
		isPackaged: true,
		getVersion: vi.fn(() => "1.9.2"),
	},
}));

vi.mock("electron", () => ({ app: mocks.app }));
vi.mock("electron-updater", () => ({ autoUpdater: mocks.autoUpdater }));

describe("blockedFromInstalling", () => {
	it("allows an install when nothing is in the way", () => {
		expect(blockedFromInstalling({ recording: false })).toBeNull();
	});

	// Quitting mid-recording loses the take.
	it("refuses while a recording is in progress", () => {
		expect(blockedFromInstalling({ recording: true })).toBe("recording");
	});
});

describe("self-update flow", () => {
	beforeEach(() => {
		mocks.app.isPackaged = true;
		// Back to electron-updater's DEFAULTS before every test, so "these are false" can only
		// pass because this test's call configured them — not because an earlier test did.
		mocks.autoUpdater.autoDownload = true;
		mocks.autoUpdater.autoInstallOnAppQuit = true;
		mocks.autoUpdater.checkForUpdates.mockReset();
		mocks.autoUpdater.downloadUpdate.mockReset();
		mocks.autoUpdater.quitAndInstall.mockReset();
	});

	it("never touches the updater on a channel a package manager owns", async () => {
		for (const channel of ["flatpak", "snap", "nix"] as const) {
			await expect(checkForSelfUpdate(channel)).resolves.toEqual({ kind: "unsupported" });
		}
		expect(mocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
	});

	it("refuses to self-update an unpacked build", async () => {
		mocks.app.isPackaged = false;
		await expect(checkForSelfUpdate("appimage")).resolves.toEqual({ kind: "unsupported" });
		expect(mocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
	});

	// These three settings are the difference between an update and a lost recording, and each
	// looks like harmless boilerplate to delete. `window-all-closed` quits this app and the HUD
	// is a window, so the stock autoInstallOnAppQuit would fire a ~243 MB installer when the
	// user merely closed the HUD.
	it("disables auto-download and install-on-quit before doing anything", async () => {
		// Asserted INSIDE the mock: checking after the call would still pass if the settings
		// were applied late, and "late" is the whole failure — a check that starts downloading
		// before autoDownload is turned off has already pulled ~243 MB the user never asked for.
		const settingsWhenChecked: Array<boolean> = [];
		mocks.autoUpdater.checkForUpdates.mockImplementation(() => {
			settingsWhenChecked.push(
				mocks.autoUpdater.autoDownload,
				mocks.autoUpdater.autoInstallOnAppQuit,
			);
			return Promise.resolve({ updateInfo: { version: "1.9.2" } });
		});

		await checkForSelfUpdate("appimage");

		expect(settingsWhenChecked).toEqual([false, false]);
	});

	it("reports current when the feed offers the running version", async () => {
		mocks.autoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: "1.9.2" } });
		await expect(checkForSelfUpdate("appimage")).resolves.toEqual({ kind: "current" });
	});

	it("reports current when no feed resolves, rather than claiming an update", async () => {
		mocks.autoUpdater.checkForUpdates.mockResolvedValue(null);
		await expect(checkForSelfUpdate("deb")).resolves.toEqual({ kind: "current" });
	});

	it("surfaces an available version", async () => {
		mocks.autoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: "1.10.0" } });
		await expect(checkForSelfUpdate("appimage")).resolves.toEqual({
			kind: "downloaded",
			version: "1.10.0",
		});
	});

	// A release published before the update feeds existed has no latest*.yml. That must degrade
	// to the release-page fallback, not throw into main-process-errors, which re-throws.
	it("reports a missing or broken feed as failed instead of throwing", async () => {
		mocks.autoUpdater.checkForUpdates.mockRejectedValue(new Error("404 latest.yml"));
		const result = await checkForSelfUpdate("appimage");
		expect(result.kind).toBe("failed");
		expect(result).toMatchObject({ error: { message: "404 latest.yml" } });
	});

	it("reports a failed download instead of throwing", async () => {
		mocks.autoUpdater.downloadUpdate.mockRejectedValue(new Error("connection reset"));
		const result = await downloadSelfUpdate();
		expect(result.kind).toBe("failed");
		expect(result).toMatchObject({ error: { message: "connection reset" } });
	});

	it("hands the update to electron-updater's own quit and relaunch", async () => {
		await installSelfUpdate();
		expect(mocks.autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
		expect(mocks.autoUpdater.quitAndInstall).toHaveBeenCalledWith(true, true);
	});

	it("does not quit when the install readiness check fails", async () => {
		await installSelfUpdate(() => false);
		expect(mocks.autoUpdater.quitAndInstall).not.toHaveBeenCalled();
	});
});
