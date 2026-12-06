/**
 * `typetorch serve` in the foreground: one process for the whole Studio dev loop.
 *   watch  the game's "watch" script (rbxtsc -w; the template's also writes build-info), else `bun run rbxtsc -w`
 *   rojo   `rojo serve <project> --port <p>` on Rojo's default port or the next free one
 *   extra  each `--with <script>`, and the game's "live" script (on by default, `--no-live` off): `bun run <script>`
 * Rojo is restarted when a `$path` folder of the project is deleted and recreated under it (pathwatch.ts).
 * plus the control API (server.ts) the TypeTorch Studio plugin attaches to by itself. Ctrl+C (or `typetorch serve
 * stop`) stops everything. `.typetorch/serve.json` tells the other commands where the control API is.
 */
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join, relative } from "node:path";
import { rojoBinary } from "../build.ts";
import { readAssetsLock } from "../assets.ts";
import { loadProject } from "../config.ts";
import { branchChannel } from "../naming.ts";
import { removeServeFile, writeServeFile } from "./client.ts";
import { CompileTracker, stripAnsi } from "./compile.ts";
import { API_VERSION, ROJO_DEFAULT_PORT, type Hello, type ServeStatus } from "./protocol.ts";
import { ClaudeBridge } from "./claude.ts";
import { JobRunner } from "./jobs.ts";
import { hostDir } from "./devices.ts";
import type { HubFile, HubTunnel } from "./hub.ts";
import { ensureHub, HubLink, type HubHandle } from "./hubclient.ts";
import { ControlServer } from "./server.ts";
import { Supervisor } from "./supervisor.ts";
import { PathWatch, watchedPaths } from "./pathwatch.ts";
import { parseJsonc } from "../json.ts";

export interface ServeOptions {
	cwd: string;
	config?: string;
	/** Project file for Rojo (default studio.project.json, else default.project.json). */
	project?: string;
	/** Rojo's port (default: ROJO_DEFAULT_PORT or the next free one). */
	rojoPort?: number;
	/** Control API ports to try (tests). */
	controlPorts?: readonly number[];
	watch: boolean;
	/** package.json scripts to run next to the others (`--with`, `--live`). */
	extra: string[];
	/** Rojo's command (tests). */
	rojoCommand?: string[];
	/** The watch command (tests). */
	watchCommand?: string[];
	/** Every log line (human output or JSON lines). */
	print: (line: { source: string; level: "info" | "warn" | "error"; text: string }) => void;
	logFile?: string;
	/** serve's --env-file, passed on to the jobs (hot asset sync and deploy). */
	envFile?: string;
	/** The branch the plugin's "Sync + deploy" button deploys to (default "dev"; never a prod-channel branch). */
	devBranch?: string;
	/** The jobs' command line (tests). */
	jobCommand?: (args: string[]) => string[];
	/**
	 * --remote: the serve hub's public port for Studios on other machines (hub.ts; started when it isn't running, else
	 * this serve registers with it); absent: local only.
	 */
	remotePort?: number;
	/**
	 * --remote's public address, for a hub this serve starts: "quick" (default) a Cloudflare quick tunnel (tunnel.ts),
	 * `{url}` a tunnel the owner runs (--url), "none" leaves it to them (--no-tunnel).
	 */
	remoteTunnel?: HubTunnel;
	/** Minutes a hub this serve starts waits with no serve registered before it exits. */
	hubIdleMinutes?: number;
	/** The hub's config folder (default devices.ts hostDir; tests: a temp folder). */
	hubDir?: string;
	/** Finds or starts the hub (tests: an in-process one). */
	ensureHub?: () => Promise<HubHandle>;
	/**
	 * --claude: also runs remote-claude (@typetorch/dev-server) without a tunnel, for the plugin's Claude tab (claude.ts):
	 * its command line (the dev-server's entry, without arguments), the environment it gets, and --claude-users.
	 */
	claude?: { command: string[]; environment: Record<string, string>; users?: string };
}

export interface RunningServe {
	port: number;
	rojoPort: number;
	control: ControlServer;
	/** The remote gateway's port (--remote). */
	remotePort?: number;
	stop: () => Promise<void>;
	stopped: Promise<void>;
}

export function scripts(root: string): Record<string, string> {
	try {
		return JSON.parse(readFileSync(join(root, "package.json"), "utf8"))?.scripts ?? {};
	} catch {
		return {};
	}
}

function portFree(port: number): Promise<boolean> {
	return new Promise((done) => {
		const server = createServer();
		server.once("error", () => done(false));
		server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
	});
}

export async function freePort(from: number, tries = 20): Promise<number> {
	for (let port = from; port < from + tries; port++) if (await portFree(port)) return port;
	throw new Error(`no free port in ${from}-${from + tries - 1}`);
}

export function defaultProjectFile(root: string): string {
	return existsSync(join(root, "studio.project.json")) ? "studio.project.json" : "default.project.json";
}

