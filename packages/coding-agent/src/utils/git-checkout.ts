import { createHash } from "node:crypto";
import {
	constants,
	type Dirent,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmdirSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { chmod, cp, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { basename, dirname, join, normalize, relative, resolve, sep } from "node:path";
import { threadId } from "node:worker_threads";
import { atomicWriteFileSync } from "./atomic-file.ts";
import { spawnProcessSync } from "./child-process.ts";

// Generations are siblings so relative dependencies keep the same parent. The stable package
// path is a relative selector; neither npm's build directory nor its absolute links ever move.
const GIT_STAGE_PREFIX = ".pi-git-";
const generationName = /^\.pi-git-[a-zA-Z0-9]{6}$/;
const ABANDONED_STAGE_AGE_MS = 60 * 60 * 1000;

/** Never enumerate an in-progress build, its metadata or saved local files as another package. */
export function isGitGenerationEntry(name: string): boolean {
	return generationName.test(name.replace(/\.(?:state|original(?:\.local)?)$/, ""));
}

/** Only the one-time conversion from a physical checkout needs GNU mv. */
export function supportsGitExchange(): boolean {
	return (
		process.platform !== "win32" &&
		(spawnProcessSync("mv", ["--help"], { encoding: "utf8", stdio: "pipe" }).stdout?.includes("--exchange") ?? false)
	);
}

function checkoutOwner(dir: string): string | undefined {
	if (!generationName.test(basename(dir))) return undefined;
	const state = `${dir}.state`;
	if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
	if (!lstatSync(state, { throwIfNoEntry: false })?.isDirectory()) return undefined;
	const marker = join(state, "owner");
	if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile()) return undefined;
	try {
		const owner = readFileSync(marker, "utf8");
		return owner && owner === basename(owner) && owner !== "." && owner !== ".." ? owner : undefined;
	} catch (error) {
		// A sibling's writer can retire its state while we enumerate this directory.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

/** Only follow Pi's own sibling selectors, never an arbitrary link into another checkout. */
export function selectedGitCheckout(live: string): string | undefined {
	if (!lstatSync(live, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
	const link = readlinkSync(live);
	if (!generationName.test(link)) return undefined;
	const dir = join(dirname(live), link);
	return checkoutOwner(dir) === basename(live) ? dir : undefined;
}

/** Map a pinned Git package path to the live install for a new process, even after an update. */
export function resolveGitPackagePath(filePath: string): string {
	if (!filePath.includes(GIT_STAGE_PREFIX)) return filePath;
	try {
		for (let dir = normalize(filePath); dir !== dirname(dir); dir = dirname(dir)) {
			const owner = checkoutOwner(dir);
			if (!owner) continue;
			const live = join(dirname(dir), owner);
			return selectedGitCheckout(live) ? join(live, relative(dir, filePath)) : filePath;
		}
	} catch {
		// Removal or pruning can retire the selector or its metadata during lookup.
	}
	return filePath;
}

const pins = new Set<string>();
// Workers share a PID but run their own exit hooks. One must not unpin another's code.
const reader = threadId ? `${process.pid}-${threadId}` : String(process.pid);
let readerStart: number | undefined;

function processStart(pid: number): number | undefined {
	if (process.platform === "win32") return undefined;
	const result = spawnProcessSync("ps", ["-p", String(pid), "-o", "lstart="], {
		encoding: "utf8",
		env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
	});
	if (result.status !== 0) return undefined;
	const start = Date.parse(`${result.stdout.trim()} GMT`);
	return Number.isFinite(start) ? start : undefined;
}

function readPinStart(pin: string): string | undefined {
	try {
		return readFileSync(join(pin, "start"), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function removePin(pin: string): void {
	try {
		const stat = lstatSync(pin);
		if (stat.isDirectory()) {
			const start = join(pin, "start");
			if (existsSync(start)) unlinkSync(start);
			removeEmptyDirectory(pin);
		} else if (stat.isFile() && stat.size === 0) {
			unlinkSync(pin);
		}
	} catch {
		// A concurrent exit or prune can remove the pin first.
	}
}

function removeEmptyDirectory(path: string): void {
	try {
		rmdirSync(path);
	} catch {
		// A concurrent removal may already have retired it. Never remove unknown contents.
	}
}

/** Resolve and pin the same generation. Never pass a stale, unpinned real path to the module loader. */
export function pinGitImport(file: string): string {
	let resolved: string;
	try {
		resolved = realpathSync.native(file);
	} catch (error) {
		// Jiti can resolve a virtual entry. Still resolve and pin its parent, and never
		// pass through a dangling symlink or a checkout that disappeared.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || lstatSync(file, { throwIfNoEntry: false })) throw error;
		resolved = join(realpathSync.native(dirname(file)), basename(file));
	}
	for (;;) {
		const start = resolved.lastIndexOf(`${sep}${GIT_STAGE_PREFIX}`);
		if (start < 0) return resolved;
		const dir = resolved.slice(0, resolved.indexOf(sep, start + 1));
		const state = `${dir}.state`;
		const pin = join(state, reader);
		if (!generationName.test(basename(dir)) || pins.has(pin)) return resolved;

		let managed = false;
		try {
			if (lstatSync(state, { throwIfNoEntry: false })?.isDirectory() && existsSync(join(state, "stamp"))) {
				managed = true;
				const owner = readFileSync(join(state, "owner"), "utf8");
				if (!owner || owner !== basename(owner)) throw new Error(`Invalid Git checkout owner at ${dir}`);
				if (pinSelectedCheckout(dir, join(dirname(dir), owner), pin)) return resolved;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const next = realpathSync.native(file);
		if (next === resolved) {
			if (managed) throw new Error(`Git checkout is no longer selected: ${dir}`);
			return resolved; // An unrelated directory with a generation-like name.
		}
		resolved = next;
	}
}

// A writer unselects before checking readers. Either it sees this pin or we see the
// changed selector. Never recreate a retired state directory or remove someone else's pin.
function pinSelectedCheckout(dir: string, live: string, pin: string): boolean {
	let created = false;
	try {
		mkdirSync(pin);
		created = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const old = lstatSync(pin);
		if (old.isFile() && old.size === 0) {
			unlinkSync(pin);
			mkdirSync(pin);
			created = true;
		} else if (!old.isDirectory()) throw error;
	}
	try {
		// A recycled PID can also encounter its predecessor's pin while the checkout is still selected.
		readerStart ??= processStart(process.pid);
		const start = String(readerStart ?? "");
		if (created || readPinStart(pin) !== start)
			atomicWriteFileSync(join(pin, "start"), start, undefined, { fsync: false });
		if (selectedGitCheckout(live) !== dir) return false;
		if (!pins.size) process.once("exit", () => pins.forEach(removePin));
		pins.add(pin);
		return true;
	} finally {
		if (created && !pins.has(pin)) removePin(pin);
	}
}

function inUse(state: string): boolean {
	for (const name of readdirSync(state)) {
		const pid = /^([1-9]\d*)(?:-[1-9]\d*)?$/.exec(name)?.[1];
		if (!pid) continue;
		const pin = join(state, name);
		try {
			process.kill(Number(pid), 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") {
				removePin(pin);
				continue;
			}
			if ((error as NodeJS.ErrnoException).code !== "EPERM") return true;
		}
		const current = processStart(Number(pid));
		if (current === undefined) return true;
		const stat = lstatSync(pin, { throwIfNoEntry: false });
		if (!stat) continue;
		const started = stat.isDirectory() ? readPinStart(pin) : undefined;
		// Legacy empty pins give only an upper bound on their reader's start.
		if (started ? started === String(current) : stat.mtimeMs >= current) return true;
		removePin(pin);
	}
	return false;
}

// Include ignored and untracked files. Git status alone cannot distinguish a build artifact
// from local work added since installation. Fetches and index refreshes are not local edits.
function checkoutStamp(dir: string): string {
	const hash = createHash("sha256");
	let trackedFinderFiles: Set<string> | undefined;
	function visit(path: string): void {
		const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
		if (!stat) return;
		if (stat.isDirectory()) {
			for (const name of readdirSync(path).sort()) visit(join(path, name));
		} else {
			// Finder writes metadata just by opening a folder. Preserve deliberately versioned files.
			if (stat.isFile() && basename(path) === ".DS_Store") {
				if (!trackedFinderFiles) {
					const tracked = spawnProcessSync("git", ["ls-files", "-z", "--", ".DS_Store", "*/.DS_Store"], {
						cwd: dir,
						encoding: "utf8",
						stdio: "pipe",
					});
					if (tracked.status === 0) trackedFinderFiles = new Set(tracked.stdout.split("\0").map(normalize));
				}
				if (trackedFinderFiles && !trackedFinderFiles.has(relative(dir, path))) return;
			}
			hash.update(`${relative(dir, path)}\0${stat.ino}:${stat.ctimeNs}:${stat.size}\0`);
		}
	}
	for (const name of readdirSync(dir).sort()) if (name !== ".git" && name !== "node_modules") visit(join(dir, name));
	for (const name of ["HEAD", "config", "refs/heads", "refs/stash"]) visit(join(dir, ".git", name));
	return hash.digest("hex");
}

// Path lookup only needs the owner. Pruning also needs a baseline to detect local edits.
function stampedCheckoutOwner(dir: string): string | undefined {
	const owner = checkoutOwner(dir);
	return owner && lstatSync(join(`${dir}.state`, "stamp"), { throwIfNoEntry: false })?.isFile() ? owner : undefined;
}

/** Find deferred removals even after their package disappeared from settings. Never descend into a checkout or backup. */
export function* gitCheckoutOwnersToPrune(root: string): Generator<string> {
	let entries: Dirent[];
	try {
		if (!statSync(root, { throwIfNoEntry: false })?.isDirectory() || existsSync(join(root, ".git"))) return;
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		// An install parent may disappear as another writer finishes removing its last package.
		return;
	}
	const counts = new Map<string, number>();
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name === "node_modules") continue;
		const dir = join(root, entry.name);
		if (!isGitGenerationEntry(entry.name)) {
			yield* gitCheckoutOwnersToPrune(dir);
			continue;
		}
		const owner = stampedCheckoutOwner(dir);
		if (!owner) continue;
		const live = join(root, owner);
		counts.set(live, (counts.get(live) ?? 0) + 1);
	}
	// Avoid taking locks on healthy installs. Only the check under the lock decides what to delete.
	for (const [live, count] of counts) {
		if (count > 2 || !lstatSync(live, { throwIfNoEntry: false })) yield live;
	}
}

/** A removed selector can leave builds in use by other Pi processes. */
export function* ownedGitCheckouts(live: string): Generator<string> {
	if (!existsSync(dirname(live))) return;
	for (const name of readdirSync(dirname(live))) {
		if (!generationName.test(name)) continue;
		const dir = join(dirname(live), name);
		if (stampedCheckoutOwner(dir) === basename(live)) yield dir;
	}
}

/** Return the most recent non-selected generation owned by `live`, to keep one rollback target while pruning older leftovers. */
export function latestPreviousGitCheckout(live: string, selected: string): string | undefined {
	let latestDir: string | undefined;
	let latestMtime = -1n;
	for (const dir of ownedGitCheckouts(live)) {
		if (dir === selected) continue;
		// Stat the immutable `owner` marker rather than `${dir}.state` itself: removing a PID pin updates the directory mtime.
		const stat = lstatSync(join(`${dir}.state`, "owner"), { bigint: true, throwIfNoEntry: false });
		const mtime = stat?.mtimeNs ?? 0n;
		if (latestDir === undefined || mtime > latestMtime) {
			latestDir = dir;
			latestMtime = mtime;
		}
	}
	return latestDir;
}

function inspectGit(dir: string, args: string[]): string | undefined {
	const result = spawnProcessSync("git", ["--no-optional-locks", ...args], {
		cwd: dir,
		encoding: "utf8",
		stdio: "pipe",
	});
	return result.status === 0 ? result.stdout : undefined;
}

// A global ignore or a private .git/info/exclude rule does not classify someone's local files as build output.
function ignoresDist(dir: string): boolean {
	// Ask about the directory itself: "dist/" can match "dist/*" despite re-included children.
	// Verbose check-ignore also reports negations.
	const rule = inspectGit(dir, ["check-ignore", "-v", "--", "dist"]);
	return (
		!!rule &&
		/^\.gitignore:\d+:[^!]/.test(rule) &&
		inspectGit(dir, ["ls-files", "--error-unmatch", "--", ".gitignore"]) === ".gitignore\n"
	);
}

function redundantRefs(dir: string, installed: string): boolean {
	const refs = inspectGit(dir, ["show-ref", "--head", "--hash"]);
	if (!refs) return false;
	const tips = refs.trim().split("\n");
	const entries = join(dir, ".git", "worktrees");
	if (existsSync(entries)) {
		try {
			for (const name of readdirSync(entries)) {
				const admin = join(entries, name);
				if (existsSync(join(admin, "locked"))) return false;
				// show-ref omits detached worktree HEADs, including ones whose working trees disappeared.
				const head = inspectGit(dir, ["rev-parse", "--verify", `worktrees/${name}/HEAD`]);
				if (!head) return false;
				tips.push(head.trim());
				const file = resolve(admin, readFileSync(join(admin, "gitdir"), "utf8").trimEnd());
				if (basename(file) !== ".git") return false;
				if (!lstatSync(dirname(file), { throwIfNoEntry: false })) continue;
				// A moved repository can still repair a broken backlink and recover staged-only work.
				// Skip a copied registration only when the tree points to another existing admin directory.
				if (!lstatSync(file).isFile()) return false;
				const backlink = readFileSync(file, "utf8").trimEnd();
				if (!backlink.startsWith("gitdir: ")) return false;
				const target = realpathSync(resolve(dirname(file), backlink.slice("gitdir: ".length)));
				if (target === realpathSync(admin) || !lstatSync(join(target, "gitdir")).isFile()) return false;
			}
		} catch {
			return false;
		}
	}
	return inspectGit(installed, ["rev-list", "-1", ...tips, "--not", "--all"]) === "";
}

// Older Pi versions also retired edited generations by removing their state. A name and
// age alone cannot distinguish those saved working trees from interrupted staging clones.
function isRedundantClone(dir: string, installed: string): boolean {
	const status = inspectGit(dir, ["status", "--porcelain", "-z", "--ignored=matching", "--untracked-files=normal"]);
	if (status === undefined) return false;
	for (const entry of status.split("\0")) {
		if (!entry || entry === "!! node_modules/") continue;
		if (entry === "!! dist/" && ignoresDist(dir)) continue;
		if ((entry.startsWith("!! ") || entry.startsWith("?? ")) && basename(entry.slice(3)) === ".DS_Store") continue;
		return false;
	}
	// A clean working tree can still hold unpublished commits, branches or a stash.
	return redundantRefs(dir, installed);
}

async function pruneAbandonedStages(root: string): Promise<void> {
	const entries = readdirSync(root, { withFileTypes: true });
	// Before publication a stage has no state, but its writer still holds the install lock.
	// We already hold one such lock. Leave the sweep to the last writer in this directory.
	if (entries.filter((entry) => entry.name.endsWith(".pi-update-incomplete.lock")).length > 1) return;
	const cutoff = Date.now() - ABANDONED_STAGE_AGE_MS;
	const stages = entries.filter((entry) => {
		const { name } = entry;
		if (!entry.isDirectory() || !generationName.test(name)) return false;
		const dir = join(root, name);
		if (lstatSync(`${dir}.state`, { throwIfNoEntry: false })) return false;
		const stat = lstatSync(dir, { throwIfNoEntry: false });
		return stat?.isDirectory() && stat.mtimeMs < cutoff;
	});
	if (!stages.length) return;

	const selected = new Set<string>();
	const installed = new Map<string, string>();
	for (const entry of entries) {
		if (!entry.isSymbolicLink()) continue;
		const link = join(root, entry.name);
		selected.add(basename(readlinkSync(link)));
		const checkout = selectedGitCheckout(link);
		if (!checkout) continue;
		const origin = inspectGit(checkout, ["remote", "get-url", "origin"]);
		if (origin) installed.set(origin, checkout);
	}
	const abandoned = stages.filter(({ name }) => {
		if (selected.has(name)) return false;
		const dir = join(root, name);
		if (!lstatSync(join(dir, ".git"), { throwIfNoEntry: false })?.isDirectory()) return readdirSync(dir).length === 0;
		const origin = inspectGit(dir, ["remote", "get-url", "origin"]);
		const checkout = origin && installed.get(origin);
		return checkout && isRedundantClone(dir, checkout);
	});
	if (!abandoned.length) return;
	// Like fork release pruning, check open files, working directories and command lines.
	// Missing process inspection tools must not turn uncertainty into permission to delete.
	const options = { encoding: "utf8", maxBuffer: Infinity } as const;
	const files = spawnProcessSync("lsof", ["-nP", "-Fn"], options);
	const commands = spawnProcessSync("ps", ["-axww", "-o", "args="], options);
	if (files.status !== 0 || commands.status !== 0) return;
	for (const { name } of abandoned) {
		if (files.stdout.includes(name) || commands.stdout.includes(name)) continue;
		const dir = join(root, name);
		if (lstatSync(`${dir}.state`, { throwIfNoEntry: false })) continue;
		const stat = lstatSync(dir, { throwIfNoEntry: false });
		if (!stat?.isDirectory() || stat.mtimeMs >= cutoff) continue;
		if (existsSync(join(dir, ".git"))) await rm(dir, { recursive: true, force: true });
		else removeEmptyDirectory(dir);
	}
}

/** Under the per-install lock, retain the selected and previous generations plus active or edited ones. */
export async function pruneGitCheckouts(
	live: string,
	previous: string | undefined,
	retained: (path: string) => void,
): Promise<{ deferred: boolean }> {
	const selected = selectedGitCheckout(live);
	let deferred = false;
	for (const dir of ownedGitCheckouts(live)) {
		if (dir === selected || dir === previous) continue;
		const state = `${dir}.state`;
		if (inUse(state)) {
			deferred = true;
			continue;
		}
		const edited = readFileSync(join(state, "stamp"), "utf8") !== checkoutStamp(dir);
		if (edited) {
			retained(dir);
		} else {
			await rm(dir, { recursive: true });
		}
		// A saved working tree is no longer an install or a deferred removal. Retire only
		// Pi's bookkeeping, leaving unknown contents in the sidecar alone.
		unlinkSync(join(state, "owner"));
		unlinkSync(join(state, "stamp"));
		// Leave the sidecar as evidence that this was intentionally saved, not abandoned.
		if (!edited) removeEmptyDirectory(state);
	}
	await pruneAbandonedStages(dirname(live));
	return { deferred };
}

// Keep both the index and working tree if the original has tracked edits. Otherwise
// save only untracked files: pre-selector checkouts have no build inventory.
async function retireOriginal(original: string, installed: string, retained: (path: string) => void): Promise<void> {
	const tracked = spawnProcessSync("git", ["status", "--porcelain", "--untracked-files=no"], {
		cwd: original,
		encoding: "utf8",
		stdio: "pipe",
	});
	if (tracked.status !== 0 || tracked.stdout || !redundantRefs(original, installed)) {
		retained(original);
		return;
	}
	const local = `${original}.local`;
	const files = spawnProcessSync("git", ["ls-files", "-z", "--others", "--directory", "--exclude=/node_modules/"], {
		cwd: original,
		encoding: "utf8",
		stdio: "pipe",
		maxBuffer: Infinity,
	});
	if (files.status !== 0 || files.stdout.includes("\uFFFD")) {
		retained(original);
		return;
	}
	const saved = files.stdout.split("\0").filter((file) => file && (file !== "dist/" || !ignoresDist(original)));
	if (saved.length) {
		mkdirSync(local, { mode: 0o700 });
		for (const file of saved) {
			const dest = join(local, file.replace(/\/$/, ""));
			mkdirSync(dirname(dest), { recursive: true });
			await rename(join(original, file), dest);
		}
		retained(local);
	}
	await rm(original, { recursive: true });
}

/** Publish only after preparation succeeds. Migration preserves the original unclassified local files. */
export async function stageGitCheckout(
	live: string,
	prepare: (stage: string) => Promise<void>,
	retained: (path: string) => void,
	operation: "install" | "update" | "repair",
): Promise<void> {
	const previous = selectedGitCheckout(live);
	const current = previous ?? live;
	const old = lstatSync(current, { throwIfNoEntry: false });
	if (old && (!old.isDirectory() || !lstatSync(join(current, ".git")).isDirectory())) {
		throw new Error(`Expected a standalone Git checkout at ${live}`);
	}
	const original = old && checkoutStamp(current);
	const stage = await mkdtemp(join(dirname(live), GIT_STAGE_PREFIX));
	const state = `${stage}.state`;
	const link = `${stage}.original`;
	let createdState = false;
	let createdLink = false;
	try {
		if (old) {
			// A revision switch populates the worktree from Git. Only a repair
			// needs the existing files, including local edits to tracked paths.
			const source = operation === "repair" ? "." : ".git";
			await cp(join(current, source), join(stage, source), {
				recursive: true,
				verbatimSymlinks: true,
				mode: constants.COPYFILE_FICLONE,
				filter: (path) => path !== join(current, "node_modules"),
			});
		}
		await prepare(stage);
		if (old) await chmod(stage, old.mode);
		mkdirSync(state, { mode: 0o700 });
		createdState = true;
		writeFileSync(join(state, "stamp"), checkoutStamp(stage));
		writeFileSync(join(state, "owner"), basename(live));
		if (old && (realpathSync(live) !== realpathSync(current) || checkoutStamp(current) !== original)) {
			throw new Error(`Git checkout changed during update: ${live}`);
		}
		await symlink(basename(stage), old ? link : live);
		createdLink = !!old;
		if (previous) {
			await rename(link, live);
		} else if (old) {
			const result = spawnProcessSync("mv", ["-T", "--exchange", "--no-copy", "--", live, link], {
				encoding: "utf8",
				stdio: "pipe",
			});
			if (result.error) throw result.error;
			if (result.status !== 0) throw new Error(`Cannot convert Git checkout ${live}: ${result.stderr.trim()}`);
		}
	} catch (error) {
		if (createdLink) await rm(link, { force: true });
		if (createdState) await rm(state, { recursive: true, force: true });
		await rm(stage, { recursive: true, force: true });
		throw error;
	}
	if (old && !previous) await retireOriginal(link, stage, retained);
	await pruneGitCheckouts(live, previous, retained);
}
