/**
 * Process @file CLI arguments into text content and media attachments
 */

import { access, readFile, stat } from "node:fs/promises";
import type { Api, ImageContent, MediaContent, Model } from "@earendil-works/pi-ai";
import chalk from "chalk";
import { resolve } from "path";
import { promptAttachments } from "../core/prompt-attachments.ts";
import { resolveReadPath } from "../core/tools/path-utils.ts";
import { audioInputByteLimit, checkAudioInputSize } from "../utils/audio-input.ts";
import { localDocument } from "../utils/document-file.ts";
import { processImage } from "../utils/image-process.ts";
import { mediaFileSource } from "../utils/media-file.ts";
import { audioAttachment } from "../utils/media-metadata.ts";
import { detectSupportedMediaMimeTypeFromFile } from "../utils/mime.ts";
import { stripBom } from "../utils/text.ts";

export interface ProcessedFiles {
	text: string;
	images: ImageContent[];
	attachments?: MediaContent[];
}

export interface ProcessFileOptions {
	/** Whether to auto-resize images. Default: true */
	autoResizeImages?: boolean;
	/** Selected model's inline recording limits, when available. */
	model?: Model<Api>;
}

/** Keep media in argument order, with a file reference in the prompt for each attachment. */
export async function processFileArguments(fileArgs: string[], options?: ProcessFileOptions): Promise<ProcessedFiles> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	let text = "";
	const media: MediaContent[] = [];

	for (const fileArg of fileArgs) {
		// Expand and resolve path (handles ~ expansion and macOS screenshot Unicode spaces)
		const absolutePath = resolve(resolveReadPath(fileArg, process.cwd()));

		// Check if file exists
		try {
			await access(absolutePath);
		} catch {
			console.error(chalk.red(`Error: File not found: ${absolutePath}`));
			process.exit(1);
		}

		// Check if file is empty
		const stats = await stat(absolutePath);
		if (stats.size === 0) {
			// Skip empty files
			continue;
		}

		const mimeType = await detectSupportedMediaMimeTypeFromFile(absolutePath);

		if (mimeType?.startsWith("application/")) {
			const document = await localDocument(absolutePath, mimeType, stats);
			media.push(document);
			text += `<file name="${document.filename}"></file>\n`;
			continue;
		}

		if (mimeType?.startsWith("video/")) {
			media.push({ type: "video", mimeType, source: await mediaFileSource(absolutePath, stats) });
			text += `<file name="${absolutePath}"></file>\n`;
			continue;
		}

		if (mimeType) {
			if (mimeType.startsWith("audio/")) {
				checkAudioInputSize(absolutePath, stats.size, audioInputByteLimit(mimeType, options?.model));
				const content = await readFile(absolutePath);
				media.push(await audioAttachment(content, mimeType, { path: absolutePath, stats }));
				text += `<file name="${absolutePath}"></file>\n`;
				continue;
			}
			const processed = await processImage(await readFile(absolutePath), mimeType, { autoResizeImages });

			if (!processed.ok) {
				text += `<file name="${absolutePath}">${processed.message}</file>\n`;
				continue;
			}

			media.push({
				type: "image",
				mimeType: processed.mimeType,
				data: processed.data,
			});

			// Add text reference to image with optional processing hints
			if (processed.hints.length > 0) {
				text += `<file name="${absolutePath}">${processed.hints.join("\n")}</file>\n`;
			} else {
				text += `<file name="${absolutePath}"></file>\n`;
			}
		} else {
			// Handle text file
			try {
				const content = stripBom(await readFile(absolutePath, "utf-8"));
				text += `<file name="${absolutePath}">\n${content}\n</file>\n`;
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: Could not read file ${absolutePath}: ${message}`));
				process.exit(1);
			}
		}
	}

	const { images = [], attachments } = promptAttachments(media);
	return { text, images, attachments };
}
