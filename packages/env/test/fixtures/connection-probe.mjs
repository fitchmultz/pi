import assert from "node:assert/strict";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Connection } from "../../src/connection.ts";

const scenario = process.argv.at(2);
const phase = process.argv.at(3);
assert.ok(scenario !== undefined && phase !== undefined, "Expected a scenario and phase");
const daemon = fileURLToPath(new URL("./corrupt-daemon.mjs", import.meta.url));
const connection = new Connection({ command: [process.execPath, daemon, scenario, phase] });
try {
	if (phase === "hello") {
		const info = await connection.info();
		console.log(JSON.stringify({ status: "accepted", protocol: info.protocol }));
	} else {
		const result = await connection.request("probe", {});
		console.log(JSON.stringify({ status: "accepted", json: result.json, payload: [...result.payload] }));
	}
} catch (error) {
	const name = error instanceof Error ? error.name : undefined;
	const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
	console.log(JSON.stringify({ status: "rejected", name, code }));
} finally {
	await connection.close();
}
