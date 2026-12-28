// A browser can seek directly in an attachment. The signed path names a position in a conversation, never a
// storage address. Neither a successful open nor a previous range authorizes the next request.
import {
	type Ctx,
	checkValue,
	contribute,
	type FacetHost,
	forbidden,
	isChordError,
	obj,
	type PiRoamPrincipal,
	SessionId,
	type Static,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { abortWhenLost, Http, type HttpRequest, type HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { AgentConversation, type MediaAddress, MediaRef, SessionMedia } from "./contract.ts";
import { sessionsPlugin } from "./plugin.ts";
import { admitLetIn } from "./session-access.ts";

const PATH = sessionsPlugin.route("media");
const Target = obj({ session: SessionId, conversation: ConversationKey, ref: MediaRef });
type Target = Static<typeof Target>;

/** One canonical signed path per part. The signature covers the entire path, not query parameters. */
export function mediaPath({ session, conversation, ref }: Target): string {
	const position = ref.kind === "entry" ? `entry/${ref.entry}/${ref.message}` : `queued/${ref.item}`;
	return `${PATH}/${encodeURIComponent(session)}/${conversation}/${position}/${ref.part}`;
}

function validTarget(value: unknown): value is Target {
	return checkValue(Target, value) === undefined;
}

/** Serves signed addresses and their authenticated HTTP reads on the server. */
export function serveSessionMedia(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		SessionMedia,
		(where, _principal, _admitted, self) => {
			const signIns = self.get(SignIns, {});
			return {
				open: async (ref, ctx): Promise<MediaAddress> => {
					const caller = ctx.principal;
					if (caller?.kind !== "person" || caller.signIn === undefined) {
						throw forbidden("sessions: opening media needs a sign-in");
					}
					const feed = withTicks(await ctx.get(AgentConversation, where), "read");
					if (feed === undefined) {
						throw forbidden("sessions: no read access to this conversation");
					}
					const info = await feed.mediaInfo({ kind: "seek", ref }, ctx);
					if (info.state !== "present") {
						return { state: info.state, placeholder: info.placeholder };
					}
					const path = mediaPath({ ...where, ref });
					const { url } = await signIns.urlToken({ signIn: caller.signIn, path, lasts: "hour" }, ctx);
					return { state: "present", url };
				},
			};
		},
		{ admit: admitLetIn },
	);
	contribute(host, sessionsPlugin.id("media"), (self) => {
		self.contribute(Http, {
			routes: {
				[`GET ${PATH}/:session/:conversation/entry/:entry/:message/:part`]: { handler: stream },
				[`GET ${PATH}/:session/:conversation/queued/:item/:part`]: { handler: stream },
			},
		});
	});
}

/** Chord keeps the request's scope (including ctx.get holds) through the last pull or disconnect, answers HEAD,
 * handles byte ranges and disposition encoding, and sandboxes inline documents. */
async function stream(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
	const { session, conversation, entry, message, item, part } = request.params;
	const ref = Object.hasOwn(request.params, "item")
		? { kind: "queued", item: Number(item), part: Number(part) }
		: { kind: "entry", entry: Number(entry), message: Number(message), part: Number(part) };
	const target: unknown = { session, conversation, ref };
	if (!validTarget(target)) {
		return { kind: "error", status: 404 };
	}
	const lost = new AbortController();
	try {
		const feed = withTicks(
			await ctx.get(AgentConversation, { session: target.session, conversation: target.conversation }),
			"read",
		);
		if (feed === undefined) {
			return { kind: "error", status: 403 };
		}
		abortWhenLost(feed, "media", lost, ctx);
		const working = withAbortSignal(lost.signal, ctx);
		const info = await feed.mediaInfo({ kind: "seek", ref: target.ref }, working);
		working.abortSignal?.throwIfAborted();
		if (info.state !== "present") {
			return { kind: "error", status: 404 };
		}
		const pdf = info.kind === "document" && info.mimeType === "application/pdf";
		return {
			kind: "bytes",
			mime: info.mimeType,
			size: info.size,
			ranges: true,
			download:
				info.filename ??
				(info.kind === "image" ? `image.${info.mimeType.slice("image/".length).split("+")[0]}` : info.kind),
			...(pdf ? { inline: true as const } : {}),
			headers: {
				"Cache-Control": "private, no-store",
				"X-Content-Type-Options": "nosniff",
				...(pdf ? frameHeaders(request.framer) : {}),
			},
			// Chord pulls at most 256 KiB per read, matching the worker's MEDIA_CHUNK_BYTES limit.
			read: async (offset, length, readCtx) => {
				const pull = withAbortSignal(lost.signal, readCtx);
				pull.abortSignal?.throwIfAborted();
				const chunk = await feed.media({ ref: target.ref, offset, length }, pull);
				pull.abortSignal?.throwIfAborted();
				if (chunk.state !== "present") {
					throw new Error(chunk.placeholder);
				}
				return chunk.bytes;
			},
		};
	} catch (error) {
		if (lost.signal.aborted || isChordError(error, "forbidden")) {
			return { kind: "error", status: 403 };
		}
		if (isChordError(error, "invalid")) {
			return { kind: "error", status: 404 };
		}
		throw error;
	}
}

/** Like Files.page, admit the page itself and the relay's authenticated shell, never script on Pi's origin. */
function frameHeaders(framer: string | undefined): Record<string, string> {
	const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
	return framer === undefined
		? { "Content-Security-Policy": policy, "X-Frame-Options": "SAMEORIGIN" }
		: { "Content-Security-Policy": `${policy} ${framer}` };
}
