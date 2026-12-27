import type * as InteractiveMode from "../modes/interactive/interactive-mode.ts";

import type * as PackageCommands from "../package-manager-cli.ts";
import type * as WindowsUpdate from "../utils/windows-self-update.ts";
import type * as ModelList from "./list-models.ts";
import type * as ManagedInstall from "./managed-install.ts";
import type * as AuthCommand from "./run-auth.ts";
import type * as SessionPicker from "./session-picker.ts";
import type * as StartupUi from "./startup-ui.ts";

/** Keep command-only dependencies off the session startup path. */
export const loadAuthCommand = (): Promise<typeof AuthCommand> => import("./run-auth.ts");
export const loadManagedInstall = (): Promise<typeof ManagedInstall> => import("./managed-install.ts");
export type PackageCommand = "install" | "remove" | "update" | "list";

export function getPackageCommand(name: string | undefined): PackageCommand | undefined {
	if (name === "uninstall") {
		return "remove";
	}
	if (name === "install" || name === "remove" || name === "update" || name === "list") {
		return name;
	}
	return undefined;
}

export const loadPackageCommands = (): Promise<typeof PackageCommands> => import("../package-manager-cli.ts");
export const loadWindowsUpdate = (): Promise<typeof WindowsUpdate> => import("../utils/windows-self-update.ts");
export const loadSessionPicker = (): Promise<typeof SessionPicker> => import("./session-picker.ts");
export const loadStartupUi = (): Promise<typeof StartupUi> => import("./startup-ui.ts");
export const loadInteractiveMode = (): Promise<typeof InteractiveMode> =>
	import("../modes/interactive/interactive-mode.ts");
export const loadModelList = (): Promise<typeof ModelList> => import("./list-models.ts");
