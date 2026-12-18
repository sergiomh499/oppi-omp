/**
 * oppi-omp: huggingface/oppi adapted for Oh My Pi (omp).
 *
 * Load with: omp --tools bash,read,edit,write -e extension/oppi-omp.ts
 * (or omit --tools to keep omp's extra tools while using oppi's prompt and core 4 tools).
 *
 * Fixes vs raw huggingface/oppi on omp 19.5.1:
 *   - edit   implements exact-text multi-edit directly with overlap/uniqueness checks, CRLF/BOM
 *            preservation, and line-numbered diffs (omp's legacy edit shim expects @@:open input
 *            and fails silently without throwing).
 *   - write  uses a minimal description and native fs write (no inherited omp prompt bloat).
 *   - all    accepts common aliases (file_path, cmd, old_string, timeoutSeconds, ...) and emits
 *            oppi's full parameter-list error inside execute(), because omp validates schemas
 *            before calling prepareArguments.
 *   - bash   and system prompt preserve huggingface/oppi behavior unchanged.
 *
 * Env: OPPI_BASH_TIMEOUT (seconds, default 300), OPPI_MAX_OUTPUT_CHARS (default 12000),
 *      OPPI_OUTPUT_DIR (default /tmp/oppi-output).
 */
import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createReadToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const num = (name: string, fallback: number) => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};
const DEFAULT_TIMEOUT_S = num("OPPI_BASH_TIMEOUT", 300);
const MAX_TIMEOUT_S = 24 * 3600;
const MAX_OUTPUT_CHARS = num("OPPI_MAX_OUTPUT_CHARS", 12_000);
const OUTPUT_DIR = process.env.OPPI_OUTPUT_DIR || "/tmp/oppi-output";
const KILL_GRACE_MS = 2_000;
const EDIT_SNIPPET_CHARS = 3_000;

export function systemPrompt(
	cwd: string,
	contextFiles: { path: string; content: string }[] = [],
	activeTools?: string[],
): string {
	const core = new Set(["bash", "read", "edit", "write"]);
	const extras = (activeTools ?? []).filter((t) => !core.has(t));
	const toolHeader = extras.length
		? `Tools: bash, read, edit, write (plus ${extras.join(", ")}).`
		: "Tools: bash, read, edit, write.";
	const parts = [
		`You are oppi, an autonomous coding agent working in a terminal. No one will answer questions: work until the task is fully done, verify the result, then reply with a short summary.

${toolHeader}
- bash: each call runs in a fresh shell in ${cwd} (cd does not carry over). A command is stopped after ${DEFAULT_TIMEOUT_S}s unless you pass a larger timeout (seconds). Output over ${MAX_OUTPUT_CHARS} chars keeps its start and end; the full output is saved to a file.
- Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 & . They keep running after the call returns and after you finish.
- read: view a file (offset/limit for long ones) or an image.
- edit: exact-text replacements in one file; put several changes to a file in one call.
- write: create or overwrite a file.

Use the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.`,
	];
	for (const file of contextFiles) parts.push(`Instructions from ${file.path}:\n${file.content}`);
	parts.push(`Working directory: ${cwd}`);
	return parts.join("\n\n");
}

function alias(args: unknown, map: Record<string, string>): Record<string, unknown> {
	if (!args || typeof args !== "object" || Array.isArray(args)) return {};
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

function requireArgs(
	tool: string,
	given: Record<string, unknown>,
	params: Record<string, string>,
	required: string[],
): Record<string, unknown> {
	const missing = required.filter((name) => given[name] === undefined || given[name] === null);
	if (missing.length === 0) return given;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}

const PATH_ALIASES = {
	file_path: "path",
	filePath: "path",
	filename: "path",
	file: "path",
	absolute_path: "path",
};
const EDIT_TEXT_ALIASES = {
	old_string: "oldText",
	new_string: "newText",
	old_str: "oldText",
	new_str: "newText",
	old: "oldText",
	new: "newText",
};

const resolvePath = (cwd: string, p: string): string => (isAbsolute(p) ? p : resolve(cwd, p));

export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

const countLines = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

export function truncateMiddle(text: string, limit: number, fullPath?: string): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget;
	else headEnd += 1;
	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) tailStart = text.length - tailBudget;
	else tailStart += 1;
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const totalLines = countLines(text);
	const lastOmitted = totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : text[tailStart - 1] === "\n" ? 0 : 1);
	const omittedChars = tailStart - headEnd;
	const where = fullPath
		? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

