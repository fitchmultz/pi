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
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { chmod, cp, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { basename, dirname, join, normalize, relative, resolve } from "node:path";
import { threadId } from "node:worker_threads";
import { atomicWriteFileSync, fileErrorCode } from "./atomic-file.ts";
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
	if (process.platform === "win32") {
		return false;
	}
	const result = spawnProcessSync("mv", ["--help"], { encoding: "utf8", stdio: "pipe" });
	return result.error === undefined && result.stdout.includes("--exchange");
}

function isValidOwnerName(owner: string): boolean {
	return owner.length > 0 && owner === basename(owner) && owner !== "." && owner !== "..";
}

function checkoutOwner(dir: string): string | undefined {
	const state = `${dir}.state`;
	const marker = join(state, "owner");
	if (!generationName.test(basename(dir)) || !isDirectory(dir) || !isDirectory(state) || !isFile(marker)) {
		return undefined;
	}
	// A sibling's writer can retire its state while we enumerate this directory.
	const owner = ignoreEnoent(() => readFileSync(marker, "utf8"));
	return owner !== undefined && isValidOwnerName(owner) ? owner : undefined;
}

/** Only follow Pi's own sibling selectors, never an arbitrary link into another checkout. */
export function selectedGitCheckout(live: string): string | undefined {
	if (lstatSync(live, { throwIfNoEntry: false })?.isSymbolicLink() !== true) {
		return undefined;
	}
	const link = readlinkSync(live);
	if (!generationName.test(link)) {
		return undefined;
	}
	const dir = join(dirname(live), link);
	return checkoutOwner(dir) === basename(live) ? dir : undefined;
}

/** Map a pinned Git package path to the live install for a new process, even after an update. */
export function resolveGitPackagePath(filePath: string): string {
	if (!filePath.includes(GIT_STAGE_PREFIX)) {
		return filePath;
	}
	try {
		for (let dir = normalize(filePath); dir !== dirname(dir); dir = dirname(dir)) {
			const owner = checkoutOwner(dir);
			if (owner === undefined) {
				continue;
			}
			const live = join(dirname(dir), owner);
			return selectedGitCheckout(live) !== undefined ? join(live, relative(dir, filePath)) : filePath;
		}
	} catch {
		// Removal or pruning can retire the selector or its metadata during lookup.
	}
	return filePath;
}

const pins = new Set<string>();
// Workers share a PID but run their own exit hooks. One must not unpin another's code.
const reader = threadId !== 0 ? `${process.pid}-${threadId}` : String(process.pid);
let readerStart: number | undefined;

function processStart(pid: number): number | undefined {
	if (process.platform === "win32") {
		return undefined;
	}
	const result = spawnProcessSync("ps", ["-p", String(pid), "-o", "lstart="], {
		encoding: "utf8",
		env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
	});
	if (result.status !== 0) {
		return undefined;
	}
	const start = Date.parse(`${result.stdout.trim()} GMT`);
	return Number.isFinite(start) ? start : undefined;
}

function readPinStart(pin: string): string | undefined {
	return ignoreEnoent(() => readFileSync(join(pin, "start"), "utf8"));
}

function removePin(pin: string): void {
	try {
		const stat = lstatSync(pin);
		if (stat.isDirectory()) {
			const start = join(pin, "start");
			if (existsSync(start)) {
				unlinkSync(start);
			}
			removeEmptyDirectory(pin);
		} else if (stat.isFile() && stat.size === 0) {
			unlinkSync(pin);
		}
	} catch {
		// A concurrent exit or prune can remove the pin first.
	}
}

function resolveImportPath(file: string): string {
	try {
		return realpathSync.native(file);
	} catch (error) {
		// Jiti can resolve a virtual entry. Still resolve and pin its parent, and never
		// pass through a dangling symlink or a checkout that disappeared.
		if (!isEnoent(error) || lstatSync(file, { throwIfNoEntry: false }) !== undefined) {
			throw error;
		}
		return join(realpathSync.native(dirname(file)), basename(file));
	}
}

