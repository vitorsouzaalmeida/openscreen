import { describe, expect, it } from "vite-plus/test";
import {
	describeRecordingSource,
	enumerationIncludesSourceKind,
	mergeEnumeratedSources,
	resolveCurrentRecordingSource,
	resolveRecordingSource,
	restoreRecordingSourceAfterEnumeration,
	shouldEnumerateRecordingSources,
	shouldPersistSelectedSource,
} from "./recording-source-settings";

const display = { id: "screen:1:0", name: "Display 1", display_id: "stable-1" };

describe("recording source settings", () => {
	it("restores a display by stable display id from the fresh list", () => {
		const descriptor = describeRecordingSource(display);
		expect(
			resolveRecordingSource(descriptor, [
				{ ...display, id: "screen:new-id", name: "Renamed display" },
			]),
		).toMatchObject({ id: "screen:new-id", display_id: "stable-1" });
	});

	it("uses an exact display identity fallback and refuses missing or ambiguous matches", () => {
		const descriptor = describeRecordingSource(display);
		expect(resolveRecordingSource(descriptor, [display])).toEqual(display);
		expect(resolveRecordingSource(descriptor, [])).toBeNull();
		expect(
			resolveRecordingSource(descriptor, [{ ...display }, { ...display, id: "screen:2" }]),
		).toEqual(display);
		expect(resolveRecordingSource(descriptor, [{ ...display }, { ...display }])).toBeNull();
	});

	it("does not restore a display whose stable id is gone by its positional id", () => {
		const descriptor = describeRecordingSource(display);
		expect(resolveRecordingSource(descriptor, [{ ...display, display_id: "stable-2" }])).toBeNull();
		expect(
			resolveRecordingSource({ ...descriptor, displayId: null }, [
				{ ...display, display_id: "stable-2" },
			]),
		).toMatchObject({ id: display.id });
	});

	it("requires both live id and name for windows and never guesses by title", () => {
		const saved = describeRecordingSource({
			id: "window:42",
			name: "Notes",
			display_id: "",
		});
		expect(
			resolveRecordingSource(saved, [{ id: "window:99", name: "Notes", display_id: "" }]),
		).toBeNull();
		expect(
			resolveRecordingSource(saved, [{ id: "window:42", name: "Notes", display_id: "" }]),
		).toMatchObject({ id: "window:42" });
	});

	it("keeps a live window when only its title changed", () => {
		const selected = { id: "window:42", name: "Notes", display_id: "" };
		const renamed = { id: "window:42", name: "Notes — saved", display_id: "" };
		expect(resolveCurrentRecordingSource(selected, null, [renamed])).toEqual(renamed);
		expect(resolveRecordingSource(describeRecordingSource(selected), [renamed])).toBeNull();
	});

	it("persists interactive source picks and skips CLI ones", () => {
		expect(shouldPersistSelectedSource()).toBe(true);
		expect(shouldPersistSelectedSource({ persist: true })).toBe(true);
		expect(shouldPersistSelectedSource({ persist: false })).toBe(false);
	});

	it("does not resurrect a persisted source after reset during enumeration", () => {
		const persisted = describeRecordingSource(display);
		let selected: { id: string; name: string; display_id: string } | null = null;
		let lastSource: ReturnType<typeof describeRecordingSource> | null = persisted;
		const selectedBefore = selected;
		const lastSourceBefore = lastSource;
		lastSource = null;
		selected = null;
		const decision = restoreRecordingSourceAfterEnumeration({
			selectedBefore,
			selectedAfter: selected,
			lastSourceBefore,
			lastSourceAfter: lastSource,
			sources: [display],
		});
		expect(decision.apply).toBe(false);
		expect(decision.restored).toBeNull();
		expect(selected).toBeNull();
		expect(
			restoreRecordingSourceAfterEnumeration({
				selectedBefore: null,
				selectedAfter: null,
				lastSourceBefore: persisted,
				lastSourceAfter: persisted,
				sources: [display],
			}).restored,
		).toEqual(display);
	});

	it("enumerates only when a live or persisted source exists", () => {
		expect(shouldEnumerateRecordingSources(null, null)).toBe(false);
		expect(
			shouldEnumerateRecordingSources({ id: "window:1", name: "A", display_id: "" }, null),
		).toBe(true);
		expect(shouldEnumerateRecordingSources(null, describeRecordingSource(display))).toBe(true);
	});

	it("does not treat a screen-only enum as proof a window is gone", () => {
		expect(enumerationIncludesSourceKind(["screen"], "window:42")).toBe(false);
		expect(enumerationIncludesSourceKind(["window"], "window:42")).toBe(true);
		expect(enumerationIncludesSourceKind(["screen", "window"], "window:42")).toBe(true);
		expect(enumerationIncludesSourceKind(undefined, "window:42")).toBe(true);
		expect(enumerationIncludesSourceKind(["screen"], null)).toBe(true);
	});

	it("keeps the other kind in the enumeration cache across a partial list", () => {
		const screen = { id: "screen:1:0", name: "Display 1" };
		const windowSource = { id: "window:42", name: "Notes" };
		const previous = new Map([
			[screen.id, screen],
			[windowSource.id, windowSource],
		]);
		const merged = mergeEnumeratedSources(
			previous,
			[{ ...screen, name: "Display 1 HDR" }],
			["screen"],
		);
		expect(merged.get(windowSource.id)).toEqual(windowSource);
		expect(merged.get(screen.id)).toMatchObject({ name: "Display 1 HDR" });
	});

	it("never restores a source when the Wayland portal owns selection", () => {
		const descriptor = describeRecordingSource(display);
		expect(resolveRecordingSource(descriptor, [display], { waylandPortal: true })).toBeNull();
		expect(resolveRecordingSource(descriptor, [display], { waylandPortal: false })).toEqual(
			display,
		);
	});
});
