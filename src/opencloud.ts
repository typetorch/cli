/**
 * A small Open Cloud client (fetch only): assets (create, operation polling, moderation polling), MessagingService
 * publish and place publishing. The configs API (the interim registry) is in registry.ts.
 * The API key goes only into the `x-api-key` header; it is never logged.
 */
import { debug } from "./log.ts";
import { progress, withJob } from "./progress.ts";
import { sleep } from "./runtime.ts";
import { redact } from "./env.ts";
import type { Channel } from "./naming.ts";
import { RESIGN, signDual, signPinDual, type DualSigner, type PinFields } from "./signing.ts";

export const API = "https://apis.roblox.com";

export class ApiError extends Error {
	override name = "ApiError";
	constructor(
		readonly method: string,
		readonly path: string,
		readonly status: number,
		readonly body: unknown,
		readonly text: string,
	) {
		super(redact(`${method} ${path} -> ${status}${text ? `: ${text.slice(0, 2000)}` : ""}`));
	}

	/** True for Open Cloud's "Scope not authorized"-style refusals. */
	get isScopeError(): boolean {
		return this.status === 401 || this.status === 403;
	}
}

/** A Luau Execution task still QUEUED/PROCESSING a minute past its own timeout: it may still finish (and act). */
export class TaskStillRunningError extends Error {
	override name = "TaskStillRunningError";
	constructor(
		readonly taskPath: string,
		readonly state: string,
	) {
		super(`Luau Execution task ${taskPath} still ${state}`);
	}
}

/** How long a rate-limited (429) task creation waits before trying again, times the attempt (tests shorten it). */
let luauRetryDelayMs = 12_000;
export function setLuauRetryDelay(ms: number) {
	luauRetryDelayMs = ms;
}

export interface ApiResponse {
	status: number;
	ok: boolean;
	body: any;
	text: string;
	headers: Headers;
}

export interface LuauTaskResult {
	state: string;
	results: unknown[];
	error?: unknown;
	/** The task's resource path (it names the place version the task ran on). */
	path?: string;
	/** With `binaryOutput`: where the task's buffer can be downloaded (15 minutes). */
	binaryOutputUri?: string;
}

export interface PlaceVersion {
	version: number;
	published: boolean;
	/** Whether the API sent a `published` boolean at all for this version. */
	hasPublishedField: boolean;
}

export interface RequestOptions {
	headers?: Record<string, string>;
	/** Sent as JSON with content-type application/json. */
	json?: unknown;
	body?: RequestInit["body"];
	/** Per-attempt timeout (default 60 s). */
	timeoutMs?: number;
	/** Retry 429/5xx/network errors (default: only for GET). */
	retry?: boolean;
	/** What the progress line calls it (default: describeRequest). */
	label?: string;
}

/** A short name for a request on the progress line ("publish message", "MemoryStore TypeTorchServers"). */
export function describeRequest(method: string, path: string): string {
	const bare = path.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
	if (bare.endsWith(":publishMessage")) return "publish message";
	const map = /memory-store\/sorted-maps\/([^/]+)/.exec(bare);
	if (map) return `MemoryStore ${decodeURIComponent(map[1])}`;
	if (bare.includes("luau-execution")) return method === "POST" ? "create Luau Execution task" : "Luau Execution task";
	if (bare === "/assets/v1/assets" && method === "POST") return "upload asset";
	if (bare.startsWith("/assets/v1/operations/")) return "asset operation";
	if (/^\/assets\/v1\/assets\/\d+\/versions/.test(bare)) return "place versions";
	if (/^\/assets\/v1\/assets\/\d+$/.test(bare)) return method === "PATCH" ? "upload asset version" : `asset ${bare.split("/").pop()}`;
	if (/^\/universes\/v1\/\d+\/places\/\d+\/versions/.test(bare)) return "place publish";
	return `${method} ${bare.replace(/\/\d{4,}/g, "/…").slice(0, 60)}`;
}

export class OpenCloud {
	constructor(private readonly apiKey: string) {}

