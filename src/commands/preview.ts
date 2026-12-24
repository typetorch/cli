/**
 * `typetorch preview`: a live Team Test server for a branch, and a Luau prompt on it (preview.ts has the how and why).
 *
 *   typetorch preview <branch> [--keep <min>] [--detach] [--no-logs]
 *   typetorch preview exec [<code> | --file <f.luau>] [--server <jobId>] [--timeout <s>]   (no code: the REPL)
 *   typetorch preview logs [--server <jobId>] [--since <seq>]
 *   typetorch preview list
 *   typetorch preview stop [<jobId>] [--all]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { flagBool, flagInt, flagString, UsageError, type ParsedArgs } from "../args.ts";
import type { Project } from "../config.ts";
import { ApiError } from "../opencloud.ts";
import { GameServers, type GameServer } from "../gameservers.ts";
import { bold, cyan, dim, emitJson, green, info, isJson, red, warn, yellow } from "../log.ts";
import { branchNameError } from "../naming.ts";
import { exitAfterCleanup, onInterrupt } from "../progress.ts";
import {
	DEFAULT_EXEC_TIMEOUT,
	DEFAULT_KEEP_MINUTES,
	forgetPreview,
	formatValue,
	idleExpired,
	LOG_POLL_SECONDS,
	MAX_KEEP_MINUTES,
	needsMoreInput,
	PING_SECONDS,
	PreviewError,
	previewRefusal,
	PreviewService,
	type BootInfo,
	type ExecResult,
	type LogEntry,
	type PreviewRecord,
} from "../preview.ts";
import { gameServersCloud, project, projectStateDir, signingKeyPaths, withLocal } from "./common.ts";
import { loadSigner } from "../keyfiles.ts";

export const PREVIEW_USAGE = `typetorch preview <branch> [--keep <min>] [--detach] [--no-logs] [--json]
typetorch preview exec [<code> | --file <f.luau>] [--server <jobId>] [--timeout <s>] [--json]
typetorch preview logs [--server <jobId>] [--since <seq>] [--json]
typetorch preview list [--json]
typetorch preview stop [<jobId>] [--all] [--json]

  A live Team Test server for a branch (Roblox's Game Server API: no players, no Studio), and Luau run on it.
  <branch>  starts the server (about 10 s), boots the branch and keeps the server alive while you work: it streams
            the server's log here, and stops the server after --keep minutes (default ${DEFAULT_KEEP_MINUTES}) without an
            exec, on Ctrl+C, or on \`preview stop\`. The place's real kernel boots the default branch's head; another
            branch is swapped in with a ticket signed with the place's prod key files for that branch (kernel 0.5.15+):
            the server then runs under the branch's name and rules.
            --detach: start, print the JobId and return; Roblox stops the server after 3 idle minutes (exec calls
            count as use), or \`preview stop\` now. --no-logs: only a keep-alive ping every ${PING_SECONDS} s.
  exec      runs one snippet on the newest preview (or --server) and prints its prints, warnings, errors and
            returned values. A one-line expression needs no \`return\`. Exit code 1 when it errored. Without code:
            a prompt (REPL) with history and multi-line blocks; .logs, .help, .exit. Piped stdin runs chunk by chunk.
            Each entry is its own sandboxed task (no require of the game's modules, no _G): locals don't carry over;
            \`vars.name = value\` keeps JSON values and Instances on the server between entries.
            --timeout: seconds (default ${DEFAULT_EXEC_TIMEOUT}, max 300).
  logs      the server's log (prints, warnings, errors, also the kernel's), from a ring of the last 500 lines.
  list      this machine's previews that Roblox still runs.
  stop      stops one (default: the newest) or --all.

  Only on a test/dev place: typetorch.json needs "preview": { "enabled": true } (a Team Test server uses the
  place's real DataStores and runs any Luau you send). Key: OPENCLOUD_GAMESERVERS_KEY, else the assets key, with
  universe.place.luau-execution-session:read and :write and edit access to the universe. Agents: \`typetorch mcp\`
  has preview_start, preview_exec, preview_logs and preview_stop.`;

export const previewFlags = {
	keep: "string",
	detach: "boolean",
	"no-logs": "boolean",
	file: "string",
	server: "string",
	timeout: "string",
	since: "string",
	all: "boolean",
} as const;

export interface PreviewDeps {
	gs?: GameServers;
	service?: PreviewService;
	/** Replaces stdin for the REPL (tests). */
	stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
	sleep?: (ms: number) => Promise<void>;
	/** Where waiting notes go (default: info). The MCP server passes stderr: its stdout is the protocol. */
	note?: (text: string) => void;
}

