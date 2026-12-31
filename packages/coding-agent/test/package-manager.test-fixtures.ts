import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, type Mock, vi } from "vitest";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

type PackageFixture = {
	tempDir: string;
	agentDir: string;
	settingsManager: SettingsManager;
	packageManager: DefaultPackageManager;
};

export function usePackageManager(setUp: (fixture: PackageFixture) => void): void {
	beforeEach((context) => {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-package-test-"));
		context.onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }));
		const agentDir = join(tempDir, "agent");
		vi.stubEnv("HOME", tempDir);
		vi.stubEnv("USERPROFILE", tempDir);
		vi.stubEnv("PI_OFFLINE", undefined);
		mkdirSync(agentDir);
		const settingsManager = SettingsManager.inMemory();
		const packageManager = new DefaultPackageManager({ cwd: tempDir, agentDir, settingsManager });
		setUp({ tempDir, agentDir, settingsManager, packageManager });
	});
}

export function pathEndsWith(path: string, suffix: string): boolean {
	return path.replaceAll("\\", "/").endsWith(suffix);
}

// TypeScript permits test access to these methods via indexed access without narrowing the instance type.
export const packageMethod = {
	getGitInstallPath: "getGitInstallPath",
	getGlobalNpmRoot: "getGlobalNpmRoot",
	getLatestNpmVersion: "getLatestNpmVersion",
	getLocalGitUpdateTarget: "getLocalGitUpdateTarget",
	getNpmInstallPath: "getNpmInstallPath",
	gitHasAvailableUpdate: "gitHasAvailableUpdate",
	installParsedSource: "installParsedSource",
	refreshTemporaryGitSource: "refreshTemporaryGitSource",
	runCommand: "runCommand",
	runCommandCapture: "runCommandCapture",
	runCommandSync: "runCommandSync",
	runNpmCommand: "runNpmCommand",
	spawnCaptureCommand: "spawnCaptureCommand",
	updateGit: "updateGit",
} as const;

function spyOnMethod<Args extends unknown[], Result>(
	original: (...args: Args) => Result,
	replace: (spy: (...args: Args) => Result) => void,
) {
	const spy = vi.fn(original);
	replace(spy);
	return spy;
}

export const mockPackageMethod = {
	getGlobalNpmRoot(
		manager: DefaultPackageManager,
	): Mock<DefaultPackageManager[typeof packageMethod.getGlobalNpmRoot]> {
		return spyOnMethod(manager[packageMethod.getGlobalNpmRoot].bind(manager), (spy) => {
			manager[packageMethod.getGlobalNpmRoot] = spy;
		});
	},
	getLocalGitUpdateTarget(
		manager: DefaultPackageManager,
	): Mock<DefaultPackageManager[typeof packageMethod.getLocalGitUpdateTarget]> {
		return spyOnMethod(manager[packageMethod.getLocalGitUpdateTarget].bind(manager), (spy) => {
			manager[packageMethod.getLocalGitUpdateTarget] = spy;
		});
	},
	gitHasAvailableUpdate(
		manager: DefaultPackageManager,
	): Mock<DefaultPackageManager[typeof packageMethod.gitHasAvailableUpdate]> {
		return spyOnMethod(manager[packageMethod.gitHasAvailableUpdate].bind(manager), (spy) => {
			manager[packageMethod.gitHasAvailableUpdate] = spy;
		});
	},
	installParsedSource(
		manager: DefaultPackageManager,
	): Mock<DefaultPackageManager[typeof packageMethod.installParsedSource]> {
		return spyOnMethod(manager[packageMethod.installParsedSource].bind(manager), (spy) => {
			manager[packageMethod.installParsedSource] = spy;
		});
	},
	refreshTemporaryGitSource(
		manager: DefaultPackageManager,
	): Mock<DefaultPackageManager[typeof packageMethod.refreshTemporaryGitSource]> {
		return spyOnMethod(manager[packageMethod.refreshTemporaryGitSource].bind(manager), (spy) => {
			manager[packageMethod.refreshTemporaryGitSource] = spy;
		});
	},
	runCommand(manager: DefaultPackageManager): Mock<DefaultPackageManager[typeof packageMethod.runCommand]> {
		return spyOnMethod(manager[packageMethod.runCommand].bind(manager), (spy) => {
			manager[packageMethod.runCommand] = spy;
		});
	},
	runCommandCapture(
		manager: DefaultPackageManager,
	): Mock<DefaultPackageManager[typeof packageMethod.runCommandCapture]> {
		return spyOnMethod(manager[packageMethod.runCommandCapture].bind(manager), (spy) => {
			manager[packageMethod.runCommandCapture] = spy;
		});
	},
	runCommandSync(manager: DefaultPackageManager): Mock<DefaultPackageManager[typeof packageMethod.runCommandSync]> {
		return spyOnMethod(manager[packageMethod.runCommandSync].bind(manager), (spy) => {
			manager[packageMethod.runCommandSync] = spy;
		});
	},
	runNpmCommand(manager: DefaultPackageManager): Mock<DefaultPackageManager[typeof packageMethod.runNpmCommand]> {
		return spyOnMethod(manager[packageMethod.runNpmCommand].bind(manager), (spy) => {
			manager[packageMethod.runNpmCommand] = spy;
		});
	},
	updateGit(manager: DefaultPackageManager): Mock<DefaultPackageManager[typeof packageMethod.updateGit]> {
		return spyOnMethod(manager[packageMethod.updateGit].bind(manager), (spy) => {
			manager[packageMethod.updateGit] = spy;
		});
	},
};
