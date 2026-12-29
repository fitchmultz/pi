// German catalog for pi.git.

import type { MessagesOf, Translation } from "@earendil-works/pi-roam/v1";
import type { messages } from "@earendil-works/pi-roam/v1/git";

export const catalog = {
	namespace: "pi.git",
	locale: "de",
	messages: {
		failed: (words: string) => `Git ist fehlgeschlagen: ${words}`,
		badRevision: "Diese Auswahl gehört nicht mehr zu den Revisionen des Repositorys: Aktualisiere die Ansicht.",
		disallowedWrite: (command: string) => `Der Git-Schreibbefehl „${command}“ ist nicht erlaubt.`,
		noPaths: "Wähle mindestens eine Datei aus.",
		invalidPath: (path: string) => `${path} ist kein gültiger Pfad in diesem Repository.`,
		cannotDiscardUntracked: (path: string) => `Unversionierte Datei ${path} kann nicht verworfen werden.`,
		cannotDiscardSubmodule: (path: string) => `Geändertes Submodul ${path} kann nicht verworfen werden.`,
		cannotUnstageConflicted: (path: string) => `Konfliktdatei ${path} kann nicht aus dem Index entfernt werden.`,
		filteredPath: (path: string) =>
			`${path} verwendet einen Git-Filtertreiber (wie Git LFS). Merke die Datei über einen vertrauenswürdigen Git-Client vor oder stelle sie dort wieder her.`,
		skippedFilteredPaths: (paths: string) =>
			`Dateien mit Git-Filtertreiber (wie Git LFS) übersprungen: ${paths}. Merke sie über einen vertrauenswürdigen Git-Client vor oder stelle sie dort wieder her.`,
		commitSigningUnsupported:
			"In diesem Repository ist das Signieren von Commits aktiviert. Committe stattdessen über einen vertrauenswürdigen Git-Client.",
		emptyCommitMessage: "Schreibe vor dem Committen eine Commit-Nachricht.",
		nothingStaged: "Es gibt keine vorgemerkten Änderungen zum Committen.",
	} satisfies Partial<MessagesOf<typeof messages>>,
} satisfies Translation;
