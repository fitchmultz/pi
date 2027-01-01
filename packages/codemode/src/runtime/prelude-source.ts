/**
 * JavaScript evaluated inside the QuickJS VM before the script runs.
 *
 * The VM is its own wasm instance, so nothing here guards a realm boundary.
 * The prelude keeps the host bridge in a closure so the script cannot call it
 * directly, and builds `tools`, `ALL_TOOLS`, the output helpers (`text`, `image`,
 * `exit`, `console`), and globals on top of it. Tool arguments and results cross
 * as JSON strings and are parsed on this side.
 *
 * Output helpers: `text(value)` appends a text item (non-strings are
 * JSON-stringified), `image(urlOrItem)` appends an image from a base64 `data:` URL, an
 * `{ image_url }` object, or an image block with base64 data or a host-issued handle, and `exit()` ends the script
 * successfully. `console.*` appends text items marked as console output.
 *
 * `show(...calls)` is for calls whose results the model wants to read: it waits for every given promise, then
 * appends one text item per promise, in the order given: a label naming the tool call that created the promise,
 * then its display text or formatted result, or `FAILED:` and the error text of a rejected one. It never rejects
 * for a failed call and resolves to the `Promise.allSettled()` results. The shortest script,
 * `text(await tools.a()); text(await tools.b());`, ends at the first rejection and never makes the later calls.
 *
 * `store(key, value)` and `load(key)` are synchronous. `load` reads the script's
 * writes before asking the bridge for one value from the launch snapshot. Only
 * the final writes are reported with a successful "done".
 *
 * Evaluates to a function `(bridge, toolsJson, globalsJson, pendingJson, nonCallableJson, prepareImageFields) => { settle, run, stalled }`.
 * `settle(id, ok, payload, propertiesJson, display, updatedTools)` settles call `id`. A successful call keeps `display` for
 * `show()`; a rejection's `Error` gets the own properties of `propertiesJson` except `name`, `message`, and `stack`.
 * `toolsJson` lists `{ name, jsName, description }`: `tools[jsName]` and `tools[name]` call the
 * tool, and `ALL_TOOLS` lists `{ name: jsName, description }`. `tools.a__b.c` and `tools.a.b.c` also call
 * `tools.a__b__c`; those namespaces are not listed in `tools`. A member that differs from exactly one member only in
 * case and punctuation (`tools.Bash`, `tools.webSearch`) is that member, as in namespaces and grouped globals
 * (`models.GetModelsOfType`).
 * `pendingJson` lists namespaces whose tools may arrive while the script runs (an MCP server still connecting): a
 * member under one that `tools` lacks (`tools.mcp__docs__search`, `tools.mcp__docs.search`, `tools.mcp.docs.search`,
 * `tools.MCP.Docs.Search` for `mcp__docs`) calls the tool named by the namespace and the rest as written
 * (`mcp__docs__search`, `mcp__docs__Search`), which the host resolves when it is called, matching the rest to a tool
 * of the namespace but for case and punctuation.
 * `nonCallableJson` lists `{ name, jsName, reason }` for diagnostics on unavailable tools.
 * `stalled()` reports a script that has not finished while no host call is pending: with no timers
 * or I/O in the VM, nothing can ever resume it.
 * `globalsJson` lists `{ name, spread }`; `a.b` names are grouped into a frozen `a` object.
 * `bridge(kind, a, b, c, d, e)` with kind "call" or "global" (id, name, argsJson),
 * "output" (type, data, length, mimeType?, audioDurationSec?), "load" (key), or "done" (ok, valueJsonOrErrorJson, writesJson).
 * Load returns the value's JSON text or undefined for a missing key.
 * Output returns true on success, false or null on overflow, or a media validation error message.
 *
 * Before anything else the prelude freezes the built-ins and makes the built-in globals read-only.
 * The prelude shares them with the script, so a script that patched one (for example
 * `Array.prototype.toJSON`) could otherwise corrupt what the prelude reports to the host.
 */
import { MAX_STORE_TOTAL_CHARS, MAX_STORE_VALUE_CHARS } from "../store-limits.ts";

export { MAX_STORE_TOTAL_CHARS, MAX_STORE_VALUE_CHARS };

/**
 * Output one script may produce with `text()`, `image()`, and `console.*`: characters of text and
 * base64 media data, and items. The host keeps all output until the script ends, so without a
 * limit a script that prints in a loop grows the host's memory until it crashes. The item limit
 * covers loops that print empty strings.
 */
