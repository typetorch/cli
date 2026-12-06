/**
 * The serve hub's public side (hub.ts): one port per PC for Studios on other machines, behind one tunnel (serve's
 * Cloudflare quick tunnel, tunnel.ts, or one the owner runs: `--url`). It listens on 127.0.0.1 only; the tunnel is what
 * makes it public, so every request but pairing needs a device token (devices.ts), and every request is routed to one
 * of the project serves registered with the hub, only if the device's grant allows that project.
 *
 *   GET  /tt/ping          {app: "typetorch-remote"}, no token: the tunnel checks it reaches the gateway
 *   POST /tt/pair          {code, name, userId?} -> {token, expiresAt, grant}: a one-time code from `typetorch serve
 *                          pair`; the device's Roblox user (the Claude tab's) is the one the owner bound to the code
 *                          (`--claude-user`); a userId sent here must match it
 *   GET  /tt/hub           (token) the running projects this device may use: [{project, universeId, placeId}]
 *   /tt/...                (token) a project serve's control API, limited to what the plugin needs (server.ts
 *                          REMOTE_ROUTES); the target is the header `X-TypeTorch-Place: <universeId>/<placeId>`
 *   GET  /tt/claude/stream (token, WebSocket) the Claude tab's stream (claude-stream.ts), same header
 *   /r/<token>/p/<universeId>-<placeId>/api/...
 *                          Rojo of that project, proxied to its local port. The token and the place sit in the path
 *                          because Rojo's client sends no headers of its own; the plugin uses
 *                          `<url>/r/<token>/p/<universeId>-<placeId>` as Rojo's address. Read-only: `rojo`, `read`,
 *                          `serialize`, `ref-patch` and the `socket` WebSocket; never `write` or `open`.
 *   /r/<token>/api/...     the same without a place (plugins before the hub)
 *
 * Picking the serve (resolveTarget): the exact place first, then the experience's only serve. Without a place (an old
 * plugin), the one running serve the device's grant allows. A device that isn't granted the project gets 403 whether
 * or not it runs (so a 404 never tells it what runs here); "no serve running for experience X place Y" is a 404.
 *
 * The hub forwards a control request to the serve's control port with `X-TypeTorch-Hub: <that serve's forward secret>`
 * (made by the serve at registration), `X-TypeTorch-Device: <label>` and `X-TypeTorch-User: <bound user id>`; only an
 * allowlist of the caller's headers goes along (never its Authorization or its own X-TypeTorch-Hub/Device/User).
 */
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { deviceLabel, describeGrant, grantAllows, grantCoversExperience, type DeviceStore, type Grant, type HostDevice, type ProjectRef } from "./devices.ts";

export const REMOTE_DEFAULT_PORT = 34890;
const ROJO_ROUTES = new Set(["rojo", "read", "serialize", "ref-patch"]);
const MAX_PAIR_BODY = 4096;
/** The most a local port may answer an upgrade with before its headers end. */
const MAX_ANSWER_HEAD = 16_384;
export const PLACE_HEADER = "x-typetorch-place";
export const HUB_HEADER = "x-typetorch-hub";
export const DEVICE_HEADER = "x-typetorch-device";
export const USER_HEADER = "x-typetorch-user";
/** The caller's headers that reach a serve's control API (everything else is dropped). */
const FORWARD_HEADERS = ["content-type", "content-length", "transfer-encoding", "accept", "user-agent", "x-typetorch"];
const FORWARD_WS_HEADERS = ["upgrade", "connection", "sec-websocket-key", "sec-websocket-version", "user-agent", "x-typetorch"];
/** What goes back to the caller from a serve's answer. */
const ANSWER_HEADERS = ["content-type", "content-length", "transfer-encoding", "cache-control"];

/** A project serve registered with the hub (hub.ts). */
export interface HubServe extends ProjectRef {
	/** Random per serve run. */
	id: string;
	root: string;
	controlPort: number;
	/** Rojo's local port (0 while it is down). */
	rojoPort: number;
	pid: number;
	/** What the hub sends as X-TypeTorch-Hub to this serve (the serve made it; the host secret never leaves the hub). */
	forwardSecret: string;
	/** When the hub last heard from it (ms). */
	seenAt: number;
}