const SUBCOMMANDS = new Set(["exec", "logs", "list", "ls", "stop"]);

export function previewService(proj: Project, deps: PreviewDeps = {}): { svc: PreviewService; gs: GameServers } {
	if (deps.service && deps.gs) return { svc: deps.service, gs: deps.gs };
	const note = deps.note ?? ((text: string) => info(dim(`  ${text}`)));
	let gs = deps.gs;
	if (!gs) {
		const cloud = gameServersCloud();
		if (!cloud) throw new PreviewError("no Open Cloud key for the Game Server API: set OPENCLOUD_GAMESERVERS_KEY (or the assets key) in the game repo's .env");
		gs = new GameServers(cloud, { onWait: note });
	}
	const svc =
		deps.service ??
		new PreviewService({
			proj,
			gs,
			stateDir: projectStateDir(proj),
			onWait: note,
			// Other branches: the deployments log's live head, a ticket signed with the place's key files.
			swap: { head: (branch) => withLocal(proj).heads.get(branch), signer: () => loadSigner(proj, signingKeyPaths(proj)) },
			...(deps.sleep ? { sleep: deps.sleep } : {}),
		});
	return { svc, gs };
}

export async function previewCommand(args: ParsedArgs, deps: PreviewDeps = {}) {
	const [first, ...rest] = args.positionals;
	if (!first) throw new UsageError("name a branch (typetorch preview <branch>) or a subcommand: exec, logs, list, stop");
	const proj = project(args);
	// The opt-in before the key: a place that isn't opted in hears that, not "set a key".
	const refusal = previewRefusal(proj);
	if (refusal) throw new PreviewError(refusal);
	const { svc, gs } = previewService(proj, deps);
	if (!SUBCOMMANDS.has(first)) {
		if (rest.length) throw new UsageError(`unexpected argument "${rest[0]}"`);
		if (branchNameError(first)) throw new UsageError(branchNameError(first)!);
		return startCommand(svc, gs, first, args, deps);
	}
	switch (first) {
		case "exec":
			return execCommand(svc, rest, args, deps);
		case "logs":
			return logsCommand(svc, args);
		case "list":
		case "ls":
			return listCommand(svc);
		case "stop":
			return stopCommand(svc, rest, args);
	}
}

// preview <branch> -----------------------------------------------------------------------------------------------

function describeBoot(record: PreviewRecord, boot: BootInfo) {
	info(bold(`preview ${record.branch} on Team Test server ${record.jobId}`));
	info(`  ${boot.label}`);
	if (boot.view.placeVersion !== undefined) info(dim(`  place v${boot.view.placeVersion}${boot.view.kernel ? `, kernel ${boot.view.kernelCommit ?? "(no commit attribute)"}` : ", no kernel in the place"}`));
}

function printLog(entry: LogEntry) {
	const text = `${dim(`[${entry.seq}]`)} ${entry.text}`;
	if (isJson()) console.log(JSON.stringify({ event: "log", ...entry }));
	else if (entry.kind === "error") info(red(text));
	else if (entry.kind === "warn") info(yellow(text));
	else info(text);
}

