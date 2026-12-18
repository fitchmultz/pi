/**
 * API Keys and OAuth
 *
 * Configure provider auth through ModelRuntime.
 */

import { createAgentSession, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

const modelRuntime = await ModelRuntime.create();
try {
	const { session: defaultAuthSession } = await createAgentSession({
		sessionManager: SessionManager.inMemory(),
		modelRuntime,
	});
	console.log("Session with default model runtime");
	await defaultAuthSession.dispose();

	const customRuntime = await ModelRuntime.create({
		authPath: "/tmp/my-app/auth.json",
		modelsPath: "/tmp/my-app/models.json",
	});
	try {
		const { session: customAuthSession } = await createAgentSession({
			sessionManager: SessionManager.inMemory(),
			modelRuntime: customRuntime,
		});
		console.log("Session with custom auth and models locations");
		await customAuthSession.dispose();
	} finally {
		await customRuntime.dispose();
	}

	await modelRuntime.setRuntimeApiKey("anthropic", "sk-my-temp-key");
	const { session: runtimeKeySession } = await createAgentSession({
		sessionManager: SessionManager.inMemory(),
		modelRuntime,
	});
	console.log("Session with runtime API key override");
	await runtimeKeySession.dispose();
} finally {
	await modelRuntime.dispose();
}
