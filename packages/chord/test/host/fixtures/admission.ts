// Shared admission fixtures: an access policy, its admitted document, and the document it serves.

import { awaitWithContext, BACKGROUND_CONTEXT as context } from "../../../src/context/index.ts";
import {
	type Contract,
	evolve,
	int,
	local,
	map,
	method,
	obj,
	oneOf,
	remote,
	str,
} from "../../../src/contracts/index.ts";
import { chordErrorFromJson } from "../../../src/data/errors.ts";
import { broken, ChordError } from "../../../src/data/index.ts";
import { defineDocument } from "../../../src/documents/index.ts";
import {
	type Admit,
	allow,
	type Ctx,
	createHost,
	defineFacet,
	deny,
	type Facet,
	type Host,
	type HostError,
	type RefState,
	type ReloadReport,
	type Self,
} from "../../../src/host/index.ts";
import { defineJob } from "../../../src/jobs/index.ts";
import { constant } from "../../../src/state/index.ts";
import { defineTable } from "../../../src/store/table.ts";
import { Server, type TestPrincipal } from "../../support.ts";

const Modes = defineDocument("modes", {
	schema: obj({ modes: map(str()) }),
	version: 1,
	initial: (): { modes: Record<string, string> } => ({ modes: {} }),
});

/** Who may do what, by principal kind: the store the admissions read. `throw` makes its reader's derive throw. */
export const Access = local("test.access", {
	version: 1,
	params: {},
	members: { modes: map(str()), set: method(obj({ who: str(), mode: str() })) },
});

/** `Access` with one more member: version 1's consumers bind it only through `accepts`. */
export const AccessV2 = evolve(Access, (e) => e.addState("extra", str()));

/** A per-document source of the admission, with params: it ends with its last reference. */
export const Share = local("test.share", { version: 1, params: { id: str() }, members: { open: str() } });

/** A type nobody serves. */
export const Missing = local("test.missing", { version: 1, params: {}, members: { n: int() } });

const Mode = obj({ mode: oneOf("read", "write") });

/** The admitted type: everyone admitted reads its text; the admitted mode `write` grants `write`. */
export const Doc = remote("test.doc", {
	version: 1,
	params: { id: str() },
	hostAddress: () => Server(),
	admission: Mode,
	state: { text: str() },
	methods: { write: method(str(), str()) },
	ticks: { writer: { gives: ["write"] } },
});

/** How a document's reference was admitted: `writer` granted (it gives `write`), `reader` live without, else `undefined`. */
export function role(doc: {
	readonly granted: ReadonlySet<string>;
	readonly state: { readonly value: { readonly kind: string } };
}): "writer" | "reader" | undefined {
	if (doc.granted.has("write")) {
		return "writer";
	}
	return doc.state.value.kind === "live" ? "reader" : undefined;
}

/** A consumer of a document on the same host: a derive over its text. */
export const Panel = local("test.panel", { version: 1, params: { id: str() }, members: { shout: str() } });

const Text = defineDocument("text", { schema: obj({ text: str() }), version: 1, initial: () => ({ text: "t" }) });

/** The job an admitted factory tries to declare. */
export const Work = defineJob("test.work", { version: 1, args: obj({}), result: int() });

const Log = defineTable("log", { version: 1, columns: { line: str() }, key: ["line"] });

/** A persisted log on the host: `append` commits one row. */
export const Journal = local("test.journal", {
	version: 1,
	params: {},
	members: { append: method(str()), has: method(str(), int()) },
});

/** What a served `Access` does besides keeping the modes. */
type AccessCode = {
	/** A native that opens once this resolves: a reload's successor stays `loading` meanwhile. */
	readonly opened?: Promise<void>;
	/** Declares a type nobody serves: the attempt parks `failed { waiting }`. */
	readonly needsMissing?: boolean;
	/** Its native's open fails `broken` while the flag says so. */
	readonly broken?: { on: boolean };
	/** The factory's `self`, for `failLive`. */
	readonly selves?: Self<TestPrincipal>[];
};