	/** One request; never throws for HTTP errors (see `call`). Retries 429, 5xx and network errors when allowed. */
	async request(method: string, path: string, options: RequestOptions = {}): Promise<ApiResponse> {
		const url = path.startsWith("http") ? path : `${API}${path}`;
		// The key only ever goes to Open Cloud (audit S7): an absolute URL elsewhere is a bug, refused before sending.
		if (new URL(url).origin !== new URL(API).origin) throw new Error(`refusing to send the Open Cloud key to ${new URL(url).host}`);
		const headers: Record<string, string> = { "x-api-key": this.apiKey, ...(options.headers ?? {}) };
		let body = options.body;
		if (options.json !== undefined) {
			headers["content-type"] = "application/json";
			body = JSON.stringify(options.json);
		}
		const retry = options.retry ?? method === "GET";
		const job = progress().job(options.label ?? describeRequest(method, path));
		try {
			return await this.send(method, path, url, headers, body, retry ? 4 : 1, options.timeoutMs ?? 60_000);
		} finally {
			job.done();
		}
	}

	private async send(method: string, path: string, url: string, headers: Record<string, string>, body: RequestInit["body"], attempts: number, timeoutMs: number): Promise<ApiResponse> {
		const retry = attempts > 1;
		let lastError: unknown;
		for (let attempt = 1; attempt <= attempts; attempt++) {
			const started = performance.now();
			try {
				const response = await fetch(url, {
					method,
					headers,
					body,
					signal: AbortSignal.timeout(timeoutMs),
				});
				const text = await response.text();
				let parsed: any = text;
				try {
					parsed = text ? JSON.parse(text) : undefined;
				} catch {}
				debug(`${method} ${path} -> ${response.status} (${Math.round(performance.now() - started)} ms)`);
				if (retry && attempt < attempts && (response.status === 429 || response.status >= 500)) {
					await sleep(500 * 2 ** (attempt - 1));
					continue;
				}
				return { status: response.status, ok: response.ok, body: parsed, text, headers: response.headers };
			} catch (error) {
				lastError = error;
				debug(redact(`${method} ${path} failed: ${error}`));
				if (attempt < attempts) await sleep(500 * 2 ** (attempt - 1));
			}
		}
		throw new Error(redact(`${method} ${path} failed: ${(lastError as Error)?.message ?? lastError}`));
	}

	/** A request that must succeed: returns the parsed body, throws ApiError otherwise. */
	async call(method: string, path: string, options: RequestOptions = {}): Promise<any> {
		const response = await this.request(method, path, options);
		if (!response.ok) throw new ApiError(method, path, response.status, response.body, response.text);
		return response.body;
	}

	// Assets ---------------------------------------------------------------------------------------------------------

	/** Starts creating a NEW Model asset from an .rbxm. Returns the operation id. */
	async createModelAsset(input: {
		bytes: Uint8Array;
		fileName: string;
		displayName: string;
		description: string;
		creator: { groupId: number } | { userId: number };
	}): Promise<string> {
		const creator =
			"groupId" in input.creator ? { groupId: String(input.creator.groupId) } : { userId: String(input.creator.userId) };
		const form = new FormData();
		form.append(
			"request",
			JSON.stringify({
				assetType: "Model",
				displayName: input.displayName,
				description: input.description,
				creationContext: { creator },
			}),
		);
		form.append("fileContent", new Blob([input.bytes as Uint8Array<ArrayBuffer>], { type: "model/x-rbxm" }), input.fileName);
		const created = await this.call("POST", "/assets/v1/assets", { body: form, timeoutMs: 300_000 });
		const operationId = created?.operationId ?? String(created?.path ?? "").split("/").pop();
		if (!operationId) throw new Error(`asset create returned no operation: ${JSON.stringify(created)}`);
		return operationId;
	}

