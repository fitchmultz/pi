// The upload route (single PUT or a sequence of chunks): a file landed whole in a folder; for a
// person with Read alone only at the address `Files.attach` answered them (its slot, `AttachSlots`: a new name in the
// place's uploads folder, used up by its landing), 403 anywhere else, whatever signs the request in (a bearer, a
// cookie, a URL token): Read never lands over a file, and two attachments land as two files.
// The body goes into a temp file in the target's folder, is renamed onto the target, then the folder is flushed. The
// rename is the point of no return: before it, a loss of the hold (checked between chunks; an append under way is not
// cut), a body cut short or any failure removes the temp file and lands nothing; after it the file has landed, and a
// failing flush is reported, never refused. A machine lost mid-upload can't remove its temp file: the failed removal is
// reported. Someone who replaced the temp file meanwhile loses it: a residual race, as whoever can do it has a shell
// there.

import { randomBytes } from "node:crypto";
import {
	awaitWithContext,
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	contribute,
	type FacetHost,
	isChordError,
	lastName,
	type PersonId,
	type PiRoamPrincipal,
	parentPath,
	type Reference,
	reportError,
	uuidv7,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { Http, type HttpRequest, type HttpResponse, Things } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections, type MachineHost, type MachineKeep } from "@earendil-works/pi-roam/v1/server/environments";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { AttachSlots } from "./attach-slots.ts";
import { inFolders } from "./contract.server.ts";
import { FILES_UPLOAD_MAX } from "./contract.ts";
import { FileChanges } from "./folder-listing.ts";
import {
	CHUNK_SIZE,
	COMPLETE_PARAM,
	MAX_CHUNK_BYTES,
	OFFSET_PARAM,
	SLOT_PARAM,
	UPLOAD_PARAM,
	UPLOAD_PATH,
} from "./own.ts";
import { joined, must, placedIn } from "./places.ts";
import { filesPlugin } from "./plugin.ts";
import { startTransfer, type Transfer } from "./transfer.ts";

const CONTINUE_PATH = `${UPLOAD_PATH}/continue`;

/** Serves the upload route on `host`. */
export function serveUpload(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, filesPlugin.id("upload"), (self) => {
		const things = self.get(Things, {});
		const keep = self.registry(MachineConnections);
		const chunks = new ChunkedUploads();
		self.open(
			async () => chunks,
			(opened) => opened.close(),
		);
		const chunked = (request: HttpRequest, ctx: Ctx) => chunks.handle(request, things, keep.value, ctx);
		self.contribute(Http, {
			routes: {
				[`PUT ${UPLOAD_PATH}/:workspace/:machine/*`]: {
					handler: (request, ctx) =>
						request.query.has(UPLOAD_PARAM) ? chunked(request, ctx) : upload(request, things, keep.value, ctx),
				},
				[`POST ${UPLOAD_PATH}/:workspace/:machine/*`]: { handler: chunked },
				[`DELETE ${UPLOAD_PATH}/:workspace/:machine/*`]: { handler: chunked },
				[`PUT ${CONTINUE_PATH}/:continuation`]: { handler: chunked },
				[`POST ${CONTINUE_PATH}/:continuation`]: { handler: chunked },
				[`DELETE ${CONTINUE_PATH}/:continuation`]: { handler: chunked },
			},
		});
	});
}

