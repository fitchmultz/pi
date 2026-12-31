import { isRecord } from "../src/api/json-request.ts";

export function asRecord(value: unknown, label = "object"): Record<string, unknown> {
	if (!isRecord(value)) {
		throw new Error(`Expected ${label}`);
	}
	return value;
}

export function asRecordArray(value: unknown, label = "array of objects"): Record<string, unknown>[] {
	if (!Array.isArray(value)) {
		throw new Error(`Expected ${label}`);
	}
	return value.map((entry: unknown) => asRecord(entry, label));
}

export function getOptionalRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
	const value = obj[key];
	return isRecord(value) ? value : undefined;
}

export function getRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> {
	return asRecord(obj[key], `object property ${key}`);
}

export function parseJsonObject(body: RequestInit["body"], label = "JSON object body"): Record<string, unknown> {
	if (typeof body !== "string") {
		throw new Error("Expected JSON string request body");
	}
	const parsed: unknown = JSON.parse(body);
	return asRecord(parsed, label);
}