	/**
	 * Starts adding a NEW VERSION to an existing Model asset from an .rbxm (`PATCH /assets/v1/assets/{id}`; spike S1b:
	 * works for Models, about 1.3 s, Approved). Used for the key asset. Returns the operation id.
	 */
	async updateModelAsset(input: { assetId: number; bytes: Uint8Array; fileName: string }): Promise<string> {
		const form = new FormData();
		form.append("request", JSON.stringify({ assetId: input.assetId }));
		form.append("fileContent", new Blob([input.bytes as Uint8Array<ArrayBuffer>], { type: "model/x-rbxm" }), input.fileName);
		const patched = await this.call("PATCH", `/assets/v1/assets/${input.assetId}`, { body: form, timeoutMs: 300_000 });
		const operationId = patched?.operationId ?? String(patched?.path ?? "").split("/").pop();
		if (!operationId) throw new Error(`asset update returned no operation: ${JSON.stringify(patched)}`);
		return operationId;
	}

	/** Polls an assets operation until done. `request` sets each poll's timeout and retries (default: 60 s, 4 tries). */
	async waitForOperation(operationId: string, timeoutSeconds = 600, request: Pick<RequestOptions, "timeoutMs" | "retry"> = {}): Promise<any> {
		return withJob("asset upload operation", () => this.pollOperation(operationId, timeoutSeconds, request));
	}

	private async pollOperation(operationId: string, timeoutSeconds: number, request: Pick<RequestOptions, "timeoutMs" | "retry">): Promise<any> {
		const started = performance.now();
		let delay = 500;
		while (true) {
			const operation = await this.call("GET", `/assets/v1/operations/${operationId}`, request);
			if (operation?.done) return operation;
			if ((performance.now() - started) / 1000 > timeoutSeconds) {
				throw new Error(`asset operation ${operationId} not done after ${timeoutSeconds} s`);
			}
			await sleep(delay);
			delay = Math.min(delay * 1.5, 5000);
		}
	}

	/** Polls an asset until moderation leaves "Reviewing" (or the timeout passes). */
	async waitForModeration(assetId: number, timeoutSeconds = 600): Promise<{ state?: string; timedOut: boolean }> {
		return withJob(`moderation of asset ${assetId}`, () => this.pollModeration(assetId, timeoutSeconds));
	}

	private async pollModeration(assetId: number, timeoutSeconds: number): Promise<{ state?: string; timedOut: boolean }> {
		const started = performance.now();
		let delay = 500;
		while (true) {
			const asset = await this.call("GET", `/assets/v1/assets/${assetId}?readMask=moderationResult`);
			const state: string | undefined = asset?.moderationResult?.moderationState;
			if (state && state !== "Reviewing") return { state, timedOut: false };
			if ((performance.now() - started) / 1000 > timeoutSeconds) return { state, timedOut: true };
			await sleep(delay);
			delay = Math.min(delay * 1.5, 15_000);
		}
	}

	// Messaging ------------------------------------------------------------------------------------------------------

	async publishMessage(universeId: number, topic: string, message: string): Promise<void> {
		if (new TextEncoder().encode(message).length > 1024) throw new Error("MessagingService messages are limited to 1 KiB");
		await this.call("POST", `/cloud/v2/universes/${universeId}:publishMessage`, {
			json: { topic, message },
			retry: true,
		});
	}

	// Luau Execution -------------------------------------------------------------------------------------------------