function tryPinManagedCheckout(dir: string, state: string, pin: string): "pinned" | "unmanaged" | "unselected" {
	let managed = false;
	try {
		if (!isDirectory(state) || !existsSync(join(state, "stamp"))) {
			return "unmanaged";
		}
		managed = true;
		const owner = readFileSync(join(state, "owner"), "utf8");
		if (owner.length === 0 || owner !== basename(owner)) {
			throw new Error(`Invalid Git checkout owner at ${dir}`);
		}
		return pinSelectedCheckout(dir, join(dirname(dir), owner), pin) ? "pinned" : "unselected";
	} catch (error) {
		if (!isEnoent(error)) {
			throw error;
		}
		return managed ? "unselected" : "unmanaged";
	}
}

/** Resolve and pin the same generation. Never pass a stale, unpinned real path to the module loader. */
export function pinGitImport(file: string): string {
	let resolved = resolveImportPath(file);
	for (;;) {
		if (!resolved.includes(GIT_STAGE_PREFIX)) {
			return resolved;
		}
		let swapped = false;
		for (let dir = resolve(resolved); dir !== dirname(dir); dir = dirname(dir)) {
			if (!generationName.test(basename(dir))) {
				continue;
			}
			const state = `${dir}.state`;
			const pin = join(state, reader);
			if (pins.has(pin)) {
				return resolved;
			}
			const status = tryPinManagedCheckout(dir, state, pin);
			if (status === "pinned") {
				return resolved;
			}
			const next = resolveImportPath(file);
			if (next !== resolved) {
				resolved = next;
				swapped = true;
				break;
			}
			if (status === "unselected") {
				throw new Error(`Git checkout is no longer selected: ${dir}`);
			}
		}
		if (!swapped) {
			return resolved;
		}
	}
}

function ensurePinDirectory(pin: string): boolean {
	try {
		mkdirSync(pin);
		return true;
	} catch (error) {
		if (fileErrorCode(error) !== "EEXIST") {
			throw error;
		}
		const old = lstatSync(pin);
		if (old.isFile() && old.size === 0) {
			unlinkSync(pin);
			mkdirSync(pin);
			return true;
		}
		if (!old.isDirectory()) {
			throw error;
		}
		return false;
	}
}

// A writer unselects before checking readers. Either it sees this pin or we see the
// changed selector. Never recreate a retired state directory or remove someone else's pin.
function pinSelectedCheckout(dir: string, live: string, pin: string): boolean {
	const created = ensurePinDirectory(pin);
	try {
		// A recycled PID can also encounter its predecessor's pin while the checkout is still selected.
		readerStart ??= processStart(process.pid);
		const start = String(readerStart ?? "");
		if (created || readPinStart(pin) !== start) {
			atomicWriteFileSync(join(pin, "start"), start, undefined, { fsync: false });
		}
		if (selectedGitCheckout(live) !== dir) {
			return false;
		}
		if (pins.size === 0) {
			process.once("exit", () => pins.forEach(removePin));
		}
		pins.add(pin);
		return true;
	} finally {
		if (created && !pins.has(pin)) {
			removePin(pin);
		}
	}
}

function probeProcess(pid: number): "alive" | "dead" | "unknown" {
	try {
		process.kill(pid, 0);
		return "alive";
	} catch (error) {
		const code = fileErrorCode(error);
		if (code === "ESRCH") {
			return "dead";
		}
		return code === "EPERM" ? "alive" : "unknown";
	}
}

function isPidPinInUse(pin: string, pid: number): boolean {
	const state = probeProcess(pid);
	if (state === "dead") {
		removePin(pin);
		return false;
	}
	if (state === "unknown") {
		return true;
	}
	const current = processStart(pid);
	if (current === undefined) {
		return true;
	}
	const stat = lstatSync(pin, { throwIfNoEntry: false });
	if (!stat) {
		return false;
	}
	const started = stat.isDirectory() ? readPinStart(pin) : undefined;
	// Legacy empty pins give only an upper bound on their reader's start.
	const active = started !== undefined && started.length > 0 ? started === String(current) : stat.mtimeMs >= current;
	if (active) {
		return true;
	}
	removePin(pin);
	return false;
}

