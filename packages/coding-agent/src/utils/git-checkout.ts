import { constants, lstatSync } from "node:fs";
import { chmod, cp, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { spawnProcessSync } from "./child-process.ts";

export const GIT_STAGE_PREFIX = ".pi-git-stage-";

export function supportsGitExchange(): boolean {
	return process.platform === "darwin" || process.platform === "linux" || process.platform === "android";
}

// BSD mv and older coreutils lack --exchange. Node's rename cannot replace a populated
// directory. Both Darwin RENAME_SWAP and Linux/Bionic RENAME_EXCHANGE have value 2.
const exchange = `
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
a, b = map(os.fsencode, sys.argv[1:])
if sys.platform == 'darwin':
    result = libc.renamex_np(a, b, 2)
else:
    result = libc.renameat2(-100, a, -100, b, 2)
if result:
    err = ctypes.get_errno()
    raise OSError(err, os.strerror(err))
`;

function exchangeDirectories(live: string, stage: string): void {
	const options = { encoding: "utf8", stdio: "pipe" } as const;
	const native = spawnProcessSync("mv", ["--help"], options).stdout?.includes("--exchange");
	const result = native
		? spawnProcessSync("mv", ["-T", "--exchange", "--no-copy", "--", live, stage], options)
		: spawnProcessSync("python3", ["-I", "-S", "-c", exchange, live, stage], options);
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`Cannot atomically exchange ${live}: ${result.stderr.trim()}`);
}

/** Build in a private sibling, then publish with one syscall. Never rename the live path away. */
export async function stageGitCheckout(live: string, prepare: (stage: string) => Promise<void>): Promise<void> {
	const git = join(live, ".git");
	if (!lstatSync(live).isDirectory() || !lstatSync(git).isDirectory()) {
		throw new Error(`Expected a standalone Git checkout at ${live}`);
	}
	const stage = await mkdtemp(join(dirname(live), GIT_STAGE_PREFIX));
	try {
		// The update lock excludes other Pi writers, not an editor changing a local or ignored file.
		// Directory changes also catch additions and removals. Don't enumerate installed dependencies.
		const snapshot = new Map<string, number>();
		const modules = join(live, "node_modules");
		await cp(live, stage, {
			recursive: true,
			verbatimSymlinks: true,
			mode: constants.COPYFILE_FICLONE,
			filter(path) {
				if (path === modules) return false;
				if (!path.startsWith(`${git}${sep}`) || dirname(path) === git) {
					snapshot.set(path, lstatSync(path).ctimeMs);
				}
				return true;
			},
		});
		await prepare(stage);
		await chmod(stage, lstatSync(live).mode);
		for (const [path, time] of snapshot) {
			if (lstatSync(path).ctimeMs !== time) throw new Error(`Git checkout changed during update: ${live}`);
		}
		exchangeDirectories(live, stage);
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}