	/**
	 * Runs a Luau script in a headless server of the place (Open Cloud Luau Execution; scopes
	 * universe.place.luau-execution-session:read + :write) and returns its return values. Spike S9.
	 * `version`: run against that place version (`/versions/{n}/...`) instead of the latest one.
	 * `binaryOutput`: `enableBinaryOutput`; the script then returns `{BinaryOutput = buffer, ReturnValues = {...}}`,
	 * `results` are the ReturnValues and `binaryOutputUri` (valid 15 min) holds the buffer (`downloadBinaryOutput`).
	 * `binaryInput`: the path of a binary input (`createBinaryInput` + `uploadBinaryInput`); the script reads it as
	 * `({...})[1].BinaryInput` (a buffer).
	 * Creating a task is rate-limited (5 a minute per API key owner, 10 open tasks per place): a 429 waits and tries
	 * again, up to 4 times. Nothing else is retried (a task that was created must not be created twice). A task still
	 * running a minute past its timeout throws TaskStillRunningError (it may still finish).
	 */
	async runLuau(
		universeId: number,
		placeId: number,
		script: string,
		timeoutSeconds = 60,
		options: { version?: number; binaryOutput?: boolean; binaryInput?: string } = {},
	): Promise<LuauTaskResult> {
		const base = `/cloud/v2/universes/${universeId}/places/${placeId}${options.version !== undefined ? `/versions/${options.version}` : ""}`;
		const job = progress().job("Luau Execution task: creating");
		let task: any;
		let current: any;
		try {
			const body = {
				script,
				timeout: `${timeoutSeconds}s`,
				...(options.binaryOutput ? { enableBinaryOutput: true } : {}),
				...(options.binaryInput ? { binaryInput: options.binaryInput } : {}),
			};
			task = await this.createWithRateLimit(`${base}/luau-execution-session-tasks`, body, job);
			current = task;
			const started = performance.now();
			while (current?.state === "QUEUED" || current?.state === "PROCESSING") {
				job.update(`Luau Execution task: ${String(current.state).toLowerCase()}`);
				if ((performance.now() - started) / 1000 > timeoutSeconds + 60) throw new TaskStillRunningError(String(task?.path), String(current.state));
				await sleep(1500);
				current = await this.call("GET", `/cloud/v2/${task.path}`, { label: "Luau Execution task status" });
			}
		} finally {
			job.done();
		}
		return {
			state: String(current?.state),
			results: Array.isArray(current?.output?.results) ? current.output.results : [],
			error: current?.error,
			path: typeof (current?.path ?? task?.path) === "string" ? (current?.path ?? task?.path) : undefined,
			...(typeof current?.binaryOutputUri === "string" ? { binaryOutputUri: current.binaryOutputUri } : {}),
		};
	}

