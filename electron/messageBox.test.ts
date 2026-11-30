import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({
	dialog: { showMessageBox: vi.fn(), showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
}));

import { type BrowserWindow, dialog } from "electron";
import { messageBoxOwner, showOpenDialogOver, showSaveDialogOver } from "./messageBox";

function fakeWindow(destroyed = false) {
	return { isDestroyed: () => destroyed } as unknown as BrowserWindow;
}

describe("messageBoxOwner", () => {
	it("keeps a live window as owner, so the dialog cannot open behind it", () => {
		const hud = fakeWindow();

		expect(messageBoxOwner(hud)).toBe(hud);
	});

	it("never attaches to a missing or destroyed window", () => {
		expect(messageBoxOwner(null)).toBeNull();
		expect(messageBoxOwner(fakeWindow(true))).toBeNull();
	});
});

describe("file dialogs (#743)", () => {
	afterEach(() => {
		vi.clearAllMocks();
	});

	it("attaches the export save panel to the editor, so it cannot fall behind it", async () => {
		const editor = fakeWindow();
		const options = { title: "Save Exported Video" };

		await showSaveDialogOver(editor, options);

		expect(dialog.showSaveDialog).toHaveBeenCalledWith(editor, options);
	});

	it("attaches open panels to their window", async () => {
		const editor = fakeWindow();

		await showOpenDialogOver(editor, {});

		expect(dialog.showOpenDialog).toHaveBeenLastCalledWith(editor, {});
	});

	it("shows the panel unowned with no window", async () => {
		await showOpenDialogOver(fakeWindow(true), {});
		await showSaveDialogOver(null, {});

		expect(dialog.showOpenDialog).toHaveBeenCalledWith({});
		expect(dialog.showSaveDialog).toHaveBeenCalledWith({});
	});
});
