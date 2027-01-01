// Private server sources for AGENTS.md text. Workers apply switches and name rendered sections themselves.

import {
	arr,
	KindName,
	lit,
	method,
	obj,
	opt,
	PLACED_PATH_PATTERN,
	Server,
	SessionId,
	type Static,
	str,
	ThingId,
	union,
} from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { promptPlugin } from "./plugin.ts";

/** One readable file and the real folder that lets the worker deduplicate paths reached through aliases. */
const InstructionFile = obj({ path: str(), text: str(), realFolder: str() });

export type InstructionFile = Static<typeof InstructionFile>;

/** Unknown until read; unavailable when a request must read through its own environment instead. */
export const InstructionSnapshot = union([
	obj({ kind: lit("reading") }),
	obj({ kind: lit("unavailable") }),
	obj({ kind: lit("unwatched") }),
	obj({ kind: lit("ready"), revision: str(), files: arr(InstructionFile) }),
]);

export type InstructionSnapshot = Static<typeof InstructionSnapshot>;

const InstructionRead = union([InstructionSnapshot, obj({ kind: lit("unchanged") })]);

export type InstructionRead = Static<typeof InstructionRead>;

/** Source state announces new keys; `current` joins a refresh already underway before a request renders. */
export const InstructionMembers = {
	snapshot: InstructionSnapshot,
	current: method(obj({ known: opt(str()) }), InstructionRead),
};

/** The global file on the server, independently of the session's location. */
export const ServerInstructions = promptPlugin.remote("server-instructions", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: { snapshot: InstructionMembers.snapshot },
	methods: { current: InstructionMembers.current },
});

/** The working folder and its ancestors and, for another machine, the machine's global file. */
export const LocationInstructions = promptPlugin.remote("location-instructions", {
	version: 1,
	params: {
		session: SessionId,
		agent: ThingId,
		machine: MachineId,
		folder: str({ max: 4096, pattern: PLACED_PATH_PATTERN }),
	},
	hostAddress: () => Server(),
	admission: obj({ kind: KindName }),
	state: {
		working: InstructionMembers.snapshot,
		global: InstructionMembers.snapshot,
	},
	methods: {
		workingNow: InstructionMembers.current,
		globalNow: InstructionMembers.current,
	},
});