	/** POST that creates a Luau Execution resource; a 429 (rate limit) waits and tries again, nothing else does. */
	private async createWithRateLimit(path: string, json: unknown, job?: { update(label: string): void }): Promise<any> {
		for (let attempt = 1; ; attempt++) {
			const response = await this.request("POST", path, { json, retry: false });
			if (response.ok) return response.body;
			if (response.status !== 429 || attempt >= 5) throw new ApiError("POST", path, response.status, response.body, response.text);
			const after = Number(response.headers.get("retry-after"));
			const wait = Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 60_000) : luauRetryDelayMs * attempt;
			job?.update(`Luau Execution: rate limited, waiting ${Math.round(wait / 1000)} s`);
			await sleep(wait);
		}
	}

	/**
	 * Creates a Luau Execution binary input (up to 100 MiB; valid 15 minutes, for any number of tasks of this universe;
	 * scope universe.place.luau-execution-session:write). Returns its path and the presigned URI to upload to (never
	 * logged).
	 */
	async createBinaryInput(universeId: number, size: number): Promise<{ path: string; uploadUri: string }> {
		const body = await this.createWithRateLimit(`/cloud/v2/universes/${universeId}/luau-execution-session-task-binary-inputs`, { size });
		if (typeof body?.path !== "string" || typeof body?.uploadUri !== "string") {
			throw new Error(`creating the binary input answered no path or upload URI (fields: ${Object.keys(body ?? {}).join(", ") || "none"})`);
		}
		return { path: body.path, uploadUri: body.uploadUri };
	}

	/**
	 * Uploads a binary input's bytes to its presigned `uploadUri` with PUT (unverified until the first live run: Roblox
	 * documents only "upload the binary input object using this URI"). First with `content-type:
	 * application/octet-stream`; a 4xx then tries once without a content type (a URL signed without one may refuse
	 * any). The API key goes only to apis.roblox.com; the URI is never logged.
	 */
	async uploadBinaryInput(uploadUri: string, bytes: Uint8Array, timeoutMs = 300_000): Promise<void> {
		const url = new URL(uploadUri);
		if (url.protocol !== "https:") throw new Error(`refusing a binary input upload URI that isn't https (${url.protocol}//${url.hostname})`);
		const key: Record<string, string> = url.hostname === "apis.roblox.com" ? { "x-api-key": this.apiKey } : {};
		await withJob("upload task input", async () => {
			let last = "";
			for (const headers of [{ ...key, "content-type": "application/octet-stream" }, key]) {
				for (let attempt = 1; attempt <= 3; attempt++) {
					try {
						const response = await fetch(url, { method: "PUT", headers, body: bytes as Uint8Array<ArrayBuffer>, signal: AbortSignal.timeout(timeoutMs) });
						debug(`PUT binary input to ${url.hostname} -> ${response.status}`);
						if (response.ok) return;
						last = `${response.status} ${(await response.text()).slice(0, 300)}`;
						if (response.status !== 429 && response.status < 500) break;
					} catch (error) {
						last = String((error as Error)?.message ?? error);
					}
					if (attempt < 3) await sleep(500 * 2 ** (attempt - 1));
				}
			}
			throw new Error(redact(`uploading the task's binary input to ${url.hostname} failed: ${last}`));
		});
	}

	/** The first page of a task's logs (`print` output); empty when they can't be read. */
	async taskLogs(taskPath: string): Promise<string[]> {
		try {
			const body = await this.call("GET", `/cloud/v2/${taskPath}/logs`, { label: "Luau Execution task logs" });
			const messages = body?.luauExecutionSessionTaskLogs?.[0]?.messages;
			return Array.isArray(messages) ? messages.map(String) : [];
		} catch {
			return [];
		}
	}

	/**
	 * Downloads a task's binary output. The URI is presigned: the API key is sent only when it points at
	 * apis.roblox.com, never to another host, and the URI (it carries a signature) is never logged.
	 */
	async downloadBinaryOutput(uri: string, timeoutMs = 300_000): Promise<Uint8Array> {
		const url = new URL(uri);
		if (url.protocol !== "https:") throw new Error(`refusing a binary output URI that isn't https (${url.protocol}//${url.hostname})`);
		const headers: Record<string, string> = url.hostname === "apis.roblox.com" ? { "x-api-key": this.apiKey } : {};
		return withJob("download task output", () => this.fetchBinary(url, headers, timeoutMs));
	}

	private async fetchBinary(url: URL, headers: Record<string, string>, timeoutMs: number): Promise<Uint8Array> {
		let last = "";
		for (let attempt = 1; attempt <= 3; attempt++) {
			try {
				const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
				debug(`GET binary output from ${url.hostname} -> ${response.status}`);
				if (response.ok) return new Uint8Array(await response.arrayBuffer());
				last = `${response.status} ${(await response.text()).slice(0, 300)}`;
				if (response.status !== 429 && response.status < 500) break;
			} catch (error) {
				last = String((error as Error)?.message ?? error);
			}
			if (attempt < 3) await sleep(500 * 2 ** (attempt - 1));
		}
		throw new Error(redact(`downloading the task's binary output from ${url.hostname} failed: ${last}`));
	}

	/**
	 * A place's versions, newest first (Assets API; asset:read on the place), up to `maxPages` pages of 50.
	 * `published` is the Assets API's flag ("only applies to place asset types"); JSON leaves false out.
	 */
	async placeVersions(placeId: number, maxPages = 3): Promise<PlaceVersion[]> {
		const versions: PlaceVersion[] = [];
		let pageToken: string | undefined;
		for (let page = 0; page < maxPages; page++) {
			const query = `maxPageSize=50${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
			const body = await this.call("GET", `/assets/v1/assets/${placeId}/versions?${query}`);
			for (const entry of Array.isArray(body?.assetVersions) ? body.assetVersions : []) {
				const version = typeof entry?.path === "string" ? Number(entry.path.split("/").pop()) : Number.NaN;
				if (Number.isSafeInteger(version)) versions.push({ version, published: entry.published === true, hasPublishedField: typeof entry.published === "boolean" });
			}
			pageToken = typeof body?.nextPageToken === "string" && body.nextPageToken ? body.nextPageToken : undefined;
			if (!pageToken) break;
		}
		return versions;
	}

	// Places ---------------------------------------------------------------------------------------------------------

	/**
	 * Downloads a place file (Open Cloud Asset Delivery, spike S12): `GET /asset-delivery-api/v1/assetId/{placeId}`
	 * (or `/version/{n}`) answers `{location}`, a presigned CDN URL fetched WITHOUT the key. Needs the
	 * `legacy-asset:manage` scope (asset:read is not enough: 403 "Forbidden" without it), which can't be granted to API
	 * keys today. Roblox has no API-key route for downloading place files: `universe.place:read` shipped, but it only
	 * covers the place version history (`/place-version-history-api/v1/{placeId}/history` and `/contributors`; a key
	 * limited to one experience even gets 403 "Scope must be configured to allow all resources" there). The splice
	 * engine therefore takes `--place-file` (a copy downloaded in Studio), and `kernel deploy` patches through a Luau
	 * Execution task by default (the luau engine, no download). The URL is never logged.
	 */
	async downloadPlace(placeId: number, version?: number): Promise<{ bytes: Uint8Array; seconds: number }> {
		const started = performance.now();
		const path = `/asset-delivery-api/v1/assetId/${placeId}${version !== undefined ? `/version/${version}` : ""}`;
		const body = await this.call("GET", path);
		const location: unknown = body?.location;
		if (typeof location !== "string") throw new Error(`${path} returned no location: ${JSON.stringify(body)?.slice(0, 300)}`);
		const url = new URL(location);
		if (url.protocol !== "https:") throw new Error(`refusing a place download location that isn't https (${url.protocol}//${url.hostname})`);
		let last = "";
		for (let attempt = 1; attempt <= 3; attempt++) {
			try {
				const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
				debug(`GET place file from ${url.hostname} -> ${response.status}`);
				if (response.ok) return { bytes: new Uint8Array(await response.arrayBuffer()), seconds: (performance.now() - started) / 1000 };
				last = `${response.status} ${(await response.text()).slice(0, 200)}`;
				if (response.status !== 429 && response.status < 500) break;
			} catch (error) {
				last = String((error as Error)?.message ?? error);
			}
			if (attempt < 3) await sleep(500 * 2 ** (attempt - 1));
		}
		throw new Error(redact(`downloading the place file from ${url.hostname} failed: ${last}`));
	}

	/** Publishes a place file (.rbxl) as the new live version. Returns the response ({ versionNumber }). */
	async publishPlace(universeId: number, placeId: number, bytes: Uint8Array): Promise<any> {
		return this.call("POST", `/universes/v1/${universeId}/places/${placeId}/versions?versionType=Published`, {
			headers: { "content-type": "application/octet-stream" },
			body: bytes,
			timeoutMs: 300_000,
		});
	}

	/**
	 * The newest version number of a place (Assets API version list; needs asset:read on the place). Used to record
	 * the version before a kernel deploy. Throws when the key can't read it.
	 */
	async latestPlaceVersion(placeId: number): Promise<number> {
		const body = await this.call("GET", `/assets/v1/assets/${placeId}/versions?maxPageSize=1`);
		const path: unknown = body?.assetVersions?.[0]?.path;
		const version = typeof path === "string" ? Number(path.split("/").pop()) : Number.NaN;
		if (!Number.isSafeInteger(version)) throw new Error(`no version in the place's version list: ${JSON.stringify(body).slice(0, 300)}`);
		return version;
	}
}

