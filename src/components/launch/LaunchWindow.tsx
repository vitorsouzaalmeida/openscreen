import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useScopedT } from "@/contexts/I18nContext";
import { canTurnMicrophoneOn } from "@/lib/microphoneAvailability";
import { loadUserPreferences, saveUserPreferences } from "@/lib/userPreferences";
import { type CameraDevice } from "../../hooks/useCameraDevices";
import { useCameraHudSync } from "../../hooks/useCameraHudSync";
import { useEditableCursorAvailable } from "../../hooks/useEditableCursorAvailable";
import { useFloatingCameraPreview } from "../../hooks/useFloatingCameraPreview";
import { useKeySounds } from "../../hooks/useKeySounds";
import {
	isPlaceholderMicrophoneLabel,
	type MicrophoneDevice,
	useMicrophoneDevices,
} from "../../hooks/useMicrophoneDevices";
import { usePortalOwnsSource } from "../../hooks/usePortalOwnsSource";
import { useScreenRecorder } from "../../hooks/useScreenRecorder";
import { useUpdateBadge } from "../../hooks/useUpdateBadge";
import type { WebcamQualityId } from "../../hooks/webcamCaptureTarget";
import { Toaster } from "../ui/sonner";
import {
	HudCameraButton,
	HudCameraPreviewButton,
	HudCursorButton,
	HudDivider,
	HudDragHandle,
	HudKeySoundsButton,
	HudLayoutProvider,
	HudMicButton,
	HudNotesButton,
	HudRecordButton,
	HudRecordingControls,
	HudSettingsButton,
	HudSourceButton,
	HudStudioButton,
	HudSystemAudioButton,
	HudTrayLayoutButton,
	HudUpdateButton,
	HudWindowControls,
} from "./HudControls";
import { HudDeviceSettings, type HudDeviceSettingsLabels } from "./HudDeviceSettings";
import {
	addHudToastsToStack,
	computeHudAvailableHeight,
	computeHudBarMaxHeight,
	computeHudLinuxStack,
	computeHudModalMaxHeight,
	computeHudPopoverMaxHeight,
	computeHudToastBottom,
	computeHudToastsHeight,
	computeHudWindowSize,
	HUD_BAR_BOTTOM,
	HUD_POPOVER_GAP,
	HUD_STACK_GAP,
} from "./hudGeometry";
import styles from "./LaunchWindow.module.css";

// Set by the main process when Chromium draws through Wayland, where the HUD cannot move its
// own window: see computeHudLinuxStack.
const IS_WAYLAND_HUD =
	typeof window !== "undefined" &&
	new URLSearchParams(window.location.search).get("hudWayland") === "1";

// Used only when the renderer can't see a real display (tests, headless).
const FALLBACK_SCREEN_HEIGHT = 1080;

/**
 * Work-area height of the display, which is what the HUD's vertical budget is
 * really bounded by (less what Wayland never reports: see computeHudAvailableHeight).
 * Deliberately NOT `window.innerHeight`: the overlay window's own height is the
 * value this measurement feeds back into, and reading it here is exactly what used
 * to close the resize feedback loop.
 */
function getAvailableScreenHeight(): number {
	const screen = typeof window === "undefined" ? undefined : window.screen;
	const available = screen ? computeHudAvailableHeight(screen) : 0;
	return available > 0 ? available : FALLBACK_SCREEN_HEIGHT;
}

function hudBarMaxHeightCss(): string {
	return `${computeHudBarMaxHeight(getAvailableScreenHeight())}px`;
}

