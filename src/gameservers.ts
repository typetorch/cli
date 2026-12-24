/**
 * Open Cloud Game Server API client (Roblox, EXPERIMENTAL since 2026-12-14): start a real Team Test server for a place
 * (optionally on an exact place version), send it Luau tasks, read their logs, stop it.
 *
 * Shapes come from Roblox's OpenAPI spec embedded in create.roblox.com/docs/cloud/reference/features/luau-execution
 * (fetched 2026-12-24) and were checked live on 2026-12-24 (TypeTorch test place): a new server is PENDING, then READY
 * (about 5 s); tasks go QUEUED, then COMPLETE or FAILED (error.code SCRIPT_ERROR); `output.results` are strings; a
 * DELETE leaves the list empty. On the server: RunService:IsStudio() is false, PrivateServerId is set with owner 0
 * (it looks like a reserved server), and task threads run at identity 11, SANDBOXED (they can't `require` the place's
 * non-sandboxed ModuleScripts).
 *
 *   GET    /game-runtime/v1/universes/{u}/places/{p}[/versions/{v}]/game-servers           list (read scope)
 *   POST   /game-runtime/v1/universes/{u}/places/{p}[/versions/{v}]/game-servers           create {serverType}
 *   GET    /game-runtime/v1/universes/{u}/places/{p}[/versions/{v}]/game-servers/{jobId}   get (404 for a few s after create)
 *   DELETE /game-runtime/v1/universes/{u}/places/{p}[/versions/{v}]/game-servers/{jobId}   stop
 *   POST   /game-runtime/v1/universes/{u}/places/{p}/game-servers/{jobId}/tasks            {script, timeoutSeconds}
 *   GET    /game-runtime/v1/universes/{u}/places/{p}/game-servers/{jobId}/tasks/{taskId}
 *   GET    /game-runtime/v1/universes/{u}/places/{p}/game-servers/{jobId}/tasks/{taskId}/logs
 * (Task endpoints exist only without the versions segment.)
 *
 * Scopes: universe.place.luau-execution-session:read (GETs) and :write (create, delete, tasks), plus edit access to the
 * universe. Rate limits per API key owner: create 1/s (and 12/min per the announcement), everything else 45/min;
 * up to 5 concurrent Team Test servers per place; a server stops when deleted or after 3 min idle.
 *
 * Safety: this client only ever creates TEAM_TEST servers. TEAM_CREATE servers forward the key's scopes to the task's
 * cloud calls (SavePlaceAsync with universe:publish, and more over time), so they are not offered here at all.
 *
 * Interface for other commands (bisect, twin): `GameServers` (below) with `probe`, `start`, `runTask`, `taskLogs`, `stop`,
 * and `withServer` (start, run, always stop: also on a throw and on Ctrl+C).
 */
import { debug } from "./log.ts";
import { exitAfterCleanup, onInterrupt } from "./progress.ts";
import { ApiError, type ApiResponse, type RequestOptions } from "./opencloud.ts";
import { sleep as realSleep } from "./runtime.ts";

export const GAME_SERVER_READ_SCOPE = "universe.place.luau-execution-session:read";
export const GAME_SERVER_WRITE_SCOPE = "universe.place.luau-execution-session:write";
export const GAME_SERVER_SCOPES = `${GAME_SERVER_READ_SCOPE} and :write (plus edit access to the universe)`;

/** Only Team Test: Team Create servers forward the key's scopes (see the header). */
export const SERVER_TYPE = "TEAM_TEST" as const;

export interface PlaceRef {
	universeId: number;
	placeId: number;
}

export interface GameServer {
	/** The JobId (the last segment of `path`). */
	jobId: string;
	path: string;
	status: string;
	serverType: string;
	placeVersion?: number;
	createTime?: string;
	/** The place the server runs (for its task URLs). */
	place: PlaceRef;
}

export interface GameServerTask {
	taskId: string;
	path: string;
	/** Roblox's state string (QUEUED, RUNNING, then a finished state). */
	state: string;
	/** True once the state is no longer queued/running. */
	done: boolean;
	results: unknown[];
	error?: { code?: string; message?: string };
	createTime?: string;
	updateTime?: string;
}

export interface GameServerLog {
	at: string;
	/** Output=0, Info=1, Warning=2, Error=3 (Roblox sends a number). */
	severity: number;
	message: string;
}