export type Place = { universeId: number; placeId: number };

/** `X-TypeTorch-Place: <universeId>/<placeId>`; undefined when absent, "bad" when malformed. */
export function parsePlace(value: string | string[] | undefined): Place | undefined | "bad" {
	if (value === undefined) return undefined;
	const match = /^(\d{1,16})\/(\d{1,16})$/.exec(Array.isArray(value) ? (value[0] ?? "") : value.trim());
	if (!match) return "bad";
	const universeId = Number(match[1]);
	const placeId = Number(match[2]);
	return universeId > 0 && placeId > 0 ? { universeId, placeId } : "bad";
}

/** `/r/<token>[/p/<u>-<p>]/api/<route>...` -> token, place, local path and route. */
export function rojoPath(path: string): { token: string; place?: Place; path: string; route: string } | undefined {
	const match = /^\/r\/([A-Za-z0-9_-]{20,200})(?:\/p\/(\d{1,16})-(\d{1,16}))?(\/api\/([a-z-]+)(?:\/.*)?)$/.exec(path);
	if (!match) return undefined;
	const place = match[2] ? { universeId: Number(match[2]), placeId: Number(match[3]) } : undefined;
	return { token: match[1], ...(place ? { place } : {}), path: match[4], route: match[5] };
}

const name = (s: ProjectRef) => `${s.project} (experience ${s.universeId} place ${s.placeId})`;

function refused(place: Place) {
	return {
		status: 403,
		error: `this device isn't allowed to use experience ${place.universeId} place ${place.placeId}: the owner grants it with \`typetorch serve devices grant <device> <project>\``,
	};
}

/**
 * Which registered serve a device's request goes to (see the header comment). `serves`: the live registrations.
 */
export function resolveTarget(serves: HubServe[], grant: Grant, place?: Place): { serve: HubServe } | { status: number; error: string } {
	if (place) {
		if (!grantCoversExperience(grant, place.universeId)) return refused(place);
		const exact = serves.filter((s) => s.universeId === place.universeId && s.placeId === place.placeId);
		const same = serves.filter((s) => s.universeId === place.universeId);
		const serve = exact.length === 1 ? exact[0] : exact.length === 0 && same.length === 1 ? same[0] : undefined;
		if (serve && grantAllows(grant, serve)) return { serve };
		// nothing it may use: a device only learns that nothing runs for a place it's granted (or "all")
		if (!grantAllows(grant, place)) return refused(place);
		if (exact.length > 1) return { status: 409, error: `${exact.length} serves run for experience ${place.universeId} place ${place.placeId}` };
		return { status: 404, error: `no serve running for experience ${place.universeId} place ${place.placeId}: start \`typetorch serve --remote\` in that game's repo on the owner's PC` };
	}
	const granted = serves.filter((s) => grantAllows(grant, s));
	if (granted.length === 1) return { serve: granted[0] };
	if (granted.length === 0) return { status: 404, error: `no serve running for the projects this device may use (${describeGrant(grant)})` };
	return {
		status: 409,
		error: `several projects this device may use are running (${granted.map(name).join(", ")}): update the TypeTorch Studio plugin, which picks one by place`,
	};
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
	res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify(body));
}

function bearer(req: IncomingMessage): string | undefined {
	const auth = req.headers.authorization ?? "";
	return auth.startsWith("Bearer ") ? auth.slice(7) : undefined;
}

/** The headers a serve gets for a device's request: an allowlist of the caller's, then the hub's own. */
export function forwardHeaders(req: IncomingMessage, serve: HubServe, device: HostDevice, allow = FORWARD_HEADERS): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const key of allow) {
		const value = req.headers[key];
		if (typeof value === "string") headers[key] = value;
	}
	headers.host = `127.0.0.1:${serve.controlPort}`;
	headers[HUB_HEADER] = serve.forwardSecret;
	headers[DEVICE_HEADER] = deviceLabel(device.name, device.hash);
	if (device.userId !== undefined) headers[USER_HEADER] = String(device.userId);
	return headers;
}

