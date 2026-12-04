import { describe, expect, it } from "vitest";
import { getPackageIdentity, parsePackageSource } from "../src/core/package-manager.ts";

describe("Package Manager git source parsing", () => {
	describe("protocol URLs without git: prefix", () => {
		it("should parse https:// URL", () => {
			expect(parsePackageSource("https://github.com/user/repo")).toMatchObject({
				type: "git",
				host: "github.com",
				path: "user/repo",
			});
		});

		it("should parse ssh:// URL", () => {
			expect(parsePackageSource("ssh://git@github.com/user/repo")).toMatchObject({
				type: "git",
				host: "github.com",
				path: "user/repo",
				repo: "ssh://git@github.com/user/repo",
			});
		});
	});

	describe("shorthand URLs with git: prefix", () => {
		it("should parse git@host:path format", () => {
			expect(parsePackageSource("git:git@github.com:user/repo")).toMatchObject({
				type: "git",
				host: "github.com",
				path: "user/repo",
				repo: "git@github.com:user/repo",
				pinned: false,
			});
		});

		it("should parse host/path shorthand", () => {
			expect(parsePackageSource("git:github.com/user/repo")).toMatchObject({
				type: "git",
				host: "github.com",
				path: "user/repo",
			});
		});

		it("should parse shorthand with ref", () => {
			expect(parsePackageSource("git:git@github.com:user/repo@v1.0.0")).toMatchObject({
				type: "git",
				host: "github.com",
				path: "user/repo",
				ref: "v1.0.0",
				pinned: true,
			});
		});
	});

	describe("unsupported without git: prefix", () => {
		it("should treat git@host:path as local without git: prefix", () => {
			expect(parsePackageSource("git@github.com:user/repo").type).toBe("local");
		});

		it("should treat host/path shorthand as local without git: prefix", () => {
			expect(parsePackageSource("github.com/user/repo").type).toBe("local");
		});
	});

	describe("identity normalization", () => {
		it.each([
			"git:git@github.com:user/repo@v1.0.0",
			"https://github.com/user/repo.git#main",
			"ssh://git@github.com/user/repo",
		])("should normalize %s to the repository identity", (source) => {
			expect(getPackageIdentity(source)).toBe("git:github.com/user/repo");
		});
	});
});
