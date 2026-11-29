import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Replace `destination` with `data` through a staged file renamed over it: a failed write
 * leaves the file already there intact (#1104). The staging name is short, so a
 * destination name near the 255-byte limit still fits.
 *
 * The new file keeps the replaced file's mode, and its owner and group as far as we may
 * set them, as an in-place write would. The mode is set by chmod, not by `writeFile`'s
 * `mode`, which the umask masks (a 664 file came back 644). Best effort: a filesystem
 * without POSIX modes must not fail the save.
 */
export async function writeFileReplacing(destination: string, data: Uint8Array): Promise<void> {
	await fs.mkdir(path.dirname(destination), { recursive: true });
	const partialPath = path.join(path.dirname(destination), `.openscreen-${randomUUID()}.partial`);
	const replaced = await fs.stat(destination).then(
		(stats) => (stats.isFile() ? stats : undefined),
		() => undefined,
	);
	try {
		// Private while it is written when it replaces a file, which may be private too.
		await fs.writeFile(partialPath, data, { mode: replaced ? 0o600 : 0o666 });
		if (replaced) {
			// Only root may give a file away; the group alone is allowed to any of our groups.
			await fs
				.chown(partialPath, replaced.uid, replaced.gid)
				.catch(() => fs.chown(partialPath, -1, replaced.gid))
				.catch(() => undefined);
			await fs.chmod(partialPath, replaced.mode & 0o777).catch(() => undefined);
		}
		await fs.rename(partialPath, destination);
	} catch (error) {
		await fs.rm(partialPath, { force: true });
		throw error;
	}
}
