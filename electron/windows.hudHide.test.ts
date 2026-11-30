import { describe, expect, it, vi } from "vite-plus/test";

const electron = vi.hoisted(() => {
	class FakeWindow {
		webContents = { on: vi.fn(), send: vi.fn() };
		hide = vi.fn();
		minimize = vi.fn();
		once = vi.fn();
		on = vi.fn();
		loadURL = vi.fn();
		loadFile = vi.fn();
		isDestroyed() {
			return false;
		}
	}
	const handlers = new Map<string, () => void>();
	return { FakeWindow, handlers };
});

vi.mock("electron", () => ({
	// The backend is read at window creation: X11 whatever session the test runs in.
	app: { commandLine: { getSwitchValue: () => "x11" } },
	BrowserWindow: electron.FakeWindow,
	ipcMain: {
		on: (channel: string, handler: () => void) => electron.handlers.set(channel, handler),
	},
	screen: {
		getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
		on: vi.fn(),
	},
}));

/** Opens a HUD and presses "Hide recording bar". */
async function hideHud() {
	vi.resetModules();
	electron.handlers.clear();
	const { createHudOverlayWindow } = await import("./windows");
	const win = createHudOverlayWindow() as unknown as InstanceType<typeof electron.FakeWindow>;
	electron.handlers.get("hud-overlay-hide")?.();
	return win;
}

describe("Hide recording bar", () => {
	it("hides the HUD, since a Wayland client cannot un-minimize itself", async () => {
		const win = await hideHud();
		expect(win.hide).toHaveBeenCalledOnce();
		expect(win.minimize).not.toHaveBeenCalled();
	});
});
