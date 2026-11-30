import { useEffect } from "react";
import { useCameraDevices } from "./useCameraDevices";

/**
 * HUD camera list plus write-back into recorder prefs.
 *
 * Enumeration often finishes before persisted prefs arrive. Writing the
 * first enumerated camera back immediately would overwrite a late cam2
 * preference with cam1. Write-back waits until prefs are loaded and the
 * hook is ready, and is a no-op when the ids already match.
 */
export function useCameraHudSync(options: {
	webcamDeviceId: string | undefined;
	webcamDeviceName: string | undefined;
	recordingPrefsLoaded: boolean;
	setWebcamDeviceId: (deviceId: string | undefined) => void;
	setWebcamDeviceName: (deviceName: string | undefined) => void;
}) {
	const { webcamDeviceId, recordingPrefsLoaded, setWebcamDeviceId, setWebcamDeviceName } = options;
	const camera = useCameraDevices(true, webcamDeviceId, options.webcamDeviceName);
	const selectedCameraLabel = camera.selectedDevice?.label;
	const selectedCameraId = camera.selectedDeviceId;

	useEffect(() => {
		if (!recordingPrefsLoaded || !camera.isReady) return;
		if (selectedCameraId === (webcamDeviceId ?? "")) return;
		if (selectedCameraId) {
			setWebcamDeviceId(selectedCameraId);
			setWebcamDeviceName(selectedCameraLabel);
			return;
		}
		setWebcamDeviceId(undefined);
		setWebcamDeviceName(undefined);
	}, [
		recordingPrefsLoaded,
		camera.isReady,
		selectedCameraId,
		selectedCameraLabel,
		webcamDeviceId,
		setWebcamDeviceId,
		setWebcamDeviceName,
	]);

	return camera;
}