export interface GatewayOptions {
	devices: DeviceStore;
	/** The live registrations. */
	serves: () => HubServe[];
	/** Never with a request path: `/r/<token>/...` holds the credential. */
	log: (level: "info" | "warn" | "error", text: string) => void;
}

export class RemoteGateway {
	private server?: Server;
	/** Joined sockets (Rojo, Claude stream): server.close() doesn't end upgraded sockets, so close() does. */
	private readonly sockets = new Set<Socket>();
	/** Each joined caller's token and serve, so a revoke or a narrower grant ends it (dropRefused). */
	private readonly joined = new Map<Socket, { token: string | undefined; serve: HubServe }>();
	port = 0;

	constructor(private readonly options: GatewayOptions) {}

	listen(port = REMOTE_DEFAULT_PORT): Promise<number> {
		const server = createServer((req, res) => void this.handle(req, res));
		server.on("upgrade", (req, socket, head) => this.upgrade(req, socket as Socket, head));
		return new Promise((done, fail) => {
			server.once("error", (error) => fail(new Error(`port ${port} is taken (${(error as Error).message}): another serve hub, an older typetorch serve --remote, or pick another with --remote-port`)));
			server.listen(port, "127.0.0.1", () => {
				this.server = server;
				this.port = (server.address() as { port: number }).port;
				done(this.port);
			});
		});
	}

	close(): Promise<void> {
		return new Promise((done) => {
			if (!this.server) return done();
			this.server.close(() => done());
			this.server.closeAllConnections?.();
			for (const socket of this.sockets) socket.destroy();
			this.sockets.clear();
		});
	}

	/** The device and its target serve for a request, or an error to send. */
	private route(token: string | undefined, place: Place | undefined | "bad"): { device: HostDevice; serve: HubServe } | { status: number; error: string } {
		const device = this.options.devices.check(token);
		if (!device) return { status: 401, error: "not paired: pair this Studio with a link from `typetorch serve pair`" };
		if (place === "bad") return { status: 400, error: `${PLACE_HEADER}: expected <universeId>/<placeId>` };
		const target = resolveTarget(this.options.serves(), device.grant, place);
		return "serve" in target ? { device, serve: target.serve } : target;
	}

	private async handle(req: IncomingMessage, res: ServerResponse) {
		const url = new URL(req.url ?? "/", "http://remote");
		try {
			if (req.method === "OPTIONS" || req.headers.origin !== undefined) return sendJson(res, 403, { error: "browser requests are refused" });
			// what the tunnel checks before it hands out its address (tunnel.ts); says nothing else
			if (req.method === "GET" && url.pathname === "/tt/ping") return sendJson(res, 200, { app: "typetorch-remote" });
			if (req.method === "POST" && url.pathname === "/tt/pair") return await this.pair(req, res);
			const rojo = rojoPath(url.pathname);
			if (rojo) return this.proxyRojo(req, res, rojo, url.search);
			if (req.method === "GET" && url.pathname === "/tt/hub") return this.hub(req, res);
			if (url.pathname.startsWith("/tt/")) {
				const target = this.route(bearer(req), parsePlace(req.headers[PLACE_HEADER]));
				if ("error" in target) return sendJson(res, target.status, { error: target.error });
				return this.forward(req, res, target.serve, target.device, url.pathname + url.search);
			}
			sendJson(res, 404, { error: "not found" });
		} catch (error) {
			if (!res.headersSent) sendJson(res, 500, { error: (error as Error).message });
		}
	}

	private hub(req: IncomingMessage, res: ServerResponse) {
		const device = this.options.devices.check(bearer(req));
		if (!device) return sendJson(res, 401, { error: "not paired: pair this Studio with a link from `typetorch serve pair`" });
		const projects = this.options.serves()
			.filter((s) => grantAllows(device.grant, s))
			.map((s) => ({ project: s.project, universeId: s.universeId, placeId: s.placeId }));
		sendJson(res, 200, { app: "typetorch-hub", device: { name: device.name, label: deviceLabel(device.name, device.hash) }, projects });
	}

