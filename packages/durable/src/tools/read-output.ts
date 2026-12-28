import { lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";

const image = obj({ type: lit("image"), data: str(), mimeType: str() }, { open: true });
const kind = union([lit("image"), lit("audio"), lit("video"), lit("document")]);
const media = {
	type: kind,
	mimeType: str(),
	size: num(),
	filename: opt(str()),
	durationSec: opt(num()),
	pageCount: opt(num()),
	options: opt(obj({}, { open: true })),
	note: str(),
};

/** The host result, before code mode replaces storage references with handles. */
export const readStructuredOutputSchema = union([
	str(),
	image,
	obj({ type: lit("audio"), mimeType: str(), data: opt(str()), note: opt(str()) }, { open: true }),
	obj({ ...media, kind, blobRef: str(), sha256: str() }, { open: true }),
]);

/** Nested reads always defer audio. Only small images have inline bytes in a script. */
export const readScriptOutputSchema = union([str(), image, obj({ ...media, handle: str() }, { open: true })]);
