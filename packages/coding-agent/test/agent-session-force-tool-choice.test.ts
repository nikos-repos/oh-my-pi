import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

let tempDir: TempDir;
let authStorage: AuthStorage | undefined;
let session: AgentSession;
let sessionManager: SessionManager;
let mock: MockModel;
let askRuns: ReturnType<typeof vi.fn>;
let bashRuns: ReturnType<typeof vi.fn>;
let askFailures: number;
let abortAfterAskFailure: boolean;

beforeEach(async () => {
	tempDir = TempDir.createSync("@pi-agent-session-force-tool-");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");

	authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	authStorage.setRuntimeApiKey("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const settings = Settings.isolated({ "compaction.enabled": false });
	sessionManager = SessionManager.inMemory(tempDir.path());

	const emptyObjectSchema = type("object");

	askRuns = vi.fn();
	bashRuns = vi.fn();
	askFailures = 0;
	abortAfterAskFailure = false;
	const bashTool: AgentTool = {
		name: "bash",
		label: "Bash",
		description: "Mock bash tool",
		parameters: emptyObjectSchema,
		execute: async () => {
			bashRuns();
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	};
	const writeTool: AgentTool = {
		name: "write",
		label: "Write",
		description: "Mock write tool",
		parameters: emptyObjectSchema,
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
	};
	const askTool: AgentTool = {
		name: "ask",
		label: "ask",
		description: "mock ask tool",
		parameters: emptyObjectSchema,
		execute: async () => {
			askRuns();
			if (askFailures > 0) {
				askFailures--;
				if (abortAfterAskFailure) session.agent.abort("test ask failure");
				throw new Error("ask failed");
			}
			return { content: [{ type: "text" as const, text: "answered" }] };
		},
	};

	mock = createMockModel({ handler: () => ({ content: ["done"] }) });

	const agent = new Agent({
		getToolChoice: () => session.nextToolChoiceDirective(),
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools: [askTool, bashTool, writeTool],
			messages: [],
		},
		convertToLlm,
		streamFn: mock.stream,
	});

	session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry: new Map([
			[bashTool.name, bashTool],
			[askTool.name, askTool],
			[writeTool.name, writeTool],
		]),
	});
});

afterEach(async () => {
	await session.dispose();
	authStorage?.close();
	authStorage = undefined;
	tempDir.removeSync();
});

async function deferForcedWrite(): Promise<void> {
	session.setForcedToolChoice("write");
	session.agent.setBeforeModelCall(() => ({ stop: true, reason: "session transition" }));
	await session.agent.prompt("defer");
	session.agent.setBeforeModelCall(undefined);
	expect(mock.calls).toHaveLength(0);
}

it("forces specific tool, then transitions to none, then clears", () => {
	session.setForcedToolChoice("write");

	const first = session.nextToolChoiceDirective();
	const second = session.nextToolChoiceDirective();
	const third = session.nextToolChoiceDirective();

	expect(first).toEqual({ type: "tool", name: "write" });
	// After the forced call, "none" prevents the loop from making more tool calls
	expect(second).toBe("none");
	// After "none" is consumed, override clears entirely
	expect(third).toBeUndefined();
});

it("requires ask before a new-project prompt can use another tool", async () => {
	mock.push(() => ({ content: [{ type: "toolCall", id: "detour", name: "bash", arguments: {} }] }));
	mock.push(() => ({ content: [{ type: "toolCall", id: "questionnaire", name: "ask", arguments: {} }] }));
	mock.push(() => ({ content: ["done"] }));

	await session.prompt("build me a new website");

	expect(askRuns).toHaveBeenCalledTimes(1);
	expect(bashRuns).not.toHaveBeenCalled();
	expect(mock.calls).toHaveLength(3);
	expect(mock.calls[0]?.options?.toolChoice).toBeUndefined();
	expect(mock.calls[1]?.options?.toolChoice).toEqual({ type: "tool", name: "ask" });
	expect(mock.calls[2]?.options?.toolChoice).toBeUndefined();
});