	private async pair(req: IncomingMessage, res: ServerResponse) {
		let text = "";
		for await (const chunk of req) {
			text += chunk;
			if (text.length > MAX_PAIR_BODY) return sendJson(res, 413, { error: "body too large" });
		}
		let body: { code?: unknown; name?: unknown; userId?: unknown };
		try {
			body = JSON.parse(text || "{}");
		} catch {
			return sendJson(res, 400, { error: "body: expected JSON" });
		}
		if (typeof body.code !== "string" || typeof body.name !== "string") return sendJson(res, 400, { error: "code and name: expected strings" });
		const userId = body.userId;
		if (userId !== undefined && (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0)) return sendJson(res, 400, { error: "userId: expected a Roblox user id" });
		try {
			const paired = this.options.devices.pair(body.code, body.name, userId);
			this.options.log("info", `paired "${body.name.slice(0, 60).replace(/[^\w .-]/g, "_")}" for ${describeGrant(paired.grant)}`);
			sendJson(res, 200, paired);
		} catch (error) {
			this.options.log("warn", `pairing refused (${(error as Error).message})`);
			sendJson(res, 403, { error: (error as Error).message });
		}
	}

	/** A control API request, streamed both ways; either side hanging up ends the other (long polls, 64 MB job bodies). */
	private forward(req: IncomingMessage, res: ServerResponse, serve: HubServe, device: HostDevice, path: string) {
		const upstream = request({ host: "127.0.0.1", port: serve.controlPort, method: req.method, path, headers: forwardHeaders(req, serve, device) }, (answer) => {
			const headers: Record<string, string | string[]> = {};
			for (const key of ANSWER_HEADERS) {
				const value = answer.headers[key];
				if (value !== undefined) headers[key] = value;
			}
			res.writeHead(answer.statusCode ?? 502, headers);
			answer.pipe(res);
			answer.on("error", () => res.destroy());
		});
		upstream.on("error", (error) => {
			if (!res.headersSent) sendJson(res, 502, { error: `the ${serve.project} serve didn't answer (${error.message})` });
			else res.destroy();
		});
		res.on("close", () => {
			if (!res.writableFinished) upstream.destroy();
		});
		req.on("error", () => upstream.destroy());
		req.pipe(upstream);
	}

	/** Checks a Rojo path's token, grant and route; returns the local path or an error. */
	private rojoTarget(parsed: NonNullable<ReturnType<typeof rojoPath>>, socket: boolean): { path: string; port: number; serve: HubServe } | { status: number; error: string } {
		const target = this.route(parsed.token, parsed.place);
		if ("error" in target) return target;
		if (socket ? parsed.route !== "socket" : !ROJO_ROUTES.has(parsed.route)) return { status: 403, error: `Rojo's /api/${parsed.route} isn't available remotely` };
		if (!target.serve.rojoPort) return { status: 503, error: `Rojo of ${target.serve.project} isn't running` };
		return { path: parsed.path, port: target.serve.rojoPort, serve: target.serve };
	}

