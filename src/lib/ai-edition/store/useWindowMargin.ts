/**
 * The window margin as the Effects pane's slider sees it: a value to show, a live
 * write while it is dragged, and one persisted save when it is let go.
 *
 * The same split as `useEditorSettings`, for the same reason (a save per pointer
 * move is an IPC round-trip and a disk write each), but on the clips' crops and
 * not on `legacyEditor`: see document/windowMargin.ts for why the margin is a crop.
 */

import { useCallback, useEffect, useMemo, useRef } from "react";
import { setWindowMargin, windowMarginOf } from "../document/windowMargin";
import type { AxcutDocument } from "../schema";
import { useProjectStore } from "./projectStore";

export interface UseWindowMarginResult {
	/**
	 * How much of the recorded margin the window clips keep, 0 to 1. `null` when
	 * the project has no window take with a measured margin, or every clip of one
	 * was cropped by hand: there is then nothing for the control to act on.
	 */
	margin: number | null;
	/** Set the margin on screen, without saving. Pair with `commit` on release. */
	setLive: (margin: number) => void;
	/** Save what the drag left, as one undo step. */
	commit: () => Promise<void>;
}

export function useWindowMargin(): UseWindowMarginResult {
	const document = useProjectStore((s) => s.document);
	const projectId = useProjectStore((s) => s.projectId);
	const setDocument = useProjectStore((s) => s.setDocument);
	const saveDocument = useProjectStore((s) => s.saveDocument);

	const margin = useMemo(() => (document ? windowMarginOf(document) : null), [document]);

	// The document the last live write produced, and the one the drag started
	// from: the second is what Ctrl+Z returns to, and it only counts while the
	// first is still the document on screen.
	const liveDocRef = useRef<AxcutDocument | null>(null);
	const liveBaseRef = useRef<AxcutDocument | null>(null);

	// A drag never outlives its project.
	useEffect(() => {
		liveDocRef.current = null;
		liveBaseRef.current = null;
	}, [projectId]);

	const setLive = useCallback(
		(next: number) => {
			const doc = useProjectStore.getState().document;
			if (!doc) return;
			const framed = setWindowMargin(doc, next);
			if (liveDocRef.current !== doc) liveBaseRef.current = doc;
			setDocument(framed, { history: false });
			liveDocRef.current = framed;
		},
		[setDocument],
	);

	const commit = useCallback(async () => {
		const doc = useProjectStore.getState().document;
		if (!doc) return;
		const base = liveDocRef.current === doc ? liveBaseRef.current : null;
		liveBaseRef.current = null;
		liveDocRef.current = null;
		await saveDocument(doc, { history: true, historyBase: base });
	}, [saveDocument]);

	return { margin, setLive, commit };
}
