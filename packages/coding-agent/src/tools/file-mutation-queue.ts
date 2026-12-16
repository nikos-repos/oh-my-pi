import * as fs from "node:fs";
import * as path from "node:path";

/** The path with its nearest existing ancestor's symlinks resolved, so aliases of one file share a queue. */
function getMutationQueueKey(filePath: string): string {
	const resolvedPath = path.resolve(filePath);
	for (let current = resolvedPath; path.dirname(current) !== current; current = path.dirname(current)) {
		try {
			return path.join(fs.realpathSync.native(current), path.relative(current, resolvedPath));
		} catch {}
	}
	return resolvedPath;
}

/** Serialize mutations of one file, including aliases. Unrelated files stay parallel. */
export function createFileMutationQueue() {
	const queues = new Map<string, Promise<void>>();
	return async function enqueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
		const key = getMutationQueueKey(filePath);
		const previous = queues.get(key);
		const { promise, resolve } = Promise.withResolvers<void>();
		queues.set(key, promise);
		await previous;
		try {
			return await fn();
		} finally {
			resolve();
			if (queues.get(key) === promise) queues.delete(key);
		}
	};
}

/** Extensions may call built-in tools while holding this queue, so LSP uses its own. */
export const withFileMutationQueue = createFileMutationQueue();
