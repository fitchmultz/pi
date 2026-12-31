// Small PDF, video, and audio fixtures for transcript attachment tests.

import { MEDIA_CHUNK_BYTES } from "@earendil-works/pi-roam/v1/sessions";

/** One page with a green square and a comment spanning a worker chunk boundary. */
export function reportPdf(): string {
	const drawing = "0 1 0 rg 20 20 80 80 re f";
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 120] /Resources <<>> /Contents 4 0 R >>",
		`<< /Length ${drawing.length} >>\nstream\n${drawing}\nendstream`,
	];
	let pdf = "%PDF-1.7\n";
	let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const [index, object] of objects.entries()) {
		xref += `${String(pdf.length).padStart(10, "0")} 00000 n \n`;
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
	}
	pdf += `${"%padding\n".repeat(Math.floor((MEDIA_CHUNK_BYTES - pdf.length - 4) / 9))}%`;
	pdf = `${pdf.padEnd(MEDIA_CHUNK_BYTES - 3, "x")}0123456789\n`;
	return `${pdf}${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

/** One black frame, WebM/VP8, for the native player. */
export const frame = Uint8Array.from(
	atob(
		"GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIG7TbuMU6uEElTDZ1OsggEI7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmlSrXsYMPQkBNgIRMYXZmV0GETGF2ZhZUrmvIrgEAAAAAAAA/14EBc8WIAAAAAAAAAAGcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4Q7msoA4JCwgQi6gQiagQJVsIRVuYEBElTDZ6xzc6ljwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJEh4tMYXZjIGxpYnZweB9DtnWo54EAo6OBAACAEAIAnQEqCAAIAABHCIWFiJmEiAICAAwNYAD+/6tQgA==",
	),
	(ch) => ch.charCodeAt(0),
);

/** One second of 8-bit mono silence. */
export function silence(): Uint8Array {
	const bytes = new Uint8Array(8044).fill(128);
	bytes.set(
		Uint8Array.from(atob("UklGRmQfAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YUAfAAA="), (ch) => ch.charCodeAt(0)),
	);
	return bytes;
}
