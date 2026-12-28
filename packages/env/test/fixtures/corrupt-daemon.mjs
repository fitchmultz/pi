import { Buffer } from "node:buffer";
import process from "node:process";

const [scenario, phase] = process.argv.slice(2);
const token = process.argv[process.argv.indexOf("--token") + 1];
process.stdout.write(`PI-ENV ${token}\n`);

/** @param {unknown} raw */
function isHelloRequest(raw) {
	return typeof raw === "object" && raw !== null && "op" in raw && raw.op === "hello";
}

/**
 * @param {boolean} hello
 * @param {boolean} corrupt
 */
function buildBody(hello, corrupt) {
	if (corrupt) {
		if (scenario === "invalid-json") {
			return Buffer.from("{");
		}
		if (scenario === "null-json") {
			return Buffer.from("null");
		}
		if (scenario === "array-json") {
			return Buffer.from("[]");
		}
	}
	const json = hello
		? {
				protocol: 1,
				version: "fixture",
				os: "linux",
				arch: "x86_64",
				home: "/home/fixture",
				tmpdir: "/tmp",
				separator: "/",
				cwd: "/home/fixture",
				driveCwds: {},
				pid: process.pid,
			}
		: { value: 42 };
	return Buffer.from(JSON.stringify(json));
}

/** @param {Buffer} frame */
function handleFrame(frame) {
	const id = frame.readUInt32BE(5);
	const jsonLength = frame.readUInt32BE(9);
	/** @type {unknown} */
	const request = JSON.parse(frame.subarray(13, 13 + jsonLength).toString("utf8"));
	const hello = isHelloRequest(request);
	const corrupt = scenario !== "valid" && (phase === "hello" ? hello : !hello);
	const body = buildBody(hello, corrupt);
	const payload = corrupt || hello ? Buffer.alloc(0) : Buffer.from([0, 255, 123]);
	const header = Buffer.alloc(13);
	header.writeUInt32BE(corrupt && scenario === "length-overrun" ? 9 : 9 + body.length + payload.length, 0);
	header.writeUInt8(2, 4);
	header.writeUInt32BE(id, 5);
	header.writeUInt32BE(body.length, 9);
	process.stdout.write(Buffer.concat([header, body, payload]));
}

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
		const length = buffer.readUInt32BE(0);
		handleFrame(buffer.subarray(0, 4 + length));
		buffer = buffer.subarray(4 + length);
	}
});
