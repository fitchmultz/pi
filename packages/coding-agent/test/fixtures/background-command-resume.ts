// Resumes the session journal in argv[2] with the background-command extension and prints "ready".
// Once the stop file in argv[3] exists and no background work remains, print the provider call
// count as JSON and exit.
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import lockfile from "proper-lockfile";
import { SessionManager } from "../../src/core/session-manager.ts";
import backgroundCommand from "../../src/extensions/background-command/index.ts";
import { backgroundCommandDirectory } from "../../src/extensions/background-command/jobs.ts";
import { createHarness } from "../suite/harness.ts";

const h = await createHarness({
	sessionManager: SessionManager.open(process.argv[2]),
	extensionFactories: [backgroundCommand],
	settings: { compaction: { enabled: false } },
});
h.setResponses([fauxAssistantMessage("Completion consumed")]);
await h.session.bindExtensions({ mode: "rpc" });
// Allow the extension's bind-time reconcile to install its watches before the launcher starts.
await new Promise<void>((resolve) => {
	setImmediate(resolve);
});
console.log("ready");
while (!existsSync(process.argv[3])) {
	await delay(25);
}
const jobs = backgroundCommandDirectory(h.sessionManager);
// With no lease held, empty work means this process has observed the journal receipt. With a
// lease held by the other process, work can be empty just because that process owns delivery.
while (lockfile.checkSync(jobs, { realpath: false }) || (await h.session.getBackgroundWork()).length > 0) {
	await delay(25);
}
await h.session.waitForIdle();
console.log(JSON.stringify({ calls: h.faux.state.callCount }));
await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
h.cleanup();
