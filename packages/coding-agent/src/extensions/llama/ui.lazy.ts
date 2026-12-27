import type * as LlamaUi from "./ui.ts";

export const loadLlamaUi = (): Promise<typeof LlamaUi> => import("./ui.ts");
