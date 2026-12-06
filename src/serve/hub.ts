/**
 * The serve hub (`typetorch serve hub`): one remote gateway and one tunnel per PC for every project whose
 * `typetorch serve --remote` runs. The first such serve starts it in the background (hubclient.ts ensureHub); every
 * serve registers with it over localhost and heartbeats; the hub exits after `--idle-minutes` with none registered.
 * Restarting a project's serve therefore keeps the tunnel's address; a quick tunnel's changes only when the hub
 * restarts (a named tunnel, `--url`, never does: the recommended team setup).
 *
 * Two listeners, both on 127.0.0.1:
 *   public  REMOTE_DEFAULT_PORT (or --remote-port): what the tunnel forwards to (remote.ts: pairing, routing, Rojo)
 *   admin   a random port named in serve-hub.json, never behind the tunnel: register / heartbeat / unregister, pairing
 *           codes, devices, status, stop. Every call needs `Authorization: Bearer <host secret>`; the secret is
 *           `~/.config/typetorch/serve-hub.secret` (0600), so other local users can't register fake projects or mint
 *           codes. Loopback Host only, no browser Origin.
 *
 * Files in the CLI's config folder (devices.ts hostDir): serve-hub.secret, serve-hub.json (pid, ports, url; while it
 * runs), serve-devices.json (devices.ts), serve-hub.log (when started in the background).
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { registerSecret } from "../env.ts";
import { pidAlive } from "./client.ts";
import { describeGrant, DeviceStore, parseGrant, type ProjectRef } from "./devices.ts";
import { normalizeUrl, type LegacyDevice } from "./pairing.ts";
import { REMOTE_DEFAULT_PORT, RemoteGateway, type HubServe } from "./remote.ts";
import { ensureCloudflared, QuickTunnel } from "./tunnel.ts";

/** Bumped when the admin API changes: a serve of another version starts its own hub instead of using this one. */
export const HUB_PROTOCOL = 1;
export const HUB_SECRET_FILE = "serve-hub.secret";
export const HUB_FILE = "serve-hub.json";
export const HUB_LOG_FILE = "serve-hub.log";
/** A serve that hasn't heartbeated for this long is dropped. */
export const SERVE_TTL_MS = 20_000;
export const HUB_IDLE_MINUTES = 10;
const MAX_BODY = 256 * 1024;

export type HubTunnel = "quick" | "none" | { url: string };

/** serve-hub.json: where the running hub answers. */
export interface HubFile {
	app: "typetorch-hub";
	v: number;
	pid: number;
	port: number;
	adminPort: number;
	tunnel: "quick" | "own" | "none";
	url?: string;
	startedAt: string;
}

export interface HubStatus extends HubFile {
	idleMinutes: number;
	serves: (ProjectRef & { root: string; pid: number; rojoPort: number })[];
	known: ReturnType<DeviceStore["knownProjects"]>;
	codes: number;
}

