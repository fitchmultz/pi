import type * as HtmlExport from "./export-html/index.ts";

/** RPC can export a transcript without loading its renderer at session startup. */
export const loadHtmlExport = (): Promise<typeof HtmlExport> => import("./export-html/index.ts");