/** Launches the floating recording HUD and its recorder controls. */
export function LaunchWindow() {
	const t = useScopedT("launch");
	// The update-check label is shared with the app menu and the tray, which read it from
	// `common`. A second copy under `launch` drifted from it in en and ar before it ever shipped.
	const tCommon = useScopedT("common");
	// The microphone check's toast is worded where the camera check's is: in `editor`.
	const tEditor = useScopedT("editor");
	const updateBadge = useUpdateBadge();
	const applyUpdate = useCallback(() => {
		void window.electronAPI?.applyUpdate?.().catch(() => {
			// The main process logs and reports its own failures.
		});
	}, []);

	const {
		webcamPreviewStream,
		recording,
		paused,
		saving,
		elapsedSeconds,
		toggleRecording,
		togglePaused,
		canPauseRecording,
		restartRecording,
		cancelRecording,
		microphoneEnabled,
		setMicrophoneEnabled,
		microphoneDeviceId,
		setMicrophoneDeviceId,
		microphoneDeviceName,
		setMicrophoneDeviceName,
		systemAudioEnabled,
		setSystemAudioEnabled,
		webcamEnabled,
		setWebcamEnabled,
		webcamDeviceId,
		setWebcamDeviceId,
		webcamQuality,
		setWebcamQuality,
		webcamDeviceName,
		setWebcamDeviceName,
		cursorCaptureMode,
		setCursorCaptureMode,
		recordingPrefsLoaded,
	} = useScreenRecorder();

	// Choosing a device and switching one on are deliberately separate concerns.
	const cameraPreview = useFloatingCameraPreview(webcamPreviewStream, webcamEnabled && !saving);
	const cameraPreviewShown =
		webcamEnabled && !saving && cameraPreview.available && cameraPreview.visible;

	// The mic and camera buttons are plain on/off toggles that use whatever device
	// is currently selected (the system default until the user says otherwise);
	// picking a different device — and checking it actually works — happens in the
	// settings panel. Overloading one button with both jobs is what made turning a
	// camera on take two clicks.
	const [isDeviceSettingsOpen, setIsDeviceSettingsOpen] = useState(false);
	const [trayLayout, setTrayLayout] = useState<"horizontal" | "vertical">(
		() => loadUserPreferences().trayLayout,
	);
	// False until the native helper has answered: the cursor toggle is only shown once it is
	// known to change something. The helper asks the ScreenCast portal for METADATA or
	// EMBEDDED, and so genuinely omits the system cursor from the pixels. Without it the take
	// records through Chromium, which offers NO way to suppress the cursor
	// (`DesktopCaptureDevice::Create` wraps every capturer in a `DesktopAndCursorComposer`,
	// and WebRTC paints the cursor back in itself), so the toggle would switch the editor's
	// overlay on without changing the pixels — which is exactly how you get two cursors. The
	// editor's Record mode asks the same question, in one place.
	const supportsCursorModeToggle = useEditableCursorAvailable();
	// The running version, and whether this copy may offer an update check at all — a
	// Store/Flathub/Snap/Nix install is kept current by its package manager and is offered
	// nothing (electron/install-channel.ts). Asked once: neither answer changes while the app
	// runs, and the HUD is rebuilt for every recording anyway.
	const [appInfo, setAppInfo] = useState<{ version: string; canCheckForUpdates: boolean } | null>(
		null,
	);
	const [isCheckingForUpdates, setIsCheckingForUpdates] = useState(false);
	/**
	 * Not a constant: without the helper the recorder falls back to Chromium's
	 * capture, which DOES take a source id, so the in-app picker has to stay for
	 * that case.
	 */
	const portalOwnsSource = usePortalOwnsSource();

	const isVertical = trayLayout === "vertical";
	const controlsLocked = recording || saving;

	const settingsTriggerRef = useRef<HTMLButtonElement | null>(null);
	const hudAnchorRef = useRef<HTMLDivElement | null>(null);
	const hudBarRef = useRef<HTMLDivElement | null>(null);
	const popoverRef = useRef<HTMLDivElement | null>(null);
	const hudToasterRef = useRef<HTMLDivElement | null>(null);
	// Height of the toasts on screen (0 when none), and where they sit: see the toaster at the
	// end of the render.
	const hudToastsHeightRef = useRef(0);
	const [hudToastBottom, setHudToastBottom] = useState(() => computeHudToastBottom(0));

	// The camera list is enumerated from mount rather than on first open. It costs
	// one enumerateDevices() call and means the picker renders its final content
	// on its very first frame, and that `webcamDeviceId` is already the default
	// device when the button is clicked — so enabling the camera acquires the
	// right stream once instead of acquiring the default and then re-acquiring.
	//
	// Passing `webcamDeviceId` as the preferred device is what keeps the pick the
	// user made in the editor's Rec stage: this window is destroyed and rebuilt
	// for every recording, so the enumeration default would otherwise revert the
	// camera to whatever the OS lists first on each take. Write-back waits for
	// persisted prefs so an enumeration default cannot overwrite a late cam2.
	const {
		devices: cameraDevices,
		selectedDeviceId: selectedCameraId,
		setSelectedDeviceId: setSelectedCameraId,
		isLoading: isCameraDevicesLoading,
		isReady: cameraDevicesReady,
		error: cameraDevicesError,
	} = useCameraHudSync({
		webcamDeviceId,
		webcamDeviceName,
		recordingPrefsLoaded,
		setWebcamDeviceId,
		setWebcamDeviceName,
	});
	// The microphone list stays lazy: enumerating it asks for mic permission,
	// which would light the OS "in use" indicator just for opening the HUD.
	const {
		devices: micDevices,
		selectedDeviceId: selectedMicId,
		setSelectedDeviceId: setSelectedMicId,
		isReady: micDevicesReady,
	} = useMicrophoneDevices(
		microphoneEnabled || isDeviceSettingsOpen,
		microphoneDeviceId,
		microphoneDeviceName,
	);

	useEffect(() => {
		if (selectedMicId && selectedMicId !== "default") {
			setMicrophoneDeviceId(selectedMicId);
			const liveLabel = micDevices.find((d) => d.deviceId === selectedMicId)?.label;
			if (liveLabel && !isPlaceholderMicrophoneLabel(liveLabel, selectedMicId)) {
				setMicrophoneDeviceName(liveLabel);
			}
		} else if (micDevicesReady) {
			setMicrophoneDeviceId(undefined);
			setMicrophoneDeviceName(undefined);
		}
	}, [selectedMicId, micDevices, micDevicesReady, setMicrophoneDeviceId, setMicrophoneDeviceName]);

	useEffect(() => {
		const getAppInfo = window.electronAPI?.getAppInfo;
		if (!getAppInfo) return;
		let cancelled = false;
		getAppInfo()
			.then((info) => {
				if (!cancelled) setAppInfo(info);
			})
			.catch((error) => {
				// Leaves the About block out entirely rather than showing "Version undefined".
				console.warn("Failed to read app info:", error);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	const handleCheckForUpdates = useCallback(() => {
		const checkForUpdates = window.electronAPI?.checkForUpdates;
		if (!checkForUpdates) return;
		setIsCheckingForUpdates(true);
		// Resolves on the verdict, not on the dialogs it leads to — the main process owns
		// those, and a download the user approves must not leave this button spinning.
		checkForUpdates()
			.catch((error) => {
				console.error("Update check failed:", error);
			})
			.finally(() => {
				setIsCheckingForUpdates(false);
			});
	}, []);

	const closeDeviceSettings = useCallback(() => {
		setIsDeviceSettingsOpen(false);
	}, []);

	useEffect(() => {
		if (!isDeviceSettingsOpen) return;

		const handlePointerDown = (event: PointerEvent) => {
			const target = event.target as Node;
			const insideTrigger = settingsTriggerRef.current?.contains(target);
			if (!insideTrigger && !popoverRef.current?.contains(target)) {
				closeDeviceSettings();
			}
		};

		const handleEscape = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				// Back to the control that opened it, as the editor's menus do: with focus inside
				// the popover, unmounting it would drop focus to <body>.
				settingsTriggerRef.current?.focus();
				closeDeviceSettings();
			}
		};

		window.addEventListener("pointerdown", handlePointerDown);
		window.addEventListener("keydown", handleEscape);
		// The third dismiss path, and the one that made issue #435: the HUD's native
		// window is only 904x698, so a click anywhere else on screen reaches this
		// renderer as nothing at all — no pointerdown to hit-test — while still taking
		// keyboard focus away. Escape is then undeliverable here, and the popover was
		// stuck open until the trigger was found again. `blur` is the one signal that
		// crosses, so it closes the panel; after this the "popover open in a window
		// that has no focus" state simply doesn't exist. Bubble phase on purpose:
		// element blur doesn't bubble, so this only ever fires for the window itself
		// and never when focus moves between the menu's own buttons.
		window.addEventListener("blur", closeDeviceSettings);

		return () => {
			window.removeEventListener("pointerdown", handlePointerDown);
			window.removeEventListener("keydown", handleEscape);
			window.removeEventListener("blur", closeDeviceSettings);
		};
	}, [closeDeviceSettings, isDeviceSettingsOpen]);

	// ---------------------------------------------------------------------------
	// Overlay window sizing
	//
	// The renderer owns the overlay window's size, so a naive "measure what's on
	// screen and grow to fit" is a feedback loop: the resize changes the viewport,
	// viewport-sized boxes re-layout, the observer fires again. That loop is what
	// made the HUD flicker and jump the first few times each popover was opened.
	//
	// The rule that breaks it lives here: no measured box may be sized against the
	// viewport. Caps come from screen.availHeight (which a window resize can't
	// change) and are pushed down as CSS custom properties. The anchor height then
	// drives the window size, and content height changes can resize it.
	// ---------------------------------------------------------------------------
	const hudAllocatedSizeRef = useRef({ width: 0, height: 0, orientation: trayLayout });
	// Last stack rect sent to the main process, so a measurement that changed nothing
	// costs no IPC.
	const lastSentHudContentRef = useRef<{
		x: number;
		y: number;
		width: number;
		height: number;
	} | null>(null);

	useLayoutEffect(() => {
		const anchor = hudAnchorRef.current;
		if (!anchor) return;
		anchor.style.setProperty("--hud-bar-bottom", `${HUD_BAR_BOTTOM}px`);
		anchor.style.setProperty("--hud-popover-gap", `${HUD_POPOVER_GAP}px`);
		anchor.style.setProperty("--hud-stack-gap", `${HUD_STACK_GAP}px`);
		anchor.style.setProperty("--hud-bar-max-h", hudBarMaxHeightCss());
	}, []);

	const measureHudSize = useCallback(() => {
		const barEl = hudBarRef.current;
		if (!barEl || !window.electronAPI?.setHudOverlaySize) return;

		const availableHeight = getAvailableScreenHeight();
		const barRect = barEl.getBoundingClientRect();
		const barWidth = barRect.width || barEl.scrollWidth;
		const barHeight = barRect.height || barEl.scrollHeight;

		// The two floating surfaces get their own CSS caps (a 470px-tall device
		// list would look absurd). The window does not keep room for them while they
		// are closed: the HUD is not click-through, so the empty space would intercept
		// desktop clicks. It follows the measured stack instead (but see
		// computeHudLinuxStack for Wayland).
		const popoverMaxHeight = computeHudPopoverMaxHeight(barHeight, availableHeight);
		const modalMaxHeight = computeHudModalMaxHeight(barHeight, availableHeight);
		const anchorEl = hudAnchorRef.current;
		anchorEl?.style.setProperty("--hud-popover-max-h", `${popoverMaxHeight}px`);
		anchorEl?.style.setProperty("--hud-modal-max-h", `${modalMaxHeight}px`);

		// Measured after the caps above are applied: the anchor is the whole stack,
		// bar plus whatever is open above it, so its height is exactly the content
		// that has to be on screen right now.
		const anchorRect = anchorEl?.getBoundingClientRect();
		const stackRect = anchorRect?.width && anchorRect.height ? anchorRect : barRect;
		const stackHeight = stackRect.height || barHeight;

		const toastsHeight = hudToastsHeightRef.current;
		const linuxStack = computeHudLinuxStack({
			wayland: IS_WAYLAND_HUD,
			openStackHeight: stackHeight - barHeight,
			toastsHeight,
			reserveHeight: HUD_POPOVER_GAP + Math.max(popoverMaxHeight, modalMaxHeight),
		});
		const size = computeHudWindowSize({
			barWidth,
			barHeight,
			availableHeight,
			openStackHeight: linuxStack.openStackHeight,
			toastsHeight: linuxStack.toastsHeight,
		});

		const allocated = hudAllocatedSizeRef.current;
		// A different orientation is a different shape entirely (wide-short vs
		// narrow-tall), so the previous allocation says nothing useful.
		const orientationChanged = allocated.orientation !== trayLayout;
		// The window hugs its content, so it resizes whenever the size it needs
		// changes, in either direction: it never keeps dead space.
		const needsResize =
			orientationChanged || size.width !== allocated.width || size.height !== allocated.height;

		// The main process keeps this rect on screen, not the window: the window has a
		// transparent margin, and clamping it would strand the bar at the
		// bottom of the screen. It is the whole stack, the bar plus any panel
		// open above it, because that is just as visible as the bar. Rects
		// are already window-relative (the frameless viewport is the whole window),
		// and since the stack is centred and pinned HUD_BAR_BOTTOM above the window's
		// bottom edge (LaunchWindow.module.css), the rect the granted size will
		// produce is computed exactly rather than measured a frame late.
		// Toasts sit above the stack, and they are just as visible: a toast pushed off the top
		// of the screen is an error nobody reads.
		setHudToastBottom(computeHudToastBottom(barHeight + linuxStack.toastLift));
		const visible = addHudToastsToStack(
			{ width: stackRect.width || barWidth, height: stackHeight },
			toastsHeight,
		);
		const contentFor = (size: { width: number; height: number }) => ({
			x: (size.width - visible.width) / 2,
			y: size.height - HUD_BAR_BOTTOM - visible.height,
			width: visible.width,
			height: visible.height,
		});
		// Computed from the allocation too, never read off stackRect: right after a
		// resize the observer fires while the old viewport is still laid out, and a
		// measured position would hand the main process a rect from a window it has
		// already replaced — the next flip then anchors on it and walks the bar (#951).
		const currentContent = contentFor(allocated);
		const sizedContent = contentFor(size);

		if (!needsResize) {
			const last = lastSentHudContentRef.current;
			const contentChanged =
				!last ||
				last.width !== currentContent.width ||
				last.height !== currentContent.height ||
				Math.abs(last.x - currentContent.x) >= 1 ||
				Math.abs(last.y - currentContent.y) >= 1;
			if (!contentChanged) return;
			// No resize, but the stack changed inside the window, and the main process
			// must keep it on screen.
			lastSentHudContentRef.current = currentContent;
			window.electronAPI.setHudOverlayContent?.(currentContent);
			return;
		}

		allocated.orientation = trayLayout;
		allocated.width = size.width;
		allocated.height = size.height;
		lastSentHudContentRef.current = sizedContent;
		window.electronAPI.setHudOverlaySize(size.width, size.height, sizedContent);
	}, [trayLayout]);

	// One persistent observer; elements wire themselves up via callback refs as
	// they mount/unmount. The anchor height drives the window size, and content
	// height changes can resize it.
	const hudResizeObserverRef = useRef<ResizeObserver | null>(null);
	useEffect(() => {
		const observer = new ResizeObserver(() => measureHudSize());
		hudResizeObserverRef.current = observer;
		if (hudBarRef.current) observer.observe(hudBarRef.current);
		if (hudAnchorRef.current) observer.observe(hudAnchorRef.current);
		measureHudSize();
		return () => {
			observer.disconnect();
			hudResizeObserverRef.current = null;
		};
	}, [measureHudSize]);

	// Toasts come and go inside sonner, which no ResizeObserver here sees: its toasts are
	// absolutely positioned, so nothing around them changes size. What it does change is its
	// own markup: a toast added or marked removed, and the front toast's height it measures
	// and writes on the list. Watch that, and re-measure when the height they take changes.
	useEffect(() => {
		const toaster = hudToasterRef.current;
		if (!toaster) return;
		const onToastsChange = () => {
			const list = toaster.querySelector<HTMLElement>("[data-sonner-toaster]");
			const count = list
				? list.querySelectorAll("[data-sonner-toast]:not([data-removed='true'])").length
				: 0;
			const frontHeight = Number.parseFloat(
				list?.style.getPropertyValue("--front-toast-height") ?? "",
			);
			const height = computeHudToastsHeight(frontHeight, count);
			if (height === hudToastsHeightRef.current) return;
			hudToastsHeightRef.current = height;
			measureHudSize();
		};
		const observer = new MutationObserver(onToastsChange);
		observer.observe(toaster, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeFilter: ["style", "data-removed"],
		});
		return () => observer.disconnect();
	}, [measureHudSize]);

	// Screen-derived caps follow the display the HUD is on: after a drag onto a
	// shorter display, a tall vertical tray would otherwise overflow its work area.
	useEffect(() => {
		const onScreenChange = () => {
			hudAnchorRef.current?.style.setProperty("--hud-bar-max-h", hudBarMaxHeightCss());
			measureHudSize();
		};
		// Chromium's Screen is an EventTarget; TypeScript's DOM lib does not say so yet.
		const hudScreen = window.screen as Screen & Partial<EventTarget>;
		hudScreen.addEventListener?.("change", onScreenChange);
		return () => hudScreen.removeEventListener?.("change", onScreenChange);
	}, [measureHudSize]);

	const observeHudElement = useCallback(
		<T extends HTMLElement>(el: T | null, ref: React.MutableRefObject<T | null>) => {
			const observer = hudResizeObserverRef.current;
			if (ref.current && observer) observer.unobserve(ref.current);
			ref.current = el;
			if (el && observer) observer.observe(el);
			measureHudSize();
		},
		[measureHudSize],
	);
	const setHudBarEl = useCallback(
		(el: HTMLDivElement | null) => observeHudElement(el, hudBarRef),
		[observeHudElement],
	);
	const setPopoverEl = useCallback((el: HTMLDivElement | null) => {
		popoverRef.current = el;
	}, []);

	const defaultSourceName = t("sourceSelector.defaultSourceName");
	const [selectedSource, setSelectedSource] = useState(defaultSourceName);
	const [hasSelectedSource, setHasSelectedSource] = useState(false);
	const recordAfterSourceSelectionRef = useRef(false);

	const applySelectedSource = useCallback(
		(source: ProcessedDesktopSource | null) => {
			if (source) {
				setSelectedSource(source.name);
				setHasSelectedSource(true);
				return;
			}

			setSelectedSource(defaultSourceName);
			setHasSelectedSource(false);
		},
		[defaultSourceName],
	);
	const deviceReadinessRef = useRef({
		recordingPrefsLoaded,
		cameraDevicesReady,
		micDevicesReady,
		microphoneEnabled,
		webcamEnabled,
	});
	const toggleRecordingRef = useRef(toggleRecording);
	const startWhenDevicesReadyInFlight = useRef<Promise<void> | null>(null);
	useLayoutEffect(() => {
		deviceReadinessRef.current = {
			recordingPrefsLoaded,
			cameraDevicesReady,
			micDevicesReady,
			microphoneEnabled,
			webcamEnabled,
		};
		toggleRecordingRef.current = toggleRecording;
	}, [
		recordingPrefsLoaded,
		cameraDevicesReady,
		micDevicesReady,
		microphoneEnabled,
		webcamEnabled,
		toggleRecording,
	]);
	const startWhenDevicesReady = useCallback(() => {
		if (startWhenDevicesReadyInFlight.current) {
			return startWhenDevicesReadyInFlight.current;
		}
		let settle!: () => void;
		const pending = new Promise<void>((resolve) => {
			settle = resolve;
		});
		startWhenDevicesReadyInFlight.current = pending;
		void (async () => {
			try {
				for (let attempt = 0; attempt < 100; attempt++) {
					const ready = deviceReadinessRef.current;
					if (
						ready.recordingPrefsLoaded &&
						(!ready.webcamEnabled || ready.cameraDevicesReady) &&
						(!ready.microphoneEnabled || ready.micDevicesReady)
					) {
						toggleRecordingRef.current();
						return;
					}
					await new Promise((resolve) => setTimeout(resolve, 25));
				}
				console.warn("Recording did not start because device preferences could not be resolved.");
			} finally {
				if (startWhenDevicesReadyInFlight.current === pending) {
					startWhenDevicesReadyInFlight.current = null;
				}
				settle();
			}
		})();
		return pending;
	}, []);

	// The main process pushes every change through `onSelectedSourceChanged`, so
	// this only needs one read to seed the initial value (plus one on focus, in
	// case a change was missed while this window was gone). The old 500ms poll ran
	// two IPC round-trips a second, forever, for a value that is event-driven.
	useEffect(() => {
		let cancelled = false;

		const refreshSelectedSource = async () => {
			if (!window.electronAPI) {
				return;
			}

			try {
				const source = await window.electronAPI.getSelectedSource();
				if (!cancelled) {
					applySelectedSource(source);
				}
			} catch (error) {
				console.warn("Failed to refresh selected source:", error);
			}
		};

		void refreshSelectedSource();
		window.addEventListener("focus", refreshSelectedSource);

		return () => {
			cancelled = true;
			window.removeEventListener("focus", refreshSelectedSource);
		};
	}, [applySelectedSource]);

	useEffect(() => {
		const cleanupSourceChanged = window.electronAPI?.onSelectedSourceChanged?.((source) => {
			applySelectedSource(source);
			if (!recordAfterSourceSelectionRef.current || recording) {
				return;
			}

			recordAfterSourceSelectionRef.current = false;
			void startWhenDevicesReady();
		});
		const cleanupSelectorClosed = window.electronAPI?.onSourceSelectorClosed?.(() => {
			recordAfterSourceSelectionRef.current = false;
		});

		return () => {
			cleanupSourceChanged?.();
			cleanupSelectorClosed?.();
		};
	}, [applySelectedSource, recording, startWhenDevicesReady]);

	const openSourceSelector = useCallback(async () => {
		if (window.electronAPI) {
			return await window.electronAPI.openSourceSelector();
		}

		return { opened: false, reason: "electron-api-unavailable" };
	}, []);

	const handleRecordButtonClick = useCallback(
		(sourceSelectedOverride?: boolean) => {
			if (saving) {
				return;
			}
			if (recording) {
				toggleRecording();
				return;
			}
			// A portal take never detours through the in-app picker: there is nothing for
			// it to select, and waiting for a selection that can never arrive left
			// the record button opening a modal instead of recording.
			const sourceSelected = portalOwnsSource || (sourceSelectedOverride ?? hasSelectedSource);
			if (!sourceSelected && !recording) {
				recordAfterSourceSelectionRef.current = true;
				void openSourceSelector()
					.then((result) => {
						if (result.opened) {
							return;
						}
						recordAfterSourceSelectionRef.current = false;
						// The main process is the authority on who owns the choice,
						// and it answers synchronously. `portalOwnsSource` is resolved
						// over IPC, so for a moment after mount it still reads false —
						// and a Record click landing in that window used to open a
						// selector that refused, leaving the click doing nothing at
						// all. Honouring the refusal starts the recording instead,
						// whatever the local state has caught up to.
						if (result.reason === "portal-owns-selection" && !recording) {
							void startWhenDevicesReady();
						}
					})
					.catch(() => {
						recordAfterSourceSelectionRef.current = false;
					});
				return;
			}

			void startWhenDevicesReady();
		},
		[
			hasSelectedSource,
			portalOwnsSource,
			openSourceSelector,
			recording,
			saving,
			startWhenDevicesReady,
			toggleRecording,
		],
	);
	const handleRecordClick = useCallback(() => handleRecordButtonClick(), [handleRecordButtonClick]);

	// The editor's Rec-mode stage sends this once it hands off to the HUD
	// (source + prefs already persisted via IPC), so the user doesn't have to
	// click Record a second time after "Start recording" reopens this window.
	// The auto-start signal can arrive before this window's own initial
	// `getSelectedSource` round-trip has resolved, so `hasSelectedSource` may
	// still be stale — fetch a fresh value here instead of trusting it, otherwise
	// auto-start can wrongly fall through to opening the source selector.
	const handleRecordButtonClickRef = useRef(handleRecordButtonClick);
	handleRecordButtonClickRef.current = handleRecordButtonClick;
	const hasSelectedSourceRef = useRef(hasSelectedSource);
	hasSelectedSourceRef.current = hasSelectedSource;
	useEffect(() => {
		return window.electronAPI?.onAutoStartRecording?.(() => {
			void (async () => {
				let sourceSelected = hasSelectedSourceRef.current;
				try {
					const source = await window.electronAPI?.getSelectedSource?.();
					sourceSelected = !!source;
					applySelectedSource(source ?? null);
				} catch (error) {
					console.warn("Failed to refresh selected source before auto-start:", error);
				}
				handleRecordButtonClickRef.current(sourceSelected);
			})();
		});
	}, [applySelectedSource]);

	const sendHudOverlayHide = useCallback(() => {
		window.electronAPI?.hudOverlayHide?.();
	}, []);
	const sendHudOverlayClose = useCallback(() => {
		window.electronAPI?.hudOverlayClose?.();
	}, []);
	const openStudio = useCallback(() => {
		if (!saving) window.electronAPI.switchToEditor();
	}, [saving]);
	const openNotes = useCallback(() => {
		if (!saving) window.electronAPI.openNotes();
	}, [saving]);

	/** Switches the HUD between horizontal and vertical tray layouts. */
	const toggleTrayLayout = useCallback(() => {
		// Popovers are laid out relative to the bar, so leaving one open across an
		// orientation flip means resizing and re-flowing in the same frame. Closing
		// first keeps the flip to a single, clean size change.
		closeDeviceSettings();
		setTrayLayout((previous) => {
			const nextLayout = previous === "horizontal" ? "vertical" : "horizontal";
			saveUserPreferences({ trayLayout: nextLayout });
			return nextLayout;
		});
	}, [closeDeviceSettings]);

	/**
	 * Write a recording preference back to the main-process session store.
	 *
	 * The HUD is destroyed and rebuilt for every recording, so toggles and device
	 * choices need to share the same best-effort persistence path. Failing to
	 * persist a preference must not stop a recording.
	 */
	const persistRecordingPrefs = useCallback(
		(patch: {
			camEnabled?: boolean;
			camDeviceId?: string;
			camDeviceName?: string;
			camQuality?: WebcamQualityId;
			micEnabled?: boolean;
			micDeviceId?: string;
			micDeviceName?: string;
			systemAudioEnabled?: boolean;
			cursorCaptureMode?: "editable-overlay" | "system";
		}) => {
			void window.electronAPI?.setRecordingPrefs?.(patch).catch((error) => {
				console.warn("Failed to persist the device preference:", error);
			});
		},
		[],
	);

	const keySounds = useKeySounds((reason) => {
		toast.error(tEditor(reason === "denied" ? "rec.keySoundsDenied" : "rec.keySoundsUnavailable"));
	});

	const toggleSystemAudio = useCallback(() => {
		if (controlsLocked) return;
		const next = !systemAudioEnabled;
		setSystemAudioEnabled(next);
		persistRecordingPrefs({ systemAudioEnabled: next });
	}, [controlsLocked, persistRecordingPrefs, setSystemAudioEnabled, systemAudioEnabled]);

	const toggleCursorMode = useCallback(() => {
		if (controlsLocked) return;
		const next = cursorCaptureMode === "editable-overlay" ? "system" : "editable-overlay";
		setCursorCaptureMode(next);
		persistRecordingPrefs({ cursorCaptureMode: next });
	}, [controlsLocked, cursorCaptureMode, persistRecordingPrefs, setCursorCaptureMode]);

	// Refuses a microphone the OS does not list, as the camera toggle does (#995). A second
	// click while the check runs takes the first one back: the last click wins.
	const micTurningOn = useRef(false);
	// A take that starts while the check runs was decided without the microphone: keep it so.
	useEffect(() => {
		if (controlsLocked) micTurningOn.current = false;
	}, [controlsLocked]);
	const toggleMicrophone = useCallback(() => {
		if (controlsLocked) return;
		if (microphoneEnabled) {
			setMicrophoneEnabled(false);
			persistRecordingPrefs({ micEnabled: false });
			return;
		}
		if (micTurningOn.current) {
			micTurningOn.current = false;
			return;
		}
		micTurningOn.current = true;
		void canTurnMicrophoneOn(tEditor).then((ok) => {
			const wanted = micTurningOn.current;
			micTurningOn.current = false;
			if (!ok || !wanted) return;
			setMicrophoneEnabled(true);
			persistRecordingPrefs({ micEnabled: true });
		});
	}, [controlsLocked, microphoneEnabled, persistRecordingPrefs, setMicrophoneEnabled, tEditor]);

	const toggleWebcam = useCallback(() => {
		if (controlsLocked) return;
		const next = !webcamEnabled;
		void setWebcamEnabled(next).then((ok) => {
			if (ok) persistRecordingPrefs({ camEnabled: next });
		});
	}, [controlsLocked, persistRecordingPrefs, setWebcamEnabled, webcamEnabled]);

	// Selecting a device never switches it on. If the device is already live the
	// recorder re-acquires on the id change; if it isn't, this just records which
	// one the next toggle should use.
	const handleSelectMicDevice = useCallback(
		(device: MicrophoneDevice) => {
			setSelectedMicId(device.deviceId);
			setMicrophoneDeviceId(device.deviceId);
			setMicrophoneDeviceName(device.label);
			persistRecordingPrefs({ micDeviceId: device.deviceId, micDeviceName: device.label });
		},
		[persistRecordingPrefs, setMicrophoneDeviceId, setMicrophoneDeviceName, setSelectedMicId],
	);

	const handleSelectCameraDevice = useCallback(
		(device: CameraDevice) => {
			setSelectedCameraId(device.deviceId);
			setWebcamDeviceId(device.deviceId);
			setWebcamDeviceName(device.label);
			persistRecordingPrefs({ camDeviceId: device.deviceId, camDeviceName: device.label });
		},
		[persistRecordingPrefs, setSelectedCameraId, setWebcamDeviceId, setWebcamDeviceName],
	);

	const handleSelectCameraQuality = useCallback(
		(quality: WebcamQualityId) => {
			// The same guard the other controls carry. The gear is disabled mid-take,
			// but a settings panel already open stays mounted, so this stays
			// clickable. `webcamQuality` is a dependency of the webcam acquisition
			// effect: changing it re-runs that effect's cleanup, which stops every
			// track of the live stream -- the very stream the take is recording.
			// The camera would end partway through the take, silently.
			if (controlsLocked) return;
			setWebcamQuality(quality);
			persistRecordingPrefs({ camQuality: quality });
		},
		[controlsLocked, persistRecordingPrefs, setWebcamQuality],
	);

	const toggleDeviceSettings = useCallback(() => {
		if (controlsLocked) return;
		setIsDeviceSettingsOpen((open) => !open);
	}, [controlsLocked]);

	// The Record button says what pressing it does. The source's name lives on the source
	// button, and naming it here as well is what made this button read "Display 1".
	//
	// Where the ScreenCast portal owns the choice, there is no in-app selection to
	// demand: the idle label says what pressing record will do, and the portal reports a
	// KIND, never a window title, so no source is named at all. Naming a source we were never
	// told is what put a window's name on a full-screen recording.
	const recordLabel = saving
		? t("recording.saving")
		: recording
			? t("recording.stop")
			: portalOwnsSource
				? t("recording.systemPicker")
				: hasSelectedSource
					? t("recording.start")
					: t("recording.selectSource");

	// Stable identity, or the panel's memo boundary would break on every parent
	// render — including the once-a-second one during a recording.
	const deviceSettingsLabels = useMemo<HudDeviceSettingsLabels>(
		() => ({
			title: t("deviceSettings.title"),
			close: t("deviceSettings.close"),
			microphone: t("audio.inputDevice"),
			camera: t("webcam.cameraDevice"),
			micLevel: t("deviceSettings.micLevel"),
			micHint: t("deviceSettings.micHint"),
			noMicrophones: t("deviceSettings.noMicrophones"),
			searching: t("webcam.searching"),
			noCameras: t("webcam.noneFound"),
			cameraUnavailable: t("webcam.unavailable"),
			preview: t("deviceSettings.preview"),
			previewUnavailable: t("deviceSettings.previewUnavailable"),
			about: t("deviceSettings.about"),
			checkForUpdates: tCommon("actions.checkForUpdates"),
			checkingForUpdates: t("deviceSettings.checkingForUpdates"),
			cameraQuality: t("webcam.quality"),
			cameraQualityOptions: {
				"1080p": t("webcam.quality1080p"),
				"1440p": t("webcam.quality1440p"),
				"2160p": t("webcam.quality2160p"),
			},
		}),
		[t, tCommon],
	);

	const versionLabel = appInfo ? t("deviceSettings.version", { version: appInfo.version }) : null;

	return (
		// Avoid w-screen/h-screen: 100vw can exceed the inner layout width when scrollbars
		// affect the viewport, causing a horizontal scrollbar (issue #305).
		<div
			// No `electronDrag` here. This root is the whole window, part of it invisible,
			// and a drag region is honoured by the compositor whether or not anything is
			// painted there: pressing empty space next to the bar dragged the HUD from a
			// spot the user was aiming *past*. The drag region belongs on the grab handle.
			className="h-full w-full min-w-0 max-w-full overflow-x-hidden overflow-y-hidden bg-transparent"
		>
			{/* One bottom-anchored stack: the bar, then whatever floats above it.
			    Everything is laid out by flexbox relative to the bar, so no popover
			    needs a measured position and none of them can move the window. */}
			<div ref={hudAnchorRef} className={styles.hudAnchor}>
				<HudLayoutProvider value={isVertical}>
					<div
						ref={setHudBarEl}
						data-tray-layout={trayLayout}
						className={`${styles.hudBar} ${isVertical ? styles.hudBarVertical : styles.hudBarHorizontal}`}
					>
						<HudDragHandle vertical={isVertical} />

						<HudDivider vertical={isVertical} />

						<HudTrayLayoutButton
							vertical={isVertical}
							label={isVertical ? t("tooltips.useHorizontalTray") : t("tooltips.useVerticalTray")}
							onClick={toggleTrayLayout}
						/>

						{/* No source button on a portal take: `SelectSources` has no parameter
					    naming a source, so nothing this picker returned could reach
					    the capture. It raised a second portal dialog of its own —
					    via `desktopCapturer.getSources()` — whose grant was then
					    discarded, which is why picking a window here changed
					    nothing. The compositor's picker is the only one that
					    decides, and it appears when recording starts. */}
						{!portalOwnsSource && (
							<HudSourceButton
								vertical={isVertical}
								label={selectedSource}
								tooltip={
									hasSelectedSource ? t("tooltips.changeSource") : t("recording.selectSource")
								}
								disabled={controlsLocked}
								onClick={openSourceSelector}
							/>
						)}

						<HudDivider vertical={isVertical} />

						{/* System audio / mic / camera / cursor — each its own standalone
					    transparent icon button (no shared group pill), matching the
					    design exactly: rest color is muted gray, active/enabled color
					    is the accent green. */}
						<HudSystemAudioButton
							enabled={systemAudioEnabled}
							locked={controlsLocked}
							name={t("audio.systemAudio")}
							tooltip={t("tooltips.systemAudio")}
							onClick={toggleSystemAudio}
						/>
						{/* The gear configures the two toggles beside it, so the three sit
					    closer together than the bar's normal control spacing — proximity
					    is the design's own grouping device, no extra furniture needed. */}
						<div
							className={`${styles.hudControlGroup} ${isVertical ? styles.hudControlGroupVertical : ""}`}
						>
							<HudMicButton
								enabled={microphoneEnabled}
								locked={controlsLocked}
								name={t("audio.microphone")}
								tooltip={t("tooltips.microphone")}
								onClick={toggleMicrophone}
							/>
							<HudCameraButton
								enabled={webcamEnabled}
								locked={controlsLocked}
								name={t("webcam.camera")}
								tooltip={t("tooltips.camera")}
								onClick={toggleWebcam}
							/>
							{/* A monitor take cannot exclude the preview: hide the control, not grey it out. */}
							{webcamEnabled && cameraPreview.available && (
								<HudCameraPreviewButton
									visible={cameraPreviewShown}
									disabled={saving}
									label={t(cameraPreviewShown ? "floatingCamera.hide" : "floatingCamera.show")}
									onClick={cameraPreview.toggle}
								/>
							)}
							<HudSettingsButton
								buttonRef={settingsTriggerRef}
								locked={controlsLocked}
								expanded={isDeviceSettingsOpen}
								label={t("deviceSettings.title")}
								onClick={toggleDeviceSettings}
							/>
						</div>
						{supportsCursorModeToggle && (
							<HudCursorButton
								editableOverlay={cursorCaptureMode === "editable-overlay"}
								locked={controlsLocked}
								name={t("cursor.name")}
								tooltip={
									cursorCaptureMode === "editable-overlay"
										? t("cursor.editableTip")
										: t("cursor.systemTip")
								}
								onClick={toggleCursorMode}
							/>
						)}

						<HudKeySoundsButton
							enabled={keySounds.enabled}
							locked={controlsLocked}
							name={tEditor("rec.keySounds")}
							tooltip={
								keySounds.installed
									? tEditor("rec.keySoundsTip")
									: tEditor("rec.keySoundsNotInstalled")
							}
							onClick={keySounds.toggle}
						/>

						<HudDivider vertical={isVertical} />

						<HudRecordButton
							recording={recording}
							paused={paused}
							saving={saving}
							elapsedSeconds={elapsedSeconds}
							label={recordLabel}
							savingLabel={t("recording.saving")}
							onClick={handleRecordClick}
						/>

						{!recording && (
							<HudStudioButton
								disabled={saving}
								label={t("tooltips.openStudio")}
								onClick={openStudio}
							/>
						)}

						{recording && (
							<HudRecordingControls
								vertical={isVertical}
								paused={paused}
								saving={saving}
								canPause={canPauseRecording}
								pauseLabel={paused ? t("tooltips.resumeRecording") : t("tooltips.pauseRecording")}
								restartLabel={t("tooltips.restartRecording")}
								cancelLabel={t("tooltips.cancelRecording")}
								onTogglePause={togglePaused}
								onRestart={restartRecording}
								onCancel={cancelRecording}
							/>
						)}

						<HudNotesButton disabled={saving} label={t("tooltips.openNotes")} onClick={openNotes} />

						<HudDivider vertical={isVertical} />

						{/* Right sidebar controls */}
						<div
							className={`flex items-center gap-[5px] ${isVertical ? "flex-col" : ""} ${styles.electronNoDrag}`}
						>
							{/* Hidden mid-take: an update cannot install during one anyway. The divider
							    comes and goes with the button, or two dividers would sit side by side. */}
							{updateBadge && !recording && (
								<>
									<HudUpdateButton
										label={tCommon("actions.updateTo", { version: updateBadge.version })}
										onClick={applyUpdate}
									/>
									<HudDivider vertical={isVertical} />
								</>
							)}

							<HudWindowControls
								vertical={isVertical}
								disabled={saving}
								hideLabel={t("tooltips.hideHUD")}
								hideTooltip={t("tooltips.hideHUDTip")}
								closeLabel={t("tooltips.closeApp")}
								onHide={sendHudOverlayHide}
								onClose={sendHudOverlayClose}
							/>
						</div>
					</div>
				</HudLayoutProvider>

				{isDeviceSettingsOpen && (
					<div className={styles.hudAbove}>
						<HudDeviceSettings
							micDevices={micDevices}
							cameraDevices={cameraDevices}
							activeMicId={microphoneDeviceId || selectedMicId}
							activeCameraId={webcamDeviceId || selectedCameraId}
							cameraLoading={isCameraDevicesLoading}
							cameraError={cameraDevicesError}
							labels={deviceSettingsLabels}
							versionLabel={versionLabel}
							// `canCheckForUpdates` is the install channel's answer, fixed for the
							// process. The recording veto is applied here because the gear is
							// disabled mid-take but a panel already open stays mounted, and the
							// main process refuses the check then — an offered button would be dead.
							canCheckForUpdates={(appInfo?.canCheckForUpdates ?? false) && !recording}
							checkingForUpdates={isCheckingForUpdates}
							cameraQuality={webcamQuality}
							onSelectCameraQuality={handleSelectCameraQuality}
							onSelectMic={handleSelectMicDevice}
							onSelectCamera={handleSelectCameraDevice}
							onCheckForUpdates={handleCheckForUpdates}
							onClose={closeDeviceSettings}
							panelRef={setPopoverEl}
						/>
					</div>
				)}
			</div>
			{/* This window's toasts, and only this window mounts a toaster (App skips its own
			    for the HUD). Centred above the whole stack rather than in sonner's corner,
			    which is where the bar is (#1149). */}
			<div ref={hudToasterRef} data-testid="hud-toaster">
				<Toaster
					position="bottom-center"
					offset={{ bottom: hudToastBottom }}
					mobileOffset={{ bottom: hudToastBottom }}
				/>
			</div>
		</div>
	);
}