export const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
export const MAX_OUTPUT_ITEMS = 100_000;
/**
 * Separate base64 character budget for `image()` and `show()` media attachments so multiple
 * screenshots do not collide with the 16 MiB text output limit. Sized to 100 MiB to match
 * Google's inline multimodal `maxRequestBytes` limit (`packages/ai/src/api/google-catalog.ts`
 * and `packages/coding-agent/src/core/request-image-budget.ts`); per-request image counts are
 * enforced by provider request limits, while `MAX_OUTPUT_ITEMS` still bounds runaway item loops.
 */
export const MAX_OUTPUT_IMAGE_CHARS = 100 * 1024 * 1024;

/**
 * Characters of a call's argument JSON in a `show()` label; longer arguments are cut. The label only has to tell
 * the calls of one script apart. Measured on 30 days of session journals: the arguments of 93% of nested `read`,
 * 77% of `grep`, and 99% of `ls` and `find` calls fit.
 */
const SHOW_LABEL_ARGS_CHARS = 200;

const IMAGE_HELPER_EXPECTS =
	'image expects a non-empty image URL string, an object with image_url, or an image block { type: "image", data, mimeType }';

const PRELUDE_HEADER = `(function (bridge, toolsJson, globalsJson, pendingJson, nonCallableJson, prepareImageFields) {`;

const STRICT_MODE = `
	"use strict";`;
const LOCKDOWN_BODY = `

	// Freeze every object reachable from the built-in globals, plus the intrinsics that are only
	// reachable from instances (iterator and generator prototypes, %TypedArray%).
	//
	// Freezing alone breaks ordinary code through the "override mistake": a data property that is
	// read-only on a prototype cannot be assigned on an instance either, so
	// this.name = "MyError" in an Error subclass would throw. Commonly overridden properties
	// become accessors whose setter defines an own property on the instance instead.
	(function lockdown() {
		const OVERRIDABLE = new Set(["constructor", "name", "message", "toString", "toLocaleString", "valueOf", "toJSON"]);
		const seen = new Set([globalThis]);
		const queue = [];
		const add = (value) => {
			if ((typeof value === "object" && value !== null) || typeof value === "function") {
				if (!seen.has(value)) {
					seen.add(value);
					queue.push(value);
				}
			}
		};

		// Accessors from an object literal have no own prototype object, unlike function expressions,
		// whose prototype.constructor would be converted again without end.
		function allowOverride(object, key, value, enumerable) {
			const { get, set } = Object.getOwnPropertyDescriptor(
				{
					get accessor() {
						return value;
					},
					set accessor(next) {
						if (this === object) {
							throw new TypeError("Cannot assign to read only property '" + String(key) + "' of a built-in");
						}
						if ((typeof this !== "object" || this === null) && typeof this !== "function") return;
						Object.defineProperty(this, key, { value: next, writable: true, enumerable: true, configurable: true });
					},
				},
				"accessor",
			);
			Object.defineProperty(object, key, { get, set, enumerable, configurable: false });
			add(get);
			add(set);
		}

		for (const key of Reflect.ownKeys(globalThis)) {
			const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
			add(descriptor.value);
			add(descriptor.get);
			add(descriptor.set);
			if ("value" in descriptor && descriptor.configurable) {
				Object.defineProperty(globalThis, key, { writable: false, configurable: false });
			}
		}
		add(Object.getPrototypeOf(function* () {}));
		add(Object.getPrototypeOf(async function () {}));
		add(Object.getPrototypeOf(async function* () {}));
		add(Object.getPrototypeOf(Int8Array));
		add(Object.getPrototypeOf([][Symbol.iterator]()));
		add(Object.getPrototypeOf(new Map()[Symbol.iterator]()));
		add(Object.getPrototypeOf(new Set()[Symbol.iterator]()));
		add(Object.getPrototypeOf(""[Symbol.iterator]()));
		add(Object.getPrototypeOf(/a/[Symbol.matchAll]("")));
		if (typeof Iterator === "function") {
			if (typeof Iterator.prototype.map === "function") add(Object.getPrototypeOf([].values().map((x) => x)));
			if (typeof Iterator.from === "function") add(Object.getPrototypeOf(Iterator.from({ next() {} })));
		}

		while (queue.length > 0) {
			const object = queue.pop();
			add(Object.getPrototypeOf(object));
			const descriptors = Object.getOwnPropertyDescriptors(object);
			for (const key of Reflect.ownKeys(descriptors)) {
				const descriptor = descriptors[key];
				if ("value" in descriptor) {
					add(descriptor.value);
					if (
						descriptor.writable &&
						descriptor.configurable &&
						(object === Object.prototype || OVERRIDABLE.has(key))
					) {
						allowOverride(object, key, descriptor.value, descriptor.enumerable);
					}
				} else {
					add(descriptor.get);
					add(descriptor.set);
				}
			}
			Object.freeze(object);
		}
	})();`;