/** The answer to an upload `request`: landed (200), 400 for a malformed query, 403 when Files refuses or goes. */
async function upload(
	request: HttpRequest,
	things: Reference<typeof Things>,
	keep: MachineKeep,
	ctx: Ctx,
): Promise<HttpResponse> {
	const started = await startTransfer(request.params, things, keep, ctx);
	if (started.kind === "refused") return started.response;
	const { at, machine, access, path, lost, working, release } = started.transfer;
	// The address names the new file: its folder and its name (the router refuses `.`, `..` and `/` in a name). A full
	// path (`startTransfer` checked it) has a folder; a root has no name to make.
	const folder = parentPath(path)!;
	const name = lastName(path);
	if (name === "") {
		release();
		return { kind: "error", status: 400 };
	}
	try {
		const target = await placedIn(at, folder, name, working);
		const secret = request.query.get(SLOT_PARAM) ?? "";
		if (access.kind === "read" && !(await slotTaken(machine, target.path, secret, ctx))) {
			return { kind: "error", status: 403 };
		}
		await land(at, target, request.body(FILES_UPLOAD_MAX), lost, working);
		await told(machine, target, ctx);
		return { kind: "json", value: {} };
	} catch (error) {
		if (ctx.abortSignal?.aborted) return { kind: "error", status: 400 };
		if (lost.aborted) return { kind: "error", status: 403 };
		if (isChordError(error) && error.code === "invalid") return { kind: "error", status: 404 };
		// A body past the limit or cut short is the request's own answer (413, 400).
		throw error;
	} finally {
		release();
	}
}

/**
 * Tells `machine`'s `FileChanges` of a landing at `target`, so its folder's listings and the file's shown views read it
 * again. The file has landed whatever this does: a failure is reported, never the upload's.
 */
async function told(
	machine: MachineId,
	target: { readonly folder: string; readonly path: string },
	ctx: Ctx,
): Promise<void> {
	try {
		const changes = await ctx.get(FileChanges, { machine });
		try {
			await changes.tell({ path: target.path, folder: target.folder }, ctx);
		} finally {
			changes.release();
		}
	} catch (error) {
		reportError(`files: a landing at ${target.path} was not told to its readers`, error, BACKGROUND_CONTEXT);
	}
}

/**
 * Whether the person `ctx` acts as may land at `path` on `machine` with Read alone: `Files.attach` answered them that
 * address, whose `secret` the request carries (its slot, used up now).
 */
async function slotTaken(
	machine: MachineId,
	path: string,
	secret: string,
	ctx: Ctx,
	canTake?: () => boolean,
): Promise<boolean> {
	// Pi Roam's server signs requests in as its principals only.
	const person = ctx.principal as PiRoamPrincipal | undefined;
	// `Files` let only a person in (the transfer holds it as the request's principal).
	if (person?.kind !== "person") return false;
	const slots = await ctx.get(AttachSlots, {});
	try {
		if (canTake?.() === false) return false;
		return await slots.take({ machine, path, person: person.person, secret }, ctx);
	} finally {
		slots.release();
	}
}

/**
 * Lands `body` as `target.path` in its folder on `at`, in `working` (cut by `lost`, the loss of the hold): through a
 * temp file beside it, renamed onto it once all of it came. Rejects before the rename, having removed the temp file (a
 * failed removal reported); resolves once the rename succeeded, the folder's flush done or its failure reported.
 */
export async function land(
	at: MachineHost,
	target: { readonly folder: string; readonly path: string },
	body: AsyncIterable<Uint8Array>,
	lost: AbortSignal,
	working: Context,
): Promise<void> {
	const temp = temporary(target);
	try {
		must(await at.env.writeFile(temp, new Uint8Array(), working));
		await appendBody(at.env, temp, body, withAbortSignal(lost, working));
		must(await at.env.flushFile(temp, working));
		lost.throwIfAborted();
		must(await at.env.renameFile(temp, target.path, working));
	} catch (error) {
		// Past the request's scope: a cut request still removes what it wrote.
		const removed = await at.env.remove(temp, { force: true }, BACKGROUND_CONTEXT);
		if (!removed.ok)
			reportError(`files: an upload's temp file ${temp} was not removed`, removed.error, BACKGROUND_CONTEXT);
		throw error;
	}
	// Landed: the flush runs past the request's cancellation, and its failure refuses nothing.
	await flushedFolder(at.env, target.folder);
}

async function flushedFolder(env: MachineHost["env"], folder: string): Promise<void> {
	const flushed = await env.flushDir(folder, BACKGROUND_CONTEXT);
	if (!flushed.ok)
		reportError(`files: ${folder} was not flushed after an upload landed`, flushed.error, BACKGROUND_CONTEXT);
}

