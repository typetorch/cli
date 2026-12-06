/**
 * How serves and the CLI reach the serve hub (hub.ts): serve-hub.json names its admin port, the host secret
 * authenticates every call, and the hub's status must confirm the pid and protocol before anything else is sent (an
 * older serve's gateway on the public port, or a stale file, is never mistaken for it).
 *
 * `ensureHub` finds the hub or starts one in the background (`typetorch serve hub`, detached, in the config folder,
 * with the child environment: never a game repo's .env). `HubLink` is a project serve's registration: it registers,
 * heartbeats every few seconds (rojoPort changes ride along), starts a new hub when the old one is gone, moves the
 * project's old per-project devices into the host store once, and unregisters on stop.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { childEnv, registerSecret } from "../env.ts";
import { sleep } from "../runtime.ts";
import { pidAlive } from "./client.ts";
import type { Grant, ProjectRef } from "./devices.ts";
import { HUB_FILE, HUB_LOG_FILE, HUB_PROTOCOL, hostSecret, type HubFile, type HubStatus, type HubTunnel } from "./hub.ts";
import { markLegacyMigrated, normalizeUrl, readLegacyPairing, type LegacyDevice } from "./pairing.ts";

export class HubClientError extends Error {
	override name = "HubClientError";
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
	}
}

export interface HubHandle {
	info: HubFile;
	secret: string;
}

export function readHubFile(dir: string): HubFile | undefined {
	const file = join(dir, HUB_FILE);
	if (!existsSync(file)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as HubFile;
		return parsed?.app === "typetorch-hub" && Number.isInteger(parsed.adminPort) && Number.isInteger(parsed.pid) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** One call to the hub's admin API. */