// QuickJS retains function source. Omit indentation and comments to fit the 512 KiB heap, preserving line numbers.
const PRELUDE_BODY = `
	const stringify = JSON.stringify;
	const parse = JSON.parse;
	const promiseThen = Promise.prototype.then;
	const ErrorCtor = Error;
	const TypeErrorCtor = TypeError;
	const RangeErrorCtor = RangeError;
	const pending = new Map();
	let nextId = 1;
	let finished = false;
	// Thrown by exit() to unwind the script after it already reported success.
	const EXIT = Object.freeze({});

	function done(ok, payload, writes) {
		if (finished) return;
		finished = true;
		bridge("done", ok, payload, writes);
	}

	function serialize(value) {
		return value === undefined ? undefined : stringify(value);
	}

	// QuickJS stacks list frames only. Prefix "Name: message" like V8 so the
	// text reads the same as a Node error, and drop this prelude's frames.
	// A script that declares a global's name (const api = await api(...)) hides the global from its first line, and
	// QuickJS only says "api is not initialized".
	function messageOf(error) {
		const message = String(error.message);
		const name = error.name === "ReferenceError" ? /^(\\S+) is not initialized$/.exec(message)?.[1] : undefined;
		return name !== undefined && name in globalThis
			? message + ": the script declares its own " + name + ", which hides the global " + name + "; name the variable differently"
			: message;
	}

	function errorText(error) {
		const head = error.message ? error.name + ": " + messageOf(error) : String(error.name);
		const frames =
			typeof error.stack === "string"
				? error.stack.split("\\n").filter((line) => line.trim() && !line.includes("codemode-prelude.js"))
				: [];
		return [head, ...frames].join("\\n");
	}

	function format(value) {
		if (typeof value === "string") return value;
		if (value instanceof ErrorCtor) return errorText(value);
		// JSON.stringify turns NaN and Infinity into "null".
		if (typeof value === "number") return String(value);
		try {
			const json = stringify(value);
			return json === undefined ? String(value) : json;
		} catch {
			return String(value);
		}
	}

	// The host requires string fields. A script can set an error's name or message to anything, so
	// they are coerced, and a value whose coercion throws gets a placeholder.
	function describeError(error) {
		try {
			if (error instanceof ErrorCtor) {
				return stringify({ name: String(error.name), message: messageOf(error), stack: errorText(error) });
			}
			return stringify({ message: String(format(error)) });
		} catch {
			return stringify({ message: "The script threw a value that cannot be described" });
		}
	}

	// The label and optional display text for show(), tied to the original call promise.
	const callsByPromise = new WeakMap();

	function caller(kind, name, spread) {
		return (...args) => {
			const call = { name, json: undefined, display: undefined };
			const promise = new Promise((resolve, reject) => {
				try {
					call.json = serialize(spread ? args : args[0]);
				} catch (error) {
					reject(error);
					return;
				}
				const id = nextId++;
				pending.set(id, { resolve, reject, call });
				bridge(kind, id, name, call.json);
			});
			callsByPromise.set(promise, call);
			return promise;
		};
	}

	// A member spelled like exactly one member but for case and punctuation is that member: models trained on other
	// harnesses write tools.Bash for tools.bash. Only then the fallback (a namespace below) is asked. Reading any other
	// member that does not exist throws an error that names the close matches, instead of a later "not a function".
	// \`in\` checks still work. \`comparable\` is pi-codemode's \`comparableName\`.
	const comparable = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
	const member = (label, key) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? label + "." + key : label + "[" + stringify(key) + "]";
	// Only the host can change the live table. A script cannot seal it and prevent a later update.
	const deny = () => false;
	const readOnly = { set: deny, defineProperty: deny, deleteProperty: deny, setPrototypeOf: deny, preventExtensions: deny };
	function unavailable(name) {
		const direct = nonCallableTools[name];
		if (direct || !name.includes("__")) return direct;
		// Match namespace segments loosely but never hide a callable tool over a near match on the final member.
		const parts = name.split("__");
		const property = parts.pop();
		const segments = parts.map(comparable);
		const key = Object.keys(nonCallableTools).find((key) =>
			key.split("__").slice(segments.length).join("__") === property && startsWith(segmentsOf(key), segments));
		if (key !== undefined) return nonCallableTools[key];
	}
	function cannotCall(label, info) {
		if (info.reason === "model-only") {
			throw new TypeErrorCtor(label + " cannot be called from a codemode script (" + info.name + " is a direct model-only tool). Call " + info.name + " directly outside codemode.");
		}
		throw new TypeErrorCtor(label + " cannot be called because " + info.name + " is inactive in this session.");
	}
	function guard(target, label, names, prefix, fallback, apply, pendingTool) {
		return new Proxy(target, {
			...(target === tools || apply ? readOnly : {}),
			apply,
			get(object, property, receiver) {
				if (typeof property !== "string" || Object.hasOwn(object, property) || (pendingTool && !names.length && property in object)) {
					return Reflect.get(object, property, receiver);
				}
				const info = prefix === "" ? nonCallableTools[property] : prefix && unavailable(prefix + property);
				if (info) return fallback(property) ?? cannotCall(label + "." + property, info);
				if (property in Object.prototype || property === "then" || property === "toJSON") {
					return Reflect.get(object, property, receiver);
				}
				const wanted = comparable(property);
				const exact = names.filter((name) => comparable(name) === wanted);
				if (exact.length === 1) return Reflect.get(object, exact[0], receiver);
				const found = fallback?.(property);
				if (found !== undefined) return found;
				const close = exact.length > 0 ? exact : names.filter((name) => wanted && (comparable(name).includes(wanted) || wanted.includes(comparable(name))));
				let message = label + "." + property + " does not exist.";
				if (close.length > 0) message += " Did you mean " + close.slice(0, 5).map((name) => member(label, name)).join(", ") + "?";
				else if (names.length <= 20) message += " Available: " + names.join(", ") + ".";
				if (prefix !== undefined) message += " " + toolsHint(prefix + property);
				message += ' Check for a member with "' + property + '" in ' + label + ".";
				throw new TypeErrorCtor(message);
			},
		});
	}
	// A host with \`api()\` (pi-codemode's discovery) is pointed at it; it answers a namespace or a search alike.
	const hasApi = parse(globalsJson).some((global) => global.name === "api");
	const toolsHint = (name) =>
		hasApi ? 'await api("' + name + '") shows the APIs it may mean.' : "ALL_TOOLS lists every tool.";

	// Models often write a namespace as a member: tools.a__b.c (or tools.a.b.c) calls tools.a__b__c. A namespace is a
	// read-only function holding the tools below it, never listed in tools; calling it, as models also do, says what to call.
	// Names compare by their \`__\`-separated segments, each but for case and punctuation: \`tools.MCP.Docs.search\` is
	// \`mcp__docs__search\`.
	const segmentsOf = (name) => name.split("__").map(comparable);
	const startsWith = (segments, start) => start.every((segment, index) => segments[index] === segment);
	const namespaces = new Map();
	const views = new Map();
	const tools = Object.create(null);
	const toolNames = [];
	let allTools, toolSegments, nonCallableTools;
	function installTools({ tools: declared, nonCallable = [] }) {
		nonCallableTools = Object.create(null);
		for (const { name, jsName, reason } of nonCallable) {
			const info = { name, reason };
			nonCallableTools[jsName] ??= info;
			nonCallableTools[name] ??= info;
		}
		for (const key of Object.keys(tools)) delete tools[key];
		toolNames.length = 0;
		allTools = [];
		for (const { name, jsName, description } of declared) {
			const fn = caller("call", name);
			// The host resolves script keys across the whole callable set before sending them.
			if (!(jsName in tools)) {
				tools[jsName] = fn;
				toolNames.push(jsName);
				allTools.push(Object.freeze({ name: jsName, description }));
			}
			if (!(name in tools)) tools[name] = fn;
		}
		Object.freeze(allTools);
		toolSegments = toolNames.map(segmentsOf);
		namespaces.clear();
		// A script may retain a namespace even while its last member is withdrawn.
		for (const [prefix, { members, keys, proxy, pending }] of views) {
			for (const key of keys) delete members[key];
			keys.length = 0;
			if (fillNamespace(prefix, members, keys) || pending) namespaces.set(prefix, proxy);
		}
	}
	function fillNamespace(prefix, members, keys) {
		const segments = segmentsOf(prefix);
		toolNames.forEach((name, index) => {
			if (toolSegments[index].length <= segments.length || !startsWith(toolSegments[index], segments)) return;
			const key = name.split("__").slice(segments.length).join("__");
			if (keys.includes(key)) return;
			// A punctuation-insensitive namespace match must not shadow the exact flat key.
			const flat = prefix + "__" + key;
			if (flat in nonCallableTools && !(flat in tools)) return;
			keys.push(key);
			const value = tools[flat] ?? tools[name];
			Object.defineProperty(members, key, { value, enumerable: true, configurable: true });
		});
		// Keep unavailable members addressable for diagnostics without listing them as callable.
		return keys.length > 0 || Object.keys(nonCallableTools).some((name) => {
			const parts = segmentsOf(name);
			return parts.length > segments.length && startsWith(parts, segments);
		});
	}
	function namespaceOf(prefix) {
		if (namespaces.has(prefix)) return namespaces.get(prefix);
		const members = () => {};
		const keys = [];
		const known = fillNamespace(prefix, members, keys);
		const label = member("tools", prefix);
		const pending = keys.length === 0 ? pendingOf(prefix, members) : undefined;
		const called = (_object, self, args) => {
			const info = unavailable(prefix);
			if (info) cannotCall(label, info);
			if (!keys.length && pending?.tool) return Reflect.apply(pending.tool, self, args);
			if (!keys.length && pending) throw new TypeErrorCtor(label + " is a namespace, not a tool: call one of its tools, " + label + ".<tool>(args).");
			if (!keys.length) throw new TypeErrorCtor(label + " has no tools.");
			throw new TypeErrorCtor(
				label + " is a namespace, not a tool: call one of its tools, " + member(label, keys[0]) + "(args). " +
					(hasApi ? 'await api("' + prefix + '") shows them.' : "ALL_TOOLS lists every tool."),
			);
		};
		const value = known || pending
			? guard(
				members,
				label,
				keys,
				prefix + "__",
				(property) => namespaceOf(prefix + "__" + property),
				called,
				pending?.tool,
			)
			: undefined;
		if (value) views.set(prefix, { members, keys, proxy: value, pending });
		namespaces.set(prefix, value);
		return value;
	}
	// A name under a pending namespace is a tool that may still arrive: a function calling it by the namespace's name and
	// the rest as written (the host matches that rest to a tool once there, as members are matched), under the longest
	// such namespace. It also holds the names below it (\`tools.mcp.a.b\` for a tool \`a__b\`). A namespace on the way to
	// one (\`mcp\` and \`mcp__docs\` for \`mcp__docs\`) holds such names below it and cannot be called.
	const pendingNamespaces = parse(pendingJson).map((name) => ({ name, segments: segmentsOf(name) }));
	function pendingOf(prefix, members) {
		const segments = segmentsOf(prefix);
		let under;
		for (const namespace of pendingNamespaces) {
			const below = segments.length > namespace.segments.length && startsWith(segments, namespace.segments);
			if (below && (under === undefined || namespace.segments.length > under.segments.length)) under = namespace;
		}
		if (under) return { tool: caller("call", [under.name, ...prefix.split("__").slice(under.segments.length)].join("__")) };
		if (!pendingNamespaces.some((namespace) => startsWith(namespace.segments, segments))) return undefined;
		// A pending namespace can have tools called name or length.
		delete members.name;
		delete members.length;
		return {};
	}
	installTools({ tools: parse(toolsJson), nonCallable: parse(nonCallableJson) });
	const toolsProxy = guard(tools, "tools", toolNames, "", namespaceOf);

	const globalNamespaces = new Map();
	for (const { name, spread } of parse(globalsJson)) {
		const fn = caller("global", name, spread);
		const dot = name.indexOf(".");
		if (dot === -1) {
			Object.defineProperty(globalThis, name, { value: fn, enumerable: true });
			continue;
		}
		const namespace = name.slice(0, dot);
		if (!globalNamespaces.has(namespace)) globalNamespaces.set(namespace, Object.create(null));
		globalNamespaces.get(namespace)[name.slice(dot + 1)] = fn;
	}
	for (const [namespace, members] of globalNamespaces) {
		Object.freeze(members);
		const value = guard(members, namespace, Object.keys(members));
		Object.defineProperty(globalThis, namespace, { value, enumerable: true });
	}

	// Only outstanding SETs count; undefined is a tombstone for a snapshot key.
	const writes = new Map();
	let writeChars = 0;

	const STORE_HINT =
		"store() is for small state such as IDs or summaries. Show images with image(), keep large data in variables, or write it to a file with a tool.";

	function checkKey(name, key) {
		if (typeof key !== "string") throw new TypeError(name + "() key must be a string");
	}

	function store(key, value) {
		checkKey("store", key);
		if (value === undefined) {
			const previous = writes.get(key);
			if (previous !== undefined) writeChars -= key.length + previous.length;
			writes.set(key, undefined);
			return;
		}
		let json;
		try {
			json = stringify(value);
		} catch (error) {
			throw new TypeError("store(" + stringify(key) + ") value is not JSON-serializable: " + format(error));
		}
		if (json === undefined) {
			throw new TypeError("store(" + stringify(key) + ") value is not JSON-serializable");
		}
		if (json.length > ${MAX_STORE_VALUE_CHARS}) {
			throw new RangeError(
				"store(" + stringify(key) + ") value has " + json.length + " UTF-16 code units of JSON, more than the limit of ${MAX_STORE_VALUE_CHARS}. " +
					STORE_HINT,
			);
		}
		const write = key.length + json.length;
		// JSON.stringify can call back into store() through toJSON or a getter.
		const previous = writes.get(key);
		const next = writeChars - (previous === undefined ? 0 : key.length + previous.length) + write;
		if (next > ${MAX_STORE_TOTAL_CHARS}) {
			const largest = [];
			for (const [name, value] of writes) {
				if (value === undefined) continue;
				const size = name.length + value.length;
				if (largest.length === 10 && size <= largest[9].size) continue;
				largest.push({ name, size });
				largest.sort((a, b) => b.size - a.size);
				if (largest.length > 10) largest.pop();
			}
			const keys = largest.map(({ name, size }) =>
				stringify(name.length > 100 ? name.slice(0, 97) + "..." : name) + ": " + size
			).join(", ");
			throw new RangeError(
				"store() write budget exceeded: " + writeChars + "/${MAX_STORE_TOTAL_CHARS} UTF-16 code units used; write: " + write +
				"; would use: " + next + ". Largest keys (key + JSON): " + keys + ". Shrink or delete writes in this script. " +
					STORE_HINT,
			);
		}
		writeChars = next;
		writes.set(key, json);
	}

	function load(key) {
		checkKey("load", key);
		const json = writes.has(key) ? writes.get(key) : bridge("load", key);
		return json === undefined ? undefined : parse(json);
	}

	function serializeWrites() {
		const entries = [];
		for (const [key, json] of writes) entries.push(json === undefined ? [key] : [key, json]);
		return stringify(entries);
	}

	Object.defineProperty(globalThis, "store", { value: store, enumerable: true });
	Object.defineProperty(globalThis, "load", { value: load, enumerable: true });

	// Past the output limits the script fails: done() reports the error, so catching it does not
	// resume output, and the host ends the script.
	function output(kind, data, mimeType, audioDurationSec) {
		if (finished) return;
		const result = audioDurationSec === undefined
			? bridge("output", kind, data, data.length, mimeType)
			: bridge("output", kind, data, data.length, mimeType, audioDurationSec);
		if (typeof result === "string") throw new TypeErrorCtor(result);
		if (result === null) {
			const error = new RangeErrorCtor(
				"script " + (kind === "audio" ? "audio" : "image") + " output exceeded the limit of ${MAX_OUTPUT_IMAGE_CHARS} base64 characters. " +
					"Show fewer or smaller attachments instead.",
			);
			done(false, describeError(error));
			throw error;
		}
		if (!result) {
			const error = new RangeErrorCtor(
				"script output exceeded the limit of ${MAX_OUTPUT_CHARS} characters or ${MAX_OUTPUT_ITEMS} output items. " +
					"Print a summary instead, or write large data to a file with a tool.",
			);
			done(false, describeError(error));
			throw error;
		}
	}

	// Primitives become their string form, everything else JSON.
	function outputText(value) {
		if (value === undefined || value === null || typeof value !== "object" && typeof value !== "function") {
			return String(value);
		}
		const json = stringify(value);
		return json === undefined ? String(value) : json;
	}

	function text(value) {
		let rendered;
		try {
			rendered = outputText(value);
		} catch (error) {
			throw new TypeErrorCtor(error instanceof ErrorCtor ? error.message : String(error));
		}
		output("text", rendered);
	}

	function image(value) {
		let url;
		if (typeof value === "string") {
			url = value;
		} else if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
		} else if (value.image_url !== undefined) {
			url = value.image_url;
			if (typeof url !== "string") throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
		} else {
			if (typeof value.type !== "string") throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
			if (value.type !== "image") {
				throw new TypeErrorCtor('image only accepts image blocks, got "' + value.type + '"');
			}
			url = value.data;
			if (url === undefined) {
				const handle = value.handle;
				if (typeof handle === "string") return output("imageHandle", handle);
			}
			if (typeof url !== "string" || url === "") throw new TypeErrorCtor("image expected image block data");
			// Most blocks already hold bare base64. Don't lowercase or copy the entire image.
			if (url.slice(0, 5).toLowerCase() !== "data:") return output("image", url);
		}
		if (url === "") throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
		const colon = url.indexOf(":");
		const scheme = colon === -1 ? "" : url.slice(0, colon).toLowerCase();
		if (scheme === "http" || scheme === "https") {
			throw new TypeErrorCtor("remote image URLs are not supported in tool outputs. Pass a base64 data URI instead");
		}
		const comma = url.indexOf(",");
		const header = comma === -1 ? [] : url.slice(colon + 1, comma).split(";");
		if (scheme !== "data" || comma === -1 || header.slice(1).every((part) => part.toLowerCase() !== "base64")) {
			throw new TypeErrorCtor("invalid image output. Pass a base64 data URI instead");
		}
		output("image", url.slice(comma + 1));
	}

	function exit() {
		let writesJson;
		try {
			writesJson = serializeWrites();
		} catch (error) {
			done(false, describeError(error));
			throw EXIT;
		}
		done(true, undefined, writesJson);
		throw EXIT;
	}

	function isMediaBlock(value) {
		// Metadata without a payload or handle is ordinary JSON. Never print attachment bytes as text.
		const type = value?.type;
		return type === "image" ||
			(type === "audio" && (Object.hasOwn(value, "data") || typeof value.handle === "string")) ||
			(type === "video" && typeof value.handle === "string" && typeof value.mimeType === "string") ||
			(type === "document" && (typeof value.handle === "string" || typeof value.data === "string" || value.source?.kind));
	}

	// Format MCP resource wrappers without changing the structured result scripts receive.
	function displayBlock(value) {
		const resource = value?.type === "resource" ? value.resource : value;
		if (resource !== value && isMediaBlock(resource)) return resource;
		if (typeof resource?.uri !== "string" || typeof resource.blob !== "string") return value;
		const { blob, ...metadata } = resource;
		const type = typeof resource.mimeType === "string" && resource.mimeType.split("/", 1)[0].toLowerCase();
		return type === "audio" || type === "image" ? { type, mimeType: resource.mimeType, data: blob } : metadata;
	}

	// The text lines and media blocks show() prints for a result, in the forms tools resolve to:
	// - a string: as it is;
	// - a media block or handle: its note, then the attachment;
	// - an MCP result ({ content: blocks, structuredContent?, isError? }): the blocks, as a direct call shows
	//   them, after "FAILED:" for an error result and one line of JSON with any other fields. structuredContent
	//   repeats the blocks and is left out;
	// - any other object: its fields as one line of JSON, except each string field with a line break (a command's
	//   output), which follows under its name as it is, and the bytes of an image block in the image field.
	//   Keep the image's metadata in the JSON and show the bytes as an image, leaving the settled value intact.
	function describeResult(value, lines, media, toolCall) {
		if (value?.server && value.uri && Array.isArray(value.contents) && value.contents.length) {
			const { contents, ...fields } = value;
			value = { ...fields, content: contents };
		}
		if (typeof value === "string") {
			lines.push(value);
		} else if (isMediaBlock(value)) {
			if (typeof value.note === "string" && value.note !== "") lines.push(value.note);
			media.push(value);
		} else if (typeof value !== "object" || value === null || Array.isArray(value)) {
			lines.push(format(value));
		} else if (Array.isArray(value.content) && value.content.length > 0) {
			const { content, structuredContent, isError, ...fields } = value;
			if (isError === true) lines.push("FAILED:");
			if (Object.keys(fields).length > 0) lines.push(format(fields));
			for (const item of content) {
				const block = displayBlock(item);
				if (block?.type === "text" && typeof block.text === "string") lines.push(block.text);
				else if (isMediaBlock(block)) media.push(block);
				else lines.push(format(block));
			}
		} else {
			const fields = {};
			const texts = [];
			for (const key of Object.keys(value)) {
				let field = value[key];
				if (prepareImageFields && toolCall && key === "image" && field?.type === "image" &&
					typeof field.data === "string" && field.data !== "" && typeof field.mimeType === "string" &&
					field.mimeType.startsWith("image/") && field.image_url === undefined) {
					const { data, ...metadata } = field;
					media.push({ type: "imageField", data, mimeType: metadata.mimeType });
					field = metadata;
				}
				if (typeof field === "string" && field.includes("\\n")) texts.push(key + ":\\n" + field);
				else Object.defineProperty(fields, key, {
					value: field,
					writable: true,
					enumerable: true,
					configurable: true,
				});
			}
			lines.push(format(fields), ...texts);
		}
	}

	// "read {"path":"a.md"}": the tool and its arguments, cut without splitting a surrogate pair.
	function callLabel({ name, json }) {
		if (json === undefined) return name;
		if (json.length <= ${SHOW_LABEL_ARGS_CHARS}) return name + " " + json;
		const last = json.charCodeAt(${SHOW_LABEL_ARGS_CHARS} - 1);
		return name + " " + json.slice(0, last >= 0xd800 && last <= 0xdbff ? ${SHOW_LABEL_ARGS_CHARS} - 1 : ${SHOW_LABEL_ARGS_CHARS}) + "...";
	}

	function failure(reason) {
		return "FAILED: " + (reason instanceof ErrorCtor ? reason.message : format(reason));
	}

	async function show(...calls) {
		const promises = calls.flat();
		const settled = await Promise.allSettled(promises);
		settled.forEach((result, index) => {
			const call = callsByPromise.get(promises[index]);
			const lines = call ? [callLabel(call)] : [];
			const media = [];
			if (result.status === "rejected") lines.push(failure(result.reason));
			else if (call && call.display !== undefined) lines.push(call.display);
			else describeResult(displayBlock(result.value), lines, media, call !== undefined);
			if (lines.length > 0) output("text", lines.join("\\n"));
			for (const block of media) {
				// A malformed attachment must not end the script and lose the results after it.
				try {
					const type = block.type;
					if (type === "audio") {
						const { data, mimeType } = block;
						if (data === undefined && typeof block.handle === "string") {
							output("audioHandle", block.handle);
							continue;
						}
						if (typeof data !== "string" || typeof mimeType !== "string" || !mimeType.toLowerCase().startsWith("audio/")) {
							throw new TypeErrorCtor("invalid audio block: expected base64 data and an audio MIME type");
						}
						const { durationSec } = block;
						output("audio", data, mimeType, Number.isFinite(durationSec) && durationSec > 0 ? durationSec : undefined);
					} else if (type === "video" || type === "document") {
						const handle = block.handle;
						if (typeof handle === "string") output(type, handle);
						else output("text", "[Document unavailable]");
					} else if (type === "imageField") output(type, block.data, block.mimeType);
					else image(block);
				} catch (error) {
					output("text", failure(error));
				}
			}
		});
		return settled;
	}

	const console = {};
	for (const level of ["log", "info", "warn", "error", "debug"]) {
		console[level] = (...args) => {
			output("console", args.map(format).join(" "));
		};
	}
	Object.freeze(console);

	Object.defineProperty(globalThis, "tools", { value: toolsProxy, enumerable: true });
	Object.defineProperty(globalThis, "ALL_TOOLS", { get: () => allTools, enumerable: true });
	Object.defineProperty(globalThis, "console", { value: console, enumerable: true });
	Object.defineProperty(globalThis, "text", { value: text, enumerable: true });
	Object.defineProperty(globalThis, "image", { value: image, enumerable: true });
	Object.defineProperty(globalThis, "exit", { value: exit, enumerable: true });
	Object.defineProperty(globalThis, "show", { value: show, enumerable: true });

	return {
		settle(id, ok, payload, propertiesJson, display, updatedTools) {
			const entry = pending.get(id);
			if (!entry) return;
			pending.delete(id);
			if (updatedTools !== undefined) installTools(parse(updatedTools));
			if (!ok) {
				const error = new ErrorCtor(payload);
				if (propertiesJson !== undefined) {
					const properties = parse(propertiesJson);
					for (const key of Object.keys(properties)) {
						if (key === "name" || key === "message" || key === "stack") continue;
						Object.defineProperty(error, key, { value: properties[key], writable: true, enumerable: true, configurable: true });
					}
				}
				entry.reject(error);
				return;
			}
			let value;
			try {
				value = payload === undefined ? undefined : parse(payload);
			} catch (error) {
				entry.reject(error);
				return;
			}
			if (display !== undefined) entry.call.display = display;
			entry.resolve(value);
		},
		run(fn) {
			let promise;
			try {
				promise = fn();
			} catch (error) {
				done(false, describeError(error));
				return;
			}
			promiseThen.call(
				promise,
				(value) => {
					let json;
					try {
						json = serialize(value);
					} catch (error) {
						done(false, describeError(error));
						return;
					}
					done(true, json, serializeWrites());
				},
				(error) => {
					done(false, describeError(error));
				},
			);
		},
		stalled() {
			if (finished || pending.size > 0) return false;
			done(
				false,
				stringify({
					name: "Error",
					message:
						"The script is waiting on a promise that can never settle: no tool call is pending, and timers do not exist here.",
				}),
			);
			return true;
		},
	};
})`.replace(/^[\t ]+(?:\/\/.*)?/gm, "");

export const LOCKDOWN_SOURCE = STRICT_MODE + LOCKDOWN_BODY;
// Durable fingerprints the complete source. Keep its bytes and both variants' stack line numbers identical.
export const PRELUDE_SOURCE = PRELUDE_HEADER + LOCKDOWN_SOURCE + PRELUDE_BODY;
export const PRELUDE_POST_LOCKDOWN_SOURCE =
	PRELUDE_HEADER + STRICT_MODE + LOCKDOWN_BODY.replace(/[^\n]+/g, "") + PRELUDE_BODY;