type UploadTarget = { readonly folder: string; readonly path: string };
type UploadOwner = {
	readonly person: PersonId;
	readonly workspace: WorkspaceId;
	readonly machine: MachineId;
	readonly target: UploadTarget;
	readonly params: HttpRequest["params"];
	readonly requestPath: string;
};
type UploadSession = UploadOwner & {
	readonly id: string;
	readonly accessKind: Transfer["access"]["kind"];
	readonly temp: string;
	readonly totalSize: number;
	readonly abort: AbortController;
	env: MachineHost["env"];
	offset: number;
	dirty: boolean;
	queue: Promise<void>;
	timer?: ReturnType<typeof setTimeout>;
	cleanup?: Promise<void>;
	chunk?: AbortController;
};
type Chunk = {
	readonly offset: number;
	readonly length: number | undefined;
	readonly limit: number;
	readonly abort: AbortController;
};

const IDLE_MS = 10 * 60 * 1000;
const COMPLETED_MS = 5 * 60 * 1000;
const EMPTY = { kind: "json", value: {} } as const;

/**
 * One facet's uploads and short-lived completion receipts. Only the queued request changes a session's committed
 * offset or renames its temp file. Cancellation stops more work immediately, but removal waits for that queue.
 */
export class ChunkedUploads {
	readonly #active = new Map<string, UploadSession>();
	readonly #completed = new Map<string, { owner: UploadOwner; timer: ReturnType<typeof setTimeout> }>();
	#closed = false;

