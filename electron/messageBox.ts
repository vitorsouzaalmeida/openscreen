import { type BrowserWindow, dialog } from "electron";

/**
 * The window a dialog should be attached to, or null to show it unowned. A dialog is owned
 * whenever it can be: on most Linux WMs an unowned one opens behind the `alwaysOnTop`
 * windows (the HUD and the other overlays), with no taskbar entry to recover it.
 */
export function messageBoxOwner(parent: BrowserWindow | null | undefined): BrowserWindow | null {
	return parent && !parent.isDestroyed() ? parent : null;
}

export function showMessageBoxOver(
	parent: BrowserWindow | null | undefined,
	options: Electron.MessageBoxOptions,
): Promise<Electron.MessageBoxReturnValue> {
	const owner = messageBoxOwner(parent);
	return owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options);
}

/** File panels follow the same ownership rule as message boxes. */
export function showSaveDialogOver(
	parent: BrowserWindow | null | undefined,
	options: Electron.SaveDialogOptions,
): Promise<Electron.SaveDialogReturnValue> {
	const owner = messageBoxOwner(parent);
	return owner ? dialog.showSaveDialog(owner, options) : dialog.showSaveDialog(options);
}

export function showOpenDialogOver(
	parent: BrowserWindow | null | undefined,
	options: Electron.OpenDialogOptions,
): Promise<Electron.OpenDialogReturnValue> {
	const owner = messageBoxOwner(parent);
	return owner ? dialog.showOpenDialog(owner, options) : dialog.showOpenDialog(options);
}
