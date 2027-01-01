import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { Connection, type Json } from "../src/connection.ts";
import { cancelJob, listJobs, removeJob } from "../src/jobs.ts";
import { daemon } from "./daemon.ts";

export const windows = process.platform === "win32";

/** Frame type matching docs/protocol.md. */
export const FRAME_REQUEST = 1;

interface Place {
	tmpdir: string;
	scopes: Set<string>;
	connections: Connection[];
}

export function newPlace(): Place {
	const tmp = mkdtempSync(windows ? join(tmpdir(), "pi-env-j-") : "/tmp/pi-env-j-");
	const place: Place = { tmpdir: tmp, scopes: new Set(), connections: [] };
	onTestFinished(async () => {
		const connection = daemonConnection(place);
		try {
			for (const scope of place.scopes) {
				const jobs = await listJobs(connection, scope).catch(() => []);
				for (const job of jobs) {
					if (job.state === "starting" || job.state === "running") {
						await cancelJob(connection, scope, job.id).catch(() => {});
					}
					await removeJob(connection, scope, job.id).catch(() => {});
				}
			}
		} finally {
			await Promise.all([connection, ...place.connections].map((entry) => entry.close()));
			rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
		}
	});
	return place;
}

function daemonConnection(place: Place): Connection {
	const command = windows
		? [process.execPath, join(import.meta.dirname, "with-tmpdir.ts"), place.tmpdir, daemon]
		: ["/usr/bin/env", `TMPDIR=${place.tmpdir}`, daemon];
	return new Connection({ command });
}

export function connectTo(place: Place): Connection {
	const connection = daemonConnection(place);
	place.connections.push(connection);
	return connection;
}

export function runtimeFolder(place: Place): string {
	const name = readdirSync(place.tmpdir).find((entry) => entry.startsWith("pi-env-"));
	if (name === undefined) {
		throw new Error(`no runtime folder in ${place.tmpdir}`);
	}
	return join(place.tmpdir, name);
}

export function node(script: string): string[] {
	return [process.execPath, "-e", script];
}

export function logFile(place: Place, name: string): string {
	return join(place.tmpdir, `${name}.log`);
}

export function trackScope(place: Place, scope: string): string {
	place.scopes.add(scope);
	return scope;
}

export function collector(): {
	onData: (bytes: Uint8Array, offset: number) => void;
	text: () => string;
	bytes: () => Buffer;
	offsets: number[];
	waitFor: (wanted: string) => Promise<void>;
} {
	const chunks: Buffer[] = [];
	const offsets: number[] = [];
	const waiting: { wanted: string; resolve: () => void }[] = [];
	const bytes = () => Buffer.concat(chunks);
	const text = () => bytes().toString("utf8");
	return {
		text,
		bytes,
		offsets,
		onData: (data, offset) => {
			chunks.push(Buffer.from(data));
			offsets.push(offset);
			for (const entry of waiting.splice(0)) {
				if (text().includes(entry.wanted)) {
					entry.resolve();
				} else {
					waiting.push(entry);
				}
			}
		},
		waitFor: (wanted) => {
			if (text().includes(wanted)) {
				return Promise.resolve();
			}
			return new Promise((resolve) => {
				waiting.push({ wanted, resolve });
			});
		},
	};
}

export async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
	for (let tries = 0; tries < 250; tries++) {
		const value = await read();
		if (done(value)) {
			return value;
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 20);
		});
	}
	throw new Error("timed out waiting for condition");
}

export function linuxProcessFields(pid: number): string[] | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat
			.slice(stat.lastIndexOf(")") + 1)
			.trim()
			.split(/\s+/);
	} catch {
		return undefined;
	}
}

export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	if (process.platform === "linux") {
		const fields = linuxProcessFields(pid);
		// The leader can exit while sibling threads still hold the claim and socket.
		if (fields === undefined || ((fields[0] === "Z" || fields[0] === "X") && fields[17] === "1")) {
			return false;
		}
	}
	return true;
}

interface ParsedMetadata {
	holder: number;
	pid: number | null;
	id: string;
	scope: string;
}

export function isJsonObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function findJobMetadata(place: Place, jobId: string): { path: string; metadata: ParsedMetadata } {
	const root = runtimeFolder(place);
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) {
			continue;
		}
		const scopePath = join(root, entry.name);
		for (const file of readdirSync(scopePath)) {
			if (!file.startsWith("j-") || !file.endsWith(".json")) {
				continue;
			}
			const full = join(scopePath, file);
			const parsed: unknown = JSON.parse(readFileSync(full, "utf8"));
			if (!isJsonObject(parsed)) {
				continue;
			}
			if (parsed.id !== jobId) {
				continue;
			}
			const holder = parsed.holder;
			const pid = parsed.pid;
			const scope = parsed.scope;
			if (typeof holder !== "number" || typeof scope !== "string") {
				throw new Error(`unexpected job metadata at ${full}`);
			}
			if (pid !== null && typeof pid !== "number") {
				throw new Error(`unexpected job pid in metadata at ${full}`);
			}
			return { path: full, metadata: { holder, pid, id: jobId, scope } };
		}
	}
	throw new Error(`metadata not found for job ${jobId}`);
}

export function encodeFrame(type: number, id: number, json: Json, payload: Uint8Array = new Uint8Array(0)): Buffer {
	const body = Buffer.from(JSON.stringify(json), "utf8");
	const out = Buffer.alloc(13 + body.length + payload.length);
	out.writeUInt32BE(9 + body.length + payload.length, 0);
	out.writeUInt8(type, 4);
	out.writeUInt32BE(id, 5);
	out.writeUInt32BE(body.length, 9);
	body.copy(out, 13);
	if (payload.length > 0) {
		out.set(payload, 13 + body.length);
	}
	return out;
}