export const SEVERITY = { output: 0, info: 1, warning: 2, error: 3 } as const;

/** Why the Game Server API can't be used with this key, for the fallback line; undefined when it can. */
export type ProbeResult = { ok: true } | { ok: false; status?: number; reason: string };

export class GameServerError extends Error {
	override name = "GameServerError";
}

/** The one thing this client needs from OpenCloud (tests pass a fake). */
export interface Requester {
	request(method: string, path: string, options?: RequestOptions): Promise<ApiResponse>;
}

export interface GameServersOptions {
	/** Replaces the timer (tests). */
	sleep?: (ms: number) => Promise<void>;
	/** Called when the client waits for a rate limit or a starting server. */
	onWait?: (text: string) => void;
	/** Milliseconds between create calls (default 5100: under both 1/s and 12/min). */
	createSpacingMs?: number;
	/** Milliseconds between other calls (default 1400: under 45/min). */
	callSpacingMs?: number;
}

const FINISHED_NOT = new Set(["", "QUEUED", "RUNNING", "PROCESSING", "PENDING", "STATE_UNSPECIFIED"]);

function base(place: PlaceRef, version?: number): string {
	return `/game-runtime/v1/universes/${place.universeId}/places/${place.placeId}${version !== undefined ? `/versions/${version}` : ""}/game-servers`;
}

function lastSegment(path: string): string {
	return path.split("/").filter(Boolean).pop() ?? "";
}

export function parseServer(body: any, place: PlaceRef): GameServer {
	const path = typeof body?.path === "string" ? body.path : "";
	const jobId = lastSegment(path);
	if (!jobId) throw new GameServerError(`the Game Server API returned no server path: ${JSON.stringify(body).slice(0, 300)}`);
	return {
		jobId,
		path,
		status: String(body?.status ?? ""),
		serverType: String(body?.serverType ?? ""),
		...(typeof body?.placeVersion === "number" ? { placeVersion: body.placeVersion } : {}),
		...(typeof body?.createTime === "string" ? { createTime: body.createTime } : {}),
		place,
	};
}

export function parseTask(body: any): GameServerTask {
	const path = typeof body?.path === "string" ? body.path : "";
	const state = String(body?.state ?? "");
	return {
		taskId: lastSegment(path),
		path,
		state,
		done: !FINISHED_NOT.has(state.toUpperCase()),
		results: Array.isArray(body?.output?.results) ? body.output.results : [],
		...(body?.error ? { error: { code: body.error.code ?? undefined, message: body.error.message ?? undefined } } : {}),
		...(typeof body?.createTime === "string" ? { createTime: body.createTime } : {}),
		...(typeof body?.updateTime === "string" ? { updateTime: body.updateTime } : {}),
	};
}

/** True when the task finished without an error (Roblox's finished-OK state name isn't documented; COMPLETE in Luau Execution). */
export function taskSucceeded(task: GameServerTask): boolean {
	return task.done && !task.error && !/FAIL|ERROR|CANCEL|TIMEOUT|TIMED_OUT/i.test(task.state);
}

/**
 * Reads a refusal as "can't use the API with this key" (fall back) vs anything else. 401/403/404 and Roblox's
 * feature-gating answers mean fall back; so do 5xx and network failures here (the probe runs before anything starts).
 */
export function probeReason(status: number | undefined, text: string): string {
	const said = text ? `: ${text.replace(/\s+/g, " ").slice(0, 240)}` : "";
	if (status === undefined) return `the Game Server API didn't answer${said}`;
	if (status === 401) return `Roblox refused the key (401${said})`;
	if (status === 403) return `the key isn't allowed to use Team Test servers on this place (403${said}); it needs ${GAME_SERVER_SCOPES}`;
	if (status === 404) return `the Game Server API isn't available for this place or key (404${said})`;
	if (status === 429) return `the Game Server API is rate limited right now (429${said})`;
	return `the Game Server API answered ${status}${said}`;
}

export class GameServers {
	private readonly sleep: (ms: number) => Promise<void>;
	private lastCreate = 0;
	private lastCall = 0;
	private readonly createSpacingMs: number;
	private readonly callSpacingMs: number;

