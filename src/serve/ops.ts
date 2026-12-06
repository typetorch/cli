/**
 * What `typetorch serve <sub>`, `typetorch studio <sub>` and `typetorch mcp` do, as functions that return data (the
 * commands print it, the MCP server sends it as JSON). `root` is the game repo.
 */
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { sleep } from "../runtime.ts";
import { call, findRunning, ServeClientError } from "./client.ts";
import type { CommandKind, CommandResult, LogLine, ServeStatus } from "./protocol.ts";
import { DeviceStore, hostDir, type CodeResult, type DeviceView, type Grant, type ProjectRef } from "./devices.ts";
import type { HubStatus } from "./hub.ts";
import { findHub, hubCall } from "./hubclient.ts";
import { COMMAND_TIMEOUT_MS } from "./server.ts";

export async function requireRunning(root: string) {
	const running = await findRunning(root);
	if (!running) throw new ServeClientError("typetorch serve isn't running in this repo: start it with `typetorch serve` (agents: `typetorch serve --detach`)");
	return running;
}

export type StatusResult = { running: false } | ({ running: true; port: number } & ServeStatus);

export async function serveStatus(root: string): Promise<StatusResult> {
	const running = await findRunning(root);
	if (!running) return { running: false };
	const status = await call<ServeStatus>(running.file.port, "GET", "/tt/status");
	return { running: true, port: running.file.port, ...status };
}

export interface StartResult {
	ok: true;
	alreadyRunning?: boolean;
	port: number;
	rojoPort: number;
	pid: number;
	log?: string;
}

/**
 * Starts `typetorch serve` in the background and waits until it answers. `argv`: this CLI's arguments for the
 * foreground server (`serve ...` without --detach), run in `cwd` with the same runtime and entry point as this process.
 */
export async function startDetached(root: string, argv: string[], cwd = root): Promise<StartResult> {
	const already = await findRunning(root);
	if (already) return { ok: true, alreadyRunning: true, port: already.file.port, rojoPort: already.file.rojoPort, pid: already.file.pid };
	const logFile = join(root, ".typetorch", "serve.log");
	mkdirSync(dirname(logFile), { recursive: true });
	const out = openSync(logFile, "a");
	const child = spawn(process.execPath, [...process.execArgv, process.argv[1], ...argv], {
		cwd,
		detached: true,
		stdio: ["ignore", out, out],
		windowsHide: true,
		env: { ...process.env, TYPETORCH_SERVE_LOG: logFile, NO_COLOR: "1", TYPETORCH_UPDATE_CHECK: "off" },
	});
	child.unref();
	closeSync(out);
	for (let i = 0; i < 100; i++) {
		await sleep(200);
		const running = await findRunning(root);
		if (running) return { ok: true, port: running.file.port, rojoPort: running.file.rojoPort, pid: running.file.pid, log: logFile };
		if (child.exitCode !== null) break;
	}
	throw new Error(`typetorch serve did not start; see ${logFile}`);
}

export async function serveStop(root: string): Promise<{ ok: true; wasRunning: boolean }> {
	const running = await findRunning(root);
	if (!running) return { ok: true, wasRunning: false };
	await call(running.file.port, "POST", "/tt/stop");
	for (let i = 0; i < 50 && (await findRunning(root)); i++) await sleep(200);
	return { ok: true, wasRunning: true };
}

export async function serveRestart(root: string, child: string): Promise<{ ok: true }> {
	const running = await requireRunning(root);
	await call(running.file.port, "POST", "/tt/restart", { child });
	return { ok: true };
}

export interface LogsResult {
	last: number;
	lines: LogLine[];
}

/** `source`: "serve" (its children) or "studio" (Studio's Output). */
export async function serveLogs(root: string, source: "serve" | "studio", since = 0, limit = 200): Promise<LogsResult> {
	const running = await requireRunning(root);
	return call<LogsResult>(running.file.port, "GET", `/tt/logs?source=${source}&since=${since}&limit=${limit}`);
}

