export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

type IsAny<T> = 0 extends 1 & T ? true : false;

/** Strict-JSON representation of an application data type. Unknown payloads become JsonValue. */
export type JsonRepresentation<T> = IsAny<T> extends true
	? JsonValue
	: unknown extends T
		? JsonValue
		: T extends null | boolean | number | string
			? T
			: T extends readonly (infer TItem)[]
				? JsonRepresentation<TItem>[]
				: T extends object
					? { [TKey in keyof T]: JsonRepresentation<T[TKey]> }
					: never;

const DATA_DESCRIPTOR: PropertyDescriptor = {
	value: undefined,
	writable: true,
	enumerable: true,
	configurable: true,
};

export type CopyJsonOptions = {
	/** Omit undefined object properties while preserving strict array semantics. */
	readonly omitUndefinedProperties?: boolean;
};

export type CheckJsonOptions = CopyJsonOptions & {
	/** Additional container validation, applied before inspecting its prototype or properties. */
	readonly validateContainer?: (value: object) => boolean;
};

/** Copy a value into an alias-free strict-JSON tree owned by the caller. */
export function copyJson(value: unknown, options?: CopyJsonOptions): JsonValue {
	return copy(value, options?.omitUndefinedProperties === true);
}

type CopyFrame =
	| { isArray: true; container: unknown[]; target: JsonValue[]; index: number }
	| {
			isArray: false;
			container: object;
			target: Record<string, JsonValue>;
			entries: Array<[string, unknown]>;
			index: number;
	  };

function copy(value: unknown, omitUndefinedProperties: boolean): JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (Number.isFinite(value)) return value;
		throw new TypeError("Value contains a non-finite number and is not strict JSON");
	}
	if (typeof value !== "object") {
		throw new TypeError(`Value contains a non-JSON ${typeof value}; expected strict JSON`);
	}

	const stack: CopyFrame[] = [];
	const active = new Set<object>();

	const enter = (current: unknown): JsonValue => {
		if (current === null || typeof current === "string" || typeof current === "boolean") return current;
		if (typeof current === "number") {
			if (Number.isFinite(current)) return current;
			throw new TypeError("Value contains a non-finite number and is not strict JSON");
		}
		if (typeof current !== "object") {
			throw new TypeError(`Value contains a non-JSON ${typeof current}; expected strict JSON`);
		}
		if (active.has(current)) throw new TypeError("Value contains cycles and is not strict JSON");
		if (Array.isArray(current)) {
			// Indices plus `length` only: extra, symbol, and missing keys all change the count.
			if (
				Object.getPrototypeOf(current) !== Array.prototype ||
				Reflect.ownKeys(current).length !== current.length + 1
			) {
				throw new TypeError("Value must contain strict JSON dense plain arrays");
			}
			const target = new Array<JsonValue>(current.length);
			if (current.length > 0) {
				active.add(current);
				stack.push({ isArray: true, container: current, target, index: 0 });
			}
			return target;
		}
		const prototype = Object.getPrototypeOf(current);
		if (prototype !== Object.prototype && prototype !== null) {
			throw new TypeError("Value must contain strict JSON plain objects or arrays");
		}
		const entries: Array<[string, unknown]> = [];
		for (const key of Reflect.ownKeys(current)) {
			if (typeof key === "symbol") throw new TypeError("Value contains a symbol key and is not strict JSON");
			const descriptor = Object.getOwnPropertyDescriptor(current, key)!;
			if (!descriptor.enumerable || !("value" in descriptor)) {
				throw new TypeError("Value must contain strict JSON enumerable data properties");
			}
			if (descriptor.value === undefined && omitUndefinedProperties) continue;
			entries.push([key, descriptor.value]);
		}
		const target = Object.create(prototype) as Record<string, JsonValue>;
		if (entries.length > 0) {
			active.add(current);
			stack.push({ isArray: false, container: current, target, entries, index: 0 });
		}
		return target;
	};

	const root = enter(value);
	while (stack.length > 0) {
		const frame = stack[stack.length - 1]!;
		if (frame.isArray) {
			if (frame.index >= frame.container.length) {
				active.delete(frame.container);
				stack.pop();
				continue;
			}
			const key = String(frame.index);
			const descriptor = Object.getOwnPropertyDescriptor(frame.container, frame.index);
			frame.index++;
			if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
				throw new TypeError("Value must contain strict JSON enumerable indexed data properties");
			}
			defineData(frame.target, key, enter(descriptor.value));
		} else {
			if (frame.index >= frame.entries.length) {
				active.delete(frame.container);
				stack.pop();
				continue;
			}
			const [key, childValue] = frame.entries[frame.index++]!;
			defineData(frame.target, key, enter(childValue));
		}
	}
	return root;
}