export async function hubCall<T>(hub: HubHandle, method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 5000): Promise<T> {
	let res: Response;
	try {
		res = await fetch(`http://127.0.0.1:${hub.info.adminPort}${path}`, {
			method,
			headers: { authorization: `Bearer ${hub.secret}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
			body: body !== undefined ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		throw new HubClientError(`the serve hub did not answer (${(error as Error).message})`);
	}
	const text = await res.text();
	let parsed: unknown;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		throw new HubClientError("the serve hub's port answered something else");
	}
	if (!res.ok) throw new HubClientError((parsed as { error?: string } | null)?.error ?? `HTTP ${res.status}`, res.status);
	return parsed as T;
}

/** The running hub of this user, or undefined. */
export async function findHub(dir: string): Promise<(HubHandle & { status: HubStatus }) | undefined> {
	const info = readHubFile(dir);
	if (!info) return undefined;
	const secret = hostSecret(dir);
	try {
		const status = await hubCall<HubStatus>({ info, secret }, "GET", "/hub/status", undefined, 3000);
		if (status?.app === "typetorch-hub" && status.v === HUB_PROTOCOL && status.pid === info.pid) return { info: status, secret, status };
	} catch {
		// not running, or another version
	}
	return undefined;
}

/** `typetorch serve hub ...` arguments for these settings. */
export function hubArgs(port: number, tunnel: HubTunnel, idleMinutes?: number): string[] {
	const how = tunnel === "quick" ? [] : tunnel === "none" ? ["--no-tunnel"] : ["--url", tunnel.url];
	return ["serve", "hub", "--remote-port", String(port), ...how, ...(idleMinutes !== undefined ? ["--idle-minutes", String(idleMinutes)] : [])];
}

/** Starts the hub in the background, detached from this process, in the config folder. */
export function spawnHub(dir: string, args: string[]) {
	mkdirSync(dir, { recursive: true });
	const out = openSync(join(dir, HUB_LOG_FILE), "a", 0o600);
	const child = spawn(process.execPath, [...process.execArgv, process.argv[1], ...args], {
		cwd: dir,
		detached: true,
		stdio: ["ignore", out, out],
		windowsHide: true,
		env: childEnv({ NO_COLOR: "1", TYPETORCH_UPDATE_CHECK: "off" }),
	});
	child.unref();
	closeSync(out);
}

export interface EnsureHubOptions {
	dir: string;
	port: number;
	tunnel: HubTunnel;
	idleMinutes?: number;
	log: (level: "info" | "warn" | "error", text: string) => void;
	/** Starts the hub process (tests). */
	spawn?: (args: string[]) => void;
	/** How long to wait for a new hub (ms). */
	waitMs?: number;
}

/** Says when this serve's hub settings differ from the running hub's: the first serve's win until the hub restarts. */
export function hubMismatch(info: HubFile, port: number, tunnel: HubTunnel): string | undefined {
	const wanted = tunnel === "quick" ? "a quick tunnel" : tunnel === "none" ? "no tunnel" : tunnel.url;
	const has = info.tunnel === "quick" ? "a quick tunnel" : info.tunnel === "none" ? "no tunnel" : (info.url ?? "its own tunnel");
	const norm = (url: string) => {
		try {
			return normalizeUrl(url);
		} catch {
			return url;
		}
	};
	const differs = info.port !== port || (tunnel === "quick" ? info.tunnel !== "quick" : tunnel === "none" ? info.tunnel !== "none" : info.tunnel !== "own" || info.url !== norm(tunnel.url));
	if (!differs) return undefined;
	return `the serve hub already runs (pid ${info.pid}, port ${info.port}, ${has}); this serve's --remote-port ${port} / ${wanted} is ignored: \`typetorch serve hub stop\`, then start serve again to change it`;
}

/** The running hub, or a new one started in the background. */
export async function ensureHub(options: EnsureHubOptions): Promise<HubHandle & { started: boolean }> {
	const found = await findHub(options.dir);
	if (found) {
		const mismatch = hubMismatch(found.info, options.port, options.tunnel);
		if (mismatch) options.log("warn", mismatch);
		return { info: found.info, secret: found.secret, started: false };
	}
	hostSecret(options.dir);
	(options.spawn ?? ((args) => spawnHub(options.dir, args)))(hubArgs(options.port, options.tunnel, options.idleMinutes));
	const deadline = Date.now() + (options.waitMs ?? 15_000);
	while (Date.now() < deadline) {
		await sleep(250);
		const hub = await findHub(options.dir);
		if (hub) {
			options.log("info", `started the serve hub (pid ${hub.info.pid}, port ${hub.info.port}); it serves every project's serve --remote on this PC`);
			return { info: hub.info, secret: hub.secret, started: true };
		}
	}
	throw new Error(`the serve hub did not start; see ${join(options.dir, HUB_LOG_FILE)}`);
}

export interface Registration extends ProjectRef {
	root: string;
	controlPort: number;
	rojoPort: number;
	pid: number;
}

export interface HubLinkOptions {
	ensure: () => Promise<HubHandle>;
	registration: () => Registration;
	log: (level: "info" | "warn" | "error", text: string) => void;
	/** Every answer of the hub (its port and address). */
	onHub: (info: HubFile) => void;
	intervalMs?: number;
}

export class HubLink {
	/** What the hub sends back as X-TypeTorch-Hub (server.ts hubSecret); the host secret never reaches a serve's port. */
	readonly forwardSecret = randomBytes(32).toString("base64url");
	readonly id = randomBytes(12).toString("base64url");
	hub?: HubHandle;
	private timer?: ReturnType<typeof setTimeout>;
	private stopped = false;
	private beating?: Promise<void>;

	constructor(private readonly options: HubLinkOptions) {
		registerSecret(this.forwardSecret);
	}

	/** Registers (starting the hub when needed); throws when the hub refuses (another serve for this place). */
	async start(): Promise<HubFile> {
		this.hub = await this.options.ensure();
		const info = await this.register();
		this.schedule();
		return info;
	}

	private schedule() {
		if (this.stopped) return;
		this.timer = setTimeout(() => {
			this.beating = this.beat().finally(() => this.schedule());
		}, this.options.intervalMs ?? 5000);
		this.timer.unref?.();
	}

	private async register(): Promise<HubFile> {
		const hub = this.hub!;
		const reg = this.options.registration();
		const legacy = readLegacyPairing(reg.root);
		const body = { ...reg, id: this.id, forwardSecret: this.forwardSecret, ...(legacy ? { migrate: legacy satisfies { url?: string; devices: LegacyDevice[] } } : {}) };
		const answer = await hubCall<{ hub: HubFile; migrated?: number }>(hub, "POST", "/hub/register", body);
		if (legacy && answer.migrated !== undefined) {
			try {
				markLegacyMigrated(reg.root);
			} catch (error) {
				this.options.log("warn", `couldn't rename the old pairing file (${(error as Error).message})`);
			}
		}
		this.options.onHub(answer.hub);
		return answer.hub;
	}

	private async beat() {
		if (this.stopped) return;
		try {
			await this.register();
			return;
		} catch (error) {
			if (this.stopped) return;
			const status = (error as HubClientError).status;
			if (status === 409) return this.options.log("error", (error as Error).message);
			this.options.log("warn", `the serve hub is gone (${(error as Error).message}); starting it again`);
		}
		try {
			this.hub = await this.options.ensure();
			await this.register();
		} catch (error) {
			this.options.log("error", `couldn't reach a serve hub: ${(error as Error).message}`);
		}
	}

	/** A pairing code from the hub (grant, Claude user, remembered URL). */
	code(grant: Grant, userId?: number) {
		if (!this.hub) throw new HubClientError("not registered with the serve hub");
		return hubCall<{ code: string; expiresAt: string; url?: string; link?: string }>(this.hub, "POST", "/hub/code", { grant, ...(userId !== undefined ? { userId } : {}) });
	}

	async stop() {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		await this.beating?.catch(() => {});
		if (this.hub && pidAlive(this.hub.info.pid)) await hubCall(this.hub, "POST", "/hub/unregister", { id: this.id }, 2000).catch(() => {});
	}
}
