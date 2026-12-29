// Simplified Chinese catalog for pi.git.

import type { MessagesOf, Translation } from "@earendil-works/pi-roam/v1";
import type { messages } from "@earendil-works/pi-roam/v1/git";

export const catalog = {
	namespace: "pi.git",
	locale: "zh-Hans",
	messages: {
		failed: (words: string) => `Git 执行失败：${words}`,
		badRevision: "此范围已不属于仓库当前的修订：请刷新。",
		disallowedWrite: (command: string) => `不允许使用 Git 写入命令“${command}”。`,
		noPaths: "请至少选择一个文件。",
		invalidPath: (path: string) => `${path} 不是此仓库内的有效路径。`,
		cannotDiscardUntracked: (path: string) => `无法丢弃未跟踪的文件 ${path}。`,
		cannotDiscardSubmodule: (path: string) => `无法丢弃已修改的子模块 ${path}。`,
		cannotUnstageConflicted: (path: string) => `无法取消暂存冲突文件 ${path}。`,
		emptyCommitMessage: "提交前请填写提交信息。",
		nothingStaged: "没有已暂存的更改可提交。",
	} satisfies Partial<MessagesOf<typeof messages>>,
} satisfies Translation;
