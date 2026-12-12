import { EventEmitter } from "node:events";

export interface EventBus {
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
}

export interface EventBusController extends EventBus {
	clear(): void;
}

/** Isolate loading extensions from the live session until the old listeners have been removed. */
export function stageEventBus(target: EventBus): { bus: EventBus; commit(): void } {
	const local = createEventBus();
	const pending = new Set<() => void>();
	let active: EventBus = local;
	return {
		bus: {
			emit: (channel, data) => active.emit(channel, data),
			on(channel, handler) {
				if (active === target) return target.on(channel, handler);
				let off = local.on(channel, handler);
				const publish = () => {
					off = target.on(channel, handler);
				};
				pending.add(publish);
				return () => {
					pending.delete(publish);
					off();
				};
			},
		},
		commit() {
			local.clear();
			active = target;
			for (const publish of pending) publish();
			pending.clear();
		},
	};
}

export function createEventBus(): EventBusController {
	const emitter = new EventEmitter();
	return {
		emit: (channel, data) => {
			emitter.emit(channel, data);
		},
		on: (channel, handler) => {
			const safeHandler = async (data: unknown) => {
				try {
					await handler(data);
				} catch (err) {
					console.error(`Event handler error (${channel}):`, err);
				}
			};
			emitter.on(channel, safeHandler);
			return () => emitter.off(channel, safeHandler);
		},
		clear: () => {
			emitter.removeAllListeners();
		},
	};
}