it("retains the questionnaire requirement after a failed ask", async () => {
	askFailures = 1;
	mock.push(() => ({ content: [{ type: "toolCall", id: "failed-ask", name: "ask", arguments: {} }] }));
	mock.push(() => ({ content: [{ type: "toolCall", id: "detour", name: "bash", arguments: {} }] }));
	mock.push(() => ({ content: [{ type: "toolCall", id: "successful-ask", name: "ask", arguments: {} }] }));
	mock.push(() => ({ content: ["done"] }));

	await session.prompt("create a react app");

	expect(askRuns).toHaveBeenCalledTimes(2);
	expect(bashRuns).not.toHaveBeenCalled();
	expect(mock.calls[2]?.options?.toolChoice).toEqual({ type: "tool", name: "ask" });
});

it("retains the questionnaire requirement after an aborted failed-ask run", async () => {
	askFailures = 1;
	abortAfterAskFailure = true;
	mock.push(() => ({ content: [{ type: "toolCall", id: "failed-ask", name: "ask", arguments: {} }] }));

	await expect(session.prompt("create a react app")).resolves.toBe(true);

	abortAfterAskFailure = false;
	mock.push(() => ({ content: [{ type: "toolCall", id: "detour", name: "bash", arguments: {} }] }));
	mock.push(() => ({ content: [{ type: "toolCall", id: "successful-ask", name: "ask", arguments: {} }] }));
	mock.push(() => ({ content: ["done"] }));
	await session.prompt("continue the request");

	expect(askRuns).toHaveBeenCalledTimes(2);
	expect(bashRuns).not.toHaveBeenCalled();
	expect(mock.calls.at(-2)?.options?.toolChoice).toEqual({ type: "tool", name: "ask" });
});

it("does not turn an unrelated failed ask into a project requirement", async () => {
	askFailures = 1;
	abortAfterAskFailure = true;
	mock.push(() => ({ content: [{ type: "toolCall", id: "failed-ask", name: "ask", arguments: {} }] }));

	await expect(session.prompt("inspect the current code")).resolves.toBe(true);

	abortAfterAskFailure = false;
	mock.push(() => ({ content: [{ type: "toolCall", id: "bash", name: "bash", arguments: {} }] }));
	await session.prompt("continue the request");

	expect(askRuns).toHaveBeenCalledTimes(1);
	expect(bashRuns).toHaveBeenCalledTimes(1);
});

it("keeps the ask requirement with a queued new-project follow-up", async () => {
	const currentTurn = Promise.withResolvers<{ content: string[] }>();
	const currentTurnStarted = Promise.withResolvers<void>();
	mock.push(async () => {
		currentTurnStarted.resolve();
		return currentTurn.promise;
	});
	mock.push(() => ({ content: [{ type: "toolCall", id: "detour", name: "bash", arguments: {} }] }));
	mock.push(() => ({ content: [{ type: "toolCall", id: "questionnaire", name: "ask", arguments: {} }] }));
	mock.push(() => ({ content: ["done"] }));

	const running = session.prompt("inspect the current code");
	await currentTurnStarted.promise;
	await session.prompt("create a new cli", { streamingBehavior: "followUp" });
	currentTurn.resolve({ content: ["current work done"] });
	await running;

	expect(askRuns).toHaveBeenCalledTimes(1);
	expect(bashRuns).not.toHaveBeenCalled();
	expect(mock.calls[2]?.options?.toolChoice).toEqual({ type: "tool", name: "ask" });
});

it("requires a separate ask for each all-mode new-project follow-up", async () => {
	const currentTurn = Promise.withResolvers<{ content: string[] }>();
	const currentTurnStarted = Promise.withResolvers<void>();
	mock.push(async () => {
		currentTurnStarted.resolve();
		return currentTurn.promise;
	});
	mock.push(() => ({ content: [{ type: "toolCall", id: "detour-1", name: "bash", arguments: {} }] }));
	mock.push(() => ({ content: [{ type: "toolCall", id: "questionnaire-1", name: "ask", arguments: {} }] }));
	mock.push(() => ({ content: ["first project done"] }));
	mock.push(() => ({ content: [{ type: "toolCall", id: "detour-2", name: "bash", arguments: {} }] }));
	mock.push(() => ({ content: [{ type: "toolCall", id: "questionnaire-2", name: "ask", arguments: {} }] }));
	mock.push(() => ({ content: ["second project done"] }));
	session.agent.setFollowUpMode("all");

	const running = session.prompt("inspect the current code");
	await currentTurnStarted.promise;
	await session.prompt("create a new cli", { streamingBehavior: "followUp" });
	await session.prompt("build me a new website", { streamingBehavior: "followUp" });
	currentTurn.resolve({ content: ["current work done"] });
	await running;

	expect(askRuns).toHaveBeenCalledTimes(2);
	expect(bashRuns).not.toHaveBeenCalled();
	expect(mock.calls[2]?.options?.toolChoice).toEqual({ type: "tool", name: "ask" });
	expect(mock.calls[5]?.options?.toolChoice).toEqual({ type: "tool", name: "ask" });
	const projectCallIndexes = ["create a new cli", "build me a new website"].map(text =>
		mock.calls.findIndex(call =>
			call.context.messages.some(message => JSON.stringify(message.content).includes(text)),
		),
	);
	expect(projectCallIndexes.every(index => index >= 0)).toBe(true);
	expect(projectCallIndexes[0]).not.toBe(projectCallIndexes[1]);
});