/** A facet serving `Access` (as `contract`). */
export function accessFacet(
	code: AccessCode = {},
	contract: typeof Access | typeof AccessV2 = Access,
	accepts?: object,
): Facet<TestPrincipal> {
	return defineFacet<TestPrincipal>((facet) => {
		// The test varies the declared runtime compatibility for two versions of the same store.
		Reflect.apply(facet.serve.bind(facet), facet, [
			contract,
			(_: unknown, self: Self<TestPrincipal>) => {
				code.selves?.push(self);
				const state = self.document(Modes);
				if (code.opened !== undefined || code.broken !== undefined) {
					self.open(
						async () => {
							if (code.broken?.on === true) {
								throw broken(new Error("access is broken"));
							}
							await code.opened;
						},
						() => {},
					);
				}
				if (code.needsMissing === true) {
					self.get(Missing, {});
				}
				return {
					modes: self.derive([state], ([s]) => s.modes),
					...(contract === AccessV2 ? { extra: constant("x") } : {}),
					set: async ({ who, mode }: { who: string; mode: string }, ctx: Ctx<TestPrincipal>) => {
						await state.change((draft) => {
							draft.modes[who] = mode;
						}, ctx);
						return null;
					},
				};
			},
			accepts === undefined ? {} : { accepts },
		]);
	});
}

/** What a mode means to the admission. */
function decide(mode: string | undefined) {
	if (mode === "throw") {
		throw new Error("the rule threw");
	}
	if (mode === "read") {
		return allow({ mode });
	}
	return mode === "write" ? allow({ mode, granted: ["writer"] }) : deny("no access");
}

/** The admission of `Doc`: the caller's mode in `Access`; with `share`, its per-document source too. */
export function admitBy(share = false): Admit<typeof Doc, TestPrincipal> {
	return ({ id }, principal, self) => {
		const modes = self.get(Access, {}).modes;
		if (!share) {
			return self.derive([modes], ([all]) => decide(all[principal.kind]));
		}
		const open = self.get(Share, { id }).open;
		return self.derive([modes, open], ([all]) => decide(all[principal.kind]));
	};
}

/** What a served `Doc` does. */
export type DocCode = {
	/** Its factory's runs, `id:mode`. */
	readonly built: string[];
	/** What `write` waits for. */
	readonly gate?: Promise<void>;
	/** A native that opens once this resolves; its opens and closes are logged in `natives`. */
	readonly opened?: Promise<void>;
	readonly natives?: string[];
	/** What the native's close waits for. */
	readonly closing?: Promise<void>;
	readonly linger?: number;
	readonly admit?: Admit<typeof Doc, TestPrincipal>;
	/** A declaration only the factory makes (a job: refused; a throw). */
	readonly declare?: (self: Self<TestPrincipal>, mode: string) => void;
	/** What `write` does before it answers. */
	readonly write?: (text: string, self: Self<TestPrincipal>) => Promise<void>;
	/** What `write` does after its own change, before it answers, under its call's `ctx`. */
	readonly after?: (ctx: Ctx<TestPrincipal>) => Promise<unknown>;
};

/** A facet serving `Doc` (as `contract`) and `Share`, `Panel` and `Journal`. */
export function docFacet(
	code: DocCode,
	contract: Contract & Pick<typeof Doc, "name" | "kind"> = Doc,
	shares: string[] = [],
): Facet<TestPrincipal> {
	return defineFacet<TestPrincipal>((facet) => {
		// All three versions use the same fixture factory; reload validates the declared shape.
		Reflect.apply(facet.serve.bind(facet), facet, [
			contract,
			(
				{ id }: { id: string },
				_principal: TestPrincipal,
				admitted: { mode: "read" | "write" },
				self: Self<TestPrincipal>,
			) => {
				code.built.push(`${id}:${admitted.mode}`);
				code.declare?.(self, admitted.mode);
				const text = self.document(Text);
				if (code.opened !== undefined) {
					self.open(
						async () => {
							await code.opened;
							code.natives?.push("open");
						},
						async () => {
							await code.closing;
							code.natives?.push("close");
						},
					);
				}
				const shown = self.derive([text], ([t]) => t.text);
				const write = async (next: string, ctx: Ctx<TestPrincipal>) => {
					// As a handler waits: its caller's cancellation and its attempt's seal end the wait.
					await awaitWithContext(code.gate ?? Promise.resolve(), ctx);
					await code.write?.(next, self);
					await text.change((draft) => {
						draft.text = next;
					}, ctx);
					await code.after?.(ctx);
					return `${admitted.mode}:${next}`;
				};
				return { text: shown, write };
			},
			{ admit: code.admit ?? admitBy(), linger: code.linger },
		]);
		facet.serve(Share, ({ id }) => {
			shares.push(id);
			return { open: constant("yes") };
		});
		facet.serve(Panel, ({ id }, self) => {
			const doc = self.get(Doc, { id });
			return { shout: self.derive([doc.text], ([text]) => text.toUpperCase()) };
		});
	});
}

