import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { APP_NAME, getPackageDir } from "../config.ts";
import { canonicalizePath, getCwdRelativePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";

const MANAGED_INSTALL_MARKER = "managed-install.json";

export function getActiveManagedInstallRoot(): string | undefined {
	const configuredRoot = process.env.PI_MANAGED_INSTALL_ROOT?.trim();
	if (configuredRoot === undefined || configuredRoot === "") {
		return undefined;
	}

	const managedRoot = resolve(configuredRoot);
	const releasesDir = canonicalizePath(join(managedRoot, "releases"));
	// The launcher environment is inherited by child processes. Do not classify a
	// source checkout or another Pi installation launched from managed Pi as managed.
	if (getCwdRelativePath(canonicalizePath(getPackageDir()), releasesDir) === undefined) {
		return undefined;
	}

	const markerPath = join(managedRoot, MANAGED_INSTALL_MARKER);
	const entrypointPath = readManagedEntrypoint(markerPath);

	// install.ps1 records a Windows entrypoint (C:\...\pi.cmd). WSL can run that install
	// through its sh launcher on Linux Node, where an update would rebuild it with Linux npm.

	if (
		process.platform !== "win32" &&
		typeof entrypointPath === "string" &&
		/^(?:[A-Za-z]:\\|\\\\)/.test(entrypointPath)
	) {
		throw new Error(
			`This is the Windows installation of ${APP_NAME}, run from WSL. Running the Windows installation from WSL is unsupported, so it cannot update itself here. Update it from Windows, or install ${APP_NAME} in WSL.`,
		);
	}

	return managedRoot;
}

function readManagedEntrypoint(markerPath: string): unknown {
	try {
		const marker: unknown = JSON.parse(stripBom(readFileSync(markerPath, "utf8")));
		if (
			typeof marker !== "object" ||
			marker === null ||
			!("kind" in marker) ||
			marker.kind !== "pi-managed-install" ||
			!("schemaVersion" in marker) ||
			marker.schemaVersion !== 1 ||
			!("layout" in marker) ||
			marker.layout !== "releases-v1"
		) {
			throw new Error();
		}
		return entrypointPathOf(marker);
	} catch {
		throw new Error(`Managed install marker is missing or invalid: ${markerPath}`);
	}
}

function entrypointPathOf(marker: object): unknown {
	if (!("entrypoint" in marker)) {
		return undefined;
	}
	const value = marker.entrypoint;
	return typeof value === "object" && value !== null && "path" in value ? value.path : undefined;
}

export function cleanupManagedStaging(managedRoot: string): void {
	const stagingRoot = join(managedRoot, "staging");
	try {
		for (const entry of readdirSync(stagingRoot)) {
			if (entry.startsWith("update-")) {
				rmSync(join(stagingRoot, entry), { force: true, recursive: true });
			}
		}
	} catch {
		// The staging directory does not exist yet or is not writable.
	}
}

export function cleanupManagedInstall(): void {
	let managedRoot: string | undefined;
	try {
		managedRoot = getActiveManagedInstallRoot();
	} catch {
		return;
	}
	if (managedRoot === undefined) {
		return;
	}

	try {
		const releaseLock = lockfile.lockSync(join(managedRoot, "update"), { realpath: false });
		try {
			cleanupManagedStaging(managedRoot);
		} finally {
			releaseLock();
		}
	} catch {
		// A live update owns the staging directory, or cleanup is unavailable.
	}
}