function defineData(target: object, key: PropertyKey, value: JsonValue): void {
	DATA_DESCRIPTOR.value = value;
	Object.defineProperty(target, key, DATA_DESCRIPTOR);
	DATA_DESCRIPTOR.value = undefined;
}

/** Return whether a value is finite strict JSON with plain objects and no cycles. */
export function isJsonValue(value: unknown): value is JsonValue;
export function isJsonValue(value: unknown, options: CheckJsonOptions): boolean;
export function isJsonValue(value: unknown, options?: CheckJsonOptions): boolean {
	return check(value, options?.omitUndefinedProperties === true, options?.validateContainer);
}

type CheckFrame =
	| { isArray: true; container: unknown[]; index: number }
	| { isArray: false; container: object; values: unknown[]; index: number };

function check(
	value: unknown,
	omitUndefinedProperties: boolean,
	validateContainer?: (value: object) => boolean,
): boolean {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (typeof value !== "object") return false;

	const stack: CheckFrame[] = [];
	const active = new Set<object>();

	const enter = (current: unknown): boolean => {
		if (current === null || typeof current === "string" || typeof current === "boolean") return true;
		if (typeof current === "number") return Number.isFinite(current);
		if (typeof current !== "object") return false;
		if (validateContainer && !validateContainer(current)) return false;
		if (Array.isArray(current)) {
			if (Object.getPrototypeOf(current) !== Array.prototype) return false;
			const keys = Reflect.ownKeys(current);
			if (keys.length !== current.length + 1 || keys.some((key) => typeof key !== "string")) return false;
			if (current.length === 0) return true;
			if (active.has(current)) return false;
			active.add(current);
			stack.push({ isArray: true, container: current, index: 0 });
			return true;
		}
		const prototype = Object.getPrototypeOf(current);
		if (prototype !== Object.prototype && prototype !== null) return false;
		const keys = Reflect.ownKeys(current);
		if (keys.some((key) => typeof key !== "string")) return false;
		const values: unknown[] = [];
		for (const key of keys) {
			const descriptor = Object.getOwnPropertyDescriptor(current, key);
			if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) return false;
			if (descriptor.value === undefined && omitUndefinedProperties) continue;
			values.push(descriptor.value);
		}
		if (values.length === 0) return true;
		if (active.has(current)) return false;
		active.add(current);
		stack.push({ isArray: false, container: current, values, index: 0 });
		return true;
	};

	if (!enter(value)) return false;
	while (stack.length > 0) {
		const frame = stack[stack.length - 1]!;
		if (frame.isArray) {
			if (frame.index >= frame.container.length) {
				active.delete(frame.container);
				stack.pop();
				continue;
			}
			const descriptor = Object.getOwnPropertyDescriptor(frame.container, String(frame.index++));
			if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) return false;
			if (!enter(descriptor.value)) return false;
		} else {
			if (frame.index >= frame.values.length) {
				active.delete(frame.container);
				stack.pop();
				continue;
			}
			if (!enter(frame.values[frame.index++])) return false;
		}
	}
	return true;
}