function inUse(state: string): boolean {
	for (const name of readdirSync(state)) {
		const pid = /^([1-9]\d*)(?:-[1-9]\d*)?$/.exec(name)?.[1];
		if (pid !== undefined && isPidPinInUse(join(state, name), Number(pid))) {
			return true;
		}
	}
	return false;
}

// Path lookup only needs the owner. Pruning also needs a baseline to detect local edits.
function stampedCheckoutOwner(dir: string): string | undefined {
	const owner = checkoutOwner(dir);
	return owner !== undefined && isFile(join(`${dir}.state`, "stamp")) ? owner : undefined;
}

function listPrunableRootEntries(root: string): Dirent[] | undefined {
	try {
		if (statSync(root, { throwIfNoEntry: false })?.isDirectory() !== true || existsSync(join(root, ".git"))) {
			return undefined;
		}
		return readdirSync(root, { withFileTypes: true });
	} catch {
		// An install parent may disappear as another writer finishes removing its last package.
		return undefined;
	}
}

function recordOwner(counts: Map<string, number>, root: string, dir: string): void {
	const owner = stampedCheckoutOwner(dir);
	if (owner === undefined) {
		return;
	}
	const live = join(root, owner);
	counts.set(live, (counts.get(live) ?? 0) + 1);
}

/** Find deferred removals even after their package disappeared from settings. Never descend into a checkout or backup. */
export function* gitCheckoutOwnersToPrune(root: string): Generator<string> {
	const entries = listPrunableRootEntries(root);
	if (!entries) {
		return;
	}
	const counts = new Map<string, number>();
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name === "node_modules") {
			continue;
		}
		const dir = join(root, entry.name);
		if (!isGitGenerationEntry(entry.name)) {
			yield* gitCheckoutOwnersToPrune(dir);
			continue;
		}
		recordOwner(counts, root, dir);
	}
	// Avoid taking locks on healthy installs. Only the check under the lock decides what to delete.
	for (const [live, count] of counts) {
		if (count > 2 || !lstatSync(live, { throwIfNoEntry: false })) {
			yield live;
		}
	}
}

/** A removed selector can leave builds in use by other Pi processes. */
export function* ownedGitCheckouts(live: string): Generator<string> {
	if (!existsSync(dirname(live))) {
		return;
	}
	for (const name of readdirSync(dirname(live))) {
		if (!generationName.test(name)) {
			continue;
		}
		const dir = join(dirname(live), name);
		if (stampedCheckoutOwner(dir) === basename(live)) {
			yield dir;
		}
	}
}