/** Reads the host secret, making it (0600, exclusive create: two serves starting at once agree) when missing. */
export function hostSecret(dir: string): string {
	const file = join(dir, HUB_SECRET_FILE);
	mkdirSync(dir, { recursive: true });
	if (!existsSync(file)) {
		try {
			const fd = openSync(file, "wx", 0o600);
			writeSync(fd, `${randomBytes(32).toString("base64url")}\n`);
			closeSync(fd);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	if (process.platform !== "win32") {
		try {
			chmodSync(file, 0o600);
		} catch {}
	}
	const secret = readFileSync(file, "utf8").trim();
	if (secret.length < 32) throw new Error(`${file} is broken (too short): delete it and start serve again`);
	registerSecret(secret);
	return secret;
}

export function sameSecret(given: string | undefined, secret: string): boolean {
	const a = Buffer.from(given ?? "", "utf8");
	const b = Buffer.from(secret, "utf8");
	return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

class HubError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

function send(res: ServerResponse, status: number, body: unknown) {
	res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify(body ?? null));
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	let text = "";
	for await (const chunk of req) {
		text += chunk;
		if (text.length > MAX_BODY) throw new HubError(413, "body too large");
	}
	if (!text) return {};
	try {
		const parsed = JSON.parse(text);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
		return parsed;
	} catch {
		throw new HubError(400, "body: expected a JSON object");
	}
}

const int = (value: unknown, name: string, min: number, max = Number.MAX_SAFE_INTEGER): number => {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new HubError(400, `${name}: expected a whole number`);
	return value;
};
const text = (value: unknown, name: string, max: number, pattern?: RegExp): string => {
	if (typeof value !== "string" || value.length === 0 || value.length > max || (pattern && !pattern.test(value))) throw new HubError(400, `${name}: expected a string`);
	return value;
};

export interface HubOptions {
	/** The config folder (devices.ts hostDir; tests: a temp folder). */
	dir: string;
	/** The public port (0: any, for tests). */
	port?: number;
	tunnel: HubTunnel;
	/** Minutes with no registered serve before the hub exits (0: never). */
	idleMinutes?: number;
	log: (level: "info" | "warn" | "error", text: string) => void;
	/** Finds or installs cloudflared (tests). */
	cloudflared?: () => Promise<string>;
	/** Writes serve-hub.json (false in tests that run several hubs in one folder). */
	writeFile?: boolean;
	now?: () => number;
}

export class Hub {
	readonly store: DeviceStore;
	private readonly serves = new Map<string, HubServe>();
	private readonly gateway: RemoteGateway;
	private admin?: Server;
	private tunnel?: QuickTunnel;
	private idleTimer?: ReturnType<typeof setInterval>;
	private lastBusy: number;
	private readonly secret: string;
	private readonly now: () => number;
	private readonly startedAt = new Date().toISOString();
	private stopping?: Promise<void>;
	private markStopped!: () => void;
	readonly stopped = new Promise<void>((done) => (this.markStopped = done));
	/** The public address (quick tunnel once it answers, or --url). */
	url?: string;
	port = 0;
	adminPort = 0;

	constructor(private readonly options: HubOptions) {
		this.now = options.now ?? Date.now;
		this.secret = hostSecret(options.dir);
		this.store = new DeviceStore(options.dir, this.now);
		this.lastBusy = this.now();
		this.gateway = new RemoteGateway({ devices: this.store, serves: () => this.live(), log: options.log });
	}

	/** The serves heard from within SERVE_TTL_MS. */
	live(): HubServe[] {
		const now = this.now();
		for (const [id, serve] of this.serves) {
			if (now - serve.seenAt <= SERVE_TTL_MS) continue;
			this.serves.delete(id);
			// the idle clock starts now (after a sleep, every serve looks expired at once)
			this.lastBusy = now;
			this.options.log("warn", `${serve.project} serve (pid ${serve.pid}) stopped heartbeating; dropped`);
		}
		if (this.serves.size) this.lastBusy = now;
		return [...this.serves.values()];
	}

	async start(): Promise<void> {
		const { tunnel } = this.options;
		this.port = await this.gateway.listen(this.options.port ?? REMOTE_DEFAULT_PORT);
		const admin = createServer((req, res) => void this.handleAdmin(req, res));
		this.adminPort = await new Promise<number>((done, fail) => {
			admin.once("error", fail);
			admin.listen(0, "127.0.0.1", () => done((admin.address() as { port: number }).port));
		}).catch(async (error) => {
			await this.gateway.close();
			throw error;
		});
		this.admin = admin;
		if (typeof tunnel === "object") this.url = normalizeUrl(tunnel.url);
		this.writeHubFile();
		const idleMs = (this.options.idleMinutes ?? HUB_IDLE_MINUTES) * 60_000;
		if (idleMs > 0) {
			this.idleTimer = setInterval(() => {
				if (this.live().length === 0 && this.now() - this.lastBusy > idleMs) {
					this.options.log("info", `no serve registered for ${this.options.idleMinutes ?? HUB_IDLE_MINUTES} min: stopping`);
					void this.stop();
				}
			}, Math.min(15_000, idleMs));
			this.idleTimer.unref?.();
		}
		const where = tunnel === "quick" ? "opening a Cloudflare quick tunnel to it" : tunnel === "none" ? `no tunnel: point yours at http://localhost:${this.port}` : `behind ${this.url}`;
		this.options.log("info", `serve hub on 127.0.0.1:${this.port} (pid ${process.pid}); ${where}`);
		if (tunnel === "quick") {
			void (this.options.cloudflared ?? (() => ensureCloudflared(this.options.log)))()
				.then((exe) => {
					if (this.stopping) return;
					this.tunnel = new QuickTunnel({
						exe,
						port: this.port,
						log: this.options.log,
						onUrl: (url) => {
							if (this.url && this.url !== url) this.options.log("warn", "the tunnel restarted with a new address: remote Studios pair again with a new link");
							this.url = url;
							this.writeHubFile();
							this.options.log("info", `tunnel ${url} answers`);
						},
					});
					this.tunnel.start();
				})
				.catch((error) => this.options.log("error", `no tunnel: ${(error as Error).message}. Run your own and use \`typetorch serve pair --url <its address>\`, or start serve with --url <it>`));
		}
	}

	stop(): Promise<void> {
		this.stopping ??= (async () => {
			if (this.idleTimer) clearInterval(this.idleTimer);
			this.tunnel?.stop();
			await this.gateway.close();
			await new Promise<void>((done) => {
				if (!this.admin) return done();
				this.admin.close(() => done());
				this.admin.closeAllConnections?.();
			});
			if (this.options.writeFile !== false) {
				const file = join(this.options.dir, HUB_FILE);
				try {
					if ((JSON.parse(readFileSync(file, "utf8")) as HubFile).pid === process.pid) rmSync(file, { force: true });
				} catch {}
			}
			this.markStopped();
		})();
		return this.stopping;
	}

	private tunnelKind(): HubFile["tunnel"] {
		const { tunnel } = this.options;
		return tunnel === "quick" ? "quick" : tunnel === "none" ? "none" : "own";
	}

	info(): HubFile {
		return { app: "typetorch-hub", v: HUB_PROTOCOL, pid: process.pid, port: this.port, adminPort: this.adminPort, tunnel: this.tunnelKind(), ...(this.url ? { url: this.url } : {}), startedAt: this.startedAt };
	}

	status(): HubStatus {
		return {
			...this.info(),
			idleMinutes: this.options.idleMinutes ?? HUB_IDLE_MINUTES,
			serves: this.live().map((s) => ({ project: s.project, universeId: s.universeId, placeId: s.placeId, root: s.root, pid: s.pid, rojoPort: s.rojoPort })),
			known: this.store.knownProjects(),
			codes: this.store.pendingCodes(),
		};
	}

	private writeHubFile() {
		if (this.options.writeFile === false) return;
		mkdirSync(this.options.dir, { recursive: true });
		const file = join(this.options.dir, HUB_FILE);
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(this.info(), null, "\t")}\n`, { mode: 0o600 });
		renameSync(tmp, file);
	}

	private async handleAdmin(req: IncomingMessage, res: ServerResponse) {
		try {
			if (req.method === "OPTIONS" || req.headers.origin !== undefined) throw new HubError(403, "browser requests are refused");
			const host = (req.headers.host ?? "").toLowerCase();
			if (host !== `127.0.0.1:${this.adminPort}` && host !== `localhost:${this.adminPort}`) throw new HubError(403, "bad Host");
			const auth = req.headers.authorization ?? "";
			if (!sameSecret(auth.startsWith("Bearer ") ? auth.slice(7) : undefined, this.secret)) throw new HubError(401, "bad hub secret");
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const body = req.method === "POST" ? await readBody(req) : {};
			send(res, 200, await this.route(`${req.method} ${url.pathname}`, body));
		} catch (error) {
			send(res, error instanceof HubError ? error.status : 500, { error: (error as Error).message });
		}
	}

	private async route(key: string, body: Record<string, unknown>): Promise<unknown> {
		switch (key) {
			case "GET /hub/status":
				return this.status();
			case "POST /hub/register":
				return this.register(body);
			case "POST /hub/unregister": {
				const serve = this.serves.get(text(body.id, "id", 64));
				if (serve) {
					this.serves.delete(serve.id);
					this.options.log("info", `${serve.project} serve (pid ${serve.pid}) left`);
				}
				return { ok: true };
			}
			case "POST /hub/code": {
				const userId = body.userId === undefined ? undefined : int(body.userId, "userId", 1);
				const url = body.url === undefined ? undefined : text(body.url, "url", 300);
				try {
					const code = this.store.newCode({ grant: parseGrant(body.grant), userId, url, liveUrl: this.url });
					this.options.log("info", `pairing code made for ${describeGrant(code.grant)}${userId ? ` (Claude user ${userId})` : ""}`);
					return code;
				} catch (error) {
					throw new HubError(400, (error as Error).message);
				}
			}
			case "GET /hub/devices":
				return { devices: this.store.list() };
			case "POST /hub/revoke": {
				const device = body.device === undefined ? undefined : text(body.device, "device", 80);
				if (device === undefined && body.all !== true) throw new HubError(400, "device or all: true");
				const revoked = this.store.revoke(device);
				this.gateway.dropRefused();
				return { revoked };
			}
			case "POST /hub/grant": {
				try {
					const device = this.store.setGrant(text(body.device, "device", 80), parseGrant(body.grant));
					this.gateway.dropRefused();
					return { device };
				} catch (error) {
					throw new HubError(400, (error as Error).message);
				}
			}
			case "POST /hub/stop":
				setTimeout(() => void this.stop(), 10);
				return { ok: true };
			default:
				throw new HubError(404, `no route ${key}`);
		}
	}

	/** A serve's registration or heartbeat (the same call). Refuses a second serve for one experience + place. */
	private register(body: Record<string, unknown>) {
		const ref: ProjectRef = {
			project: text(body.project, "project", 100),
			universeId: int(body.universeId, "universeId", 1),
			placeId: int(body.placeId, "placeId", 1),
		};
		const serve: HubServe = {
			...ref,
			id: text(body.id, "id", 64, /^[A-Za-z0-9_-]{8,64}$/),
			root: text(body.root, "root", 1000),
			controlPort: int(body.controlPort, "controlPort", 1, 65535),
			rojoPort: int(body.rojoPort ?? 0, "rojoPort", 0, 65535),
			pid: int(body.pid, "pid", 1),
			forwardSecret: text(body.forwardSecret, "forwardSecret", 200, /^[A-Za-z0-9_-]{32,200}$/),
			seenAt: this.now(),
		};
		let other = this.live().find((s) => s.id !== serve.id && s.universeId === serve.universeId && s.placeId === serve.placeId);
		// a serve that crashed (no unregister) doesn't block its restart until its heartbeat times out
		if (other && !pidAlive(other.pid)) {
			this.serves.delete(other.id);
			other = undefined;
		}
		if (other) throw new HubError(409, `another serve already runs for ${other.project} (experience ${other.universeId} place ${other.placeId}) in ${other.root} (pid ${other.pid}): stop it first (\`typetorch serve stop\` there)`);
		const isNew = !this.serves.has(serve.id);
		this.serves.set(serve.id, serve);
		this.lastBusy = this.now();
		let migrated: number | undefined;
		if (isNew) {
			this.store.seeProject({ ...ref, root: serve.root });
			this.options.log("info", `${ref.project} serve registered (experience ${ref.universeId} place ${ref.placeId}, pid ${serve.pid})`);
			const legacy = body.migrate as { url?: unknown; devices?: unknown } | undefined;
			if (legacy && Array.isArray(legacy.devices)) {
				migrated = this.store.migrate(ref, { ...(typeof legacy.url === "string" ? { url: legacy.url } : {}), devices: legacy.devices as LegacyDevice[] });
				this.options.log("info", `moved ${legacy.devices.length} paired device${legacy.devices.length === 1 ? "" : "s"} of ${ref.project} into the host store (${migrated} new), granted ${ref.project}`);
			}
		}
		return { ok: true, hub: this.info(), ...(migrated !== undefined ? { migrated } : {}) };
	}
}