const SIGINT_BIT = 1n << 1n;

function groupMembers(pgid: number): number[] {
	if (existsSync("/proc/self/stat")) {
		const pids: number[] = [];
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				if (Number(fields[2]) === pgid) pids.push(Number(entry));
			} catch {}
		}
		return pids;
	}
	const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
	return (ps.stdout || "")
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number))
		.filter(([pid, group]) => group === pgid && pid > 0)
		.map(([pid]) => pid);
}

// Non-interactive shells ignore SIGINT for `&` jobs and exec preserves ignored signals (Linux only).
function isBackgroundJob(pid: number): boolean {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];
		return mask !== undefined && (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
	} catch {
		return false;
	}
}

const signal = (pid: number, sig: NodeJS.Signals) => {
	try {
		process.kill(pid, sig);
	} catch {}
};

async function stopForeground(pgid: number, exited: () => boolean): Promise<void> {
	signal(-pgid, "SIGINT");
	const deadline = Date.now() + KILL_GRACE_MS;
	while (!exited() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
	for (const pid of groupMembers(pgid)) if (!isBackgroundJob(pid)) signal(pid, "SIGKILL");
	signal(pgid, "SIGKILL");
}

let runCounter = 0;

interface ShellRun {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	aborted: boolean;
	seconds: number;
	output: string;
	outputFile: string;
}

async function runShell(command: string, cwd: string, timeoutS: number, abort?: AbortSignal): Promise<ShellRun> {
	mkdirSync(OUTPUT_DIR, { recursive: true });
	const outputFile = join(OUTPUT_DIR, `run-${process.pid}-${++runCounter}.log`);
	const fd = openSync(outputFile, "w");
	const started = Date.now();
	// File-backed stdio avoids blocking on chatty `&` jobs and prevents SIGPIPE after return.
	const child = spawn("bash", ["-c", command], { cwd, detached: true, stdio: ["ignore", fd, fd], env: process.env });
	closeSync(fd);
	let exited = false;
	let timedOut = false;
	let aborted = false;
	const done = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolveDone, rejectDone) => {
		child.once("error", rejectDone);
		child.once("exit", (code, sig) => {
			exited = true;
			resolveDone({ code, sig });
		});
	});
	const pgid = child.pid as number;
	const timer = setTimeout(() => {
		timedOut = true;
		void stopForeground(pgid, () => exited);
	}, timeoutS * 1000);
	const onAbort = () => {
		aborted = true;
		signal(-pgid, "SIGKILL");
	};
	abort?.addEventListener("abort", onAbort, { once: true });
	try {
		const { code, sig } = await done;
		const size = statSync(outputFile).size;
		const buffer = Buffer.alloc(size);
		const readFd = openSync(outputFile, "r");
		try {
			let offset = 0;
			while (offset < size) {
				const n = readSync(readFd, buffer, offset, size - offset, offset);
				if (n <= 0) break;
				offset += n;
			}
		} finally {
			closeSync(readFd);
		}
		return {
			exitCode: code,
			signal: sig,
			timedOut,
			aborted,
			seconds: (Date.now() - started) / 1000,
			output: buffer.toString("utf8"),
			outputFile,
		};
	} finally {
		clearTimeout(timer);
		abort?.removeEventListener("abort", onAbort);
	}
}