/** Return the most recent non-selected generation owned by `live`, to keep one rollback target while pruning older leftovers. */
export function latestPreviousGitCheckout(live: string, selected: string): string | undefined {
	let latestDir: string | undefined;
	let latestMtime = -1n;
	for (const dir of ownedGitCheckouts(live)) {
		if (dir === selected) {
			continue;
		}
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

function findCandidateStages(root: string, entries: Dirent[], cutoff: number): Dirent[] {
	return entries.filter((entry) => {
		const { name } = entry;
		if (!entry.isDirectory() || !generationName.test(name)) {
			return false;
		}
		const dir = join(root, name);
		if (lstatSync(`${dir}.state`, { throwIfNoEntry: false })) {
			return false;
		}
		const stat = lstatSync(dir, { throwIfNoEntry: false });
		return stat?.isDirectory() === true && stat.mtimeMs < cutoff;
	});
}

function collectInstalledOrigins(
	root: string,
	entries: Dirent[],
): { selected: Set<string>; installed: Map<string, string> } {
	const selected = new Set<string>();
	const installed = new Map<string, string>();
	for (const entry of entries) {
		if (!entry.isSymbolicLink()) {
			continue;
		}
		const link = join(root, entry.name);
		const target = ignoreEnoent(() => readlinkSync(link));
		if (target === undefined) {
			continue;
		}
		selected.add(basename(target));
		const checkout = ignoreEnoent(() => selectedGitCheckout(link));
		if (checkout === undefined) {
			continue;
		}
		const origin = inspectGit(checkout, ["remote", "get-url", "origin"]);
		if (origin !== undefined && origin.length > 0) {
			installed.set(origin, checkout);
		}
	}
	return { selected, installed };
}

function isAbandonedStage(root: string, name: string, selected: Set<string>, installed: Map<string, string>): boolean {
	if (selected.has(name)) {
		return false;
	}
	const dir = join(root, name);
	if (!isDirectory(join(dir, ".git"))) {
		return ignoreEnoent(() => readdirSync(dir).length) === 0;
	}
	const origin = inspectGit(dir, ["remote", "get-url", "origin"]);
	const checkout = origin !== undefined && origin.length > 0 ? installed.get(origin) : undefined;
	return checkout !== undefined && isRedundantClone(dir, checkout);
}

async function removeAbandonedStage(dir: string, cutoff: number): Promise<void> {
	if (lstatSync(`${dir}.state`, { throwIfNoEntry: false })) {
		return;
	}
	const stat = lstatSync(dir, { throwIfNoEntry: false });
	if (stat?.isDirectory() !== true || stat.mtimeMs >= cutoff) {
		return;
	}
	if (existsSync(join(dir, ".git"))) {
		await rm(dir, { recursive: true, force: true });
	} else {
		removeEmptyDirectory(dir);
	}
}

async function removeUnusedAbandonedStages(root: string, abandoned: Dirent[], cutoff: number): Promise<void> {
	// Like fork release pruning, check open files, working directories and command lines.
	// Missing process inspection tools must not turn uncertainty into permission to delete.
	const options = { encoding: "utf8", maxBuffer: Infinity } as const;
	const files = spawnProcessSync("lsof", ["-nP", "-Fn"], options);
	const commands = spawnProcessSync("ps", ["-axww", "-o", "args="], options);
	if (files.status !== 0 || commands.status !== 0) {
		return;
	}
	for (const { name } of abandoned) {
		if (files.stdout.includes(name) || commands.stdout.includes(name)) {
			continue;
		}
		await removeAbandonedStage(join(root, name), cutoff);
	}
}

async function pruneAbandonedStages(root: string): Promise<void> {
	const entries = ignoreEnoent(() => readdirSync(root, { withFileTypes: true }));
	if (!entries) {
		return;
	}
	// Before publication a stage has no state, but its writer still holds the install lock.
	// We already hold one such lock. Leave the sweep to the last writer in this directory.
	if (entries.filter((entry) => entry.name.endsWith(".pi-update-incomplete.lock")).length > 1) {
		return;
	}
	const cutoff = Date.now() - ABANDONED_STAGE_AGE_MS;
	const stages = findCandidateStages(root, entries, cutoff);
	if (stages.length === 0) {
		return;
	}
	const { selected, installed } = collectInstalledOrigins(root, entries);
	const abandoned = stages.filter(({ name }) => isAbandonedStage(root, name, selected, installed));
	if (abandoned.length === 0) {
		return;
	}
	await removeUnusedAbandonedStages(root, abandoned, cutoff);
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
		if (dir === selected || dir === previous) {
			continue;
		}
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
		if (!edited) {
			removeEmptyDirectory(state);
		}
	}
	await pruneAbandonedStages(dirname(live));
	return { deferred };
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
	assertExistingGitCheckout(live, current, old);
	const original = old ? checkoutStamp(current) : undefined;
	const stage = await mkdtemp(join(dirname(live), GIT_STAGE_PREFIX));
	const state = `${stage}.state`;
	const link = `${stage}.original`;
	let createdState = false;
	let createdLink = false;
	try {
		if (old) {
			await copyStageContents(current, stage, operation);
		}
		await prepare(stage);
		if (old) {
			await chmod(stage, old.mode);
		}
		mkdirSync(state, { mode: 0o700 });
		createdState = true;
		writeFileSync(join(state, "stamp"), checkoutStamp(stage));
		writeFileSync(join(state, "owner"), basename(live));
		assertCheckoutUnchanged(live, current, old, original);
		await symlink(basename(stage), old ? link : live);
		createdLink = Boolean(old);
		await activateStagedCheckout(live, link, previous, Boolean(old));
	} catch (error) {
		await cleanupFailedStage(stage, state, link, createdState, createdLink);
		throw error;
	}
	if (old && previous === undefined) {
		await retireOriginal(link, stage, retained);
	}
	await pruneGitCheckouts(live, previous, retained);
}

function isEnoent(error: unknown): boolean {
	return fileErrorCode(error) === "ENOENT";
}

function ignoreEnoent<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch (error) {
		if (isEnoent(error)) {
			return undefined;
		}
		throw error;
	}
}