export const DEPLOY_TOPIC = "TypeTorch/deploy";
/** Tells servers to re-read the key asset now (plans/03 "Rekey hint"): `{"t": unixMs}`, unsigned, a hint only. */
export const REKEY_TOPIC = "TypeTorch/rekey";
/** Experiment pins (kernel 0.2.3; signed for prod-channel branches, plans/03 "Signed pins"). */
export const PIN_TOPIC = "TypeTorch/pin";
export const MESSAGE_LIMIT = 1024;

/**
 * The deploy message the kernel reads (Kernel.server.luau onDeployMessage). At most 1 KiB. Servers on branch `b` swap
 * to it and persist it as their branch head (higher seq wins), so it carries everything a head needs even when the
 * configs registry isn't writable. Messages to prod-channel branches carry `sig` (main key) and `sigF` (fallback key)
 * over the canonical string of the other fields (signing.ts; plans/03 "Signed prod messages and heads"); messages to
 * dev-channel branches are unsigned.
 */
export interface DeployMessage {
	/** Branch: only servers on this branch swap. */
	b: string;
	/** Payload asset id. */
	a: number;
	/** Artifact id. */
	i: string;
	/** Deployment seq (higher wins). */
	s: number;
	/** Short commit. */
	c: string;
	/** Artifact channel. */
	ch: Channel;
	/** Sent at (unix ms, publisher clock). */
	t: number;
	/** 1 for rollbacks; "resign" for a head re-signed after `keys rotate` (same artifact, new seq, no swap). */
	r?: 1 | typeof RESIGN;
	/**
	 * Dev-channel only (kernel 0.2.3): rollout %, 1-99. Servers whose djb2(JobId) % 100 is below it swap, the others
	 * keep their artifact; new servers boot the head. Re-sending the same seq with another `ro` widens it. Not in the
	 * signed string, so prod servers ignore it (the CLI refuses it for prod-channel branches).
	 */
	ro?: number;
	/** Prod only: base64 Ed25519 signature by the main key. */
	sig?: string;
	/** Prod only: base64 Ed25519 signature by the fallback key. */
	sigF?: string;
}

