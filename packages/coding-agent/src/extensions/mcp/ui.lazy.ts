import type * as McpUi from "./ui.ts";

export const loadMcpUi = (): Promise<typeof McpUi> => import("./ui.ts");