function isDirectory(path: string): boolean {
	return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function isFile(path: string): boolean {
	return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

function removeEmptyDirectory(path: string): void {
	try {
		rmdirSync(path);
	} catch {
		// A concurrent removal may already have retired it. Never remove unknown contents.
	}
}

// Include ignored and untracked files. Git status alone cannot distinguish a build artifact
// from local work added since installation. Fetches and index refreshes are not local edits.
function checkoutStamp(dir: string): string {
	const hash = createHash("sha256");
	let checkedFinderFiles = false;
	let trackedFinderFiles: Set<string> | undefined;
	function visit(path: string): void {
		const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
		if (!stat) {
			return;
		}
		if (stat.isDirectory()) {
			for (const name of readdirSync(path).sort()) {
				visit(join(path, name));
			}
			return;
		}
		// Finder writes metadata just by opening a folder. Preserve deliberately versioned files.
		if (stat.isFile() && basename(path) === ".DS_Store") {
			if (!checkedFinderFiles) {
				checkedFinderFiles = true;
				const tracked = inspectGit(dir, ["ls-files", "-z", "--", ".DS_Store", "*/.DS_Store"]);
				if (tracked !== undefined) {
					trackedFinderFiles = new Set(
						tracked
							.split("\0")
							.filter((entry) => entry.length > 0)
							.map(normalize),
					);
				}
			}
			if (trackedFinderFiles && !trackedFinderFiles.has(relative(dir, path))) {
				return;
			}
		}
		hash.update(`${relative(dir, path)}\0${stat.ino}:${stat.ctimeNs}:${stat.size}\0`);
	}
	for (const name of readdirSync(dir).sort()) {
		if (name !== ".git" && name !== "node_modules") {
			visit(join(dir, name));
		}
	}
	for (const name of ["HEAD", "config", "packed-refs", "refs/heads", "refs/stash", "refs/tags", "refs/notes"]) {
		visit(join(dir, ".git", name));
	}
	return hash.digest("hex");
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
		rule !== undefined &&
		/^\.gitignore:\d+:[^!]/.test(rule) &&
		inspectGit(dir, ["ls-files", "--error-unmatch", "--", ".gitignore"]) === ".gitignore\n"
	);
}

function isCopiedWorktreeRegistration(admin: string, file: string): boolean {
	// A moved repository can still repair a broken backlink and recover staged-only work.
	// Skip a copied registration only when the tree points to another existing admin directory.
	if (!lstatSync(file).isFile()) {
		return false;
	}
	const backlink = readFileSync(file, "utf8").trimEnd();
	if (!backlink.startsWith("gitdir: ")) {
		return false;
	}
	const target = realpathSync(resolve(dirname(file), backlink.slice("gitdir: ".length)));
	return target !== realpathSync(admin) && lstatSync(join(target, "gitdir")).isFile();
}

function worktreeTipIfRedundant(dir: string, entries: string, name: string): string | undefined {
	const admin = join(entries, name);
	if (existsSync(join(admin, "locked"))) {
		return undefined;
	}
	// show-ref omits detached worktree HEADs, including ones whose working trees disappeared.
	const head = inspectGit(dir, ["rev-parse", "--verify", `worktrees/${name}/HEAD`]);
	if (head === undefined || head.length === 0) {
		return undefined;
	}
	const file = resolve(admin, readFileSync(join(admin, "gitdir"), "utf8").trimEnd());
	if (basename(file) !== ".git") {
		return undefined;
	}
	if (!lstatSync(dirname(file), { throwIfNoEntry: false })) {
		return head.trim();
	}
	return isCopiedWorktreeRegistration(admin, file) ? head.trim() : undefined;
}

function collectWorktreeTips(dir: string): string[] | undefined {
	const entries = join(dir, ".git", "worktrees");
	if (!existsSync(entries)) {
		return [];
	}
	const tips: string[] = [];
	try {
		for (const name of readdirSync(entries)) {
			const tip = worktreeTipIfRedundant(dir, entries, name);
			if (tip === undefined) {
				return undefined;
			}
			tips.push(tip);
		}
	} catch {
		return undefined;
	}
	return tips;
}

function redundantRefs(dir: string, installed: string): boolean {
	const refs = inspectGit(dir, ["show-ref", "--head", "--hash"]);
	if (refs === undefined || refs.length === 0) {
		return false;
	}
	const worktreeTips = collectWorktreeTips(dir);
	if (worktreeTips === undefined) {
		return false;
	}
	const tips = [...refs.trim().split("\n"), ...worktreeTips];
	return inspectGit(installed, ["rev-list", "-1", ...tips, "--not", "--all"]) === "";
}

// Older Pi versions also retired edited generations by removing their state. A name and
// age alone cannot distinguish those saved working trees from interrupted staging clones.
function isRedundantClone(dir: string, installed: string): boolean {
	const status = inspectGit(dir, ["status", "--porcelain", "-z", "--ignored=matching", "--untracked-files=normal"]);
	if (status === undefined) {
		return false;
	}
	for (const entry of status.split("\0")) {
		if (entry.length === 0 || entry === "!! node_modules/") {
			continue;
		}
		if (entry === "!! dist/" && ignoresDist(dir)) {
			continue;
		}
		if ((entry.startsWith("!! ") || entry.startsWith("?? ")) && basename(entry.slice(3)) === ".DS_Store") {
			continue;
		}
		return false;
	}
	// A clean working tree can still hold unpublished commits, branches or a stash.
	return redundantRefs(dir, installed);
}

// Keep both the index and working tree if the original has tracked edits. Otherwise
// save only untracked files: pre-selector checkouts have no build inventory.
async function retireOriginal(original: string, installed: string, retained: (path: string) => void): Promise<void> {
	const tracked = spawnProcessSync("git", ["status", "--porcelain", "--untracked-files=no"], {
		cwd: original,
		encoding: "utf8",
		stdio: "pipe",
	});
	if (tracked.status !== 0 || tracked.stdout.length > 0 || !redundantRefs(original, installed)) {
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
	const saved = files.stdout
		.split("\0")
		.filter((file) => file.length > 0 && (file !== "dist/" || !ignoresDist(original)));
	if (saved.length > 0) {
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

function assertExistingGitCheckout(live: string, current: string, old: Stats | undefined): void {
	if (old && (!old.isDirectory() || !lstatSync(join(current, ".git")).isDirectory())) {
		throw new Error(`Expected a standalone Git checkout at ${live}`);
	}
}

async function copyStageContents(
	current: string,
	stage: string,
	operation: "install" | "update" | "repair",
): Promise<void> {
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

function assertCheckoutUnchanged(
	live: string,
	current: string,
	old: Stats | undefined,
	original: string | undefined,
): void {
	if (old && (realpathSync(live) !== realpathSync(current) || checkoutStamp(current) !== original)) {
		throw new Error(`Git checkout changed during update: ${live}`);
	}
}

function exchangeCheckout(live: string, link: string): void {
	const result = spawnProcessSync("mv", ["-T", "--exchange", "--no-copy", "--", live, link], {
		encoding: "utf8",
		stdio: "pipe",
	});
	if (result.error) {
		throw result.error;
	}
	if (result.status !== 0) {
		throw new Error(`Cannot convert Git checkout ${live}: ${result.stderr.trim()}`);
	}
}

async function activateStagedCheckout(
	live: string,
	link: string,
	previous: string | undefined,
	hasOld: boolean,
): Promise<void> {
	if (previous !== undefined) {
		await rename(link, live);
	} else if (hasOld) {
		exchangeCheckout(live, link);
	}
}

async function cleanupFailedStage(
	stage: string,
	state: string,
	link: string,
	createdState: boolean,
	createdLink: boolean,
): Promise<void> {
	if (createdLink) {
		await rm(link, { force: true });
	}
	if (createdState) {
		await rm(state, { recursive: true, force: true });
	}
	await rm(stage, { recursive: true, force: true });
}