async function startCommand(svc: PreviewService, gs: GameServers, branch: string, args: ParsedArgs, deps: PreviewDeps) {
	svc.assertAllowed();
	const refusal = svc.branchRefusal(branch);
	if (refusal) throw new PreviewError(refusal);
	const keep = flagInt(args, "keep", DEFAULT_KEEP_MINUTES);
	if (keep < 1 || keep > MAX_KEEP_MINUTES) throw new UsageError(`--keep must be from 1 to ${MAX_KEEP_MINUTES} minutes`);
	const detach = flagBool(args, "detach");
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	if (!isJson()) info(dim(`starting a Team Test server on place ${svc.place.placeId} for ${branch}...`));

	// Same shape as GameServers.withServer, plus the local record: the server is stopped on every way out except
	// --detach after a good start (and a server another `preview stop` already stopped isn't stopped twice).
	let stopped = false;
	let gone = false;
	let record: PreviewRecord | undefined;
	const starting = gs.start(svc.place);
	const stopOnce = async () => {
		if (stopped) return;
		stopped = true;
		let server: GameServer;
		try {
			server = await starting;
		} catch {
			return;
		}
		try {
			if (!gone) await gs.stop(server, 5);
		} catch (error) {
			warn(`couldn't stop Team Test server ${server.jobId}: ${(error as Error).message} (Roblox stops it after 3 idle minutes)`);
		}
		forgetPreview(svc.stateDir, server.jobId);
	};
	const unregister = onInterrupt(stopOnce);
	const onSigint = () => void exitAfterCleanup(130);
	const onSigterm = () => void exitAfterCleanup(143);
	process.prependListener("SIGINT", onSigint);
	process.prependListener("SIGTERM", onSigterm);
	let keepRunning = false;
	try {
		const server = await starting;
		if (!isJson()) info(dim(`  server ${server.jobId} (${server.status}); booting ${branch}...`));
		const boot = await svc.boot(server, branch);
		record = svc.record(server, branch, boot, keep, detach ? "detached" : "cli");
		if (detach) {
			keepRunning = true;
			if (isJson()) return emitJson({ ok: true, ...record, label: boot.label });
			describeBoot(record, boot);
			info(green(`  detached: \`typetorch preview exec "<code>"\` runs code there; \`typetorch preview stop\` stops it (Roblox stops it after 3 idle minutes)`));
			return;
		}
		if (isJson()) console.log(JSON.stringify({ event: "ready", ...record, label: boot.label }));
		else {
			describeBoot(record, boot);
			info(green(`  ready. In another terminal: typetorch preview exec "print(#workspace:GetChildren())", or typetorch preview exec for a prompt.`));
			info(dim(`  stops after ${keep} min without an exec, on Ctrl+C, or with typetorch preview stop. Server log:`));
		}
		await keepAlive(svc, server, record, flagBool(args, "no-logs"), sleep, () => {
			gone = true;
		});
	} finally {
		process.removeListener("SIGINT", onSigint);
		process.removeListener("SIGTERM", onSigterm);
		unregister();
		if (!keepRunning) await stopOnce();
	}
}

/** Streams the log (or pings) until idle, `preview stop` from elsewhere, or the server is gone. */
async function keepAlive(svc: PreviewService, server: GameServer, record: PreviewRecord, noLogs: boolean, sleep: (ms: number) => Promise<void>, markGone: () => void) {
	let since = 0;
	let failures = 0;
	for (;;) {
		await sleep((noLogs ? PING_SECONDS : LOG_POLL_SECONDS) * 1000);
		const current = svc.stillRecorded(record.jobId);
		if (!current) {
			// `preview stop` ran elsewhere (or previews.json lost the record): stop it anyway, a gone server is a quick 404.
			info(dim(`preview ${record.jobId} is no longer recorded (typetorch preview stop?): stopping it`));
			return;
		}
		if (idleExpired(current)) {
			info(dim(`no exec for ${current.keepMinutes} min: stopping ${record.jobId}`));
			return;
		}
		try {
			if (noLogs) await svc.ping(server);
			else {
				const logs = await svc.readLogs(server, since);
				for (const entry of logs.entries) printLog(entry);
				since = logs.last;
			}
			failures = 0;
		} catch (error) {
			if (error instanceof ApiError && (error.status === 404 || error.status === 410)) {
				markGone();
				info(yellow(`the Team Test server ${record.jobId} is gone (${error.status})`));
				return;
			}
			failures++;
			warn(`keep-alive call failed (${failures}/5): ${(error as Error).message}`);
			if (failures >= 5) return;
		}
	}
}

