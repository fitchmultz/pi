// The SSH host's connector on the server (`MachineHosts`, target §7): connects and waits for the daemon's `hello`.
// It prepares the host as the server's connection (`SshAccess.prepareServed`), which a carry-over drops once stale.
// A host that can't be reached now makes it unavailable; the problem is kept for its Settings until a connection
// works, except one from a connection prepared before the host changed, which is dropped. The host is the whole remote
// machine from `/`: nothing of Pi's is on it to hide. Its HTTP requests go through `pi-env http` on the same
// connection (`connectionFetch`). The keeper closes what a connect opened.

import type { Context, FolderPath, Host, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import {
	connectionFetch,
	piEnvDaemons,
	placedFolder,
	RemoteExecutionEnv,
	remoteUploadsDir,
	sshConnection,
} from "@earendil-works/pi-roam/v1/server";
import {
	keptJobs,
	keptTerminals,
	type MachineConnection,
	type MachineConnector,
	type MachineHost,
} from "@earendil-works/pi-roam/v1/server/environments";
import { SshAccess } from "./access.ts";
import { SshHost, type SshHostId } from "./contract.ts";
import { problemOf } from "./problems.ts";
import { connectTo, filesOf } from "./ssh-connection.ts";

/** The SSH host kind's connector, preparing hosts through the server's `SshAccess`. */
export function sshConnector(host: () => Host<PiRoamPrincipal>): MachineConnector {
	return {
		kind: SshHost.name,
		// The keeper calls a kind's connector only for things of its kind.
		connect: (machine, context) => connectHost(host(), machine as SshHostId, context),
	};
}

/** Where an SSH host's host starts: the whole machine (Files places every path itself). */
const ROOT = "/";

/** SSH host `machine`'s connection: its host, ready to use, and its end. */
async function connectHost(
	host: Host<PiRoamPrincipal>,
	machine: SshHostId,
	context: Context,
): Promise<MachineConnection> {
	return host.root(async (ctx) => {
		const access = await ctx.get(SshAccess, {});
		// A preparation that fails records its problem itself; what follows reports at the revision it was prepared for, so
		// a host changed since keeps the newer connection's word.
		const target = await access.prepareServed({ machine }, ctx);
		const { revision } = target;
		let opened: ReturnType<typeof connectTo> | undefined;
		let home: FolderPath;
		let uploads: string;
		let env: RemoteExecutionEnv;
		let info: MachineHost["info"];
		let jobs: MachineHost["jobs"];
		try {
			opened = connectTo(target, { sshConnection, piEnvDaemons });
			const hello = await opened.connection.info(ctx.abortSignal);
			if (hello.features?.includes("keptJobs")) jobs = keptJobs(opened.connection);
			uploads = remoteUploadsDir(hello);
			info = RemoteExecutionEnv.target(hello);
			env = new RemoteExecutionEnv({ connection: opened.connection, id: filesOf(machine), cwd: ROOT, ...info });
			// The account's home as the host spells it (`$HOME` can name it through a link), once per connect.
			const placed = await placedFolder(env, hello.home, ctx);
			if (!placed.ok) throw placed.error;
			home = placed.value;
		} catch (error) {
			opened?.connection.close();
			await access.report({ machine, revision, problem: problemOf(error) }, ctx);
			throw error;
		}
		await access.report({ machine, revision, problem: null }, ctx);
		const { connection } = opened;
		const platform = info.os === "win32" ? "windows" : "posix";
		const terminals = keptTerminals(connection);
		const http = connectionFetch(connection);
		return {
			host: {
				env,
				info,
				hidden: [],
				platform,
				home,
				uploads,
				terminals,
				jobs,
				fetch: http.fetch,
			},
			close: () => {
				http.close();
				connection.close();
			},
		};
	}, context);
}
