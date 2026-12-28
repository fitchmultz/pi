// The process-Chromium test's plain script for a host that dies by SIGKILL (`test/browser.test.ts`): starts the
// auto-detected Chromium in its own TMPDIR, prints its profile, then stays alive for the test to kill.

import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browser } from "@earendil-works/pi-roam/v1/testing";

if (process.env.CHROMIUM_BIN !== undefined && process.env.CHROMIUM_BIN !== "") {
	throw new Error("owner-dies.ts must run an auto-detected Chromium, not a CHROMIUM_BIN wrapper");
}
const deadline = setTimeout(() => process.exit(0), 30_000);
process.stdin.once("end", () => {
	clearTimeout(deadline);
	process.exit(0);
});
process.stdin.resume();
const page = await Browser.start();
await page.evaluate("1 + 1");
const folder = (await readdir(tmpdir())).find((name) => name.startsWith("pi-roam-browser-"));
if (folder === undefined) {
	throw new Error("no Chromium profile in the host's temporary folder");
}
console.log(`ready ${JSON.stringify({ profile: join(tmpdir(), folder) })}`);
