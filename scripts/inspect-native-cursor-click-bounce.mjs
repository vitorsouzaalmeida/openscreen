#!/usr/bin/env node
// Prints the cursor's click-bounce scale around each click of a take's `.cursor.json`, frame by
// frame at 30 fps, from two frames before the click to the end of its gesture, and for a held
// press (a drag), around its release too.
//
//   node scripts/inspect-native-cursor-click-bounce.mjs <video-or-cursor-json-path> [--bounce=1]
import fs from "node:fs";
import path from "node:path";

// Copy of the compositor's curve, the only authority: `tap` and `CursorTrack::bounce`
// (crates/compositor/src/cursor.rs) give the envelope, `plan_cursor`
// (crates/compositor/src/frame_geometry.rs) scales its deviation by the raw clickBounce and floors
// the result at 0 (the cursor is not drawn there). The contact, the smallest cursor, is on the
// click itself: the press starts CLICK_LEAD_MS before it. A press released HELD_PRESS_MIN_MS or
// more after it, before the next click, stays down until the release (`held_tap`,
// `CursorTrack::with_releases`).
const CLICK_WINDOW_MS = 260;
const TAP_DIP_E = 0.19038;
const TAP_NORM = 0.61003;
const CLICK_LEAD_MS = TAP_DIP_E * CLICK_WINDOW_MS;
const BOUNCE_DEPTH = 0.24;
const HELD_PRESS_MIN_MS = 200;
// DEFAULT_CURSOR_CLICK_BOUNCE (src/components/video-editor/types.ts).
const DEFAULT_CLICK_BOUNCE = 1;
const FRAME_MS = 1000 / 30;

function usage() {
	console.error(
		"Usage: node scripts/inspect-native-cursor-click-bounce.mjs <video-or-cursor-json-path> [--bounce=1]",
	);
	process.exit(1);
}

function getCursorJsonPath(inputPath) {
	if (!inputPath) usage();
	const resolved = path.resolve(inputPath);
	return resolved.endsWith(".cursor.json") ? resolved : `${resolved}.cursor.json`;
}

function getBounceValue() {
	const arg = process.argv.find((value) => value.startsWith("--bounce="));
	const parsed = Number(arg?.slice("--bounce=".length) ?? DEFAULT_CLICK_BOUNCE);
	return Number.isFinite(parsed) ? Math.min(5, Math.max(0, parsed)) : DEFAULT_CLICK_BOUNCE;
}

/** A click's gesture `dtMs` after it: 0 at rest, -1 at the contact (dtMs = 0). */
function tap(dtMs) {
	const e = (dtMs + CLICK_LEAD_MS) / CLICK_WINDOW_MS;
	if (e < 0 || e >= 1) return 0;
	return (-Math.sin(2 * Math.PI * e) * (1 - e) ** 2) / TAP_NORM;
}

/** `tap` for a click held `holdMs` past its contact: down until the release, then its rebound. */
function heldTap(dtMs, holdMs) {
	if (dtMs <= 0) return tap(dtMs);
	if (dtMs < holdMs) return -1;
	return tap(dtMs - holdMs);
}

/** How long each click stays down past its contact: until the first release before the next
 *  click when that is HELD_PRESS_MIN_MS or more, otherwise 0 (a plain click). */
function holdsOf(clickTimesMs, releaseTimesMs) {
	return clickTimesMs.map((clickMs, i) => {
		const next = clickTimesMs[i + 1] ?? Number.POSITIVE_INFINITY;
		const release = releaseTimesMs.find((ms) => ms > clickMs && ms <= next);
		return release !== undefined && release - clickMs >= HELD_PRESS_MIN_MS ? release - clickMs : 0;
	});
}

/** The summed gesture of every click at `timeMs`, held to [-1, 1]. */
function press(clickTimesMs, holdsMs, timeMs) {
	const sum = clickTimesMs.reduce(
		(total, clickMs, i) => total + heldTap(timeMs - clickMs, holdsMs[i]),
		0,
	);
	return Math.min(1, Math.max(-1, sum));
}

function bounceScale(clickBounce, pressValue) {
	return Math.max(0, 1 + BOUNCE_DEPTH * pressValue * clickBounce);
}

const cursorJsonPath = getCursorJsonPath(process.argv[2]);
const clickBounce = getBounceValue();
const parsed = JSON.parse(fs.readFileSync(cursorJsonPath, "utf8"));
const samples = (Array.isArray(parsed) ? parsed : (parsed.samples ?? [])).sort(
	(a, b) => (a.timeMs ?? 0) - (b.timeMs ?? 0),
);
const clicks = samples.filter((sample) => sample.interactionType === "click");
const clickTimesMs = clicks.map((click) => click.timeMs);
// A release ends the press before it, and only a left click's makes a held press: one after a
// right click or a double click is theirs (`load_patched`, `buildClickCues`).
const releaseTimesMs = [];
let clickDown = false;
for (const sample of samples) {
	if (["click", "double-click", "right-click", "middle-click"].includes(sample.interactionType)) {
		clickDown = sample.interactionType === "click";
	} else if (sample.interactionType === "mouseup" && clickDown) {
		releaseTimesMs.push(sample.timeMs);
		clickDown = false;
	}
}
const holdsMs = holdsOf(clickTimesMs, releaseTimesMs);

/** Ten frames from two before `atMs`. */
const framesAround = (atMs) =>
	Array.from({ length: 10 }, (_, k) => (k - 2) * FRAME_MS).map((offsetMs) => {
		const pressValue = press(clickTimesMs, holdsMs, atMs + offsetMs);
		return {
			offsetMs: Math.round(offsetMs),
			press: Number(pressValue.toFixed(3)),
			scale: Number(bounceScale(clickBounce, pressValue).toFixed(3)),
		};
	});

const windows = clicks.slice(0, 8).map((click, i) => ({
	clickTimeMs: click.timeMs,
	cursorType: click.cursorType ?? null,
	assetId: click.assetId ?? null,
	heldMs: holdsMs[i],
	frames: framesAround(click.timeMs),
	...(holdsMs[i] > 0 ? { releaseFrames: framesAround(click.timeMs + holdsMs[i]) } : {}),
}));

const report = {
	cursorJsonPath,
	provider: parsed.provider ?? (Array.isArray(parsed) ? "legacy-array" : null),
	sampleCount: samples.length,
	assetCount: Array.isArray(parsed.assets) ? parsed.assets.length : 0,
	clickCount: clicks.length,
	interactionCounts: samples.reduce((counts, sample) => {
		const key = sample.interactionType ?? "missing";
		counts[key] = (counts[key] ?? 0) + 1;
		return counts;
	}, {}),
	clickBounce,
	windows,
};

console.log(JSON.stringify(report, null, 2));
if (clicks.length === 0) {
	process.exitCode = 2;
}
