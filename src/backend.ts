/**
 * The TypeTorch backend (`@typetorch/backend`, plans/21): one server for fleet status, analytics, error logs, the owner
 * list and the explorer. Its address is typetorch.json `backend.url`; its two secrets live in the game repo's `.env`:
 *
 *   TYPETORCH_API_KEY      the GAME key, the backend's "fleet key" (role fleet; TYPETORCH_FLEET_KEY is an alias), write-only. Game servers
 *                          post heartbeats, events and errors with it (it sits in
 *                          the signed settings record, readable by every server script); the CLI posts alerts with it
 *                          (POST /v1/fleet/alert: auto_rollback, server_stuck).
 *   TYPETORCH_ADMIN_TOKEN  the admin key: reads (servers, reports, alerts) and the owner sync (PUT /v1/access). It
 *                          never leaves this PC: refused in the settings record.
 *
 * CLI 0.8 names, read for one release with a warning: TYPETORCH_FLEET_TOKEN (the admin token), TYPETORCH_FLEET_INGEST_TOKEN
 * (the game key). CLI 0.8 also read TYPETORCH_API_KEY as the Roblox Open Cloud key, so a value that still looks like one
 * (the same as an Open Cloud key variable, or set next to a different TYPETORCH_FLEET_INGEST_TOKEN in an old layout) is
 * never used as the game key: it would be sent to the backend and signed into the record every game script can read.
 *
 * The owner sync (plans/21 E): after every settings write the CLI sends the signed record's owners to the backend,
 * `PUT /v1/access { seq, owners }` with the admin token; the backend gives them the admin role as backend users (and
 * takes it from owners dropped from the list). A failed PUT is a warning,
 * never a failed settings write. `typetorch doctor` compares `GET /v1/access` with the signed record.
 *
 * Nothing here prints or returns a secret's value.
 */
import type { Project } from "./config.ts";
import { ADMIN_TOKEN_VAR, API_KEY_VARS, BACKEND_KEY_VAR, FLEET_KEY_VAR, JOB_KEY_VARS, LEGACY_BACKEND_VARS, registerSecret, settings, type Settings } from "./env.ts";
import { fleetNetworkHint, safeText, shortBody } from "./httphints.ts";
import { warn } from "./log.ts";
import type { AccessLists, SettingsBody } from "./settings.ts";

export const OWNERS_MAX = 200;

export interface Credential {
	value: string;
	/** The variable it was read from (an old name when `legacy`). */
	name: string;
	/** "environment" or the env file path. */
	source: string;
	/** Read under a CLI 0.8 name. */
	legacy?: boolean;
}

export interface BackendCredentials {
	/** TYPETORCH_API_KEY (or its alias TYPETORCH_FLEET_KEY): the game key, the backend's "fleet key" (write-only). */
	key?: Credential;
	/** TYPETORCH_ADMIN_TOKEN: the admin token. */
	admin?: Credential;
	/** Old names in use and ignored values, one line each (names only). */
	notes: string[];
	/** Why TYPETORCH_API_KEY isn't used although it is set (it may still be a Roblox key). */
	refused?: string;
}

const legacyName = (target: string) => Object.keys(LEGACY_BACKEND_VARS).find((name) => LEGACY_BACKEND_VARS[name] === target)!;
const OLD_KEY = legacyName(BACKEND_KEY_VAR);
const OLD_ADMIN = legacyName(ADMIN_TOKEN_VAR);