// preview exec / the REPL ----------------------------------------------------------------------------------------

export function printExec(result: ExecResult, options: { quietOk?: boolean } = {}) {
	for (const line of result.output) {
		if (line.kind === "error") info(red(line.text));
		else if (line.kind === "warn") info(yellow(line.text));
		else if (line.kind === "info") info(cyan(line.text));
		else info(line.text);
	}
	if (result.warning) info(yellow(`warning: ${result.warning}`));
	if (result.ok) {
		if (result.returns.length) info(`${dim("=")} ${result.returns.map(formatValue).join(", ")}`);
		else if (!options.quietOk) info(dim(`ok (${result.ms} ms)`));
		return;
	}
	info(red(`error: ${result.error}${result.code ? ` (${result.code})` : ""}`));
	const trace = result.traceback?.split("\n").filter((l) => l.trim());
	for (const line of trace ?? []) info(dim(`  ${line.trim()}`));
}

async function execCommand(svc: PreviewService, rest: string[], args: ParsedArgs, deps: PreviewDeps) {
	const file = flagString(args, "file");
	const jobId = flagString(args, "server");
	const timeoutSeconds = flagInt(args, "timeout", DEFAULT_EXEC_TIMEOUT);
	if (file && rest.length) throw new UsageError("give the code or --file, not both");
	let code: string | undefined = rest.length ? rest.join(" ") : undefined;
	if (file) {
		if (!existsSync(file)) throw new UsageError(`${file} does not exist`);
		code = readFileSync(file, "utf8");
	}
	svc.assertAllowed();
	if (code !== undefined) {
		const result = await svc.exec(code, { ...(jobId ? { jobId } : {}), timeoutSeconds, ...(file ? { expression: false } : {}) });
		if (!result.ok) process.exitCode = 1;
		if (isJson()) return emitJson(result);
		return printExec(result);
	}
	return repl(svc, { ...(jobId ? { jobId } : {}), timeoutSeconds }, deps.stdin ?? process.stdin);
}

const HISTORY_FILE = "preview-history";

