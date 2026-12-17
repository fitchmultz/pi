/**
 * Resolve configuration values that may be shell commands, environment variables, or literals.
 * Used by auth-storage.ts and model-registry.ts.
 */

import { execSync, spawn, spawnSync } from "child_process";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "../utils/shell.ts";

/**
 * Encapsulates cached and in-flight `!command` results using active in-flight promise identity
 * so writes, refreshes, deletes, and clears can never let an older in-flight async command
 * overwrite a newer value or invalidation, and deleted keys are never retained in memory.
 */
class CommandResultCache {
	private readonly results = new Map<string, string | undefined>();
	private readonly inFlight = new Map<string, Promise<string | undefined>>();

	getOrRunSync(commandConfig: string, run: () => string | undefined): string | undefined {
		if (this.results.has(commandConfig)) {
			return this.results.get(commandConfig);
		}
		const result = run();
		this.set(commandConfig, result);
		return result;
	}

	getOrRunAsync(
		commandConfig: string,
		run: () => Promise<string | undefined>,
		signal?: AbortSignal,
		refresh = false,
	): Promise<string | undefined> {
		signal?.throwIfAborted();
		if (!refresh && this.results.has(commandConfig)) {
			return Promise.resolve(this.results.get(commandConfig));
		}
		const existing = this.inFlight.get(commandConfig);
		if (!refresh && existing) {
			return raceWithSignal(existing, signal);
		}
		const promise = run().then(
			(result) => {
				if (this.inFlight.get(commandConfig) === promise) {
					if (!refresh || result !== undefined) this.results.set(commandConfig, result);
					this.inFlight.delete(commandConfig);
				}
				return result;
			},
			(error) => {
				if (this.inFlight.get(commandConfig) === promise) {
					this.inFlight.delete(commandConfig);
				}
				throw error;
			},
		);
		this.inFlight.set(commandConfig, promise);
		return raceWithSignal(promise, signal);
	}

	set(commandConfig: string, value: string | undefined): void {
		this.results.set(commandConfig, value);
		this.inFlight.delete(commandConfig);
	}

	delete(commandConfig: string): void {
		this.results.delete(commandConfig);
		this.inFlight.delete(commandConfig);
	}

	clear(): void {
		this.results.clear();
		this.inFlight.clear();
	}
}

// Cache for shell command results (persists for process lifetime)
const commandCache = new CommandResultCache();
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

type TemplatePart = { type: "literal"; value: string } | { type: "env"; name: string };

type ConfigValueReference = { type: "command"; config: string } | { type: "template"; parts: TemplatePart[] };

function appendLiteral(parts: TemplatePart[], value: string): void {
	if (!value) return;
	const previousPart = parts[parts.length - 1];
	if (previousPart?.type === "literal") {
		previousPart.value += value;
		return;
	}
	parts.push({ type: "literal", value });
}

function parseConfigValueTemplate(config: string): TemplatePart[] {
	const parts: TemplatePart[] = [];
	let index = 0;

	while (index < config.length) {
		const dollarIndex = config.indexOf("$", index);
		if (dollarIndex < 0) {
			appendLiteral(parts, config.slice(index));
			break;
		}

		appendLiteral(parts, config.slice(index, dollarIndex));
		const nextChar = config[dollarIndex + 1];

		if (nextChar === "$" || nextChar === "!") {
			appendLiteral(parts, nextChar);
			index = dollarIndex + 2;
			continue;
		}

		if (nextChar === "{") {
			const endIndex = config.indexOf("}", dollarIndex + 2);
			if (endIndex < 0) {
				appendLiteral(parts, "$");
				index = dollarIndex + 1;
				continue;
			}

			const name = config.slice(dollarIndex + 2, endIndex);
			if (ENV_VAR_NAME_RE.test(name)) {
				parts.push({ type: "env", name });
			} else {
				appendLiteral(parts, config.slice(dollarIndex, endIndex + 1));
			}
			index = endIndex + 1;
			continue;
		}

		const match = config.slice(dollarIndex + 1).match(ENV_VAR_NAME_PREFIX_RE);
		if (match) {
			parts.push({ type: "env", name: match[0] });
			index = dollarIndex + 1 + match[0].length;
			continue;
		}

		appendLiteral(parts, "$");
		index = dollarIndex + 1;
	}

	return parts;
}

function parseConfigValueReference(config: string): ConfigValueReference {
	if (config.startsWith("!")) {
		return { type: "command", config };
	}

	return { type: "template", parts: parseConfigValueTemplate(config) };
}

