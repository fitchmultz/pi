// TextSession.open (`src/things/text-session.ts`) failure teardown:
// When `#start()` rejects after starting earlier watchers (`log.watch`, `state.watch`), `TextSession.open` closes the
// partially started session before rethrowing so no watchers or timers leak.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type EventMember,
	type NativeWatchable,
	type RefState,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import { snapshotOf, type TextLog, type TextOpened } from "../../src/things/text-log.ts";
import { stateOf } from "../../src/things/text-mutations.ts";
import { type TextPort, TextSession } from "../../src/things/text-session.ts";
import type { TextCursor } from "../../src/things/thing-text.ts";

type WatchEnd = Awaited<ReturnType<Awaited<ReturnType<Watchable<unknown>["watch"]>>["stop"]>>;

const OPENED: TextOpened = {
	client: 1,
	taken: 0,
	snapshot: snapshotOf({ lineage: "lin-1", counter: 0, clients: 1, text: stateOf("hello", "lin-1") }),
};

const EMPTY_LOG: TextLog = { lineage: "lin-1", first: 0, rows: [] };
const LIVE_STATE: RefState = { kind: "live" };
const STOPPED: WatchEnd = { kind: "stopped" };

function makeWatchable<T>(value: T, onStop: () => void, fail?: Error): Watchable<T> {
	return {
		value,
		watch: async () => {
			if (fail !== undefined) {
				throw fail;
			}
			const closed = Promise.withResolvers<WatchEnd>();
			return {
				value,
				start: () => {},
				stop: async () => {
					onStop();
					closed.resolve(STOPPED);
					return STOPPED;
				},
				closed: closed.promise,
			};
		},
	};
}

function makeNativeWatchable<T>(value: T, onStop: () => void, fail?: Error): NativeWatchable<T> {
	return {
		value,
		watch: async () => {
			if (fail !== undefined) {
				throw fail;
			}
			const closed = Promise.withResolvers<WatchEnd>();
			return {
				value,
				start: () => {},
				stop: async () => {
					onStop();
					closed.resolve(STOPPED);
					return STOPPED;
				},
				closed: closed.promise,
			};
		},
	};
}

await describe("TextSession.open failure teardown", async () => {
	await it("stops log and state watchers when cursors.on rejects during #start()", async () => {
		let logStopped = 0;
		let stateStopped = 0;
		let leftSent = 0;

		const cursors: EventMember<TextCursor> = {
			on: async () => {
				throw new Error("cursors failed");
			},
		};

		const port: TextPort = {
			open: async () => OPENED,
			log: makeWatchable(EMPTY_LOG, () => {
				logStopped++;
			}),
			state: makeNativeWatchable(LIVE_STATE, () => {
				stateStopped++;
			}),
			cursors,
			select: async (args) => {
				if (args.selection === null) {
					leftSent++;
				}
				return null;
			},
		};

		await assert.rejects(
			TextSession.open(port, undefined, () => () => {}, context),
			/cursors failed/,
		);
		assert.equal(logStopped, 1, "log.watch stopped on failed open");
		assert.equal(stateStopped, 1, "state.watch stopped on failed open");
		assert.equal(leftSent, 1, "session sent leave cleanup on failed open");
	});

	await it("stops log watcher when state.watch rejects during #start()", async () => {
		let logStopped = 0;

		const cursors: EventMember<TextCursor> = {
			on: async () => ({ stop: () => {} }),
		};

		const port: TextPort = {
			open: async () => OPENED,
			log: makeWatchable(EMPTY_LOG, () => {
				logStopped++;
			}),
			state: makeNativeWatchable(LIVE_STATE, () => {}, new Error("state failed")),
			cursors,
			select: async () => null,
		};

		await assert.rejects(
			TextSession.open(port, undefined, () => () => {}, context),
			/state failed/,
		);
		assert.equal(logStopped, 1, "log.watch stopped when state.watch rejects");
	});
});
