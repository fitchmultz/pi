import type * as PackageManager from "./package-manager.ts";

export const loadPackageManager = (): Promise<typeof PackageManager> => import("./package-manager.ts");
