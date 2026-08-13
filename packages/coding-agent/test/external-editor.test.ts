import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getEditorCommand, openInEditor } from "../src/utils/external-editor";

interface MutableProcess {
	platform: NodeJS.Platform;
}

function setPlatform(value: NodeJS.Platform): void {
	(process as unknown as MutableProcess).platform = value;
}

describe("getEditorCommand", () => {
	const originalPlatform = process.platform;
	const originalVisual = Bun.env.VISUAL;
	const originalEditor = Bun.env.EDITOR;

	afterEach(() => {
		setPlatform(originalPlatform);
		if (originalVisual === undefined) delete Bun.env.VISUAL;
		else Bun.env.VISUAL = originalVisual;
		if (originalEditor === undefined) delete Bun.env.EDITOR;
		else Bun.env.EDITOR = originalEditor;
	});

	it("prefers $VISUAL over $EDITOR and the platform default", () => {
		Bun.env.VISUAL = "nvim";
		Bun.env.EDITOR = "nano";
		setPlatform("win32");
		expect(getEditorCommand()).toBe("nvim");
	});

	it("falls back to $EDITOR when $VISUAL is unset", () => {
		delete Bun.env.VISUAL;
		Bun.env.EDITOR = "nano";
		expect(getEditorCommand()).toBe("nano");
	});

	it("trims whitespace so an accidentally padded value still works", () => {
		Bun.env.VISUAL = "  code --wait  ";
		delete Bun.env.EDITOR;
		expect(getEditorCommand()).toBe("code --wait");
	});

	it("treats a whitespace-only $VISUAL as unset and consults $EDITOR", () => {
		Bun.env.VISUAL = "   ";
		Bun.env.EDITOR = "vim";
		expect(getEditorCommand()).toBe("vim");
	});

	it("defaults to notepad on Windows when neither variable is set", () => {
		delete Bun.env.VISUAL;
		delete Bun.env.EDITOR;
		setPlatform("win32");
		expect(getEditorCommand()).toBe("notepad");
	});

	it("returns undefined on POSIX when neither variable is set", () => {
		delete Bun.env.VISUAL;
		delete Bun.env.EDITOR;
		setPlatform("linux");
		expect(getEditorCommand()).toBeUndefined();
	});
});

describe("openInEditor", () => {
	it.skipIf(process.platform === "win32")("supports quoted editor paths containing spaces", async () => {
		const tempDir = TempDir.createSync("@external-editor-");
		try {
			const editorPath = path.join(tempDir.path(), "My Editor", "edit");
			fs.mkdirSync(path.dirname(editorPath), { recursive: true });
			await Bun.write(editorPath, '#!/bin/sh\nprintf "edited" > "$1"\n');
			fs.chmodSync(editorPath, 0o755);

			const result = await openInEditor(`"${editorPath}"`, "original");

			expect(result).toBe("edited");
		} finally {
			await tempDir.remove();
		}
	});

	it.skipIf(process.platform === "win32")("does not launch an editor for a pre-aborted dialog", async () => {
		const tempDir = TempDir.createSync("@external-editor-pre-abort-");
		try {
			const marker = path.join(tempDir.path(), "launched");
			const editorPath = path.join(tempDir.path(), "editor");
			await Bun.write(editorPath, `#!/bin/sh\ntouch "${marker}"\n`);
			fs.chmodSync(editorPath, 0o755);
			const controller = new AbortController();
			controller.abort();

			await expect(openInEditor(`"${editorPath}"`, "original", { signal: controller.signal })).rejects.toMatchObject(
				{
					name: "AbortError",
				},
			);
			expect(fs.existsSync(marker)).toBe(false);
		} finally {
			await tempDir.remove();
		}
	});

	it.skipIf(process.platform === "win32")("aborts the complete editor process tree", async () => {
		const tempDir = TempDir.createSync("@external-editor-abort-");
		const editorPath = path.join(tempDir.path(), "editor");
		const pidFile = path.join(tempDir.path(), "child.pid");
		let childPid: number | undefined;
		const childStarted = Promise.withResolvers<void>();
		const watcher = fs.watch(tempDir.path(), (_event, filename) => {
			if (String(filename) === "child.pid") childStarted.resolve();
		});
		try {
			await Bun.write(editorPath, `#!/bin/sh\nsleep 30 &\necho $! > "${pidFile}"\nwait\n`);
			fs.chmodSync(editorPath, 0o755);
			const controller = new AbortController();
			const editing = openInEditor(`"${editorPath}"`, "original", { signal: controller.signal });
			if (!fs.existsSync(pidFile)) await childStarted.promise;
			childPid = Number.parseInt(await Bun.file(pidFile).text(), 10);

			controller.abort();
			await expect(editing).rejects.toMatchObject({ name: "AbortError" });

			let childAlive = true;
			try {
				process.kill(childPid, 0);
			} catch {
				childAlive = false;
			}
			expect(childAlive).toBe(false);
		} finally {
			watcher.close();
			if (childPid !== undefined) {
				try {
					process.kill(childPid, "SIGKILL");
				} catch {
					// already terminated
				}
			}
			await tempDir.remove();
		}
	});
});