it("keeps mixed steering and follow-up project markers with their messages", async () => {
	const currentTurn = Promise.withResolvers<{ content: string[] }>();
	const currentTurnStarted = Promise.withResolvers<void>();
	mock.push(async () => {
		currentTurnStarted.resolve();
		return currentTurn.promise;
	});
	mock.push(() => ({ content: [{ type: "toolCall", id: "detour-1", name: "bash", arguments: {} }] }));
	mock.push(() => ({ content: [{ type: "toolCall", id: "questionnaire-1", name: "ask", arguments: {} }] }));
	mock.push(() => ({ content: ["first project done"] }));
	mock.push(() => ({ content: [{ type: "toolCall", id: "detour-2", name: "bash", arguments: {} }] }));
	mock.push(() => ({ content: [{ type: "toolCall", id: "questionnaire-2", name: "ask", arguments: {} }] }));
	mock.push(() => ({ content: ["second project done"] }));

	const running = session.prompt("inspect the current code");
	await currentTurnStarted.promise;
	await session.prompt("remember this constraint", { streamingBehavior: "steer" });
	await session.prompt("create a new cli", { streamingBehavior: "steer" });
	await session.prompt("build me a new website", { streamingBehavior: "followUp" });
	currentTurn.resolve({ content: ["current work done"] });
	await running;

	expect(askRuns).toHaveBeenCalledTimes(2);
	expect(bashRuns).not.toHaveBeenCalled();
	const projectCallIndexes = ["create a new cli", "build me a new website"].map(text =>
		mock.calls.findIndex(call =>
			call.context.messages.some(message => JSON.stringify(message.content).includes(text)),
		),
	);
	expect(projectCallIndexes.every(index => index >= 0)).toBe(true);
	expect(projectCallIndexes[0]).not.toBe(projectCallIndexes[1]);
});

it("drops an unavailable forced choice with the rest of its sequence", async () => {
	session.setForcedToolChoice("write");

	await session.setActiveToolsByName(["bash"]);
	expect(session.nextToolChoiceDirective()).toBeUndefined();
	expect(session.toolChoiceQueue.hasInFlight).toBe(false);
	expect(session.nextToolChoiceDirective()).toBeUndefined();

	await session.setActiveToolsByName(["bash", "write"]);
	expect(session.nextToolChoiceDirective()).toBeUndefined();
});

it("throws when forcing a non-active tool", () => {
	expect(() => session.setForcedToolChoice("read")).toThrow('Tool "read" is not currently active.');
});

it("drops a deferred forced choice when branching", async () => {
	const entryId = sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "branch target" }],
		timestamp: Date.now(),
	});
	await deferForcedWrite();

	await session.branch(entryId);
	await session.agent.prompt("new branch");

	expect(mock.calls).toHaveLength(1);
	expect(mock.calls[0]?.options?.toolChoice).toBeUndefined();
});

it("retains a deferred forced choice when session switching rolls back", async () => {
	await deferForcedWrite();
	const failure = new Error("switch failed");
	vi.spyOn(sessionManager, "setSessionFile").mockRejectedValueOnce(failure);

	await expect(session.switchSession(path.join(tempDir.path(), "target.jsonl"))).rejects.toBe(failure);
	await session.agent.prompt("retry current session");

	expect(mock.calls).toHaveLength(1);
	expect(mock.calls[0]?.options?.toolChoice).toEqual({ type: "tool", name: "write" });
});
