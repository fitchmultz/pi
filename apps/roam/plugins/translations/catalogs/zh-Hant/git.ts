// Traditional Chinese catalog for pi.git.

import type { MessagesOf, Translation } from "@earendil-works/pi-roam/v1";
import type { messages } from "@earendil-works/pi-roam/v1/git";

export const catalog = {
	namespace: "pi.git",
	locale: "zh-Hant",
	messages: {
		failed: (words: string) => `Git 執行失敗：${words}`,
		badRevision: "此範圍已不在存放庫目前的修訂版本中：請重新整理。",
		disallowedWrite: (command: string) => `不允許使用 Git 寫入命令「${command}」。`,
		noPaths: "請至少選擇一個檔案。",
		invalidPath: (path: string) => `${path} 不是此存放庫內的有效路徑。`,
		cannotDiscardUntracked: (path: string) => `無法捨棄未追蹤的檔案 ${path}。`,
		cannotDiscardSubmodule: (path: string) => `無法捨棄已修改的子模組 ${path}。`,
		cannotUnstageConflicted: (path: string) => `無法取消暫存衝突檔案 ${path}。`,
		filteredPath: (path: string) =>
			`${path} 使用了 Git 篩選器驅動程式（例如 Git LFS）。請改用受信任的 Git 用戶端進行暫存或還原。`,
		skippedFilteredPaths: (paths: string) =>
			`已略過使用 Git 篩選器驅動程式（例如 Git LFS）的檔案：${paths}。請改用受信任的 Git 用戶端進行暫存或還原。`,
		commitSigningUnsupported: "此存放庫已啟用提交簽署。請改用受信任的 Git 用戶端提交。",
		emptyCommitMessage: "提交前請輸入提交訊息。",
		nothingStaged: "沒有已暫存的變更可提交。",
	} satisfies Partial<MessagesOf<typeof messages>>,
} satisfies Translation;