function resolveEnvConfigValue(name: string, env?: Record<string, string>): string | undefined {
	return env?.[name] || process.env[name] || undefined;
}

function getTemplateEnvVarNames(parts: TemplatePart[]): string[] {
	const names: string[] = [];
	for (const part of parts) {
		if (part.type !== "env" || names.includes(part.name)) continue;
		names.push(part.name);
	}
	return names;
}

function resolveTemplate(parts: TemplatePart[], env?: Record<string, string>): string | undefined {
	let resolved = "";
	for (const part of parts) {
		if (part.type === "literal") {
			resolved += part.value;
			continue;
		}
		const envValue = resolveEnvConfigValue(part.name, env);
		if (envValue === undefined) return undefined;
		resolved += envValue;
	}
	return resolved;
}

export function getConfigValueEnvVarName(config: string): string | undefined {
	const reference = parseConfigValueReference(config);
	if (reference.type !== "template") return undefined;
	return reference.parts.length === 1 && reference.parts[0]?.type === "env" ? reference.parts[0].name : undefined;
}

export function getConfigValueEnvVarNames(config: string): string[] {
	const reference = parseConfigValueReference(config);
	return reference.type === "template" ? getTemplateEnvVarNames(reference.parts) : [];
}

export function getMissingConfigValueEnvVarNames(config: string, env?: Record<string, string>): string[] {
	return getConfigValueEnvVarNames(config).filter((name) => resolveEnvConfigValue(name, env) === undefined);
}

export function isCommandConfigValue(config: string): boolean {
	return parseConfigValueReference(config).type === "command";
}

export function isConfigValueConfigured(config: string, env?: Record<string, string>): boolean {
	return getMissingConfigValueEnvVarNames(config, env).length === 0;
}

/**
 * Resolve a config value (API key, header value, etc.) to an actual value.
 * - If starts with "!", executes the rest as a shell command and uses stdout (cached)
 * - Interpolates "$ENV_VAR" or "${ENV_VAR}" references with the named environment variable
 * - In non-command values, "$$" escapes a literal "$" and "$!" escapes a literal "!"
 * - Otherwise treats the value as a literal
 */
export function resolveConfigValue(config: string, env?: Record<string, string>): string | undefined {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		return executeCommand(reference.config);
	}
	return resolveTemplate(reference.parts, env);
}

const COMMAND_TIMEOUT_MS = 10_000;
const COMMAND_MAX_STDOUT_BYTES = 1024 * 1024;

function resolveConfiguredShellInvocation(command: string):
	| {
			shell: string;
			args: string[];
			env?: NodeJS.ProcessEnv;
			stdinInput?: string;
	  }
	| undefined {
	try {
		const { shell, args, commandTransport } = getShellConfig();
		const transport = commandTransport ?? "argv";
		return {
			shell,
			args: transport === "argv" ? [...args, command] : [...args],
			env: transport === "env" ? { ...process.env, [SHELL_COMMAND_ENV_VAR]: command } : undefined,
			stdinInput: transport === "stdin" ? command : undefined,
		};
	} catch {
		return undefined;
	}
}

function executeWithConfiguredShell(command: string): { executed: boolean; value: string | undefined } {
	const invocation = resolveConfiguredShellInvocation(command);
	if (!invocation) return { executed: false, value: undefined };
	try {
		const result = spawnSync(invocation.shell, invocation.args, {
			encoding: "utf-8",
			env: invocation.env,
			input: invocation.stdinInput,
			timeout: COMMAND_TIMEOUT_MS,
			stdio: [invocation.stdinInput !== undefined ? "pipe" : "ignore", "pipe", "ignore"],
			shell: false,
			windowsHide: true,
		});

		if (result.error) {
			const error = result.error as NodeJS.ErrnoException;
			if (error.code === "ENOENT") {
				return { executed: false, value: undefined };
			}
			return { executed: true, value: undefined };
		}

		if (result.status !== 0) {
			return { executed: true, value: undefined };
		}

		const value = (result.stdout ?? "").trim();
		return { executed: true, value: value || undefined };
	} catch {
		return { executed: false, value: undefined };
	}
}