/** Builds a deploy message; signed with both keys when a signer is given (prod-channel branches only). */
export function deployMessage(
	input: Omit<DeployMessage, "t" | "r" | "ro" | "sig" | "sigF"> & { rollback?: boolean; resign?: boolean; t?: number; rollout?: number },
	signer?: DualSigner,
): DeployMessage {
	const message: DeployMessage = {
		b: input.b,
		a: input.a,
		i: input.i,
		s: input.s,
		c: input.c,
		ch: input.ch,
		t: input.t ?? Date.now(),
	};
	if (input.rollback) message.r = 1;
	else if (input.resign) message.r = RESIGN;
	if (input.rollout !== undefined) {
		// `ro` isn't covered by the signature (tt1): a signed message never carries it.
		if (signer) throw new Error("a rollout % can't go on a signed (prod-channel) deploy message: prod servers ignore it");
		if (!Number.isInteger(input.rollout) || input.rollout < 1 || input.rollout > 99) throw new Error(`rollout must be a whole percent from 1 to 99, got ${input.rollout}`);
		message.ro = input.rollout;
	}
	if (signer) Object.assign(message, signDual(signer, message));
	return message;
}

/** The `TypeTorch/pin` message: kernel 0.2.3's fields, in this order, plus `sig`/`sigF` for prod-channel branches. */
export interface PinMessage extends PinFields {
	sig?: string;
	sigF?: string;
}

/** Builds a pin message (absent fields are left out); signed with both keys when a signer is given. */
export function pinMessage(input: Omit<PinFields, "t"> & { t?: number }, signer?: DualSigner): PinMessage {
	const message: PinMessage = { b: input.b, by: input.by, t: input.t ?? Date.now() };
	const ordered: PinMessage = {
		...(input.j !== undefined ? { j: [...input.j] } : {}),
		...(input.pct !== undefined ? { pct: input.pct } : {}),
		...(input.a !== undefined ? { a: input.a } : {}),
		b: message.b,
		by: message.by,
		t: message.t,
		...(input.unpin ? { unpin: true as const } : {}),
	};
	if (signer) Object.assign(ordered, signPinDual(signer, ordered));
	return ordered;
}

/** The pin message's JSON text; throws over MessagingService's 1 KiB limit. */
export function encodePinMessage(message: PinMessage): string {
	const text = JSON.stringify(message);
	const size = new TextEncoder().encode(text).length;
	if (size > MESSAGE_LIMIT) throw new Error(`the pin message is ${size} bytes, over MessagingService's ${MESSAGE_LIMIT}-byte limit (list fewer servers, or use --pct)`);
	return text;
}

/** The rekey hint's text. */
export function encodeRekeyMessage(t = Date.now()): string {
	return JSON.stringify({ t });
}

/** The JSON text sent to MessagingService; throws when it is over the 1 KiB limit. */
export function encodeDeployMessage(message: DeployMessage): string {
	const text = JSON.stringify(message);
	const size = new TextEncoder().encode(text).length;
	if (size > MESSAGE_LIMIT) throw new Error(`the deploy message is ${size} bytes, over MessagingService's ${MESSAGE_LIMIT}-byte limit`);
	return text;
}