	constructor(
		private readonly oc: Requester,
		private readonly options: GameServersOptions = {},
	) {
		this.sleep = options.sleep ?? realSleep;
		this.createSpacingMs = options.createSpacingMs ?? 5_100;
		this.callSpacingMs = options.callSpacingMs ?? 1_400;
	}

	private async pace(kind: "create" | "call") {
		const spacing = kind === "create" ? this.createSpacingMs : this.callSpacingMs;
		const last = kind === "create" ? this.lastCreate : this.lastCall;
		const wait = last + spacing - Date.now();
		if (wait > 0) await this.sleep(wait);
		if (kind === "create") this.lastCreate = Date.now();
		this.lastCall = Date.now();
	}

	/** One call with pacing and 429 handling (Retry-After, else 15 s; up to 4 tries). Never throws for HTTP errors. */
	private async send(method: string, path: string, options: RequestOptions & { kind?: "create" | "call" } = {}): Promise<ApiResponse> {
		for (let attempt = 1; ; attempt++) {
			await this.pace(options.kind ?? "call");
			const response = await this.oc.request(method, path, { ...options, retry: false, timeoutMs: options.timeoutMs ?? 30_000 });
			if (response.status !== 429 || attempt >= 4) return response;
			const after = Number(response.headers?.get?.("retry-after"));
			const ms = Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : 15_000;
			this.options.onWait?.(`Game Server API rate limit (${method} ${path.includes("/tasks") ? "task" : "server"}); waiting ${Math.round(ms / 1000)} s`);
			await this.sleep(ms);
		}
	}

	private async must(method: string, path: string, options: RequestOptions & { kind?: "create" | "call" } = {}): Promise<any> {
		const response = await this.send(method, path, options);
		if (!response.ok) throw new ApiError(method, path, response.status, response.body, response.text);
		return response.body;
	}

	/** One cheap read (list, one result): whether this key may use the API on this place. */
	async probe(place: PlaceRef): Promise<ProbeResult> {
		try {
			const response = await this.send("GET", `${base(place)}?maxPageSize=1`);
			if (response.ok) return { ok: true };
			return { ok: false, status: response.status, reason: probeReason(response.status, response.text) };
		} catch (error) {
			return { ok: false, reason: probeReason(undefined, (error as Error).message) };
		}
	}

	/** The place's running Game Servers (optionally of one version). */
	async list(place: PlaceRef, version?: number): Promise<GameServer[]> {
		const out: GameServer[] = [];
		let token: string | undefined;
		for (let page = 0; page < 10; page++) {
			const body = await this.must("GET", `${base(place, version)}?maxPageSize=50${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`);
			for (const server of Array.isArray(body?.gameServers) ? body.gameServers : []) out.push(parseServer(server, place));
			token = typeof body?.nextPageToken === "string" && body.nextPageToken ? body.nextPageToken : undefined;
			if (!token) break;
		}
		return out;
	}

	/** Starts a TEAM_TEST server (on `version` when given, else the place's current version). */
	async start(place: PlaceRef, version?: number): Promise<GameServer> {
		const body = await this.must("POST", base(place, version), { json: { serverType: SERVER_TYPE }, kind: "create" });
		const server = parseServer(body, place);
		debug(`game server ${server.jobId} created (${server.status}, place v${server.placeVersion ?? "?"})`);
		return server;
	}

	/** GET a server; a 404 right after create is retried for up to `registerSeconds` (Roblox: "retry for up to a minute"). */
	async get(server: Pick<GameServer, "jobId" | "place">, registerSeconds = 60): Promise<GameServer | undefined> {
		const started = Date.now();
		for (;;) {
			const response = await this.send("GET", `${base(server.place)}/${encodeURIComponent(server.jobId)}`);
			if (response.ok) return parseServer(response.body, server.place);
			if (response.status !== 404) throw new ApiError("GET", `${base(server.place)}/${server.jobId}`, response.status, response.body, response.text);
			if ((Date.now() - started) / 1000 >= registerSeconds) return undefined;
			await this.sleep(2_000);
		}
	}