async function repl(svc: PreviewService, options: { jobId?: string; timeoutSeconds: number }, input: NodeJS.ReadableStream & { isTTY?: boolean }) {
	const record = svc.pick(options.jobId);
	const tty = input.isTTY === true && process.stdout.isTTY === true && !isJson();
	const stateDir = svc.stateDir;
	const historyPath = join(stateDir, HISTORY_FILE);
	const history = tty && existsSync(historyPath) ? readFileSync(historyPath, "utf8").split("\n").filter(Boolean).reverse().slice(0, 500) : [];
	const rl = createInterface({ input, output: tty ? process.stdout : undefined, terminal: tty, history, historySize: 500, prompt: `${record.branch}> ` } as Parameters<typeof createInterface>[0]);
	if (tty) {
		info(dim(`preview ${record.branch} on ${record.jobId}. Each entry is its own task: locals don't carry over, vars.x = ... does. .help, .exit or Ctrl+D to leave (the server keeps running).`));
		rl.prompt();
	}
	let buffer = "";
	let errors = 0;
	const ask = () => {
		rl.setPrompt(buffer ? "... " : `${record.branch}> `);
		if (tty) rl.prompt();
	};
	const lines: string[] = [];
	for await (const line of rl) {
		if (!buffer && line.trim().startsWith(".")) {
			const word = line.trim();
			if (word === ".exit" || word === ".quit") break;
			if (word === ".help") info("Luau runs on the preview server as a sandboxed task (game, workspace and services work; no require of the game's modules, no _G). One-line expressions print their value. Locals end with the entry; vars.name = value keeps JSON values and Instances between entries (vars.keys() lists them). .logs: the server log. .exit: leave.");
			else if (word === ".logs") {
				try {
					for (const entry of (await svc.logs({ jobId: record.jobId, since: 0, limit: 40 })).entries) printLog(entry);
				} catch (error) {
					info(red(`error: ${(error as Error).message}`));
				}
			} else info(red(`unknown command ${word} (.help, .logs, .exit)`));
			ask();
			continue;
		}
		buffer = buffer ? `${buffer}\n${line}` : line;
		if (line.trim() !== "" && needsMoreInput(buffer)) {
			ask();
			continue;
		}
		const code = buffer;
		buffer = "";
		if (!code.trim()) {
			ask();
			continue;
		}
		lines.push(code.replace(/\n/g, " "));
		if (!tty && !isJson()) info(dim(`> ${code.split("\n").join("\n. ")}`));
		try {
			const result = await svc.exec(code, { jobId: record.jobId, timeoutSeconds: options.timeoutSeconds });
			if (!result.ok) errors++;
			if (isJson()) console.log(JSON.stringify({ code, ...result }));
			else printExec(result, { quietOk: tty });
		} catch (error) {
			errors++;
			if (isJson()) console.log(JSON.stringify({ code, ok: false, error: (error as Error).message }));
			else info(red(`error: ${(error as Error).message}`));
		}
		ask();
	}
	rl.close();
	if (tty && lines.length) {
		try {
			mkdirSync(stateDir, { recursive: true });
			const old = existsSync(historyPath) ? readFileSync(historyPath, "utf8").split("\n").filter(Boolean) : [];
			writeFileSync(historyPath, `${[...old, ...lines].slice(-500).join("\n")}\n`, { mode: 0o600 });
		} catch {
			// history is a convenience
		}
	}
	if (!tty && errors) process.exitCode = 1;
}

// logs / list / stop ---------------------------------------------------------------------------------------------

async function logsCommand(svc: PreviewService, args: ParsedArgs) {
	const result = await svc.logs({ ...(flagString(args, "server") ? { jobId: flagString(args, "server") } : {}), since: flagInt(args, "since", 0) });
	if (isJson()) return emitJson(result);
	if (!result.installed) info(yellow("this server has no preview log collector (not started by typetorch preview)"));
	for (const entry of result.entries) printLog(entry);
	info(dim(`(last ${result.last}; --since ${result.last} for newer lines)`));
}

async function listCommand(svc: PreviewService) {
	const { live, dropped } = await svc.prune();
	if (isJson()) return emitJson({ previews: live, dropped: dropped.map((r) => r.jobId) });
	if (dropped.length) info(dim(`forgot ${dropped.length} preview(s) Roblox no longer runs`));
	if (!live.length) return info("no preview servers running for this place");
	for (const r of live) {
		info(`${r.jobId}  ${bold(r.branch)}  ${r.artifactId ?? ""}  ${dim(`${r.owner}, since ${r.startedAt}, last used ${r.lastUsedAt}`)}`);
	}
}

async function stopCommand(svc: PreviewService, rest: string[], args: ParsedArgs) {
	if (rest.length > 1) throw new UsageError(`unexpected argument "${rest[1]}"`);
	const stoppedIds: string[] = [];
	if (flagBool(args, "all")) {
		if (rest.length) throw new UsageError("give a JobId or --all, not both");
		for (;;) {
			let record: PreviewRecord;
			try {
				record = svc.pick();
			} catch {
				break;
			}
			await svc.stop(record.jobId);
			stoppedIds.push(record.jobId);
		}
	} else {
		stoppedIds.push((await svc.stop(rest[0])).jobId);
	}
	if (isJson()) return emitJson({ ok: true, stopped: stoppedIds });
	info(stoppedIds.length ? green(`stopped ${stoppedIds.join(", ")}`) : "no preview servers to stop");
}