/** The backend's two secrets from the environment and the game repo's .env (see the module comment). */
export function backendCredentials(config: Settings = settings()): BackendCredentials {
	const notes: string[] = [];
	const credential = (name: string, legacy = false): Credential | undefined => {
		const found = config.get(name);
		if (!found) return undefined;
		registerSecret(found.value);
		return { value: found.value, name, source: found.source, ...(legacy ? { legacy: true } : {}) };
	};
	const key = credential(BACKEND_KEY_VAR);
	const alias = credential(FLEET_KEY_VAR);
	const oldKey = credential(OLD_KEY, true);
	const admin = credential(ADMIN_TOKEN_VAR);
	const oldAdmin = credential(OLD_ADMIN, true);
	const result: BackendCredentials = { notes };

	// The admin token: the new name, else the old one.
	if (admin) {
		result.admin = admin;
		if (oldAdmin) notes.push(oldAdmin.value === admin.value ? `${OLD_ADMIN} is the old name of ${ADMIN_TOKEN_VAR}: delete it` : `${OLD_ADMIN} is ignored (${ADMIN_TOKEN_VAR} is set): delete it`);
	} else if (oldAdmin) {
		result.admin = oldAdmin;
		notes.push(`${OLD_ADMIN} is now ${ADMIN_TOKEN_VAR}: rename it in ${oldAdmin.source === "environment" ? "your environment" : oldAdmin.source} (read under the old name until the next release)`);
	}

	// The game key. TYPETORCH_API_KEY was the Roblox Open Cloud key until CLI 0.8: never use one that still looks like it.
	// TYPETORCH_FLEET_KEY (backend plans/38) is the same key's newer name: either one, never two different values.
	const sameAsRoblox = (value: string) => [...API_KEY_VARS, ...Object.values(JOB_KEY_VARS)].find((name) => config.get(name)?.value === value);
	const twoValues = Boolean(key && alias && key.value !== alias.value);
	if (twoValues) {
		result.refused = `${BACKEND_KEY_VAR} and ${FLEET_KEY_VAR} are two names of one key (the backend's fleet key) and hold different values: keep one`;
	} else if (key) {
		const roblox = sameAsRoblox(key.value);
		if (roblox) {
			result.refused = `${BACKEND_KEY_VAR} has the same value as ${roblox}: since CLI 0.9 ${BACKEND_KEY_VAR} is the TypeTorch backend's game key, never a Roblox key. Put the backend's key there (or delete ${BACKEND_KEY_VAR})`;
		} else if (oldKey && oldKey.value !== key.value && !admin) {
			// The CLI 0.8 layout: TYPETORCH_API_KEY = Open Cloud, TYPETORCH_FLEET_INGEST_TOKEN = the backend's write key.
			result.refused = `${BACKEND_KEY_VAR} and ${OLD_KEY} are both set, with different values: that is the CLI 0.8 layout, where ${BACKEND_KEY_VAR} was the Roblox Open Cloud key. Rename ${BACKEND_KEY_VAR} to OPENCLOUD_API_KEY and ${OLD_KEY} to ${BACKEND_KEY_VAR}`;
		} else if (!admin && !oldAdmin && !alias && !config.first([...API_KEY_VARS, ...Object.values(JOB_KEY_VARS)])) {
			result.refused = `${BACKEND_KEY_VAR} is set, but no Open Cloud key and no ${ADMIN_TOKEN_VAR} are: in CLI 0.8 ${BACKEND_KEY_VAR} was the Roblox Open Cloud key. If it is one, rename it to OPENCLOUD_API_KEY; if it is the backend's game key, set ${ADMIN_TOKEN_VAR} next to it`;
		} else {
			result.key = key;
			if (alias) notes.push(`${FLEET_KEY_VAR} and ${BACKEND_KEY_VAR} hold the same key under two names: keep one`);
			if (oldKey) notes.push(oldKey.value === key.value ? `${OLD_KEY} is the old name of ${BACKEND_KEY_VAR}: delete it` : `${OLD_KEY} is ignored (${BACKEND_KEY_VAR} is set): delete it`);
		}
	} else if (alias) {
		const roblox = sameAsRoblox(alias.value);
		if (roblox) result.refused = `${FLEET_KEY_VAR} has the same value as ${roblox}: ${FLEET_KEY_VAR} is the TypeTorch backend's fleet key, never a Roblox key. Put the backend's key there (or delete ${FLEET_KEY_VAR})`;
		else {
			result.key = alias;
			if (oldKey) notes.push(oldKey.value === alias.value ? `${OLD_KEY} is the old name of ${FLEET_KEY_VAR}: delete it` : `${OLD_KEY} is ignored (${FLEET_KEY_VAR} is set): delete it`);
		}
	}
	if (!result.key && oldKey && !twoValues) {
		result.key = oldKey;
		notes.push(`${OLD_KEY} is now ${BACKEND_KEY_VAR} (the backend's game key): rename it in ${oldKey.source === "environment" ? "your environment" : oldKey.source} (read under the old name until the next release)`);
	}
	if (result.key && result.admin && result.key.value === result.admin.value) {
		notes.push(`${result.key.name} and ${result.admin.name} hold the same value: they must differ (the game key sits in every game server, the admin token must not)`);
	}
	return result;
}

const warned = new Set<string>();

/** backendCredentials, printing each note (and a refusal) once per run. */
export function backendCredentialsWarned(config: Settings = settings()): BackendCredentials {
	const creds = backendCredentials(config);
	for (const line of [...creds.notes, ...(creds.refused ? [creds.refused] : [])]) {
		if (warned.has(line)) continue;
		warned.add(line);
		warn(line);
	}
	return creds;
}

/** typetorch.json `backend.url` (CLI 0.8: `fleet.url`, mapped by config.ts). */
export function backendUrl(proj: Pick<Project, "config">): string | undefined {
	return proj.config.backend?.url;
}

// Owners and the access list ------------------------------------------------------------------------------------------

