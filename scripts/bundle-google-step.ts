// Google's public Interactions namespace is indivisible to declaration bundlers. Expose its Step alias
// to the bundler in memory so only the replay schema reaches Node callers. The packed SDK check compares
// the result with the public Interactions.Step union, including its discriminants, on each SDK update.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { build } from "rolldown";
import { dts } from "rolldown-plugin-dts";

const sdk = dirname(createRequire(resolve("package.json")).resolve("@google/genai"));
const entry = resolve("google-step.d.ts");
const source = resolve("google-sdk.d.ts");

const { output } = await build({
	input: entry,
	write: false,
	platform: "node",
	external: ["@modelcontextprotocol/sdk/client/index.js", "google-auth-library"],
	plugins: [
		{
			name: "google-replay-step",
			resolveId(id) {
				if (id === entry) {
					return entry;
				}
				if (id === "google-sdk") {
					return source;
				}
				return null;
			},
			load(id) {
				if (id === entry) {
					return 'export type { Step } from "google-sdk";';
				}
				if (id === source) {
					return `${readFileSync(join(sdk, "node.d.ts"), "utf8")}\nexport type { Step };`;
				}
				return null;
			},
		},
		dts({ generator: "oxc", dtsOnly: true, tsconfig: false }),
	],
	output: { dir: "dist" },
});
const [step] = output;
if (output.length !== 1) {
	throw new Error("Expected one Google replay declaration bundle");
}
const notice = "// Modified by Pi: extracted replay types from @google/genai. Copyright Google LLC. Apache-2.0, see LICENSE.google.";
writeFileSync("dist/google-step.d.ts", `${notice}\n${step.code}\n`);
copyFileSync(join(sdk, "../../LICENSE"), "dist/LICENSE.google");
