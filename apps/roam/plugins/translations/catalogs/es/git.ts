// Spanish catalog for pi.git.

import type { MessagesOf, Translation } from "@earendil-works/pi-roam/v1";
import type { messages } from "@earendil-works/pi-roam/v1/git";

export const catalog = {
	namespace: "pi.git",
	locale: "es",
	messages: {
		failed: (words: string) => `Error de Git: ${words}`,
		badRevision: "Este rango ya no forma parte de las revisiones del repositorio: actualiza.",
		disallowedWrite: (command: string) => `El comando de escritura de Git «${command}» no está permitido.`,
		noPaths: "Elige al menos un archivo.",
		invalidPath: (path: string) => `${path} no es una ruta válida dentro de este repositorio.`,
		cannotDiscardUntracked: (path: string) => `No se puede descartar el archivo sin seguimiento ${path}.`,
		cannotDiscardSubmodule: (path: string) => `No se puede descartar el submódulo modificado ${path}.`,
		cannotUnstageConflicted: (path: string) => `No se puede desmarcar el archivo con conflicto ${path}.`,
		filteredPath: (path: string) =>
			`${path} usa un filtro de Git (como Git LFS). Prepáralo o restáuralo desde un cliente Git de confianza.`,
		skippedFilteredPaths: (paths: string) =>
			`Se omitieron archivos que usan un filtro de Git (como Git LFS): ${paths}. Prepáralos o restáuralos desde un cliente Git de confianza.`,
		commitSigningUnsupported:
			"La firma de commits está habilitada en este repositorio. Confirma desde un cliente Git de confianza.",
		emptyCommitMessage: "Escribe un mensaje de commit antes de confirmar.",
		nothingStaged: "No hay cambios preparados para confirmar.",
	} satisfies Partial<MessagesOf<typeof messages>>,
} satisfies Translation;
