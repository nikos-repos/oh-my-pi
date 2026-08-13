/**
 * Utilities for launching an external text editor ($VISUAL / $EDITOR).
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $env, $which, Snowflake } from "@oh-my-pi/pi-utils";

/**
 * Returns the user's preferred editor command, or a platform default.
 *
 * Resolution order:
 *   1. `$VISUAL`
 *   2. `$EDITOR`
 *   3. `notepad` on Windows (always present in `%SystemRoot%\System32`)
 *
 * POSIX returns `undefined` when neither variable is set so the caller can
 * surface a warning that nudges the user to configure one.
 */
export function getEditorCommand(): string | undefined {
	const configured = $env.VISUAL?.trim() || $env.EDITOR?.trim();
	if (configured) return configured;
	if (process.platform === "win32") return "notepad";
	return undefined;
}

export interface OpenInEditorOptions {
	/** File extension for the temp file (default: ".md"). */
	extension?: string;
	/** Custom stdio configuration (default: all "inherit"). */
	stdio?: [number | "inherit", number | "inherit", number | "inherit"];
	/** Keep the file's trailing newline instead of trimming it from the returned text. */
	trimTrailingNewline?: boolean;
	/** abort the editor child when its owning dialog closes. */
	signal?: AbortSignal;
}

/**
 * Opens `content` in the user's external editor and returns the edited text.
 * Returns `null` if the editor exits with a non-zero code.
 *
 * The caller is responsible for stopping/starting the TUI around this call.
 */
export async function openInEditor(
	editorCmd: string,
	content: string,
	options?: OpenInEditorOptions,
): Promise<string | null> {
	const ext = options?.extension ?? ".md";
	const tmpFile = path.join(os.tmpdir(), `omp-editor-${Snowflake.next()}${ext}`);

	try {
		options?.signal?.throwIfAborted();
		await Bun.write(tmpFile, content);
		options?.signal?.throwIfAborted();

		const [editor, ...editorArgs] = editorCmd.split(" ");
		const stdio = options?.stdio ?? ["inherit", "inherit", "inherit"];
		const detached = process.platform !== "win32";
		const child =
			process.platform === "win32"
				? spawn(editor, [...editorArgs, tmpFile], { stdio, shell: true })
				: spawn($which("sh") ?? "sh", ["-c", `exec ${editorCmd} "$1"`, "sh", tmpFile], { stdio, detached });
		const { promise, reject, resolve } = Promise.withResolvers<number>();
		let aborted = false;
		let abortedError: Error | undefined;
		const abort = (): void => {
			aborted = true;
			abortedError =
				options?.signal?.reason instanceof Error
					? options.signal.reason
					: new DOMException("the operation was aborted", "AbortError");
			if (child.pid === undefined) return;
			if (detached) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					child.kill("SIGKILL");
				}
				return;
			}
			const killer = spawn("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
				stdio: "ignore",
				windowsHide: true,
			});
			killer.once("error", () => child.kill("SIGKILL"));
			killer.unref();
		};
		child.once("exit", (code, signal) => {
			if (aborted) reject(abortedError);
			else resolve(code ?? (signal ? -1 : 0));
		});
		child.once("error", error => reject(aborted ? abortedError : error));
		if (options?.signal?.aborted) abort();
		else options?.signal?.addEventListener("abort", abort, { once: true });
		let exitCode: number;
		try {
			exitCode = await promise;
		} finally {
			options?.signal?.removeEventListener("abort", abort);
		}

		if (exitCode === 0) {
			const text = await Bun.file(tmpFile).text();
			if (options?.trimTrailingNewline === false) {
				return text;
			}
			return text.replace(/\n$/, "");
		}
		return null;
	} finally {
		try {
			await fs.rm(tmpFile, { force: true });
		} catch {
			// Ignore cleanup errors
		}
	}
}