/** What the plugin's Hot assets card shows from the lockfile (the place itself is read in Studio). */
export function assetsSummary(root: string, devBranch: string) {
	let lock;
	try {
		lock = readAssetsLock(root);
	} catch (error) {
		return { lockfile: false, error: (error as Error).message, devBranch, assets: {} };
	}
	const assets: Record<string, { className: string; path: string; hash: string }> = {};
	for (const [key, entry] of Object.entries(lock?.assets ?? {})) assets[key] = { className: entry.className, path: entry.path, hash: entry.hash };
	return { lockfile: Boolean(lock), placeVersion: lock?.placeVersion, devBranch, assets };
}

export async function startServe(options: ServeOptions): Promise<RunningServe> {
	const project = loadProject(options.config, options.cwd);
	const root = project.root;
	const projectFile = options.project ?? defaultProjectFile(root);
	if (!existsSync(join(root, projectFile))) throw new Error(`${projectFile} not found in ${root}`);
	const known = scripts(root);
	for (const name of options.extra) {
		if (typeof known[name] !== "string") throw new Error(`package.json has no "${name}" script (--with ${name})`);
	}
	let rojoPort = options.rojoPort ?? (await freePort(ROJO_DEFAULT_PORT));
	const startedAt = new Date().toISOString();
	const supervisor = new Supervisor((source, stream, raw) => {
		const text = stripAnsi(raw);
		if (source === "watch") compile.line(raw);
		if (!text.trim()) return;
		const level = /\berror\b/i.test(text) ? "error" : stream === "stderr" ? "warn" : "info";
		log(source, level, text);
	}, () => saveServeFile());
	const compile = new CompileTracker();
	let stopping: Promise<void> | undefined;
	let markStopped!: () => void;
	const stopped = new Promise<void>((done) => (markStopped = done));

	const hello = (): Hello => ({
		app: "typetorch-serve",
		api: API_VERSION,
		project: project.config.project,
		universeId: project.config.universeId,
		placeId: project.config.placeId,
		rojoPort: supervisor.status().some((c) => c.name === "rojo" && c.state === "running") ? rojoPort : 0,
		projectFile,
		pid: process.pid,
		startedAt,
	});
	const baseArgs = [...(options.config ? ["--config", options.config] : []), ...(options.envFile ? ["--env-file", options.envFile] : [])];
	const jobs = new JobRunner({
		root,
		devBranch: options.devBranch ?? "dev",
		isProd: (branch) => branchChannel(project.config, branch) === "prod",
		baseArgs,
		log: (level, text) => log("assets", level, text),
		command: options.jobCommand,
	});
	let remoteState: NonNullable<ServeStatus["remote"]> | undefined;
	let hubLink: HubLink | undefined;
	let pathWatch: PathWatch | undefined;
	const control = new ControlServer({
		hello,
		status: () => ({
			hello: hello(),
			children: supervisor.status(),
			compile: compile.snapshot(),
			...(remoteState ? { remote: { ...remoteState } } : {}),
			...(pathWatch && (pathWatch.last || pathWatch.missing().length) ? { rojoPaths: { missing: pathWatch.missing(), lastRestart: pathWatch.last } } : {}),
		}),
		stop: () => void stop(),
		restart: (child) => {
			if (child === "rojo") pathWatch?.rebase();
			return supervisor.restart(child);
		},
		jobs,
		assets: () => assetsSummary(root, options.devBranch ?? "dev"),
		hubSecret: () => hubLink?.forwardSecret,
		claude: new ClaudeBridge({ root }),
	});
	function log(source: string, level: "info" | "warn" | "error", text: string) {
		control.serveLogs.push(source, level, text);
		options.print({ source, level, text });
	}

	const port = await control.listen(options.controlPorts);
	const port0 = () => port;
	// .typetorch/serve.json: where this serve answers, and its children's pids (a later serve stops them if this one
	// is killed without them: client.ts stopOrphans). Written once the children are added, then on every start/exit.
	let serveFileReady = false;
	function saveServeFile() {
		if (!serveFileReady || stopping) return;
		const children = supervisor
			.status()
			.flatMap((c) => (c.pid ? [{ name: c.name, pid: c.pid, program: basename(c.command[0] ?? "").replace(/\.exe$/i, "") }] : []));
		writeServeFile(root, { port, pid: process.pid, rojoPort, startedAt, root, logFile: options.logFile, children });
	}
	// --remote: register with the PC's serve hub (one gateway and tunnel for every project; hub.ts), starting it if needed.
	let sharedUrl: string | undefined;
	const project0 = { project: project.config.project, universeId: project.config.universeId, placeId: project.config.placeId };
	// One link to share for this project: the hub's address with a one-time code in it (devices.ts); `serve pair` makes more.
	const share = async (info: HubFile) => {
		remoteState = { ...remoteState, port: info.port, tunnel: info.tunnel, ...(info.url ? { url: info.url } : {}) };
		if (!info.url || info.url === sharedUrl || !hubLink) return;
		if (sharedUrl) log("remote", "warn", "the hub's tunnel has a new address: remote Studios pair again with the new link");
		sharedUrl = info.url;
		try {
			const code = await hubLink.code([project0]);
			remoteState = { ...remoteState!, url: code.url ?? info.url, link: code.link, linkExpiresAt: code.expiresAt };
			log("remote", "info", `pairing link for ${project0.project}: ${code.link} (works once, until ${new Date(code.expiresAt).toLocaleTimeString()}; \`typetorch serve pair\` makes another, also for several projects). In Studio: TypeTorch panel > Remote server > paste it > Pair`);
		} catch (error) {
			log("remote", "warn", `no pairing link: ${(error as Error).message}`);
		}
	};
	if (options.remotePort !== undefined) {
		const dir = options.hubDir ?? hostDir();
		const port = options.remotePort;
		const tunnel = options.remoteTunnel ?? "quick";
		hubLink = new HubLink({
			ensure: options.ensureHub ?? (() => ensureHub({ dir, port, tunnel, idleMinutes: options.hubIdleMinutes, log: (level, text) => log("remote", level, text) })),
			registration: () => ({ ...project0, root, controlPort: port0(), rojoPort: hello().rojoPort, pid: process.pid }),
			log: (level, text) => log("remote", level, text),
			onHub: (info) => void share(info),
		});
		try {
			const info = await hubLink.start();
			if (info.tunnel === "none") log("serve", "info", `serve hub on 127.0.0.1:${info.port}: point your tunnel at http://localhost:${info.port}, then \`typetorch serve pair --url <its address>\` for a pairing link`);
			else log("serve", "info", `serve hub on 127.0.0.1:${info.port}${info.url ? `, behind ${info.url}` : "; its quick tunnel is starting"}`);
		} catch (error) {
			await hubLink.stop();
			await control.close();
			throw new Error(`--remote: ${(error as Error).message}`);
		}
	}
	const watchCommand = options.watchCommand ?? (typeof known.watch === "string" ? ["bun", "run", "watch"] : ["bun", "run", "rbxtsc", "-w"]);
	if (options.watch) supervisor.add({ name: "watch", command: watchCommand, cwd: root });
	const rojoCommand = (port: number) => options.rojoCommand ?? [rojoBinary(), "serve", projectFile, "--port", String(port)];
	supervisor.add({
		name: "rojo",
		command: rojoCommand(rojoPort),
		cwd: root,
		// Something else took Rojo's port (a Rojo an earlier serve left running, a script): move to the next free one
		// instead of crashing on it again and again. The plugin follows through /tt/hello.
		prepare: async () => {
			if (!(await portFree(rojoPort))) {
				const taken = rojoPort;
				rojoPort = await freePort(taken + 1);
				log("serve", "warn", `Rojo's port ${taken} is taken by another process; Rojo moves to ${rojoPort}`);
				saveServeFile();
			}
			return rojoCommand(rojoPort);
		},
	});
	// Rojo can't follow a `$path` folder that is deleted and recreated (a deploy's git clean of out/): restart it.
	let projectJson: unknown;
	try {
		projectJson = parseJsonc(readFileSync(join(root, projectFile), "utf8"));
	} catch (error) {
		log("serve", "warn", `can't read ${projectFile} (${(error as Error).message}): Rojo won't be restarted when out/ is recreated`);
	}
	pathWatch = new PathWatch({
		root,
		paths: watchedPaths(projectJson),
		onRecreated: (paths) => {
			log("serve", "warn", `${paths.join(", ")} was deleted and recreated; Rojo can't follow that, restarting it`);
			void supervisor.restart("rojo");
		},
	});
	pathWatch.start();
	for (const name of options.extra) supervisor.add({ name, command: ["bun", "run", name], cwd: root });
	if (options.claude) {
		const users = options.claude.users ? ["--users", options.claude.users] : [];
		supervisor.add({
			name: "claude",
			// --deploy-branch: the tab's "Deploy to dev" goes to serve's dev branch, also from a prod-channel checkout
			// (remote-claude 0.3.4+; Apply puts a change into this checkout for Rojo).
			command: [...options.claude.command, "remote-claude", "--no-tunnel", "--no-announce", "--no-clipboard", "--deploy-branch", options.devBranch ?? "dev", ...users],
			cwd: root,
			environment: options.claude.environment,
			// A refusal (no --claude-users and no owner in typetorch.json, a prod branch, no Claude login) would only repeat: `serve restart claude`.
			restart: false,
		});
	}
	serveFileReady = true;
	saveServeFile();
	log("serve", "info", `control API on 127.0.0.1:${port}, Rojo on ${rojoPort} (${projectFile}); the TypeTorch Studio plugin connects by itself`);
	if (relative(root, options.cwd)) log("serve", "info", `game repo: ${root}`);
	async function stop() {
		stopping ??= (async () => {
			log("serve", "info", "stopping");
			pathWatch?.stop();
			await supervisor.stopAll();
			await hubLink?.stop();
			await control.close();
			removeServeFile(root, process.pid);
			markStopped();
		})();
		return stopping;
	}
	return { port, rojoPort, control, remotePort: hubLink?.hub?.info.port, stop, stopped };
}
