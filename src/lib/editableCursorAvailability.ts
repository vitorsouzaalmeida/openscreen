/** The slice of `window.electronAPI` the check below needs. */
type NativeCaptureProbe = {
	isNativeLinuxCaptureAvailable?: () => Promise<{ success: boolean; available: boolean }>;
};

/**
 * Whether choosing the editable cursor changes anything on this machine.
 *
 * The native capture helper can leave the system cursor out of the pixels and describe it
 * separately (the portal's METADATA mode). Without the helper the take records through the
 * browser, which always draws the system cursor into the video
 * (`BROWSER_CURSOR_CAPTURE_MODE`): switching then restores nothing, and an option that changes
 * nothing is not shown. A probe that fails counts as no helper; a build with no probe to ask
 * (the browser shim) offers the choice.
 *
 * The one answer for every surface that offers the choice (the HUD, and the editor's Record
 * mode), so they cannot disagree about when it exists.
 */
export async function offersEditableCursor(api: NativeCaptureProbe | undefined): Promise<boolean> {
	const probe = api?.isNativeLinuxCaptureAvailable;
	if (!probe) return true;
	try {
		const result = await probe();
		return result.success && result.available;
	} catch {
		return false;
	}
}