function executeWithDefaultShell(command: string): string | undefined {
	try {
		const output = execSync(command, {
			encoding: "utf-8",
			timeout: COMMAND_TIMEOUT_MS,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return output.trim() || undefined;
	} catch {
		return undefined;
	}
}

function executeCommandUncached(commandConfig: string): string | undefined {
	const command = commandConfig.slice(1);
	return process.platform === "win32"
		? (() => {
				const configuredResult = executeWithConfiguredShell(command);
				return configuredResult.executed ? configuredResult.value : executeWithDefaultShell(command);
			})()
		: executeWithDefaultShell(command);
}

function runSpawnedCommandAsync(
	file: string,
	args: readonly string[],
	options: {
		shell: boolean;
		env?: NodeJS.ProcessEnv;
		stdinInput?: string;
	},
): Promise<{ executed: boolean; value: string | undefined }> {
	return new Promise((resolve) => {
		try {
			const child = spawn(file, [...args], {
				env: options.env,
				stdio: [options.stdinInput !== undefined ? "pipe" : "ignore", "pipe", "ignore"],
				shell: options.shell,
				timeout: COMMAND_TIMEOUT_MS,
				killSignal: "SIGKILL",
				windowsHide: true,
			});
			let settled = false;
			const chunks: Buffer[] = [];
			let totalBytes = 0;
			const finish = (result: { executed: boolean; value: string | undefined }) => {
				if (settled) return;
				settled = true;
				clearTimeout(deadline);
				resolve(result);
			};
			// Node's spawn({ timeout }) only signals the immediate child until `exit`; it does not
			// settle `close` if a grandchild inherits stdout and holds the pipe open past the deadline.
			const deadline = setTimeout(() => {
				child.stdout?.destroy();
				finish({ executed: true, value: undefined });
			}, COMMAND_TIMEOUT_MS);
			deadline.unref();
			child.stdout?.on("data", (chunk: Buffer) => {
				totalBytes += chunk.length;
				if (totalBytes > COMMAND_MAX_STDOUT_BYTES) {
					child.stdout?.destroy();
					try {
						child.kill("SIGKILL");
					} catch {
						// Best-effort termination.
					}
					finish({ executed: true, value: undefined });
					return;
				}
				chunks.push(chunk);
			});
			child.on("error", (error: NodeJS.ErrnoException) => {
				finish({ executed: error.code !== "ENOENT", value: undefined });
			});
			child.on("exit", (code) => {
				if (code !== 0) {
					// Settle immediately on failure or native timeout without waiting for grandchildren holding stdout open.
					child.stdout?.destroy();
					finish({ executed: true, value: undefined });
				}
			});
			child.on("close", (code) => {
				if (code !== 0) {
					finish({ executed: true, value: undefined });
					return;
				}
				const stdout = Buffer.concat(chunks, totalBytes).toString("utf-8").trim();
				finish({ executed: true, value: stdout || undefined });
			});
			if (options.stdinInput !== undefined && child.stdin) {
				child.stdin.on("error", () => {});
				child.stdin.end(options.stdinInput);
			}
		} catch {
			resolve({ executed: false, value: undefined });
		}
	});
}

function executeWithConfiguredShellAsync(command: string): Promise<{ executed: boolean; value: string | undefined }> {
	const invocation = resolveConfiguredShellInvocation(command);
	if (!invocation) return Promise.resolve({ executed: false, value: undefined });
	return runSpawnedCommandAsync(invocation.shell, invocation.args, {
		shell: false,
		env: invocation.env,
		stdinInput: invocation.stdinInput,
	});
}

async function executeWithDefaultShellAsync(command: string): Promise<string | undefined> {
	const result = await runSpawnedCommandAsync(command, [], { shell: true });
	return result.value;
}

async function executeCommandUncachedAsync(commandConfig: string): Promise<string | undefined> {
	const command = commandConfig.slice(1);
	if (process.platform === "win32") {
		const configuredResult = await executeWithConfiguredShellAsync(command);
		return configuredResult.executed ? configuredResult.value : executeWithDefaultShellAsync(command);
	}
	return executeWithDefaultShellAsync(command);
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

function executeCommandAsync(commandConfig: string, signal?: AbortSignal): Promise<string | undefined> {
	return commandCache.getOrRunAsync(commandConfig, () => executeCommandUncachedAsync(commandConfig), signal);
}

/**
 * Async variant of {@link resolveConfigValue} that runs `!command` shell helpers off the main
 * thread and deduplicates concurrent in-flight runs for the same command.
 */
export async function resolveConfigValueAsync(
	config: string,
	env?: Record<string, string>,
	options?: { signal?: AbortSignal },
): Promise<string | undefined> {
	options?.signal?.throwIfAborted();
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		return executeCommandAsync(reference.config, options?.signal);
	}
	return resolveTemplate(reference.parts, env);
}

function executeCommand(commandConfig: string): string | undefined {
	return commandCache.getOrRunSync(commandConfig, () => executeCommandUncached(commandConfig));
}

/**
 * Resolve all header values using the same resolution logic as API keys.
 */
export function resolveConfigValueUncached(config: string, env?: Record<string, string>): string | undefined {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		return executeCommandUncached(reference.config);
	}
	return resolveTemplate(reference.parts, env);
}

export function resolveConfigValueOrThrow(config: string, description: string, env?: Record<string, string>): string {
	return requireResolvedValue(resolveConfigValueUncached(config, env), config, description, env);
}

/** Request-scoped commands must run afresh even when a stored credential uses the same command. */
export async function resolveConfigValueUncachedAsync(
	config: string,
	env?: Record<string, string>,
	options?: { signal?: AbortSignal },
): Promise<string | undefined> {
	options?.signal?.throwIfAborted();
	const reference = parseConfigValueReference(config);
	return reference.type === "command"
		? raceWithSignal(executeCommandUncachedAsync(reference.config), options?.signal)
		: resolveTemplate(reference.parts, env);
}

export async function resolveConfigValueAsyncOrThrow(
	config: string,
	description: string,
	env?: Record<string, string>,
	options?: { signal?: AbortSignal },
): Promise<string> {
	return requireResolvedValue(await resolveConfigValueUncachedAsync(config, env, options), config, description, env);
}

function requireResolvedValue(
	resolvedValue: string | undefined,
	config: string,
	description: string,
	env?: Record<string, string>,
): string {
	if (resolvedValue !== undefined) {
		return resolvedValue;
	}

	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		throw new Error(`Failed to resolve ${description} from shell command: ${reference.config.slice(1)}`);
	}

	if (reference.type === "template") {
		const missingEnvVars = getMissingConfigValueEnvVarNames(config, env);
		if (missingEnvVars.length === 1) {
			throw new Error(`Failed to resolve ${description} from environment variable: ${missingEnvVars[0]}`);
		}
		if (missingEnvVars.length > 1) {
			throw new Error(`Failed to resolve ${description} from environment variables: ${missingEnvVars.join(", ")}`);
		}
	}

	throw new Error(`Failed to resolve ${description}`);
}