/** The owners in a signed access list (UserIds, sorted), as the backend stores them. */
export function ownersOf(access: AccessLists | undefined): number[] {
	const ids = Object.entries(access?.members ?? {})
		.filter(([, role]) => role === "owner")
		.map(([id]) => Number(id))
		.filter((id) => Number.isSafeInteger(id) && id > 0);
	return [...new Set(ids)].sort((a, b) => a - b);
}

export class BackendError extends Error {
	override name = "BackendError";
	constructor(
		message: string,
		readonly status = 0,
		readonly body?: Record<string, unknown>,
	) {
		super(message);
	}
}

export interface BackendRequestOptions {
	url: string;
	adminToken: string;
	fetch?: typeof fetch;
	timeoutMs?: number;
	/** Ends the request early (Ctrl+C in a --watch loop), on top of the timeout. */
	signal?: AbortSignal;
}

/** One admin call (the admin token as a bearer, no redirects, the timeout). 401/403 and 3xx throw; other statuses return. */
export async function adminRequest(options: BackendRequestOptions, method: "GET" | "PUT" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown, maxText = 4000): Promise<{ status: number; json?: Record<string, unknown>; text: string }> {
	const base = options.url.replace(/\/+$/, "");
	const host = new URL(base).host;
	let response: Response;
	try {
		response = await (options.fetch ?? fetch)(`${base}${path}`, {
			method,
			headers: { accept: "application/json", authorization: `Bearer ${options.adminToken}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			// A redirect would carry the admin token to wherever it points.
			redirect: "manual",
			signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 10_000)]) : AbortSignal.timeout(options.timeoutMs ?? 10_000),
		});
	} catch (error) {
		if ((error as Error).name === "TimeoutError") throw new BackendError(`the backend at ${host} didn't answer within ${Math.round((options.timeoutMs ?? 10_000) / 1000)} s`);
		throw new BackendError(fleetNetworkHint(error as Error, host) ?? `the backend at ${host} didn't answer: ${(error as Error).message}`);
	}
	const text = (await response.text()).slice(0, maxText);
	let json: Record<string, unknown> | undefined;
	try {
		const parsed = JSON.parse(text) as unknown;
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
	} catch {}
	if (response.status >= 300 && response.status < 400) throw new BackendError(`the backend at ${host} redirects (${response.status}): use the final address in typetorch.json backend.url`, response.status);
	// A 403 that says why ("you can't give permissions you don't hold", a setting that needs another permission) is a
	// refused request, not necessarily a wrong token: show the backend's reason and the permission it names.
	if (response.status === 403 && typeof json?.error === "string") {
		const needed = typeof json.permission === "string" ? json.permission : typeof json.need === "string" ? json.need : undefined;
		const need = needed !== undefined ? ` (needs ${safeText(needed).slice(0, 40)}: ${ADMIN_TOKEN_VAR} isn't the admin key, or its roles don't give that)` : "";
		throw new BackendError(`the backend refused this (403): ${safeText(json.error).slice(0, 300)}${need}`, 403, json);
	}
	if (response.status === 401 || response.status === 403) throw new BackendError(`the backend refused the admin token (${response.status}): ${ADMIN_TOKEN_VAR} must be the backend's admin token`, response.status, json);
	return { status: response.status, json, text };
}

export interface AccessListCopy {
	seq: number | null;
	owners: number[];
	updatedAt: string | null;
}

/** GET /v1/access (admin): the owners the backend last got (and the settings seq they came with). */
export async function getAccessList(options: BackendRequestOptions): Promise<AccessListCopy> {
	const reply = await adminRequest(options, "GET", "/v1/access");
	if (reply.status !== 200 || !reply.json) throw new BackendError(`GET /v1/access answered ${reply.status} ${shortBody(reply.text)}`, reply.status, reply.json);
	const { seq, owners, updatedAt } = reply.json;
	return {
		seq: typeof seq === "number" ? seq : null,
		owners: Array.isArray(owners) ? owners.filter((o): o is number => typeof o === "number").sort((a, b) => a - b) : [],
		updatedAt: typeof updatedAt === "string" ? updatedAt : null,
	};
}

export interface SqlResult {
	/** Column names, in order. */
	columns: string[];
	rows: unknown[][];
	truncated: boolean;
}

/** POST /v1/sql (admin): one read-only SELECT over the backend's `events` and `recordings` views. */
export async function adminSql(options: BackendRequestOptions, sql: string, limit?: number): Promise<SqlResult> {
	const reply = await adminRequest(options, "POST", "/v1/sql", { sql, ...(limit ? { limit } : {}) }, 1_000_000);
	if (reply.status !== 200 || !reply.json) {
		const error = typeof reply.json?.error === "string" ? reply.json.error : shortBody(reply.text);
		throw new BackendError(`POST /v1/sql answered ${reply.status} ${error}`, reply.status, reply.json);
	}
	const columns = Array.isArray(reply.json.columns) ? reply.json.columns.map((column) => String((column as { name?: unknown })?.name ?? column)) : [];
	const rows = Array.isArray(reply.json.rows) ? reply.json.rows.filter((row): row is unknown[] => Array.isArray(row)) : [];
	return { columns, rows, truncated: reply.json.truncated === true };
}

export type OwnerSync =
	| { state: "updated" | "same"; seq: number; owners: number; sessionsEnded: number }
	| { state: "conflict"; seq: number; backendSeq: number | null; message: string }
	| { state: "failed"; seq: number; message: string }
	| { state: "skipped"; reason: string };

/**
 * PUT /v1/access { seq, owners } with the admin token. 200 = stored (or the same seq and list again), 409 = the backend
 * holds a newer seq (or this seq with another list), 400 = a bad body. Never throws: the outcome is returned.
 */
export async function putAccessList(options: BackendRequestOptions & { seq: number; owners: number[] }): Promise<OwnerSync> {
	const { seq } = options;
	if (!Number.isSafeInteger(seq) || seq < 0) return { state: "failed", seq, message: `seq ${seq} isn't a whole number >= 0` };
	if (options.owners.length > OWNERS_MAX) return { state: "failed", seq, message: `${options.owners.length} owners; the backend keeps at most ${OWNERS_MAX}` };
	try {
		const reply = await adminRequest(options, "PUT", "/v1/access", { seq, owners: options.owners });
		if (reply.status === 200 && reply.json) {
			const ended = typeof reply.json.sessionsEnded === "number" ? reply.json.sessionsEnded : 0;
			return { state: reply.json.changed === false ? "same" : "updated", seq, owners: options.owners.length, sessionsEnded: ended };
		}
		const error = shortBody(reply.text);
		if (reply.status === 409) {
			const backendSeq = typeof reply.json?.seq === "number" ? reply.json.seq : null;
			return { state: "conflict", seq, backendSeq, message: error };
		}
		return { state: "failed", seq, message: `PUT /v1/access answered ${reply.status}: ${error}` };
	} catch (error) {
		return { state: "failed", seq, message: (error as Error).message };
	}
}

/**
 * After a settings write: the signed record's owners to the backend (PUT /v1/access, deprecated there but kept), which
 * gives owners new to the list the admin role as backend users and takes it from owners dropped from it. `url`: typetorch.json backend.url, else the record's backend.url. Skipped (with the reason) when
 * there is no backend or no admin token. Never throws.
 */
export async function syncOwnerList(input: { proj: Pick<Project, "config">; seq: number | undefined; body: SettingsBody | undefined; fetch?: typeof fetch; config?: Settings }): Promise<OwnerSync> {
	const url = backendUrl(input.proj) ?? input.body?.backend?.url;
	if (!url) return { state: "skipped", reason: "no backend (typetorch.json backend.url)" };
	if (input.seq === undefined) return { state: "skipped", reason: "no settings record" };
	const admin = backendCredentialsWarned(input.config).admin;
	if (!admin) return { state: "skipped", reason: `no ${ADMIN_TOKEN_VAR} in the environment or the game repo's .env` };
	return putAccessList({ url, adminToken: admin.value, seq: input.seq, owners: ownersOf(input.body?.access), fetch: input.fetch });
}

/** One line about an owner-list sync (for reportChange and access push), or undefined when there is nothing to say. */
export function describeOwnerSync(sync: OwnerSync): { level: "info" | "warn"; text: string } | undefined {
	switch (sync.state) {
		case "updated":
			return { level: "info", text: `backend users: the record's ${sync.owners} owner${sync.owners === 1 ? "" : "s"} sent with settings #${sync.seq} (they get the admin role)${sync.sessionsEnded ? ` (${sync.sessionsEnded} explorer session${sync.sessionsEnded === 1 ? "" : "s"} ended)` : ""}` };
		case "same":
			return { level: "info", text: `backend users: the record's owners were already sent with settings #${sync.seq}` };
		case "conflict":
			return { level: "warn", text: `the backend refused the record's owners for settings #${sync.seq} (${sync.message}${sync.backendSeq !== null ? `; it holds #${sync.backendSeq}` : ""}): another machine wrote newer settings, or the backend's copy is ahead; run \`typetorch access push\` again after the next settings write` };
		case "failed":
			return { level: "warn", text: `the record's owners weren't sent to the backend (${sync.message}); the settings record is written. Run \`typetorch access push\` once the backend answers` };
		case "skipped":
			return sync.reason.startsWith("no backend") ? undefined : { level: "info", text: `the record's owners weren't sent to the backend: ${sync.reason}` };
	}
}

// Trusting a browser (`backend bless`) -------------------------------------------------------------------------------

/** What `backend bless` signs; the backend checks the same string (typetorch/backend devices.ts). */
export function blessMessage(fingerprint: string, challenge: string): string {
	return `typetorch-bless-v1\n${fingerprint}\n${challenge}`;
}

/**
 * The signing keys a blessing link may be signed with, on the backend (GET, then PUT /v1/access/keys with the admin
 * token when they differ). Returns whether they changed. A 404 means the backend has the typetorch.dev login off.
 */
export async function syncBlessKeys(options: BackendRequestOptions, keys: string[]): Promise<boolean> {
	const current = await adminRequest(options, "GET", "/v1/access/keys");
	if (current.status === 404) throw new BackendError("the backend has no trusted-browser support (TYPETORCH_CENTRAL_LOGIN is off, or it predates it)", 404);
	if (current.status !== 200) throw new BackendError(`GET /v1/access/keys answered ${current.status} ${shortBody(current.text)}`, current.status, current.json);
	const have = Array.isArray(current.json?.keys) ? (current.json!.keys as unknown[]).filter((k): k is string => typeof k === "string") : [];
	if (have.length === keys.length && keys.every((k) => have.includes(k))) return false;
	const reply = await adminRequest(options, "PUT", "/v1/access/keys", { keys });
	if (reply.status !== 200) throw new BackendError(`PUT /v1/access/keys answered ${reply.status} ${shortBody(reply.text)}`, reply.status, reply.json);
	return true;
}

/** GET /auth/bless/challenge (no credentials): a one-time challenge and the backend's fingerprint. */
export async function blessChallenge(url: string, fetcher: typeof fetch = fetch): Promise<{ challenge: string; fingerprint: string; expiresIn: number }> {
	const base = url.replace(/\/+$/, "");
	const response = await fetcher(`${base}/auth/bless/challenge`, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
	const text = await response.text();
	let json: Record<string, unknown> = {};
	try {
		json = JSON.parse(text) as Record<string, unknown>;
	} catch {}
	if (response.status !== 200 || typeof json.challenge !== "string" || typeof json.fingerprint !== "string") {
		throw new BackendError(`GET /auth/bless/challenge answered ${response.status} ${shortBody(text)}`, response.status, json);
	}
	return { challenge: json.challenge, fingerprint: json.fingerprint, expiresIn: typeof json.expires_in === "number" ? json.expires_in : 300 };
}

// Runtime settings and experience notifications (plans/29) -------------------------------------------------------------

/** The backend's error text from a reply (its `error` field, else a short body). Never a request value. */
function replyError(reply: { json?: Record<string, unknown>; text: string }): string {
	return typeof reply.json?.error === "string" ? reply.json.error : shortBody(reply.text);
}

/** One admin call that must answer 200 with a JSON object (else a BackendError naming the route and the status). */
async function adminJson(options: BackendRequestOptions, method: "GET" | "PUT" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<Record<string, unknown>> {
	const reply = await adminRequest(options, method, path, body, 200_000);
	if (reply.status === 404 && !reply.json?.error) throw new BackendError(`${method} ${path} answered 404: the backend predates this route (update it)`, 404, reply.json);
	if (reply.status !== 200 || !reply.json) throw new BackendError(`${method} ${path} answered ${reply.status}: ${replyError(reply)}`, reply.status, reply.json);
	return reply.json;
}

export interface RuntimeSettingsChange {
	/** The keys the backend changed (empty: they already held these values). */
	changed: string[];
}

/**
 * PATCH /v1/admin/settings { key: value | null } (admin): the backend's runtime settings (its Settings page), checked,
 * audited and applied at once. null = back to the environment's value.
 */
export async function patchRuntimeSettings(options: BackendRequestOptions, changes: Record<string, unknown>): Promise<RuntimeSettingsChange> {
	const json = await adminJson(options, "PATCH", "/v1/admin/settings", changes);
	return { changed: Array.isArray(json.changed) ? json.changed.filter((k): k is string => typeof k === "string") : [] };
}

/** GET /v1/notify/config (admin): the pushed notifications config. */
export async function notifyGetConfig(options: BackendRequestOptions): Promise<{ config: unknown; updatedAt: string | null; by: string | null }> {
	const json = await adminJson(options, "GET", "/v1/notify/config");
	return { config: json.config ?? null, updatedAt: typeof json.updatedAt === "string" ? json.updatedAt : null, by: typeof json.by === "string" ? json.by : null };
}

/** PUT /v1/notify/config (admin): typetorch.json `notifications`, as-is; the backend validates (authoritative) and audits. */
export async function notifyPutConfig(options: BackendRequestOptions, config: unknown): Promise<Record<string, unknown>> {
	return adminJson(options, "PUT", "/v1/notify/config", config);
}

export interface NotifyKindStatus {
	kind: string;
	enabled: boolean;
	template: boolean;
	pending: number;
	/** Set when the backend stopped the kind on its own (S1b: Roblox answered 404 for its template). */
	halted?: string;
}

export interface NotifyStatus {
	enabled: boolean;
	dryRun: boolean;
	rate: number | null;
	clock: string | null;
	keys: { current: boolean; previous: boolean; since: number | null };
	kinds: NotifyKindStatus[];
	queue: { pending: number; due1h: number; sending: number };
	bucket: { rate: number | null; tokens: number | null; last429At: string | number | null };
	sends24h: { sent: number; failed: number; dry: number };
	/**
	 * All sending halted by the backend (e.g. "auth": Roblox answered 401/403 for the Open Cloud key). Read from a
	 * top-level `halted` string, an object with `why`, or a `halted` list entry without a kind.
	 */
	halted?: string;
	/** The reply as sent (for --json). */
	raw: Record<string, unknown>;
}

/** GET /v1/notify/status (admin). Missing fields read as 0 / false / null, never invented. */
export async function notifyStatus(options: BackendRequestOptions): Promise<NotifyStatus> {
	const json = await adminJson(options, "GET", "/v1/notify/status");
	const obj = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
	const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
	const numOrNull = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
	const keys = obj(json.keys);
	const queue = obj(json.queue);
	const bucket = obj(json.bucket);
	const sends = obj(json.sends24h);
	const kinds = (Array.isArray(json.kinds) ? json.kinds : []).map(obj).map(
		(kind): NotifyKindStatus => ({
			kind: String(kind.kind ?? "?"),
			enabled: kind.enabled !== false,
			template: kind.template === true,
			pending: num(kind.pending),
			...(typeof kind.halted === "string" && kind.halted ? { halted: kind.halted } : kind.halted === true ? { halted: "halted" } : {}),
		}),
	);
	let halted: string | undefined;
	if (typeof json.halted === "string" && json.halted) halted = json.halted;
	else if (obj(json.halted).why !== undefined && obj(json.halted).kind === undefined) halted = String(obj(json.halted).why);
	else if (Array.isArray(json.halted)) {
		const all = json.halted.map(obj).find((h) => h.kind === undefined || h.kind === null || h.kind === "*");
		if (all) halted = String(all.why ?? "halted");
	}
	return {
		...(halted ? { halted } : {}),
		enabled: json.enabled !== false,
		dryRun: json.dryRun === true,
		rate: numOrNull(json.rate),
		clock: typeof json.clock === "string" ? json.clock : null,
		keys: { current: keys.current === true, previous: keys.previous === true, since: numOrNull(keys.since) },
		kinds,
		queue: { pending: num(queue.pending), due1h: num(queue.due1h), sending: num(queue.sending) },
		bucket: { rate: numOrNull(bucket.rate), tokens: numOrNull(bucket.tokens), last429At: typeof bucket.last429At === "string" || typeof bucket.last429At === "number" ? bucket.last429At : null },
		sends24h: { sent: num(sends.sent), failed: num(sends.failed), dry: num(sends.dry) },
		raw: json,
	};
}

/** PUT /v1/notify/keys { current, previous?, since } (admin). The backend stores them and never returns them. */
export async function notifyPutKeys(options: BackendRequestOptions, keys: { current: string; previous?: string; since: number }): Promise<void> {
	await adminJson(options, "PUT", "/v1/notify/keys", { current: keys.current, ...(keys.previous !== undefined ? { previous: keys.previous } : {}), since: keys.since });
}

export type NotifySendResult = { nid: string; status: string } | { skipped: string };

function sendResult(json: Record<string, unknown>, route: string): NotifySendResult {
	if (typeof json.skipped === "string") return { skipped: json.skipped };
	if (typeof json.nid === "string") return { nid: json.nid, status: typeof json.status === "string" ? json.status : "?" };
	throw new BackendError(`${route} answered 200 without nid or skipped`, 200, json);
}

/** POST /v1/notify/test { userId, kind, params?, data? } (admin): one send now, bypassing the caps, marked `test`. */
export async function notifyTest(options: BackendRequestOptions, input: { userId: number; kind: string; params?: Record<string, string>; data?: string }): Promise<NotifySendResult> {
	return sendResult(await adminJson(options, "POST", "/v1/notify/test", input), "POST /v1/notify/test");
}

/** POST /v1/notify/send { userId, template, params?, data? } (admin): kind `custom`; respects the 1 / day and mutes. */
export async function notifySend(options: BackendRequestOptions, input: { userId: number; template: string; params?: Record<string, string>; data?: string }): Promise<NotifySendResult> {
	return sendResult(await adminJson(options, "POST", "/v1/notify/send", input), "POST /v1/notify/send");
}

// API keys in roles (plans/31, typetorch/backend#93) ---------------------------------------------------------------------

/** The key roles of an older backend (plans/31 only, before roles): one per key. */
export const API_KEY_ROLES = ["game", "lookup", "support", "analyst", "admin"] as const;
export type ApiKeyRole = (typeof API_KEY_ROLES)[number];
/** Each older key role and the built-in role it is now; `game` is the fleet role. */
export const LEGACY_ROLE: Readonly<Record<ApiKeyRole, string>> = { game: "fleet", lookup: "lookup", support: "support", analyst: "analyst", admin: "admin" };
/** The older backend's key role that means exactly these roles (it takes one `role` per key). */
export function legacyRoleFor(roles: readonly string[]): ApiKeyRole | undefined {
	if (roles.length !== 1) return undefined;
	return API_KEY_ROLES.find((role) => LEGACY_ROLE[role] === roles[0]);
}

/** A backend before roles and users (typetorch/backend#93). */
export const OLDER_BACKEND = "this backend is older: it has no roles and users yet (typetorch/backend#93); update it";

export interface CreatedApiKey {
	id: string;
	/** The whole key (`ttk_<id>_<secret>`): shown once, registered with the scrubber the moment it arrives. */
	key: string;
	name: string;
	/** Its roles (an older backend: the key role's role, game = fleet). */
	roles: string[];
	/** What it may do (an older backend: its scopes). */
	permissions: string[];
	/** DEPRECATED, kept in --json for scripts written for CLI 0.19: the backend's older key role and scopes. */
	role: string;
	scopes: string[];
	createdAt: string | number | null;
	expiresAt: string | number | null;
}

export interface ApiKeyInfo {
	id: string;
	name: string;
	/** Its roles; from an older backend, the key role's role (`rolesFromLegacy`). */
	roles: string[];
	rolesFromLegacy: boolean;
	permissions: string[];
	/** DEPRECATED, kept in --json for scripts written for CLI 0.19: the backend's older key role and scopes. */
	role: string;
	scopes: string[];
	createdAt: string | number | null;
	createdBy: string | null;
	expiresAt: string | number | null;
	lastUsedAt: string | number | null;
	revokedAt: string | number | null;
	builtIn: boolean;
	/** A built-in key in plain words (the backend's own line). */
	about?: string;
}

const stamp = (value: unknown): string | number | null => (typeof value === "string" || typeof value === "number" ? value : null);
/** Server strings (names, roles, permissions) cleaned for the terminal. */
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").map((v) => safeText(v).slice(0, 80)) : []);
const rolesOf = (json: Record<string, unknown>): { roles: string[]; fromLegacy: boolean } => {
	if (Array.isArray(json.roles)) return { roles: strings(json.roles), fromLegacy: false };
	const role = typeof json.role === "string" ? json.role : undefined;
	return { roles: role && Object.hasOwn(LEGACY_ROLE, role) ? [LEGACY_ROLE[role as ApiKeyRole]] : [], fromLegacy: true };
};
/** `permissions`, or an older backend's `scopes` (the same thing). */
const permissionsOf = (json: Record<string, unknown>): string[] => (Array.isArray(json.permissions) ? strings(json.permissions) : strings(json.scopes));

/** True when GET /v1/admin/roles answers 404 { error: "not found" }: a backend before roles (or very old). */
async function predatesRoles(options: BackendRequestOptions): Promise<boolean> {
	try {
		const reply = await adminRequest(options, "GET", "/v1/admin/roles");
		return reply.status === 404 && (reply.json?.error === undefined || reply.json.error === "not found");
	} catch {
		return false;
	}
}

/**
 * POST /v1/admin/keys { name, roles, expiresDays? } (access:manage) -> 201 with the key, once. `roles` and the older
 * single `role` are never sent together. Only when the backend refuses that with a 400 (no key in the reply: nothing was
 * made) and GET /v1/admin/roles answers 404 (an older backend, plans/31 only) is it sent again as { name, role } with the
 * one older key role that means the same roles (fleet = game); any other set gets OLDER_BACKEND and no key. Never sent
 * again after a 2xx, a 5xx or a timeout (a key may exist). The key is registered with the scrubber before anything else
 * is done with the reply, and no error built here ever quotes a successful reply's body.
 */
export async function createApiKey(options: BackendRequestOptions, input: { name: string; roles: string[]; expiresDays?: number }): Promise<CreatedApiKey> {
	const expires = input.expiresDays !== undefined ? { expiresDays: input.expiresDays } : {};
	let legacy: ApiKeyRole | undefined;
	let reply = await adminRequest(options, "POST", "/v1/admin/keys", { name: input.name, roles: input.roles, ...expires });
	let key = typeof reply.json?.key === "string" ? reply.json.key : undefined;
	if (key) registerSecret(key);
	if (reply.status === 400 && !key && (await predatesRoles(options))) {
		legacy = legacyRoleFor(input.roles);
		if (!legacy) {
			throw new BackendError(`${OLDER_BACKEND}. It makes keys with one of the roles ${API_KEY_ROLES.map((r) => LEGACY_ROLE[r]).join(", ")} only (one per key). No key was made`, 400);
		}
		reply = await adminRequest(options, "POST", "/v1/admin/keys", { name: input.name, role: legacy, ...expires });
		key = typeof reply.json?.key === "string" ? reply.json.key : undefined;
		if (key) registerSecret(key);
	}
	if (reply.status === 200 || reply.status === 201) {
		const json = reply.json ?? {};
		if (!key || typeof json.id !== "string") throw new BackendError(`POST /v1/admin/keys answered ${reply.status} without an id and a key (the backend is older or broken); if a key was made, revoke it with \`typetorch apikeys list\` / \`apikeys revoke\``, reply.status);
		const roles = rolesOf(json).roles;
		return { id: json.id, key, name: typeof json.name === "string" ? safeText(json.name).slice(0, 80) : input.name, roles: roles.length ? roles : input.roles, permissions: permissionsOf(json), role: typeof json.role === "string" ? safeText(json.role).slice(0, 40) : (legacy ?? ""), scopes: Array.isArray(json.scopes) ? strings(json.scopes) : permissionsOf(json), createdAt: stamp(json.createdAt), expiresAt: stamp(json.expiresAt) };
	}
	if (reply.status === 404 && !reply.json?.error) throw new BackendError("POST /v1/admin/keys answered 404: the backend predates API keys (update it)", 404);
	throw new BackendError(`POST /v1/admin/keys answered ${reply.status}: ${key ? "(reply hidden)" : replyError(reply)}`, reply.status);
}

/** GET /v1/admin/keys[?all=1] (access:manage): the keys (no hash, no secret), built-in env keys included. */
export async function listApiKeys(options: BackendRequestOptions, all = false): Promise<ApiKeyInfo[]> {
	const json = await adminJson(options, "GET", `/v1/admin/keys${all ? "?all=1" : ""}`);
	const keys = Array.isArray(json.keys) ? json.keys : [];
	return keys
		.filter((k): k is Record<string, unknown> => typeof k === "object" && k !== null && !Array.isArray(k))
		.map((k) => {
			const { roles, fromLegacy } = rolesOf(k);
			return {
				id: safeText(String(k.id ?? "?")).slice(0, 40),
				name: typeof k.name === "string" ? safeText(k.name).slice(0, 80) : "",
				roles,
				rolesFromLegacy: fromLegacy,
				permissions: permissionsOf(k),
				role: typeof k.role === "string" ? safeText(k.role).slice(0, 40) : "",
				scopes: Array.isArray(k.scopes) ? strings(k.scopes) : permissionsOf(k),
				createdAt: stamp(k.createdAt),
				createdBy: typeof k.createdBy === "string" ? safeText(k.createdBy).slice(0, 80) : null,
				expiresAt: stamp(k.expiresAt),
				lastUsedAt: stamp(k.lastUsedAt),
				revokedAt: stamp(k.revokedAt),
				builtIn: k.builtIn === true,
				...(typeof k.about === "string" ? { about: safeText(k.about).slice(0, 300) } : {}),
			};
		});
}

/**
 * PATCH /v1/admin/keys/{id} { roles } (access:manage): a key's new roles; the key itself doesn't change. An older
 * backend answers 405 (DELETE only there).
 */
export async function updateApiKeyRoles(options: BackendRequestOptions, id: string, roles: string[]): Promise<{ id: string; roles: string[]; permissions: string[] }> {
	const reply = await adminRequest(options, "PATCH", `/v1/admin/keys/${encodeURIComponent(id)}`, { roles });
	if (reply.status === 405) throw new BackendError(`${OLDER_BACKEND}; there a key's role can't change: revoke it and create another`, 405);
	if (reply.status !== 200 || !reply.json) throw new BackendError(`PATCH /v1/admin/keys/${id} answered ${reply.status}: ${replyError(reply)}`, reply.status, reply.json);
	const key = typeof reply.json.key === "object" && reply.json.key !== null ? (reply.json.key as Record<string, unknown>) : {};
	return { id: typeof key.id === "string" ? key.id : id, roles: strings(key.roles), permissions: permissionsOf(key) };
}

/** DELETE /v1/admin/keys/{id} (access:manage) -> { ok, id, revokedAt }. */
export async function revokeApiKey(options: BackendRequestOptions, id: string): Promise<{ id: string; revokedAt: string | number | null }> {
	const json = await adminJson(options, "DELETE", `/v1/admin/keys/${encodeURIComponent(id)}`);
	return { id: typeof json.id === "string" ? json.id : id, revokedAt: stamp(json.revokedAt) };
}
