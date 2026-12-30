import http from "node:http";
import https from "node:https";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env["PI_PERF_REPO"];
if (root === undefined || root === "") {
	throw new Error("Use scripts/performance/run.mjs to select and isolate the source root");
}
const prefix = "#pi-performance-source/";
registerHooks({
	resolve(specifier, context, nextResolve) {
		const url = specifier.startsWith(prefix)
			? pathToFileURL(resolve(root, specifier.slice(prefix.length))).href
			: specifier;
		return nextResolve(url, context);
	},
});

const denied = () => {
	throw new Error("Network calls are disabled in offline performance fixtures");
};
globalThis.fetch = denied;
globalThis.WebSocket = new Proxy(globalThis.WebSocket, { construct: denied });
http.request = denied;
http.get = denied;
https.request = denied;
https.get = denied;
// Local Unix sockets are needed by the background-command lease; deny TCP instead.
/** @type {{ connect: typeof net.Socket.prototype.connect }} */
const socketPrototype = net.Socket.prototype;
socketPrototype.connect = new Proxy(socketPrototype.connect, {
	apply(connect, socket, args) {
		/** @type {unknown} */
		const options = Array.isArray(args[0]) ? args[0][0] : args[0];
		if (typeof options !== "object" || options === null || !("path" in options) || typeof options.path !== "string") {
			denied();
		}
		/** @type {unknown} */
		const result = Reflect.apply(connect, socket, args);
		return result;
	},
});
syncBuiltinESMExports();
