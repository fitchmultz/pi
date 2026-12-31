import { describe, expect, it } from "vitest";
import { getPackageIdentity, parsePackageSource } from "../src/core/package-manager.ts";

describe("package source parsing", () => {
	it.each([
		{ source: "https://github.com/user/repo", repo: "https://github.com/user/repo" },
		{ source: "git:https://github.com/user/repo", repo: "https://github.com/user/repo" },
		{ source: "https://github.com/user/repo.git", repo: "https://github.com/user/repo.git" },
		{ source: "git:github.com/user/repo", repo: "https://github.com/user/repo" },
		{ source: "ssh://git@github.com/user/repo", repo: "ssh://git@github.com/user/repo" },
		{ source: "git:git@github.com:user/repo", repo: "git@github.com:user/repo" },
		{ source: "git:git@github.com:user/repo.git", repo: "git@github.com:user/repo.git" },
		{ source: "git:git@github.com:user/repo@v1.0.0", repo: "git@github.com:user/repo", ref: "v1.0.0" },
		{ source: "https://github.com/user/repo@v1.2.3", repo: "https://github.com/user/repo", ref: "v1.2.3" },
		{
			source: "https://github.com/user/repo@feature/branch",
			repo: "https://github.com/user/repo",
			ref: "feature/branch",
		},
		{ source: "ssh://git@github.com/user/repo@v1", repo: "ssh://git@github.com/user/repo", ref: "v1" },
	])("resolves $source to the same GitHub package", ({ source, repo, ref }) => {
		expect(parsePackageSource(source)).toMatchObject({
			type: "git",
			host: "github.com",
			path: "user/repo",
			repo,
			ref,
			pinned: ref !== undefined,
		});
		expect(getPackageIdentity(source)).toBe("git:github.com/user/repo");
	});

	it.each(["gitlab.com", "bitbucket.org", "codeberg.org"])("preserves the repository host %s", (host) => {
		const source = `https://${host}/user/repo`;
		expect(parsePackageSource(source)).toMatchObject({ type: "git", host, path: "user/repo" });
		expect(getPackageIdentity(source)).toBe(`git:${host}/user/repo`);
	});

	it("treats a GitHub URL fragment as a pinned ref without changing package identity", () => {
		const source = "https://github.com/user/repo.git#main";
		expect(parsePackageSource(source)).toMatchObject({ type: "git", ref: "main", pinned: true });
		expect(getPackageIdentity(source)).toBe("git:github.com/user/repo");
	});

	it("keeps distinct repository identities", () => {
		expect(getPackageIdentity("git:git@github.com:user/other-repo")).toBe("git:github.com/user/other-repo");
	});

	it.each([
		"git@github.com:user/repo",
		"github.com/user/repo",
		"/absolute/path/to/package",
		"./packages/agent-timers",
		"../packages/agent-timers",
	])("treats %s as a local path", (source) => {
		expect(parsePackageSource(source)).toEqual({ type: "local", path: source });
	});

	it.each([
		["npm:@scope/pkg@1.2.3", true],
		["npm:@scope/pkg@^1.2.3", false],
		["npm:pkg", false],
	])("treats %s as pinned: %s", (source, pinned) => {
		expect(parsePackageSource(source)).toMatchObject({ type: "npm", pinned });
	});
});
