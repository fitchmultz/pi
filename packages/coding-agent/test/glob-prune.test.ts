import { Minimatch } from "minimatch";
import { describe, expect, it } from "vitest";
import { buildPrefixExclusions } from "../src/core/tools/glob-prune.ts";

describe("buildPrefixExclusions", () => {
	it("anchors each sibling complement to its literal parent and leaves the leaf untouched", () => {
		expect(buildPrefixExclusions("src/**")).toEqual({
			literalDirs: ["src"],
			dirPrefix: "src/",
			exclusions: ["/{[!s]*,s,s[!r]*,sr,sr[!c]*,src?*}"],
			remainder: "**",
		});
		expect(buildPrefixExclusions("/a/b/file.ts")).toEqual({
			literalDirs: ["a", "b"],
			dirPrefix: "a/b/",
			exclusions: ["/{[!a]*,a?*}", "/a/{[!b]*,b?*}"],
			remainder: "file.ts",
		});
	});

	it.each([false, true])("excludes shorter, longer and differing names with ignoreCase=%s", (ignoreCase) => {
		const plan = buildPrefixExclusions("Src/A1/**/*.ts", { ignoreCase });
		if (!plan) {
			throw new Error("Expected prefix exclusion plan");
		}
		expect(plan.literalDirs).toEqual(["Src", "A1"]);
		expect(plan.dirPrefix).toBe(ignoreCase ? "[sS][rR][cC]/[aA]1/" : "Src/A1/");
		expect(plan.remainder).toBe("**/*.ts");
		const [root, child] = plan.exclusions.map((glob) => new Minimatch(glob, { dot: true }));
		for (const sibling of ["S", "Sr", "Srcx", "Srx", "Sx", ".hidden", "-dir", "文"]) {
			expect(root.match(`/${sibling}`)).toBe(true);
		}
		expect(root.match("/Src")).toBe(false);
		expect(root.match("/sRC")).toBe(!ignoreCase);
		expect(child.match("/Src/A1")).toBe(false);
		expect(child.match("/Src/a1")).toBe(!ignoreCase);
		expect(child.match("/src/A2")).toBe(ignoreCase);
		expect(child.match("/Src/A2")).toBe(true);
		expect(child.match("/other/A2")).toBe(false);
	});

	it.each(["-dir", ".git", "@scope", "a+b.c_d-1"])("keeps literal punctuation in %s", (segment) => {
		const plan = buildPrefixExclusions(`${segment}/*`);
		if (!plan) {
			throw new Error("Expected prefix exclusion plan");
		}
		expect(plan.dirPrefix).toBe(`${segment}/`);
		const complement = new Minimatch(plan.exclusions[0], { dot: true });
		expect(complement.match(`/${segment}`)).toBe(false);
		expect(complement.match(`/${segment}x`)).toBe(true);
	});

	it.each(["", "*.ts", "src/", "a/b/", "//a/b", "{src,test}/**", "**/src", "a?/b", "[a]/b", "./b", "../b", "!a/b"])(
		"does not prune %j",
		(pattern) => expect(buildPrefixExclusions(pattern)).toBeUndefined(),
	);

	it.each(["*/src/**/*.ts", "{a,b}/**", "./file", "../file", "/file", "!foo.ts", "文/leaf"])(
		"stops before %j without dropping the safe prefix",
		(remainder) => {
			expect(buildPrefixExclusions(`lib/${remainder}`)).toMatchObject({ literalDirs: ["lib"], remainder });
		},
	);

	it("bounds the length and depth of generated exclusions without shortening the remainder", () => {
		const max = "a".repeat(64);
		expect(buildPrefixExclusions(`${max}x/**`)).toBeUndefined();
		expect(buildPrefixExclusions(`${max}/${max}x/**`)).toMatchObject({
			literalDirs: [max],
			remainder: `${max}x/**`,
		});
		const deep = buildPrefixExclusions("a/b/c/d/e/f/g/h/i/j/*.ts");
		if (!deep) {
			throw new Error("Expected prefix exclusion plan");
		}
		expect(deep.exclusions).toHaveLength(8);
		expect(deep.dirPrefix).toBe("a/b/c/d/e/f/g/h/");
		expect(deep.remainder).toBe("i/j/*.ts");
	});
});