	/** Sends a task and waits for it to finish (QUEUED/RUNNING until then). Throws after timeout + 60 s still unfinished. */
	async runTask(server: Pick<GameServer, "jobId" | "place">, script: string, timeoutSeconds: number, onState?: (state: string) => void): Promise<GameServerTask> {
		const tasks = `${base(server.place)}/${encodeURIComponent(server.jobId)}/tasks`;
		// A task sent while the server is still registering can 404: retry for up to a minute.
		let created: any;
		const started = Date.now();
		for (;;) {
			const response = await this.send("POST", tasks, { json: { script, timeoutSeconds } });
			if (response.ok) {
				created = response.body;
				break;
			}
			if (response.status !== 404 || (Date.now() - started) / 1000 >= 60) throw new ApiError("POST", tasks, response.status, response.body, response.text);
			this.options.onWait?.("the Team Test server is still starting; waiting");
			await this.sleep(3_000);
		}
		let task = parseTask(created);
		if (!task.taskId) throw new GameServerError(`the task create returned no path: ${JSON.stringify(created).slice(0, 300)}`);
		const sent = Date.now();
		while (!task.done) {
			onState?.(task.state);
			if ((Date.now() - sent) / 1000 > timeoutSeconds + 60) throw new GameServerError(`task ${task.taskId} still ${task.state} ${timeoutSeconds + 60} s after it was sent`);
			await this.sleep(2_000);
			task = parseTask(await this.must("GET", `${tasks}/${encodeURIComponent(task.taskId)}`));
		}
		return task;
	}

	/** A task's log lines (message + severity; Roblox sends no stack traces yet). */
	async taskLogs(server: Pick<GameServer, "jobId" | "place">, taskId: string, maxPages = 5): Promise<GameServerLog[]> {
		const out: GameServerLog[] = [];
		let token: string | undefined;
		for (let page = 0; page < maxPages; page++) {
			const body = await this.must("GET", `${base(server.place)}/${encodeURIComponent(server.jobId)}/tasks/${encodeURIComponent(taskId)}/logs${token ? `?pageToken=${encodeURIComponent(token)}` : ""}`);
			for (const entry of Array.isArray(body?.gameServerLogs) ? body.gameServerLogs : []) {
				out.push({ at: String(entry?.messageTimestampMs ?? ""), severity: Number(entry?.severity ?? 0), message: String(entry?.message ?? "") });
			}
			token = typeof body?.nextPageToken === "string" && body.nextPageToken ? body.nextPageToken : undefined;
			if (!token) break;
		}
		return out;
	}

	/**
	 * Stops a server (DELETE). A 404 right after create is retried for up to `registerSeconds`; a 404 after that means
	 * it is already gone. Returns true when Roblox confirmed the stop (or it was gone).
	 */
	async stop(server: Pick<GameServer, "jobId" | "place">, registerSeconds = 30): Promise<boolean> {
		const path = `${base(server.place)}/${encodeURIComponent(server.jobId)}`;
		const started = Date.now();
		for (;;) {
			const response = await this.send("DELETE", path);
			if (response.ok) return true;
			if (response.status !== 404) throw new ApiError("DELETE", path, response.status, response.body, response.text);
			if ((Date.now() - started) / 1000 >= registerSeconds) return true;
			await this.sleep(2_000);
		}
	}

	/**
	 * Starts a Team Test server, runs `fn` with it and always stops it: after `fn` returns or throws, and on Ctrl+C or
	 * SIGTERM (it stops the server, then exits 130/143). A stop that fails is reported through `onStopError`, never
	 * thrown over `fn`'s own result or error.
	 */
	async withServer<T>(place: PlaceRef, version: number | undefined, fn: (server: GameServer) => Promise<T>, onStopError?: (error: Error, server: GameServer) => void): Promise<T> {
		// The Ctrl+C cleanup is registered before the create call, so a server created while Ctrl+C is pressed is
		// still stopped (it waits for the create to answer); every SIGINT path exits through exitAfterCleanup.
		let stopped = false;
		const starting = this.start(place, version);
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
				await this.stop(server);
			} catch (error) {
				onStopError?.(error as Error, server);
			}
		};
		const unregister = onInterrupt(stopOnce);
		const onSigint = () => void exitAfterCleanup(130);
		const onSigterm = () => void exitAfterCleanup(143);
		process.prependListener("SIGINT", onSigint);
		process.prependListener("SIGTERM", onSigterm);
		try {
			const server = await starting;
			return await fn(server);
		} finally {
			process.removeListener("SIGINT", onSigint);
			process.removeListener("SIGTERM", onSigterm);
			unregister();
			await stopOnce();
		}
	}
}