function formatSeconds(s: number): string {
	return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

interface TextEdit {
	oldText: string;
	newText: string;
}

function lineNumberAt(text: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++;
	return line;
}

function formatEditHunks(
	contentLines: string[],
	matches: { start: number; oldNorm: string; newNorm: string }[],
	content: string,
): string {
	const hunks: string[] = [];
	let delta = 0;
	for (const m of matches) {
		const startLine = lineNumberAt(content, m.start);
		const oldLines = m.oldNorm.split("\n");
		const newLines = m.newNorm.split("\n");
		let prefix = 0;
		while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
		let suffix = 0;
		while (
			suffix < oldLines.length - prefix &&
			suffix < newLines.length - prefix &&
			oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
		) {
			suffix++;
		}
		const oldStartIdx = startLine - 1 + prefix;
		const oldChanged = oldLines.slice(prefix, oldLines.length - suffix);
		const newChanged = newLines.slice(prefix, newLines.length - suffix);
		const lines: string[] = [];
		if (oldStartIdx > 0) lines.push(` ${oldStartIdx} ${contentLines[oldStartIdx - 1]}`);
		for (let i = 0; i < oldChanged.length; i++) lines.push(`-${oldStartIdx + 1 + i} ${oldChanged[i]}`);
		for (let i = 0; i < newChanged.length; i++) lines.push(`+${oldStartIdx + 1 + delta + i} ${newChanged[i]}`);
		const afterIdx = oldStartIdx + oldChanged.length;
		if (afterIdx < contentLines.length && (oldChanged.length > 0 || newChanged.length > 0)) {
			lines.push(` ${afterIdx + 1} ${contentLines[afterIdx]}`);
		}
		delta += newChanged.length - oldChanged.length;
		hunks.push(lines.join("\n"));
	}
	return hunks.join("\n...\n");
}

function applyExactEdits(filePath: string, rawEdits: TextEdit[]): { diff: string; count: number } {
	const raw = readFileSync(filePath, "utf8");
	const hasBom = raw.startsWith("\uFEFF");
	const body = hasBom ? raw.slice(1) : raw;
	const usesCrlf = body.includes("\r\n");
	const content = usesCrlf ? body.replace(/\r\n/g, "\n") : body;

	const normalized = rawEdits.map((e, i) => {
		if (!e || typeof e.oldText !== "string" || typeof e.newText !== "string") {
			throw new Error(`edit: edits[${i}] must have string "oldText" and "newText".`);
		}
		const oldNorm = usesCrlf ? e.oldText.replace(/\r\n/g, "\n") : e.oldText;
		const newNorm = usesCrlf ? e.newText.replace(/\r\n/g, "\n") : e.newText;
		if (oldNorm.length === 0) throw new Error(`edit: edits[${i}].oldText must not be empty.`);
		const first = content.indexOf(oldNorm);
		if (first === -1) throw new Error(`edit: could not find edits[${i}].oldText in ${filePath}.`);
		const second = content.indexOf(oldNorm, first + 1);
		if (second !== -1) {
			throw new Error(`edit: edits[${i}].oldText matched more than once in ${filePath}; include more surrounding context.`);
		}
		return { start: first, end: first + oldNorm.length, oldNorm, newNorm, index: i };
	});

	normalized.sort((x, y) => x.start - y.start);
	for (let i = 1; i < normalized.length; i++) {
		if (normalized[i].start < normalized[i - 1].end) {
			throw new Error(`edit: edits[${normalized[i - 1].index}] and edits[${normalized[i].index}] overlap.`);
		}
	}

	let updated = content;
	for (let i = normalized.length - 1; i >= 0; i--) {
		const m = normalized[i];
		updated = updated.slice(0, m.start) + m.newNorm + updated.slice(m.end);
	}
	if (updated === content) {
		throw new Error(`edit: no changes produced in ${filePath}.`);
	}

	const diff = formatEditHunks(content.split("\n"), normalized, content);
	const serialized = (hasBom ? "\uFEFF" : "") + (usesCrlf ? updated.replace(/\n/g, "\r\n") : updated);
	const tmp = `${filePath}.oppi-tmp-${process.pid}`;
	writeFileSync(tmp, serialized, "utf8");
	renameSync(tmp, filePath);
	return { diff, count: normalized.length };
}

function bashTool() {
	return {
		name: "bash",
		label: "bash",
		description: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after ${DEFAULT_TIMEOUT_S}s unless timeout is set; background jobs (cmd > log 2>&1 &) keep running. Output over ${MAX_OUTPUT_CHARS} chars keeps the start and end, and the full output is saved to a file.`,
		parameters: Type.Object(
			{
				command: Type.Optional(Type.String({ description: "Bash command to run (required)" })),
				timeout: Type.Optional(Type.Number({ description: `Seconds before the command is stopped (default ${DEFAULT_TIMEOUT_S})` })),
			},
			{ additionalProperties: true },
		),
		async execute(_id: string, rawArgs: Record<string, unknown>, abort?: AbortSignal, _onUpdate?: unknown, ctx?: { cwd?: string }) {
			const out = alias(rawArgs, {
				cmd: "command",
				script: "command",
				timeout_seconds: "timeout",
				timeoutSeconds: "timeout",
				timeout_sec: "timeout",
			});
			if (typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) out.timeout = Number(out.timeout);
			const params = requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]) as {
				command: string;
				timeout?: number;
			};
			if (typeof params.command !== "string") throw new Error("bash: command must be a string.");
			const requested = params.timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(`Invalid timeout ${requested}: give a positive number of seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).`);
			}
			const timeoutS = Math.min(requested ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S);
			const cwd = ctx?.cwd || process.cwd();
			if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
			const run = await runShell(params.command, cwd, timeoutS, abort);
			let fullPath: string | undefined;
			let output = collapseCarriageReturns(run.output);
			if (output.length > MAX_OUTPUT_CHARS) {
				fullPath = run.outputFile.replace(/\.log$/, ".full.log");
				copyFileSync(run.outputFile, fullPath);
			}
			try {
				unlinkSync(run.outputFile);
			} catch {}
			output = truncateMiddle(output, MAX_OUTPUT_CHARS, fullPath).text;
			const notes: string[] = [];
			if (run.aborted) notes.push("[command aborted]");
			else if (run.timedOut) {
				notes.push(
					`[timed out after ${formatSeconds(timeoutS)}: the command was stopped; background jobs it started are still running. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`,
				);
			} else if (run.exitCode !== 0) {
				notes.push(run.exitCode === null ? `[killed by ${run.signal}]` : `[exit code ${run.exitCode}]`);
			}
			if (!run.timedOut && run.seconds >= 30) notes.push(`[took ${formatSeconds(run.seconds)}]`);
			const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
			const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
			return {
				content: [{ type: "text" as const, text }],
				details: { exitCode: run.exitCode, timedOut: run.timedOut, seconds: run.seconds, fullOutputPath: fullPath },
				isError: run.aborted || run.timedOut || run.exitCode !== 0,
			};
		},
	};
}

function readTool(cwd: string) {
	const base = createReadToolDefinition(cwd);
	return {
		name: "read",
		label: "read",
		description:
			"Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
		parameters: Type.Object(
			{
				path: Type.Optional(Type.String({ description: "Path to read (required)" })),
				offset: Type.Optional(Type.Number({ description: "First line to read, 1-based" })),
				limit: Type.Optional(Type.Number({ description: "Number of lines to read" })),
			},
			{ additionalProperties: true },
		),
		async execute(id: string, rawArgs: Record<string, unknown>, abort?: AbortSignal, onUpdate?: unknown, ctx?: { cwd?: string }) {
			const out = alias(rawArgs, {
				...PATH_ALIASES,
				start_line: "offset",
				line: "offset",
				lines: "limit",
				max_lines: "limit",
			});
			const params = requireArgs(
				"read",
				out,
				{ path: "string", offset: "first line, 1-based", limit: "number of lines" },
				["path"],
			) as { path: string; offset?: number; limit?: number };
			const result = await base.execute(id, params, abort, onUpdate as any, ctx as any);
			const content = result.content.map((block: any) => {
				if (block.type !== "text") return block;
				if (block.text.startsWith("Read image file [")) {
					return { ...block, text: block.text.replace(/^Read image file \[/, `Image ${params.path} [`) };
				}
				return block;
			});
			return { ...result, content };
		},
	};
}

function editTool(cwd: string) {
	return {
		name: "edit",
		label: "edit",
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the changed lines.",
		parameters: Type.Object(
			{
				path: Type.Optional(Type.String({ description: "Path to edit (required)" })),
				edits: Type.Optional(
					Type.Array(
						Type.Object({
							oldText: Type.String(),
							newText: Type.String(),
						}),
						{ description: "Exact replacements to apply in one call (required)" },
					),
				),
			},
			{ additionalProperties: true },
		),
		async execute(_id: string, rawArgs: Record<string, unknown>, _abort?: AbortSignal, _onUpdate?: unknown, ctx?: { cwd?: string }) {
			let out = alias(rawArgs, PATH_ALIASES);
			out = alias(out, EDIT_TEXT_ALIASES);
			if (out.edits === undefined && typeof out.oldText === "string" && typeof out.newText === "string") {
				out.edits = [{ oldText: out.oldText, newText: out.newText }];
				delete out.oldText;
				delete out.newText;
			}
			if (Array.isArray(out.edits)) {
				out.edits = out.edits.map((e: unknown) => alias(e, EDIT_TEXT_ALIASES));
			}
			const params = requireArgs(
				"edit",
				out,
				{ path: "string", edits: "list of {oldText, newText}" },
				["path", "edits"],
			) as { path: string; edits: TextEdit[] };
			if (!Array.isArray(params.edits) || params.edits.length === 0) {
				throw new Error('edit: "edits" must be a non-empty array of {oldText, newText}.');
			}
			const target = resolvePath(ctx?.cwd || cwd, params.path);
			if (!existsSync(target)) throw new Error(`edit: file does not exist: ${params.path}`);
			const { diff, count } = applyExactEdits(target, params.edits);
			let snippet = diff.length > EDIT_SNIPPET_CHARS ? `${diff.slice(0, EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]` : diff;
			snippet = snippet ? `\n${snippet}` : "";
			return {
				content: [{ type: "text" as const, text: `Edited ${params.path} (${count} replacement${count === 1 ? "" : "s"}). Changed lines (- old, + new):${snippet}` }],
				details: { path: target, replacements: count, diff },
			};
		},
	};
}

function writeTool(cwd: string) {
	return {
		name: "write",
		label: "write",
		description: "Create or overwrite a file (creates parent directories).",
		parameters: Type.Object(
			{
				path: Type.Optional(Type.String({ description: "Path to write (required)" })),
				content: Type.Optional(Type.String({ description: "File contents (required)" })),
			},
			{ additionalProperties: true },
		),
		async execute(_id: string, rawArgs: Record<string, unknown>, _abort?: AbortSignal, _onUpdate?: unknown, ctx?: { cwd?: string }) {
			const out = alias(rawArgs, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" });
			const params = requireArgs("write", out, { path: "string", content: "string" }, ["path", "content"]) as {
				path: string;
				content: string;
			};
			if (typeof params.content !== "string") throw new Error("write: content must be a string.");
			const target = resolvePath(ctx?.cwd || cwd, params.path);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, params.content, "utf8");
			const lines = countLines(params.content);
			const bytes = Buffer.byteLength(params.content, "utf8");
			return {
				content: [{ type: "text" as const, text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${bytes} bytes).` }],
				details: { path: target, lines, bytes },
			};
		},
	};
}

export default function oppiOmp(pi: ExtensionAPI) {
	const cwd = process.cwd();
	pi.registerTool(bashTool() as any);
	pi.registerTool(readTool(cwd) as any);
	pi.registerTool(editTool(cwd) as any);
	pi.registerTool(writeTool(cwd) as any);
	pi.on("before_agent_start", (event: any, ctx: any) => {
		const options = event.systemPromptOptions ?? {};
		const activeTools = typeof (pi as any).getActiveTools === "function" ? (pi as any).getActiveTools() : undefined;
		return {
			systemPrompt: systemPrompt(
				(options.cwd ?? ctx?.cwd ?? cwd).replace(/\\/g, "/"),
				options.contextFiles ?? [],
				activeTools,
			),
		};
	});
}
