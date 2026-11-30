import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const electron = vi.hoisted(() => {
	type Rect = { x: number; y: number; width: number; height: number };

	class FakeWindow {
		bounds: Rect;
		/** Every call that changes the window, in order. */
		calls: string[] = [];
		webContents = { on: vi.fn(), send: vi.fn() };
		once = vi.fn();
		on = vi.fn();
		loadURL = vi.fn();
		loadFile = vi.fn();
		constructor(options: Rect) {
			this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
		}
		getBounds() {
			return { ...this.bounds };
		}
		getPosition() {
			return [this.bounds.x, this.bounds.y];
		}
		setBounds(bounds: Rect) {
			this.calls.push("setBounds");
			this.bounds = { ...bounds };
		}
		setResizable(resizable: boolean) {
			this.calls.push(`setResizable ${resizable}`);
		}
		isDestroyed() {
			return false;
		}
		isMinimized() {
			return false;
		}
	}

	// 1920x1080 with a 48px panel at the bottom.
	const display = { workArea: { x: 0, y: 0, width: 1920, height: 1032 } };
	const handlers = new Map<string, (event: unknown, ...args: unknown[]) => void>();
	return { FakeWindow, display, handlers };
});

vi.mock("electron", () => ({
	// An X11 session whatever the test runs in: `--ozone-platform=x11`.
	app: { commandLine: { getSwitchValue: () => "x11" } },
	BrowserWindow: electron.FakeWindow,
	ipcMain: {
		on: (channel: string, handler: (event: unknown, ...args: unknown[]) => void) =>
			electron.handlers.set(channel, handler),
	},
	screen: {
		getPrimaryDisplay: () => electron.display,
		getDisplayMatching: () => electron.display,
		on: vi.fn(),
	},
}));

const send = (channel: string, ...args: unknown[]) => electron.handlers.get(channel)?.({}, ...args);

async function openHud() {
	vi.resetModules();
	electron.handlers.clear();
	const { createHudOverlayWindow } = await import("./windows");
	return createHudOverlayWindow() as unknown as InstanceType<typeof electron.FakeWindow>;
}

describe("HUD resize", () => {
	let win: InstanceType<typeof electron.FakeWindow>;

	beforeEach(async () => {
		win = await openHud();
	});

	it("opens hugging the bar, centred at the bottom of the work area", () => {
		expect(win.bounds).toEqual({ x: 660, y: 837, width: 600, height: 190 });
	});

	it("grows around the bar's bottom-centre when a panel opens", () => {
		const before = win.getBounds();
		send("hud-overlay-set-size", 600, 660, null);
		expect(win.bounds.width).toBe(600);
		expect(win.bounds.height).toBe(660);
		expect(win.bounds.x + win.bounds.width / 2).toBe(before.x + before.width / 2);
		expect(win.bounds.y + win.bounds.height).toBe(before.y + before.height);
	});

	// `resizable: false` reaches the window manager as fixed min/max hints, and Mutter then
	// ignores a programmatic size change.
	it("lifts the fixed-size hints around the resize", () => {
		send("hud-overlay-set-size", 600, 660, null);
		expect(win.calls).toEqual(["setResizable true", "setBounds", "setResizable false"]);
	});

	it("keeps the whole window inside the work area", () => {
		send("hud-overlay-set-size", 600, 2000, null);
		expect(win.bounds.y).toBe(electron.display.workArea.y);
	});

	it("comes back to where the bar was once a panel that pushed it closes (#1136)", () => {
		const before = win.getBounds();
		send("hud-overlay-set-size", 600, 2000, null);
		send("hud-overlay-set-size", before.width, before.height, null);
		expect(win.bounds).toEqual(before);
	});

	it("ignores an empty or malformed size", () => {
		const before = win.getBounds();
		send("hud-overlay-set-size", 0, 0, null);
		send("hud-overlay-set-size", Number.NaN, 190, null);
		expect(win.bounds).toEqual(before);
		expect(win.calls).toEqual([]);
	});
});