/** Runs a command in an attached Studio (protocol.ts COMMAND_KINDS) and returns the plugin's answer. */
export async function studioSend(
	root: string,
	kind: CommandKind,
	args: Record<string, unknown> = {},
	target?: string,
	timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<CommandResult> {
	const running = await requireRunning(root);
	return call<CommandResult>(running.file.port, "POST", "/tt/command", { kind, args, target, timeoutMs }, timeoutMs + 5000);
}

/** The serve hub's view for the CLI: running serves and the projects seen before, merged (running first). */
export interface ProjectChoice extends ProjectRef {
	root?: string;
	running: boolean;
	lastSeen?: string;
}

export async function hubProjects(dir = hostDir()): Promise<ProjectChoice[]> {
	const hub = await findHub(dir);
	const running: ProjectChoice[] = (hub?.status.serves ?? []).map((s) => ({ project: s.project, universeId: s.universeId, placeId: s.placeId, root: s.root, running: true }));
	const known = hub?.status.known ?? new DeviceStore(dir).knownProjects();
	const out = [...running];
	for (const k of known) if (!out.some((p) => p.universeId === k.universeId && p.placeId === k.placeId)) out.push({ ...k, running: false });
	return out;
}

/**
 * `--projects all|<name,...>` against the known projects: "all", or each name (case-insensitive; every place a name
 * has) or `<universeId>/<placeId>`. Throws naming the unknown ones and what is known.
 */
export function resolveProjects(spec: string, known: ProjectRef[]): Grant {
	const text = spec.trim();
	if (text.toLowerCase() === "all") return "all";
	const out: ProjectRef[] = [];
	const missing: string[] = [];
	for (const part of text.split(",").map((p) => p.trim()).filter(Boolean)) {
		const ref = /^(\d+)\/(\d+)$/.exec(part);
		const found = ref
			? known.filter((k) => k.universeId === Number(ref[1]) && k.placeId === Number(ref[2]))
			: known.filter((k) => k.project.toLowerCase() === part.toLowerCase());
		if (found.length === 0) missing.push(part);
		for (const f of found) if (!out.some((o) => o.universeId === f.universeId && o.placeId === f.placeId)) out.push({ project: f.project, universeId: f.universeId, placeId: f.placeId });
	}
	const names = [...new Set(known.map((k) => k.project))];
	if (missing.length) throw new Error(`unknown project${missing.length === 1 ? "" : "s"} ${missing.join(", ")}: known ${names.length ? names.join(", ") : "none yet (start \`typetorch serve --remote\` in a game repo once)"}, or all`);
	if (out.length === 0) throw new Error("--projects: all, or project names");
	return out;
}

async function requireHub(dir: string) {
	const hub = await findHub(dir);
	if (!hub) throw new ServeClientError("the serve hub isn't running: start `typetorch serve --remote` in a game repo (or `typetorch serve hub`)");
	return hub;
}

/**
 * `typetorch serve pair`: a new one-time pairing code from the hub for these projects. `url` (the owner's tunnel) is
 * remembered; with an address the result has a shareable `link`. `userId`: the Roblox user the paired device acts as in
 * the Claude tab (none: no Claude tab for it).
 */
export async function servePairCode(grant: Grant, options: { url?: string; userId?: number; dir?: string } = {}): Promise<CodeResult> {
	const hub = await requireHub(options.dir ?? hostDir());
	return hubCall(hub, "POST", "/hub/code", { grant, ...(options.url === undefined ? {} : { url: options.url }), ...(options.userId === undefined ? {} : { userId: options.userId }) });
}

/** The paired devices of this PC (through the hub while it runs: it is the store's one writer then). */
export async function serveDevices(dir = hostDir()): Promise<{ devices: DeviceView[] }> {
	const hub = await findHub(dir);
	if (hub) return hubCall(hub, "GET", "/hub/devices");
	return { devices: new DeviceStore(dir).list() };
}

/** Revokes the devices a selector names (an id, `name#id`, or a name), or all of them. */
export async function serveUnpair(device: string | undefined, dir = hostDir()): Promise<{ revoked: number }> {
	const hub = await findHub(dir);
	if (hub) return hubCall(hub, "POST", "/hub/revoke", device === undefined ? { all: true } : { device });
	return { revoked: new DeviceStore(dir).revoke(device) };
}

/** Replaces one device's grant. */
export async function serveGrant(device: string, grant: Grant, dir = hostDir()): Promise<{ device: DeviceView }> {
	const hub = await findHub(dir);
	if (hub) return hubCall(hub, "POST", "/hub/grant", { device, grant });
	return { device: new DeviceStore(dir).setGrant(device, grant) };
}

export async function hubStatus(dir = hostDir()): Promise<({ running: true } & HubStatus) | { running: false }> {
	const hub = await findHub(dir);
	return hub ? { running: true, ...hub.status } : { running: false };
}

export async function hubStop(dir = hostDir()): Promise<{ wasRunning: boolean }> {
	const hub = await findHub(dir);
	if (!hub) return { wasRunning: false };
	await hubCall(hub, "POST", "/hub/stop");
	for (let i = 0; i < 25 && (await findHub(dir)); i++) await sleep(200);
	return { wasRunning: true };
}