	private proxyRojo(req: IncomingMessage, res: ServerResponse, parsed: NonNullable<ReturnType<typeof rojoPath>>, search: string) {
		const target = this.rojoTarget(parsed, false);
		if ("error" in target) return sendJson(res, target.status, { error: target.error });
		const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: `localhost:${target.port}` };
		for (const key of ["authorization", PLACE_HEADER, HUB_HEADER, DEVICE_HEADER, USER_HEADER]) delete headers[key];
		const upstream = request({ host: "127.0.0.1", port: target.port, method: req.method, path: target.path + search, headers }, (answer) => {
			res.writeHead(answer.statusCode ?? 502, answer.headers);
			answer.pipe(res);
		});
		upstream.on("error", (error) => {
			if (!res.headersSent) sendJson(res, 502, { error: `Rojo: ${error.message}` });
			else res.destroy();
		});
		res.on("close", () => {
			if (!res.writableFinished) upstream.destroy();
		});
		req.pipe(upstream);
	}

	/** Ends the joined sockets whose device was revoked or may no longer use their project. */
	dropRefused() {
		for (const [socket, { token, serve }] of this.joined) {
			const device = this.options.devices.check(token);
			if (!device || !grantAllows(device.grant, serve)) socket.destroy();
		}
	}

	/**
	 * Replays a WebSocket upgrade to a local port and, only once that port switched protocols (101), joins the two
	 * sockets. Any other answer is refused: joined to plain HTTP, the caller could send any request to the port.
	 */
	private join(socket: Socket, head: Buffer, caller: { token: string | undefined; serve: HubServe }, port: number, path: string, headers: Record<string, string | string[] | undefined>) {
		this.sockets.add(socket);
		this.joined.set(socket, caller);
		const upstream = connect(port, "127.0.0.1", () => {
			let raw = `GET ${path} HTTP/1.1\r\n`;
			for (const [key, value] of Object.entries(headers)) {
				for (const v of Array.isArray(value) ? value : [value]) if (v !== undefined) raw += `${key}: ${v}\r\n`;
			}
			upstream.write(raw + "\r\n");
		});
		this.sockets.add(upstream);
		const close = () => {
			upstream.destroy();
			socket.destroy();
			this.sockets.delete(upstream);
			this.sockets.delete(socket);
			this.joined.delete(socket);
		};
		let refused = false;
		let answer = Buffer.alloc(0);
		const onAnswer = (chunk: Buffer) => {
			answer = Buffer.concat([answer, chunk]);
			const ended = answer.includes("\r\n\r\n");
			if (!ended && answer.length < MAX_ANSWER_HEAD) return;
			upstream.off("data", onAnswer);
			const status = ended ? /^HTTP\/1\.1 (\d{3})[ \r]/.exec(answer.toString("latin1", 0, 16))?.[1] : undefined;
			if (status !== "101") {
				refused = true;
				socket.end(`HTTP/1.1 ${status && status >= "400" ? status : "502"} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, close);
				upstream.destroy();
				return;
			}
			socket.write(answer);
			if (head.length) upstream.write(head);
			upstream.pipe(socket);
			socket.pipe(upstream);
		};
		upstream.on("data", onAnswer);
		upstream.on("error", close);
		socket.on("error", close);
		upstream.on("close", () => (refused ? undefined : close())); // refused: once the answer is out
		socket.on("close", close);
	}

	/** WebSockets: the Claude tab's stream (to the serve's control port) and Rojo's (`/api/socket/<cursor>`). */
	private upgrade(req: IncomingMessage, socket: Socket, head: Buffer) {
		const refuse = (status: number) => {
			const text = status === 401 ? "Unauthorized" : status === 404 ? "Not Found" : status === 400 ? "Bad Request" : status === 409 ? "Conflict" : status === 503 ? "Service Unavailable" : "Forbidden";
			socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
		};
		if (req.headers.origin !== undefined) return refuse(403);
		if (req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket") return refuse(400);
		const url = new URL(req.url ?? "/", "http://remote");
		if (url.pathname === "/tt/claude/stream") {
			const target = this.route(bearer(req), parsePlace(req.headers[PLACE_HEADER]));
			if ("error" in target) return refuse(target.status);
			const headers = forwardHeaders(req, target.serve, target.device, FORWARD_WS_HEADERS);
			return this.join(socket, head, { token: bearer(req), serve: target.serve }, target.serve.controlPort, url.pathname + url.search, headers);
		}
		const parsed = rojoPath(url.pathname);
		if (!parsed) return refuse(404);
		const target = this.rojoTarget(parsed, true);
		if ("error" in target) return refuse(target.status);
		const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: `localhost:${target.port}` };
		for (const key of ["authorization", PLACE_HEADER, HUB_HEADER, DEVICE_HEADER, USER_HEADER]) delete headers[key];
		this.join(socket, head, { token: parsed.token, serve: target.serve }, target.port, target.path + url.search, headers);
	}
}
