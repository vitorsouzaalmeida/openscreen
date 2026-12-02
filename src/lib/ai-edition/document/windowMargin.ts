/**
 * The window margin of a project: which of its clips are framed on a recorded
 * window, and how much of the margin recorded around it they keep.
 *
 * There is no margin setting. A window take's asset carries where the visible
 * window is (`asset.windowRect`), and "how much margin" is each clip's ordinary
 * `cropRegion`, set anywhere between the window alone and the whole picture. So
 * every reader of a crop (the preview, the export, the output format, the
 * agent's tools) already shows it, and a crop the user framed by hand is simply
 * a crop that is not one of these.
 */

import { cropForWindowMargin, type WindowRect, windowMarginOfCrop } from "../../windowMargin";
import type { AxcutDocument } from "../schema";
import { setClipCrop } from "./timeline";

/** The clips cut from a window take, each with the margin its crop keeps. */
function windowClips(document: AxcutDocument) {
	const rects = new Map<string, WindowRect>();
	for (const asset of document.assets) {
		if (asset.windowRect) rects.set(asset.id, asset.windowRect);
	}
	return document.timeline.clips.flatMap((clip) => {
		const windowRect = rects.get(clip.assetId);
		if (!windowRect) return [];
		return [{ clip, windowRect, margin: windowMarginOfCrop(windowRect, clip.cropRegion) }];
	});
}

/**
 * The margin the project's window clips keep, 0 to 1, or `null` when there is
 * nothing for a margin control to act on: no window take with a measured margin,
 * or every clip of one cropped by hand to something else.
 *
 * Clips that disagree read as the first of them; moving the control brings the
 * rest to the same value.
 */
export function windowMarginOf(document: AxcutDocument): number | null {
	return windowClips(document).find((entry) => entry.margin !== null)?.margin ?? null;
}

/**
 * Sets the margin kept by every clip that is framed on its window. A clip the
 * user cropped by hand is left exactly as it is.
 */
export function setWindowMargin(document: AxcutDocument, margin: number): AxcutDocument {
	let next = document;
	for (const { clip, windowRect, margin: current } of windowClips(document)) {
		if (current === null) continue;
		// A crop change can fold a clip into its neighbour, so the clip is looked
		// up again in the document as it now stands.
		if (!next.timeline.clips.some((candidate) => candidate.id === clip.id)) continue;
		next = setClipCrop(next, clip.id, cropForWindowMargin(windowRect, margin));
	}
	return next;
}

/**
 * Records where the window is in a fresh take and frames the take's clips on it:
 * a new window recording opens without the black band its shadow was recorded
 * as. The band is still in the file, and the margin control brings it back.
 */
export function adoptWindowRect(
	document: AxcutDocument,
	assetId: string,
	windowRect: WindowRect,
): AxcutDocument {
	if (!document.assets.some((asset) => asset.id === assetId)) return document;
	let next: AxcutDocument = {
		...document,
		assets: document.assets.map((asset) =>
			asset.id === assetId ? { ...asset, windowRect } : asset,
		),
	};
	for (const clip of document.timeline.clips) {
		// Only a clip nobody has framed yet: this runs as the project is made, but a
		// crop that is already there is never this function's to replace.
		if (clip.assetId !== assetId || clip.cropRegion) continue;
		if (!next.timeline.clips.some((candidate) => candidate.id === clip.id)) continue;
		next = setClipCrop(next, clip.id, cropForWindowMargin(windowRect, 0));
	}
	return next;
}