	async close(): Promise<void> {
		this.#closed = true;
		for (const { timer } of this.#completed.values()) clearTimeout(timer);
		this.#completed.clear();
		await Promise.all(Array.from(this.#active.values(), (session) => this.#stop(session)));
	}

	async handle(
		request: HttpRequest,
		things: Reference<typeof Things>,
		keep: MachineKeep,
		ctx: Ctx,
	): Promise<HttpResponse> {
		const id = request.query.get(UPLOAD_PARAM);
		const continuation = request.params.continuation;
		if (continuation !== undefined && continuation !== id) return { kind: "error", status: 403 };
		const starting = request.method === "POST" && id === null;
		const completing = request.method === "POST" && request.query.get(COMPLETE_PARAM) === "1";
		const chunking = request.method === "PUT";
		const offset = chunking ? integer(request.query.get(OFFSET_PARAM)) : undefined;
		let size: number | undefined;
		if (starting) {
			const value = await request.json();
			const asked = value !== null && typeof value === "object" && !Array.isArray(value) ? value.size : undefined;
			if (typeof asked !== "number" || asked < 0 || !Number.isInteger(asked)) return { kind: "error", status: 400 };
			if (asked > FILES_UPLOAD_MAX) return { kind: "error", status: 413 };
			size = asked;
		} else if (
			id === null ||
			!/^[a-f0-9]{32}$/.test(id) ||
			(chunking && offset === undefined) ||
			(request.method === "POST" && !completing)
		) {
			return { kind: "error", status: 400 };
		}
		const principal = ctx.principal as PiRoamPrincipal | undefined;
		if (principal?.kind !== "person") return { kind: "error", status: 403 };
		let params = request.params;
		if (continuation !== undefined) {
			// The sign-in token authenticates this one continuation path; only live state grants write access.
			const owner = this.#active.get(continuation) ?? this.#completed.get(continuation)?.owner;
			if (owner === undefined) return request.method === "DELETE" ? EMPTY : { kind: "error", status: 404 };
			if (owner.person !== principal.person) return { kind: "error", status: 403 };
			params = owner.params;
		}
		const started = await startTransfer(params, things, keep, ctx);
		if (started.kind === "refused") {
			const session = id === null ? undefined : this.#active.get(id);
			// A revoked caller cannot place the target anymore. Match the address that started it before cleaning up.
			if (
				started.response.kind === "error" &&
				started.response.status === 403 &&
				session?.person === principal.person &&
				(continuation !== undefined || session.requestPath === request.path)
			)
				await this.#stop(session);
			return started.response;
		}
		const transfer = started.transfer;
		const { at, machine, workspace, path, lost, working, release } = transfer;
		try {
			const name = lastName(path);
			if (name === "") return { kind: "error", status: 400 };
			const target = await placedIn(at, parentPath(path)!, name, working);
			const owner = { person: principal.person, workspace, machine, target, params, requestPath: request.path };
			if (id === null) return await this.#start(owner, transfer, size!, request, principal, ctx);
			const session = this.#active.get(id);
			if (session === undefined) {
				const completed = this.#completed.get(id);
				if (completing && completed !== undefined)
					return sameOwner(completed.owner, owner) ? EMPTY : { kind: "error", status: 403 };
				return request.method === "DELETE" ? EMPTY : { kind: "error", status: 404 };
			}
			if (!sameOwner(session, owner)) return { kind: "error", status: 403 };
			if (request.method === "DELETE") {
				session.env = at.env;
				await this.#stop(session);
				return EMPTY;
			}
			if (session.abort.signal.aborted) return { kind: "error", status: 404 };
			const { access } = transfer;
			if (access.kind === "read" && (session.accessKind !== "read" || !inFolders(access.folders, target.path))) {
				await this.#stop(session);
				return { kind: "error", status: 403 };
			}
			let chunk: Chunk | undefined;
			if (offset !== undefined) {
				const header = request.headers.get("content-length");
				const length = integer(header);
				if (header !== null && length === undefined) return { kind: "error", status: 400 };
				if (length !== undefined && (offset + length > session.totalSize || offset + length > FILES_UPLOAD_MAX))
					return { kind: "error", status: 413 };
				if (offset !== session.offset) {
					const duplicate = offset < session.offset && length !== undefined && offset + length <= session.offset;
					if (duplicate) this.#refresh(session);
					return { kind: "json", status: duplicate ? 200 : 409, value: { offset: session.offset } };
				}
				const limit = Math.min(MAX_CHUNK_BYTES, session.totalSize - offset);
				if (length !== undefined && length > limit) return { kind: "error", status: 413 };
				const abort = new AbortController();
				// A retry at the current offset replaces any reader for that offset. The queue still waits for its writes.
				session.chunk?.abort();
				session.chunk = abort;
				chunk = { offset, length, limit, abort };
			}
			try {
				const response = await queued<HttpResponse>(session, async () => {
					if (session.abort.signal.aborted) return { kind: "error", status: 404 };
					if (this.#active.get(id) !== session)
						return completing && this.#completed.has(id) ? EMPTY : { kind: "error", status: 404 };
					const sessionContext = withAbortSignal(session.abort.signal, working);
					const context =
						chunk === undefined ? sessionContext : withAbortSignal(chunk.abort.signal, sessionContext);
					try {
						context.abortSignal?.throwIfAborted();
						session.env = at.env;
						return chunk === undefined
							? await this.#complete(session, context, ctx)
							: await this.#chunk(session, request, chunk, context);
					} catch (error) {
						if (lost.aborted && ctx.abortSignal?.aborted !== true) {
							void this.#stop(session);
							return { kind: "error", status: 403 };
						}
						if (session.abort.signal.aborted) return { kind: "error", status: 404 };
						if (chunk?.abort.signal.aborted)
							return { kind: "json", status: 409, value: { offset: session.offset } };
						throw error;
					}
				});
				await session.cleanup;
				return response;
			} finally {
				if (chunk !== undefined && session.chunk === chunk.abort) delete session.chunk;
			}
		} catch (error) {
			if (ctx.abortSignal?.aborted) return { kind: "error", status: 400 };
			if (lost.aborted) return { kind: "error", status: 403 };
			if (isChordError(error) && error.code === "invalid") return { kind: "error", status: 404 };
			throw error;
		} finally {
			release();
		}
	}

	async #start(
		owner: UploadOwner,
		{ at, access, working }: Transfer,
		totalSize: number,
		request: HttpRequest,
		principal: Extract<PiRoamPrincipal, { kind: "person" }>,
		ctx: Ctx,
	): Promise<HttpResponse> {
		if (this.#closed) return { kind: "error", status: 503 };
		const { machine, target } = owner;
		if (access.kind === "read") {
			if (!inFolders(access.folders, target.path) || !(await absent(at.env, target.path, working)))
				return { kind: "error", status: 403 };
			if (this.#closed) return { kind: "error", status: 503 };
			const secret = request.query.get(SLOT_PARAM) ?? "";
			const taken = await slotTaken(machine, target.path, secret, ctx, () => !this.#closed);
			if (this.#closed) return { kind: "error", status: 503 };
			if (!taken) return { kind: "error", status: 403 };
		}
		const id = randomBytes(16).toString("hex");
		const session: UploadSession = {
			...owner,
			id,
			accessKind: access.kind,
			temp: temporary(target),
			env: at.env,
			totalSize,
			offset: 0,
			dirty: false,
			abort: new AbortController(),
			queue: Promise.resolve(),
		};
		this.#active.set(id, session);
		try {
			const url = await queued(session, async () => {
				const context = withAbortSignal(session.abort.signal, working);
				must(await at.env.writeFile(session.temp, new Uint8Array(), context));
				if (principal.signIn === undefined) return undefined;
				const signIns = await ctx.get(SignIns, {});
				// The day token cannot authenticate on the legacy PUT path or on another upload's continuation.
				return (
					await signIns.urlToken(
						{ signIn: principal.signIn, path: `${CONTINUE_PATH}/${id}`, lasts: "day" },
						context,
					)
				).url;
			});
			session.abort.signal.throwIfAborted();
			working.abortSignal?.throwIfAborted();
			this.#refresh(session);
			return {
				kind: "json",
				value: {
					uploadId: id,
					...(url === undefined ? {} : { url }),
					chunkSize: CHUNK_SIZE,
					maxChunkBytes: MAX_CHUNK_BYTES,
					offset: 0,
				},
			};
		} catch (error) {
			await this.#stop(session);
			throw error;
		}
	}

	async #chunk(session: UploadSession, request: HttpRequest, chunk: Chunk, context: Context): Promise<HttpResponse> {
		if (session.dirty && !(await this.#recover(session, context))) return { kind: "error", status: 410 };
		session.dirty = true;
		const written = await appendBody(session.env, session.temp, request.body(chunk.limit), context, () =>
			this.#refresh(session),
		);
		if (chunk.length !== undefined && written !== chunk.length) return { kind: "error", status: 400 };
		session.offset = chunk.offset + written;
		session.dirty = false;
		this.#refresh(session);
		return { kind: "json", value: { offset: session.offset } };
	}

	async #complete(session: UploadSession, context: Context, ctx: Ctx): Promise<HttpResponse> {
		const { id, env, temp, target, totalSize, offset, machine } = session;
		if (offset !== totalSize) return { kind: "json", status: 409, value: { offset } };
		if (session.dirty && !(await this.#recover(session, context))) return { kind: "error", status: 410 };
		if (!(await hasSize(env, temp, totalSize, context))) {
			context.abortSignal?.throwIfAborted();
			void this.#stop(session);
			return { kind: "error", status: 410 };
		}
		if (session.accessKind === "read" && !(await absent(env, target.path, context))) {
			context.abortSignal?.throwIfAborted();
			void this.#stop(session);
			return { kind: "error", status: 403 };
		}
		must(await env.flushFile(temp, context));
		context.abortSignal?.throwIfAborted();
		must(await env.renameFile(temp, target.path, context));
		clearTimeout(session.timer);
		this.#active.delete(id);
		if (!this.#closed) {
			const { person, workspace, params, requestPath } = session;
			const timer = setTimeout(() => this.#completed.delete(id), COMPLETED_MS);
			this.#completed.set(id, { owner: { person, workspace, machine, target, params, requestPath }, timer });
		}
		await flushedFolder(env, target.folder);
		await told(machine, target, ctx);
		return EMPTY;
	}

	/** Discard an unacknowledged suffix; a caller never appends to a file whose length cannot be confirmed. */
	async #recover(session: UploadSession, context: Context): Promise<boolean> {
		const { env, temp, offset } = session;
		const truncated = await env.truncateFile(temp, offset, context);
		if (truncated.ok && (await hasSize(env, temp, offset, context))) return true;
		context.abortSignal?.throwIfAborted();
		void this.#stop(session);
		return false;
	}

	#refresh(session: UploadSession): void {
		if (session.timer === undefined) session.timer = setTimeout(() => void this.#stop(session), IDLE_MS);
		else session.timer.refresh();
	}

	#stop(session: UploadSession): Promise<void> {
		if (session.cleanup !== undefined) return session.cleanup;
		session.abort.abort();
		clearTimeout(session.timer);
		session.cleanup = session.queue.then(async () => {
			if (this.#active.get(session.id) !== session) return; // Already renamed.
			const { env, temp } = session;
			try {
				const removed = await env.remove(temp, { force: true }, BACKGROUND_CONTEXT);
				if (!removed.ok) throw removed.error;
			} catch (error) {
				reportError(`files: an upload's temp file ${temp} was not removed`, error, BACKGROUND_CONTEXT);
			} finally {
				this.#active.delete(session.id);
			}
		});
		return session.cleanup;
	}
}

function queued<T>(session: UploadSession, action: () => Promise<T>): Promise<T> {
	const next = session.queue.then(action);
	session.queue = next.then(
		() => {},
		() => {},
	);
	return next;
}

function sameOwner(a: UploadOwner, b: UploadOwner): boolean {
	return (
		a.person === b.person && a.workspace === b.workspace && a.machine === b.machine && a.target.path === b.target.path
	);
}

function integer(text: string | null): number | undefined {
	if (text === null || !/^\d+$/.test(text)) return undefined;
	const value = Number(text);
	return Number.isSafeInteger(value) ? value : undefined;
}

async function absent(env: MachineHost["env"], path: string, context: Context): Promise<boolean> {
	const info = await env.fileInfo(path, context);
	return !info.ok && info.error.code === "not_found";
}

async function hasSize(env: MachineHost["env"], path: string, size: number, context: Context): Promise<boolean> {
	const info = await env.fileInfo(path, context);
	return info.ok && info.value.kind === "file" && info.value.size === size;
}

function temporary(target: UploadTarget): string {
	// A fixed length, whatever the target's name: any name up to the machine's longest fits.
	return joined(target.folder, `.pi-roam-upload-${uuidv7()}`);
}

/**
 * Coalesce network pieces before handing them to the environment, so an SSH append can fill its write pipeline.
 * Only reads race cancellation: removal must still wait for an append that's already in flight to finish.
 */
async function appendBody(
	env: MachineHost["env"],
	temp: string,
	body: AsyncIterable<Uint8Array>,
	context: Context,
	onRead?: () => void,
): Promise<number> {
	const reader = body[Symbol.asyncIterator]();
	const buffer = new Uint8Array(2 * 1024 * 1024);
	let used = 0;
	let written = 0;
	let done = false;
	try {
		for (;;) {
			context.abortSignal?.throwIfAborted();
			const next = await awaitWithContext(Promise.resolve(reader.next()), context);
			context.abortSignal?.throwIfAborted();
			if (next.done) {
				done = true;
				break;
			}
			const chunk = next.value;
			if (chunk.byteLength > 0) onRead?.();
			for (let offset = 0; offset < chunk.byteLength; ) {
				const length = Math.min(buffer.length - used, chunk.byteLength - offset);
				buffer.set(chunk.subarray(offset, offset + length), used);
				used += length;
				offset += length;
				if (used === buffer.length) {
					context.abortSignal?.throwIfAborted();
					must(await env.appendFile(temp, buffer, context));
					written += used;
					used = 0;
				}
			}
		}
		if (used > 0) must(await env.appendFile(temp, buffer.subarray(0, used), context));
		context.abortSignal?.throwIfAborted();
		return written + used;
	} finally {
		// A pending read can hold the iterator until the HTTP response closes its unread body.
		if (!done) void Promise.resolve(reader.return?.()).catch(() => {});
	}
}