/** A facet serving `Journal` on the host's store. */
export const journalFacet = defineFacet<TestPrincipal>((facet) => {
	facet.serve(Journal, (_, self) => {
		const log = self.table(Log);
		return {
			append: async (line, ctx) => {
				await self.tx(async (tx) => tx.put(log, { line }), ctx);
				return null;
			},
			has: async (line, ctx) => ((await log.get({ line }, ctx)) === undefined ? 0 : 1),
		};
	});
});

/** A server with `Access` and `Doc` in two plugins, its errors, and `server`'s mode set to `mode`. */
export async function served(
	code: DocCode,
	options: { mode?: string; access?: AccessCode; readyTimeout?: number } = {},
): Promise<{
	h: Host<TestPrincipal>;
	errors: HostError[];
	set: (mode: string, who?: string) => Promise<null>;
	reload: (next: { access?: Facet<TestPrincipal>; doc?: Facet<TestPrincipal> }) => Promise<ReloadReport>;
}> {
	const errors: HostError[] = [];
	const h = createHost<TestPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		readyTimeout: options.readyTimeout,
		onError: (error) => errors.push(error),
	});
	const doc = docFacet(code);
	const plugins = { access: accessFacet(options.access), doc };
	const facets = () => [
		{ name: "@test/access", facet: plugins.access },
		{ name: "@test/doc", facet: plugins.doc },
	];
	await h.load(facets(), context);
	const access = await h.get(Access, {}, context);
	const set = (mode: string, who = "server") => access.set({ who, mode }, context);
	if (options.mode !== undefined) {
		await set(options.mode);
	}
	const reload = (next: Partial<typeof plugins>) => {
		Object.assign(plugins, next);
		return h.reload(facets(), context);
	};
	return { h, errors, set, reload };
}

/** `error`'s code, reason and message. */
export function told(error: unknown): { code: ChordError["code"]; reason?: ChordError["reason"]; message: string } {
	const { code, reason, message } = error instanceof ChordError ? error : chordErrorFromJson(error);
	return reason === undefined ? { code, message } : { code, reason, message };
}

/** The reported activation failures and long parks, by kind and message. */
export function reports(errors: readonly HostError[]): string[] {
	return errors.map((error) =>
		error.kind === "activation_failed" ? `${error.kind}: ${error.failure.error.message}` : error.kind,
	);
}

function decideMessage(mode: string | undefined, who: string) {
	if (mode === "bad") {
		const invalid = { namespace: "docs", key: "invalid", params: [] };
		Object.defineProperty(invalid, "key", { value: 7 });
		return deny("no access", invalid);
	}
	if (mode?.startsWith("deny:") === true) {
		return deny("no access", { namespace: "docs", key: mode.slice(5), params: [who] });
	}
	return decide(mode);
}

/** Denies with the message of key `<key>` for a mode `deny:<key>`, an invalid one for `bad`, else as `decide`. */
export const messageAdmit: Admit<typeof Doc, TestPrincipal> = (_params, principal, self) =>
	self.derive([self.get(Access, {}).modes], ([all]) => decideMessage(all[principal.kind], principal.kind));

/** The message a reference's failure carries for the person, if any (`details.message`, slice 15 §2). */
export function messageOf(doc: { readonly state: { readonly value: RefState } }): unknown {
	const { value } = doc.state;
	if (value.kind !== "failed") {
		return undefined;
	}
	const { details } = value.cause.error;
	return typeof details === "object" && details !== null && !Array.isArray(details) ? details.message : undefined;
}
