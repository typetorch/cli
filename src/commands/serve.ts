/**
 * `typetorch serve` and `typetorch studio`: the Studio dev loop in one command (serve/run.ts), and the commands that
 * talk to it (serve/client.ts). Every subcommand answers with --json for agents.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { flagBool, flagInt, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { rojoBinary } from "../build.ts";
import { findProjectRoot, loadProject } from "../config.ts";
import { userIdOf } from "../init/roblox.ts";
import { safeText } from "../httphints.ts";
import { bold, cyan, dim, emitJson, info, isJson, red, yellow } from "../log.ts";
import { run } from "../proc.ts";
import { sleep } from "../runtime.ts";
import { findRunning } from "../serve/client.ts";
import { describeGrant, hostDir, type DeviceView, type Grant } from "../serve/devices.ts";
import { Hub, HUB_IDLE_MINUTES, type HubTunnel } from "../serve/hub.ts";
import { hubProjects, hubStatus, hubStop, resolveProjects, serveDevices, serveGrant, serveLogs, servePairCode, serveRestart, serveStatus, serveStop, serveUnpair, startDetached, studioSend, type ProjectChoice } from "../serve/ops.ts";
import { pickInteractively } from "../serve/picker.ts";
import { REMOTE_DEFAULT_PORT } from "../serve/remote.ts";
import { isInteractiveTerminal } from "../interact.ts";
import { RECONNECT_LUAU, type CommandKind, type CommandResult, type LogLine, type ServeStatus } from "../serve/protocol.ts";
import { scripts, startServe } from "../serve/run.ts";
import { cliRoot, DEV_SERVER_PACKAGE, devServerEnv, findDevServer } from "./remote-claude.ts";

export const serveFlags = {
	detach: "boolean",
	project: "string",
	port: "string",
	"no-watch": "boolean",
	live: "boolean",
	"no-live": "boolean",
	with: "string",
	since: "string",
	studio: "boolean",
	follow: "boolean",
	limit: "string",
	"dev-branch": "string",
	remote: "boolean",
	"remote-port": "string",
	name: "string",
	all: "boolean",
	claude: "boolean",
	"claude-users": "string",
	"claude-user": "string",
	url: "string",
	"no-tunnel": "boolean",
	projects: "maybe",
	"idle-minutes": "string",
} as const;

export const SERVE_USAGE = `typetorch serve [--detach] [--project <file>] [--port <n>] [--no-watch] [--no-live] [--with <script,...>] [--dev-branch <b>] [--remote [--remote-port <n>] [--url <your tunnel> | --no-tunnel] [--idle-minutes <n>]] [--claude [--claude-users <ids>]] [--json]
typetorch serve pair [--projects [all|<name,...>]] [--url <tunnel URL>] [--claude-user <id or username>] [--json]
typetorch serve devices [--json]
typetorch serve devices grant <device> <all|name,...> [--json]
typetorch serve devices revoke (<device> | --all) [--json]
typetorch serve unpair (--name <device> | --all) [--json]
typetorch serve hub [--remote-port <n>] [--url <your tunnel> | --no-tunnel] [--idle-minutes <n>] | hub status | hub stop
typetorch serve status [--json]
typetorch serve stop
typetorch serve restart <watch|rojo|claude|<script>>
typetorch serve logs [--studio] [--since <seq>] [--limit <n>] [--follow] [--json]

  One process for the Studio dev loop, instead of \`bun run watch\` + \`bun run studio\` + more terminals:
    watch  the game's "watch" script (else rbxtsc -w); compile errors are kept for \`serve status\`
    rojo   rojo serve <project> on Rojo's default port 34872 (or the next free one), so the stock plugin still works;
           restarted when a $path folder (out/server, ...) is deleted and recreated, which Rojo can't follow
    live   the game's "live" package.json script, when it has one (on by default; --no-live turns it off)
    --with <a,b>  also runs those package.json scripts (\`bun run <script>\`)
  and a control API on 127.0.0.1:34880-34887. The TypeTorch Studio plugin (\`typetorch studio install-plugin\`) finds
  it by itself, attaches to the server whose universeId matches the open place and reconnects on its own: nobody
  clicks Connect. Children that exit are restarted. Ctrl+C or \`typetorch serve stop\` stops everything.
  --detach     start in the background (log: .typetorch/serve.log) and return once it answers; for agents
  --project    project file for Rojo (default studio.project.json, else default.project.json)
  --port       Rojo's port
  --no-watch   don't run rbxtsc -w (your editor or agent compiles)
  --dev-branch the branch the plugin's "Publish to dev" button deploys hot assets to (default dev; never prod-channel)
  --remote     also let Studios on other machines in, through this PC's serve hub: one gateway on 127.0.0.1:${REMOTE_DEFAULT_PORT}
               (--remote-port) and one tunnel for every project whose serve --remote runs. The first such serve starts
               the hub in the background (\`typetorch serve hub\`; it exits ${HUB_IDLE_MINUTES} min after the last serve stops,
               --idle-minutes), the others register with it, and serve prints a pairing link for its project. The hub
               opens a Cloudflare quick tunnel (cloudflared, installed if missing; no account), whose address changes
               only when the hub restarts; --url <address>: a named tunnel you run (service http://localhost:${REMOTE_DEFAULT_PORT}),
               the stable address for a team; --no-tunnel: just the gateway. These settings come from the serve that
               starts the hub; a later serve's differing ones are ignored (with a warning) until \`serve hub stop\`.
               Every request needs a device token from pairing and goes only to projects that device is granted; a
               remote Studio syncs code read-only, reports its state and runs hot asset jobs (dev only), but can't stop
               serve, drive other Studios or read serve's log
  --claude     also runs remote-claude (typetorch remote-claude, from @typetorch/dev-server) on this machine for the
               plugin's Claude tab: Studio users prompt Claude Code here in Code mode (edits on a copy of this branch, then
               Apply into this checkout for Rojo, Deploy to dev, or Discard; dev-server 0.3.4+). --claude-users <ids>: the Roblox user ids allowed (remembered;
               default: the owners in typetorch.json; a remote helper's id goes there too). A remote-claude you run yourself in
               this repo works as well
  pair         a one-time pairing link (15 min): the hub's address with the code in it (its tunnel, or --url once;
               remembered). Several links can wait at once, each with its own projects and Claude user. The other person
               pastes it into the plugin's Remote card; their Studio is then paired with this PC (every project it is
               granted) for 30 days. --projects all|<name,...>: what it may use (names from typetorch.json "project", or
               <universeId>/<placeId>; all = also projects added later); --projects alone, or none on a terminal with
               several known projects: a checkbox list of the running and earlier projects; none elsewhere: this game
               repo's project. --claude-user <id or username>: the Roblox user that device uses the Claude tab as (you
               choose it, the device can't; a username is looked up on Roblox; without it, no Claude tab)
  devices      this PC's paired devices and their projects (~/.config/typetorch/serve-devices.json); grant <device>
               <projects> replaces what one may use, revoke <device> (or --all) unpairs; <device> is its id from the
               list (or its name when unique). unpair --name <device> | --all does the same as revoke
  hub          runs the serve hub in the foreground (normally started by serve --remote); hub status: its address,
               running projects and pending codes; hub stop: stops it (and its tunnel)
  --json       foreground: one JSON line per log line; subcommands: one JSON document
  status       children, attached Studios (edit / playtest), sync state, last compile result and its errors
  logs         serve's log (children); --studio: Studio's Output as the plugin forwards it; --follow keeps printing
  .typetorch/serve.json (git-ignored) holds the control port while it runs.`;

export const studioFlags = {
	anyway: "boolean",
	run: "boolean",
	target: "string",
	timeout: "string",
	since: "string",
	follow: "boolean",
	limit: "string",
	from: "string",
} as const;

export const STUDIO_USAGE = `typetorch studio status [--json]
typetorch studio reconnect [--anyway] [--target <id|edit>] [--json]
typetorch studio play [--run] [--json]
typetorch studio stop [--json]
typetorch studio logs [--since <seq>] [--limit <n>] [--follow] [--json]
typetorch studio install-plugin [--from <dir>] [--json]

  Drives the Studio that the TypeTorch plugin attached to \`typetorch serve\` (which must be running). The plugin keeps
  listening for these even while its sync is down, waiting for a click or paused, so an agent can always get it back.
  status          attached Studios (edit, playtest server and client) and their sync state
  reconnect       turns the plugin's auto-connect on and resyncs from scratch; waits for the result
    --anyway      also sync into a place of another experience or an unpublished one (the panel's "Connect anyway")
  play            starts a playtest (Play); --run: Run mode (no player)
  stop            ends the playtest
  logs            Studio's Output (edit and playtest), as the plugin forwards it; --follow keeps printing
  --target        a plugin id from \`studio status\`, or edit / server / client (default: the edit DataModel; stop: the
                  playtest server)
  --timeout <s>   how long to wait for Studio's answer (default 20)
  install-plugin  builds the TypeTorch Studio plugin (github.com/typetorch/studio-plugin) with Rojo into Studio's
                  plugins folder as TypeTorchSync.rbxm, from the game's devDependency @typetorch/studio-plugin
                  (\`bun add -d @typetorch/studio-plugin\`) or --from a checkout. Restart Studio, or reload plugins, to
                  load it. Keep the stock Rojo plugin if you like, but connect only one of them at a time.

  When no Studio is attached and Studio is open, the plugin may be stuck: run this in Studio's command bar, or through
  the Roblox Studio MCP's execute_luau, to make it reconnect:
    ${RECONNECT_LUAU}`;

function gameRoot(args: ParsedArgs): string {
	const config = flagString(args, "config");
	if (config) return loadProject(config).root;
	const root = findProjectRoot();
	if (!root) throw new UsageError("run inside a TypeTorch game repo (no typetorch.json here or above)");
	return root;
}

/** --with scripts, plus the game's "live" script: on by default when package.json has one, `--no-live` turns it off. */
export function extraScripts(args: ParsedArgs, root: string): string[] {
	const names = (flagString(args, "with") ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	if (flagBool(args, "live") && flagBool(args, "no-live")) throw new UsageError("--live and --no-live: pick one");
	const live = flagBool(args, "live") || (!flagBool(args, "no-live") && typeof scripts(root).live === "string");
	if (live && !names.includes("live")) names.push("live");
	if (flagBool(args, "no-live") && names.includes("live")) names.splice(names.indexOf("live"), 1);
	return names;
}

/**
 * `serve pair --claude-user`: a Roblox user id as is, or a username looked up on Roblox (users.roblox.com, public)
 * to its id; `name` is the account's exact name when it was looked up.
 */
export async function resolveClaudeUser(value: string, fetchFn: typeof fetch): Promise<{ id: number; name?: string }> {
	const text = value.trim().replace(/^@/, "");
	if (/^\d+$/.test(text)) {
		const id = Number(text);
		if (!Number.isSafeInteger(id) || id < 1) throw new UsageError(`--claude-user must be a Roblox user id or username, got "${value}"`);
		return { id };
	}
	// Roblox usernames: 3-20 letters, digits and at most one underscore (not first or last); checked loosely here.
	if (!/^[A-Za-z0-9_]{3,20}$/.test(text)) throw new UsageError(`--claude-user must be a Roblox user id or username, got "${value}"`);
	let found: { id: number; name: string } | undefined;
	try {
		found = await userIdOf(fetchFn, text);
	} catch (e) {
		throw new UsageError(`couldn't look up the Roblox user "${text}" (${e instanceof Error ? e.message : String(e)}); pass their user id instead`);
	}
	if (!found || !Number.isSafeInteger(found.id) || found.id < 1) throw new UsageError(`no Roblox user is named "${text}"`);
	return found;
}

export function printLine(line: { source: string; level: string; text: string; at?: string }) {
	const color = line.level === "error" ? red : line.level === "warn" ? yellow : (s: string) => s;
	console.log(`${dim(`[${safeText(line.source)}]`)} ${color(safeText(line.text))}`);
}

export async function serveCommand(args: ParsedArgs) {
	const [sub, ...rest] = args.positionals;
	switch (sub) {
		case undefined:
			return flagBool(args, "detach") ? detach(args) : foreground(args);
		case "status":
			return status(args);
		case "stop": {
			const result = await serveStop(gameRoot(args));
			if (isJson()) emitJson({ ok: true, running: false });
			else info(result.wasRunning ? "stopped" : "typetorch serve isn't running");
			return;
		}
		case "restart": {
			const child = rest[0];
			if (!child) throw new UsageError("restart needs a child name: watch, rojo, claude (--claude) or a --with script");
			await serveRestart(gameRoot(args), child);
			if (isJson()) emitJson({ ok: true });
			else info(`restarted ${child}`);
			return;
		}
		case "logs":
			return logs(args, flagBool(args, "studio") ? "studio" : "serve");
		case "pair":
			return pair(args);
		case "devices":
			return devices(args, rest);
		case "unpair": {
			const name = flagString(args, "name");
			if (name === undefined && !flagBool(args, "all")) throw new UsageError("unpair needs --name <device> or --all");
			const r = await serveUnpair(name);
			if (isJson()) return emitJson(r);
			info(`revoked ${r.revoked} device${r.revoked === 1 ? "" : "s"}`);
			return;
		}
		case "hub":
			return hub(args, rest);
		default:
			throw new UsageError(`unknown serve subcommand "${sub}"`);
	}
}

async function foreground(args: ParsedArgs) {
	const root = gameRoot(args);
	const already = await findRunning(root);
	if (already) throw new UsageError(`typetorch serve is already running here (pid ${already.file.pid}, port ${already.file.port}); \`typetorch serve stop\` first`);
	const json = isJson();
	const portFlag = flagString(args, "port");
	const serve = await startServe({
		cwd: root,
		config: flagString(args, "config"),
		project: flagString(args, "project"),
		rojoPort: portFlag ? Number(portFlag) : undefined,
		watch: !flagBool(args, "no-watch"),
		extra: extraScripts(args, root),
		logFile: process.env.TYPETORCH_SERVE_LOG,
		envFile: flagString(args, "env-file"),
		devBranch: flagString(args, "dev-branch"),
		remotePort: flagBool(args, "remote") || flagString(args, "remote-port") ? flagInt(args, "remote-port", REMOTE_DEFAULT_PORT) : undefined,
		remoteTunnel: remoteTunnel(args),
		hubIdleMinutes: flagString(args, "idle-minutes") ? flagInt(args, "idle-minutes", HUB_IDLE_MINUTES) : undefined,
		claude: flagBool(args, "claude") || flagString(args, "claude-users") ? claudeChild(root, flagString(args, "claude-users")) : undefined,
		print: (line) => (json ? console.log(JSON.stringify({ at: new Date().toISOString(), ...line })) : printLine(line)),
	});
	if (!json) {
		const remote = serve.remotePort ? `, remote via the serve hub on ${serve.remotePort}` : "";
		info(`${bold("typetorch serve")} running: ${cyan(`control 127.0.0.1:${serve.port}`)}, Rojo ${serve.rojoPort}${remote}. Ctrl+C stops.`);
	}
	const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"];
	const onSignal = () => void serve.stop();
	for (const signal of signals) process.on(signal, onSignal);
	await serve.stopped;
	for (const signal of signals) process.off(signal, onSignal);
}

/** --claude: how serve runs the dev-server (found as `typetorch remote-claude` finds it). */
function claudeChild(root: string, users: string | undefined) {
	const found = findDevServer({ cwd: root, cliRoot: cliRoot() });
	if ("searched" in found) throw new UsageError(`--claude needs ${DEV_SERVER_PACKAGE}: \`bun add -d ${DEV_SERVER_PACKAGE}\` in the game repo (or npm i -g ${DEV_SERVER_PACKAGE})`);
	if (users !== undefined && !/^\d+(,\d+)*$/.test(users.replace(/\s/g, ""))) throw new UsageError("--claude-users: comma-separated Roblox user ids");
	return { command: found.cmd, environment: devServerEnv(), users: users?.replace(/\s/g, "") };
}

/** Starts `typetorch serve` in the background with the same flags (minus --detach) and waits until it answers. */
/** --remote's public address: serve's quick tunnel (default), the owner's own (--url), or none (--no-tunnel). */
function remoteTunnel(args: ParsedArgs): HubTunnel {
	if (flagBool(args, "no-tunnel")) return "none";
	const url = flagString(args, "url");
	return url ? { url } : "quick";
}

/** The game repo's project here, if any (pair's default and the picker's preselection). */
function hereProject(args: ParsedArgs): { project: string; universeId: number; placeId: number } | undefined {
	try {
		const config = flagString(args, "config");
		const root = config ? undefined : findProjectRoot(process.cwd());
		if (!config && !root) return undefined;
		const p = loadProject(config, root ?? process.cwd()).config;
		return { project: p.project, universeId: p.universeId, placeId: p.placeId };
	} catch {
		return undefined;
	}
}

function choiceLabel(p: ProjectChoice) {
	return { label: p.project, detail: `experience ${p.universeId} place ${p.placeId}${p.running ? ", running" : p.lastSeen ? `, last run ${p.lastSeen.slice(0, 10)}` : ""}` };
}

/**
 * What `--projects` (or its absence) grants, see SERVE_USAGE. `interactive`: a terminal to show the picker on.
 * `pick` shows it (tests: a stand-in).
 */
export async function grantFromFlag(
	flag: string | boolean | undefined,
	known: ProjectChoice[],
	here: { project: string; universeId: number; placeId: number } | undefined,
	interactive: boolean,
	pick: (items: { label: string; detail?: string }[], preselect: number[]) => Promise<"all" | number[] | "cancel">,
): Promise<Grant> {
	const listed = here && known.some((p) => p.universeId === here.universeId && p.placeId === here.placeId);
	const options = here && !listed ? [...known, { ...here, running: false }] : known;
	const viaPicker = async (): Promise<Grant> => {
		if (options.length === 0) throw new UsageError("--projects: no known projects yet: start `typetorch serve --remote` in a game repo once, or pass --projects all");
		const preselect = here ? options.flatMap((p, i) => (p.universeId === here.universeId && p.placeId === here.placeId ? [i] : [])) : [];
		const picked = await pick(options.map(choiceLabel), preselect);
		if (picked === "cancel") throw new UsageError("pairing cancelled");
		if (picked === "all") return "all";
		return picked.map((i) => ({ project: options[i].project, universeId: options[i].universeId, placeId: options[i].placeId }));
	};
	if (typeof flag === "string") {
		try {
			return resolveProjects(flag, options);
		} catch (error) {
			throw new UsageError(`--projects: ${(error as Error).message}`);
		}
	}
	if (flag === true) {
		if (!interactive) throw new UsageError("--projects needs a value without a terminal: all, or project names (comma-separated)");
		return viaPicker();
	}
	if (interactive && options.length > 1) return viaPicker();
	if (here) return [here];
	if (options.length === 1) return [{ project: options[0].project, universeId: options[0].universeId, placeId: options[0].placeId }];
	throw new UsageError("--projects: which projects may this device use? all, or project names (comma-separated)");
}

async function pair(args: ParsedArgs) {
	const flag = flagString(args, "claude-user");
	const claudeUser = flag === undefined ? undefined : await resolveClaudeUser(flag, fetch);
	const projectsFlag = args.flags.projects;
	const known = await hubProjects();
	const interactive = !isJson() && isInteractiveTerminal();
	const grant = await grantFromFlag(projectsFlag, known, hereProject(args), interactive, (items, preselect) => pickInteractively(items, preselect));
	const r = await servePairCode(grant, { url: flagString(args, "url"), userId: claudeUser?.id });
	if (isJson()) return emitJson(claudeUser?.name ? { ...r, userName: claudeUser.name } : r);
	info(`for ${bold(describeGrant(r.grant))}`);
	if (claudeUser) info(`for the Claude tab as ${claudeUser.name ? `${bold(claudeUser.name)} (${claudeUser.id})` : bold(String(claudeUser.id))}`);
	const until = new Date(r.expiresAt).toLocaleTimeString();
	if (r.link) {
		info(`pairing link: ${bold(r.link)} (works once, until ${until})`);
		info(dim("Send it to them; in Studio: TypeTorch panel > Remote server > paste it > Pair"));
	} else {
		info(`pairing code: ${bold(r.code)} (once, until ${until})`);
		info(dim("Add your tunnel's address once for a link to share: typetorch serve pair --url https://<your tunnel>"));
	}
}

function describeDevice(d: DeviceView): string {
	const claude = d.userId ? `, Claude as ${d.userId}` : "";
	return `${bold(d.id)}  ${d.name}  ${describeGrant(d.grant)}${claude}  (paired ${d.createdAt.slice(0, 10)}, expires ${d.expiresAt.slice(0, 10)}${d.lastSeen ? `, last seen ${d.lastSeen}` : ""})`;
}

async function devices(args: ParsedArgs, rest: string[]) {
	const [action, device, projects] = rest;
	if (action === undefined) {
		const r = await serveDevices();
		if (isJson()) return emitJson(r);
		if (r.devices.length === 0) return info("no paired devices");
		for (const d of r.devices) info(describeDevice(d));
		return;
	}
	if (action === "revoke") {
		if (device === undefined && !flagBool(args, "all")) throw new UsageError("devices revoke needs a device (its id from `typetorch serve devices`) or --all");
		const r = await serveUnpair(device);
		if (isJson()) return emitJson(r);
		return info(`revoked ${r.revoked} device${r.revoked === 1 ? "" : "s"}`);
	}
	if (action === "grant") {
		if (!device || !projects) throw new UsageError("devices grant <device> <all|name,...>");
		let grant: Grant;
		try {
			grant = resolveProjects(projects, await hubProjects());
		} catch (error) {
			throw new UsageError((error as Error).message);
		}
		const r = await serveGrant(device, grant);
		if (isJson()) return emitJson(r);
		return info(describeDevice(r.device));
	}
	throw new UsageError(`unknown devices action "${action}": grant or revoke`);
}

async function hub(args: ParsedArgs, rest: string[]) {
	const [action] = rest;
	if (action === "status") {
		const s = await hubStatus();
		if (isJson()) return emitJson(s);
		if (!s.running) return info("the serve hub isn't running (`typetorch serve --remote` starts it)");
		info(`${bold("serve hub")}  pid ${s.pid}  127.0.0.1:${s.port} -> ${s.url ?? (s.tunnel === "quick" ? "tunnel starting" : "no tunnel (point yours at it)")}`);
		for (const p of s.serves) info(`  ${p.project.padEnd(20)} experience ${p.universeId} place ${p.placeId}  ${dim(p.root)}`);
		if (s.serves.length === 0) info(dim(`  no serve registered (exits after ${s.idleMinutes} min without one)`));
		if (s.codes) info(`  ${s.codes} pairing code${s.codes === 1 ? "" : "s"} waiting`);
		return;
	}
	if (action === "stop") {
		const r = await hubStop();
		if (isJson()) return emitJson({ ok: true, ...r });
		return info(r.wasRunning ? "stopped the serve hub" : "the serve hub isn't running");
	}
	if (action !== undefined) throw new UsageError(`unknown hub action "${action}": status or stop`);
	const json = isJson();
	const running = new Hub({
		dir: hostDir(),
		port: flagInt(args, "remote-port", REMOTE_DEFAULT_PORT),
		tunnel: remoteTunnel(args),
		idleMinutes: flagInt(args, "idle-minutes", HUB_IDLE_MINUTES),
		log: (level, text) => (json ? console.log(JSON.stringify({ at: new Date().toISOString(), source: "hub", level, text })) : printLine({ source: "hub", level, text: `${new Date().toISOString().slice(11, 19)} ${text}` })),
	});
	await running.start();
	const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"];
	const onSignal = () => void running.stop();
	for (const signal of signals) process.on(signal, onSignal);
	await running.stopped;
	for (const signal of signals) process.off(signal, onSignal);
}

async function detach(args: ParsedArgs) {
	const argv = process.argv.slice(2).filter((arg) => arg !== "--detach" && arg !== "--json");
	const root = gameRoot(args);
	const r = await startDetached(root, argv, process.cwd());
	// --remote: wait for the tunnel and its pairing link, the one thing to send the other person
	const remote = !r.alreadyRunning && (flagBool(args, "remote") || flagString(args, "remote-port")) && remoteTunnel(args) !== "none";
	let link: string | undefined;
	for (let i = 0; remote && i < 75 && !link; i++) {
		await sleep(2000);
		const s = await serveStatus(root).catch(() => undefined);
		if (!s?.running) break;
		link = s.remote?.link;
	}
	if (isJson()) return emitJson({ ...r, ...(link ? { link } : {}) });
	if (r.alreadyRunning) info(`already running (pid ${r.pid}, control port ${r.port})`);
	else info(`typetorch serve started in the background (pid ${r.pid}, control port ${r.port}, Rojo ${r.rojoPort}); log: ${r.log}`);
	if (link) info(`pairing link: ${bold(link)} (works once, 15 min; \`typetorch serve pair\` makes another)`);
	else if (remote) info(dim("the tunnel isn't up yet: `typetorch serve status` shows the pairing link once it is (or see the log)"));
}

export function describeStatus(s: ServeStatus): string[] {
	const lines = [`${bold(s.hello.project)}  pid ${s.hello.pid}  Rojo ${s.hello.rojoPort || "down"} (${s.hello.projectFile})`];
	for (const child of s.children) {
		lines.push(`  ${child.name.padEnd(8)} ${child.state}${child.restarts ? `, ${child.restarts} restarts` : ""}`);
	}
	if (s.rojoPaths?.lastRestart) {
		const r = s.rojoPaths.lastRestart;
		lines.push(`  paths    ${r.paths.join(", ")} recreated: Rojo restarted at ${new Date(r.at).toLocaleTimeString()}`);
	}
	if (s.rojoPaths?.missing.length) lines.push(`  paths    ${s.rojoPaths.missing.join(", ")} deleted: Rojo restarts once recreated`);
	const c = s.compile;
	lines.push(`  compile  ${c.state}${c.errors.length ? `: ${c.errors.length} error${c.errors.length === 1 ? "" : "s"}` : ""}`);
	for (const e of c.errors.slice(0, 10)) lines.push(`    ${e.file}:${e.line}:${e.column} ${e.code ?? ""} ${e.message}`);
	if (s.remote) {
		const where = s.remote.url ?? (s.remote.tunnel === "quick" ? "tunnel starting" : "no tunnel (point yours at it)");
		lines.push(`  remote   127.0.0.1:${s.remote.port} -> ${where}${s.remote.link ? `\n           pairing link: ${s.remote.link} (once, until ${new Date(s.remote.linkExpiresAt!).toLocaleTimeString()})` : ""}`);
	}
	if (s.studios.length === 0) lines.push(`  studio   none attached (open the place in Studio with the TypeTorch plugin)`);
	for (const st of s.studios) {
		const from = st.remote ? ` [remote: ${st.remote}]` : "";
		lines.push(`  studio   ${st.mode} "${st.placeName}" (place ${st.placeId})${from}: ${st.sync.status}${st.sync.detail ? `, ${st.sync.detail}` : ""}`);
	}
	return lines;
}

async function status(args: ParsedArgs) {
	const s = await serveStatus(gameRoot(args));
	if (isJson()) emitJson(s);
	else if (!s.running) info("typetorch serve isn't running here (`typetorch serve`, or `typetorch serve --detach` for agents)");
	else for (const line of describeStatus(s)) info(line);
}

/** `serve logs` and `studio logs`. */
async function logs(args: ParsedArgs, source: "serve" | "studio") {
	const root = gameRoot(args);
	const limit = flagInt(args, "limit", 200);
	const follow = flagBool(args, "follow");
	const first = await serveLogs(root, source, Number(flagString(args, "since") ?? 0) || 0, limit);
	if (isJson() && !follow) {
		emitJson(first);
		return;
	}
	const show = (lines: LogLine[]) => {
		for (const line of lines) isJson() ? console.log(JSON.stringify(line)) : printLine(line);
	};
	show(first.lines);
	let since = first.last;
	while (follow) {
		await sleep(1000);
		const next = await serveLogs(root, source, since, limit);
		show(next.lines);
		since = next.last;
	}
}

export async function studioCommand(args: ParsedArgs) {
	const [sub] = args.positionals;
	switch (sub) {
		case "install-plugin":
			return installPlugin(args);
		case "status": {
			const s = await serveStatus(gameRoot(args));
			if (!s.running) throw new UsageError("typetorch serve isn't running here: start it with `typetorch serve` (agents: `typetorch serve --detach`)");
			if (isJson()) emitJson({ studios: s.studios });
			else if (s.studios.length === 0) info(`no Studio attached. Studio open? Install the plugin (\`typetorch studio install-plugin\`), or if it's stuck run in Studio: ${RECONNECT_LUAU}`);
			else for (const st of s.studios) info(`${st.mode.padEnd(6)} "${st.placeName}" (place ${st.placeId})  ${st.sync.status}${st.sync.detail ? `: ${st.sync.detail}` : ""}  ${dim(st.id)}`);
			return;
		}
		case "reconnect":
			return studioRun(args, "reconnect", { anyway: flagBool(args, "anyway") }, (r) => {
				const phase = String(r.result?.phase ?? "");
				return phase === "connected" ? `connected: ${r.result?.detail ?? ""}` : `not connected yet (${phase}${r.result?.detail ? `: ${r.result.detail}` : ""})`;
			}, (r) => r.result?.phase === "connected");
		case "play":
			return studioRun(args, "play", { mode: flagBool(args, "run") ? "run" : "play" }, () => `playtest started (${flagBool(args, "run") ? "run" : "play"})`);
		case "stop":
			return studioRun(args, "stop", {}, () => "playtest stopped");
		case "logs":
			return logs(args, "studio");
		default:
			throw new UsageError(sub ? `unknown studio subcommand "${sub}"` : "studio needs a subcommand");
	}
}

/** Sends one command to Studio; prints the answer, exit code 1 when it failed (or `success` says it didn't work). */
async function studioRun(
	args: ParsedArgs,
	kind: CommandKind,
	commandArgs: Record<string, unknown>,
	describe: (r: CommandResult) => string,
	success: (r: CommandResult) => boolean = () => true,
) {
	const timeout = flagInt(args, "timeout", 20);
	const r = await studioSend(gameRoot(args), kind, commandArgs, flagString(args, "target"), timeout * 1000);
	const worked = r.ok && success(r);
	if (!worked) process.exitCode = 1;
	if (isJson()) emitJson(r);
	else if (!r.ok) console.error(red(`${kind} failed in Studio (${r.studio.mode}): ${r.error ?? "unknown error"}`));
	else info(describe(r));
}

export const PLUGIN_FILE = "TypeTorchSync.rbxm";

export const PLUGIN_PACKAGE = "@typetorch/studio-plugin";

/** The plugin's Rojo project: --from <dir>, else the package in the game repo's node_modules, else in this CLI's. */
export function pluginProject(from: string | undefined, root: string | undefined): string {
	const candidates = from ? [resolve(from)] : [...(root ? [join(root, "node_modules", PLUGIN_PACKAGE)] : []), join(cliRoot(), "node_modules", PLUGIN_PACKAGE)];
	for (const dir of candidates) {
		const project = join(dir, "default.project.json");
		if (existsSync(project)) return project;
	}
	if (from) throw new UsageError(`${from} has no default.project.json (a checkout of github.com/typetorch/studio-plugin?)`);
	throw new UsageError(`${PLUGIN_PACKAGE} isn't installed: \`bun add -d ${PLUGIN_PACKAGE}\` in the game repo (or --from <checkout>)`);
}

async function installPlugin(args: ParsedArgs) {
	const project = pluginProject(flagString(args, "from"), findProjectRoot());
	await run([rojoBinary(), "build", project, "--plugin", PLUGIN_FILE], process.cwd());
	if (isJson()) emitJson({ ok: true, plugin: PLUGIN_FILE, from: dirname(project) });
	else info(`installed ${PLUGIN_FILE} in Studio's plugins folder; restart Studio (or reload plugins) to load it`);
}