/**
 * Resolve all header values using the same resolution logic as API keys.
 */
export function resolveHeaders(
	headers: Record<string, string> | undefined,
	env?: Record<string, string>,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		const resolvedValue = resolveConfigValue(value, env);
		if (resolvedValue) {
			resolved[key] = resolvedValue;
		}
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}

export async function resolveHeadersAsyncOrThrow(
	headers: Record<string, string> | undefined,
	description: string,
	env?: Record<string, string>,
	options?: { signal?: AbortSignal },
): Promise<Record<string, string> | undefined> {
	if (!headers) return undefined;
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		resolved[key] = await resolveConfigValueAsyncOrThrow(value, `${description} header "${key}"`, env, options);
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}

export function resolveHeadersOrThrow(
	headers: Record<string, string> | undefined,
	description: string,
	env?: Record<string, string>,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		resolved[key] = resolveConfigValueOrThrow(value, `${description} header "${key}"`, env);
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}

/**
 * Re-execute a `!command` config value without evicting an existing cached value when the
 * refresh command fails or returns empty output.
 */
export function refreshConfigValueCache(config: string): string | undefined {
	if (!isCommandConfigValue(config)) return undefined;
	const refreshed = executeCommandUncached(config);
	if (refreshed !== undefined) {
		commandCache.set(config, refreshed);
	}
	return refreshed;
}

/** Refresh without letting a late result overwrite a newer refresh or invalidation. */
export async function refreshConfigValueCacheAsync(
	config: string,
	options?: { signal?: AbortSignal },
): Promise<string | undefined> {
	if (!isCommandConfigValue(config)) return undefined;
	return commandCache.getOrRunAsync(config, () => executeCommandUncachedAsync(config), options?.signal, true);
}

/** Forget the cached result of one config value, so its next resolution runs the command again. */
export function clearConfigValueCacheEntry(config: string): void {
	if (!isCommandConfigValue(config)) return;
	commandCache.delete(config);
}

/** Clear the config value command cache. */
export function clearConfigValueCache(): void {
	commandCache.clear();
}
