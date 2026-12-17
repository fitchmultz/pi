/** Keep command-only dependencies off the session startup path. */
export const loadAuthCommand = () => import("./run-auth.ts");
export const loadManagedInstall = () => import("./managed-install.ts");
export type PackageCommand = "install" | "remove" | "update" | "list";

export function getPackageCommand(name: string | undefined): PackageCommand | undefined {
	if (name === "uninstall") return "remove";
	if (name === "install" || name === "remove" || name === "update" || name === "list") return name;
	return undefined;
}

export const loadPackageCommands = () => import("../package-manager-cli.ts");
export const loadWindowsUpdate = () => import("../utils/windows-self-update.ts");
export const loadSessionPicker = () => import("./session-picker.ts");
export const loadStartupUi = () => import("./startup-ui.ts");
export const loadInteractiveMode = () => import("../modes/interactive/interactive-mode.ts");
export const loadModelList = () => import("./list-models.ts");
