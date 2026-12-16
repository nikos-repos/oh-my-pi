/**
 * Shared workers use main's existing LSP clients, startup locks and document versions.
 * Separate daemon tunnels are intentionally exclusive to isolate independent editors.
 * Workers follow main's live shared-mode setting and run locally when it is off.
 */
import { logger } from "@oh-my-pi/pi-utils";
import {
	holdSharedLsp,
	installMainLsp,
	isSharedLspEnabled,
	type LspHost,
	notifyWorkspaceWatchedFiles,
	onSharedLspChange,
} from "../../lsp/client";
import { LspTool } from "../../lsp/tool";
import { runLspWritethrough } from "../../lsp/writethrough";
import type { FileDiagnosticsResult } from "../../tools/details/lsp";
import { ToolAbortError, ToolError } from "../../tools/tool-errors";
import type { MainThreadLink } from "../protocol";
import { registerRpcError } from "../rpc";
import type { ThreadService, WorkerPeer } from "../services";
import { ignoreSettle } from "./support";

registerRpcError("ToolError", message => new ToolError(message));
registerRpcError("ToolAbortError", message => new ToolAbortError(message));

/** Boot globals of {@link lspThreadService}. */
export interface LspServiceGlobals extends LspHost {
	/**
	 * Subscribe `listener` to main's effective shared-LSP mode and answer the
	 * mode at subscription; the subscription lasts until the worker exits.
	 */
	readonly watchSharedLsp: (listener: (enabled: boolean) => unknown) => boolean | Promise<boolean>;
}

/** Main-side shared-LSP subscriptions of one worker, released when it exits. */
class PeerLspSubscriptions {
	readonly #unsubscribes: Array<() => void> = [];

	add(unsubscribe: () => void): void {
		this.#unsubscribes.push(unsubscribe);
	}

	release(): void {
		for (const unsubscribe of this.#unsubscribes.splice(0)) unsubscribe();
	}
}

const kPeerLsp = Symbol("thread.lsp.subscriptions");

/** This worker link's shared-LSP subscriptions, created on first use. */
function peerSubscriptions(link: MainThreadLink): PeerLspSubscriptions {
	const existing: unknown = Reflect.get(link, kPeerLsp);
	if (existing instanceof PeerLspSubscriptions) return existing;
	const subscriptions = new PeerLspSubscriptions();
	Reflect.set(link, kPeerLsp, subscriptions);
	return subscriptions;
}

function isLspGlobals(value: unknown): value is LspServiceGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "watchSharedLsp") === "function";
}

/** Keeps each worker's shared-LSP mode equal to the main thread's. */
export const lspThreadService: ThreadService = {
	name: "lsp",

	globals(peer: WorkerPeer): LspServiceGlobals {
		const subscriptions = peerSubscriptions(peer.link);
		return {
			execute: LspTool.run,
			notify: notifyWorkspaceWatchedFiles,
			write: (dst, content, cwd, options, change, signal, write, deferred, hooks) => {
				// A late diagnostic can arrive after the originating worker has exited.
				const sink = deferred && {
					signal: deferred.signal,
					onDeferredDiagnostics: (result: FileDiagnosticsResult) =>
						ignoreSettle(deferred.onDeferredDiagnostics(result)),
				};
				return runLspWritethrough(dst, content, cwd, options, change, signal, write, sink, hooks);
			},
			watchSharedLsp: listener => {
				subscriptions.add(
					onSharedLspChange(enabled => {
						// The worker may be exiting; its link rejects the push.
						Promise.resolve(listener(enabled)).catch((error: unknown) =>
							logger.debug("Worker shared-LSP listener failed", { error: String(error) }),
						);
					}),
				);
				return isSharedLspEnabled();
			},
		};
	},

	onWorkerExit(peer: WorkerPeer): void {
		peerSubscriptions(peer.link).release();
	},

	async boot(globals: unknown): Promise<void> {
		if (!isLspGlobals(globals)) throw new Error("lsp service: boot globals lack the shared-LSP watch");
		installMainLsp(globals);
		const hold = holdSharedLsp(false);
		let pushed = false;
		const current = await globals.watchSharedLsp(enabled => {
			pushed = true;
			hold.set(enabled);
		});
		// A change pushed before the answer was handled is newer than the answer.
		if (!pushed) hold.set(current);
	},
};
