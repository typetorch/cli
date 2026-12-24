/**
 * The TypeTorch backend (`@typetorch/backend`, plans/21): one server for fleet status, analytics, error logs and the
 * explorer. Who may do what there is users, roles and API keys only. Its address is typetorch.json `backend.url`; the
 * CLI's two API keys live in the game repo's `.env`:
 *
 *   TYPETORCH_ADMIN_TOKEN  the API key the CLI calls the backend with (role admin): reads (servers, reports, alerts),
 *                          API keys, roles, users. On the server it is the first-start / recovery admin key. It never
 *                          leaves this PC: refused in the settings record.
 *   TYPETORCH_API_KEY      the fleet API key (role fleet, write-only). Game servers post heartbeats, events and errors
 *                          with it (it sits in the signed settings record, readable by every server script); the CLI
 *                          posts alerts with it (POST /v1/fleet/alert: auto_rollback, server_stuck). `backend setup`
 *                          creates it on the backend (POST /v1/admin/keys) and saves it here; nobody sets it by hand.
 *
 * A value in TYPETORCH_API_KEY that still looks like a Roblox key (the same as an Open Cloud key variable) is never
 * used: it would be sent to the backend and signed into the record every game script can read. Removed names
 * (env.ts REMOVED_VARS) set without their new name fail the command, naming the new one.
 *
 * `backend setup` adds typetorch.json's owners as backend users with the admin role, once (addOwnersOnce); after that
 * the backend's users are edited there (`typetorch users`), never synced from the record.
 *
 * Nothing here prints or returns a secret's value.
 */
import type { Project } from "./config.ts";
import { ADMIN_TOKEN_VAR, API_KEY_VARS, BACKEND_KEY_VAR, JOB_KEY_VARS, registerSecret, removedMessage, removedNames, settings, type Settings } from "./env.ts";
import { fleetNetworkHint, safeText, shortBody } from "./httphints.ts";
import { warn } from "./log.ts";
import type { AccessLists } from "./settings.ts";

export const OWNERS_MAX = 200;

export interface Credential {
	value: string;
	/** The variable it was read from. */
	name: string;
	/** "environment" or the env file path. */
	source: string;
}

export interface BackendCredentials {
	/** TYPETORCH_API_KEY: the fleet API key (role fleet, write-only). */
	key?: Credential;
	/** TYPETORCH_ADMIN_TOKEN: the API key the CLI calls the backend with (role admin). */
	admin?: Credential;
	/** Lines worth a warning (names only). */
	notes: string[];
	/** Why TYPETORCH_API_KEY isn't used although it is set (it may be a Roblox key). */
	refused?: string;
	/** Removed names set without their new one, one line each (env.ts REMOVED_VARS): the command needing it fails. */
	removed?: string[];
}

/** The backend's two API keys from the environment and the game repo's .env (see the module comment). */
export function backendCredentials(config: Settings = settings()): BackendCredentials {
	const notes: string[] = [];
	const credential = (name: string): Credential | undefined => {
		const found = config.get(name);
		if (!found) return undefined;
		registerSecret(found.value);
		return { value: found.value, name, source: found.source };
	};
	const key = credential(BACKEND_KEY_VAR);
	const admin = credential(ADMIN_TOKEN_VAR);
	const removed = removedNames(config, [BACKEND_KEY_VAR, ADMIN_TOKEN_VAR]).map((found) => {
		const source = config.get(found.name)!.source;
		return removedMessage(found, source === "environment" ? "your environment" : source);
	});
	const result: BackendCredentials = { notes, removed };
	if (admin) result.admin = admin;
	// TYPETORCH_API_KEY was the Roblox Open Cloud key until CLI 0.8: never use one that still looks like it.
	if (key) {
		const roblox = [...API_KEY_VARS, ...Object.values(JOB_KEY_VARS)].find((name) => config.get(name)?.value === key.value);
		if (roblox) result.refused = `${BACKEND_KEY_VAR} has the same value as ${roblox}: ${BACKEND_KEY_VAR} is the TypeTorch backend's fleet API key, never a Roblox key. Delete it (\`typetorch backend setup\` creates the fleet key and saves it there)`;
		else result.key = key;
	}
	if (result.key && result.admin && result.key.value === result.admin.value) {
		notes.push(`${result.key.name} and ${result.admin.name} hold the same value: they must differ (the fleet key sits in every game server, the admin key must not)`);
	}
	return result;
}

const warned = new Set<string>();

/**
 * backendCredentials, printing each note (and a refusal) once per run. A removed name set without its new one fails
 * here (every command that talks to the backend comes through this), naming the variable to use.
 */
export function backendCredentialsWarned(config: Settings = settings()): BackendCredentials {
	const creds = backendCredentials(config);
	if (creds.removed?.length) throw new Error(creds.removed.join("; "));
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

// Owners -------------------------------------------------------------------------------------------------------------

/** The owners in a signed access list (UserIds, sorted). */
export function ownersOf(access: AccessLists | undefined): number[] {
	const ids = Object.entries(access?.members ?? {})
		.filter(([, role]) => role === "owner")
		.map(([id]) => Number(id))
		.filter((id) => Number.isSafeInteger(id) && id > 0);
	return [...new Set(ids)].sort((a, b) => a - b);
}

/** typetorch.json's owners (members with the role owner): UserIds, sorted. `backend setup` adds them as backend users. */
export function configOwners(config: { members?: Record<string, string> }): number[] {
	return ownersOf({ members: config.members ?? {} } as AccessLists);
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

/** One admin call (the admin API key as a bearer, no redirects, the timeout). 401/403 and 3xx throw; other statuses return. */
export async function adminRequest(options: BackendRequestOptions, method: "GET" | "PUT" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown, maxText = 4000): Promise<{ status: number; json?: Record<string, unknown>; text: string }> {
	const base = options.url.replace(/\/+$/, "");
	const host = new URL(base).host;
	let response: Response;
	try {
		response = await (options.fetch ?? fetch)(`${base}${path}`, {
			method,
			headers: { accept: "application/json", authorization: `Bearer ${options.adminToken}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			// A redirect would carry the admin API key to wherever it points.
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
	if (response.status === 401 || response.status === 403) throw new BackendError(`the backend refused the admin API key (${response.status}): ${ADMIN_TOKEN_VAR} must be the backend's admin API key`, response.status, json);
	return { status: response.status, json, text };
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

/** What an older backend (before users and roles) did with PUT /v1/access: `backend setup`'s fallback only. */
export type OwnerSync =
	| { state: "updated" | "same"; seq: number; owners: number; sessionsEnded: number }
	| { state: "conflict"; seq: number; backendSeq: number | null; message: string }
	| { state: "failed"; seq: number; message: string };

/**
 * PUT /v1/access { seq, owners } with the admin key: only for a backend before users and roles (typetorch/backend#93),
 * where it is still how owners get in. A newer backend ignores it. Never throws: the outcome is returned.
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
	/**
	 * Roblox's opt-in check (asked before sends; fills the opt-in list). Scope "missing": the key lacks
	 * user.user-notification:read, so opt-in is learned from send answers (the 7-day mute), the old way. Null: an older backend.
	 */
	optinCheck: { on: boolean; scope: "ok" | "missing" | "unknown"; at: number | null; error: string | null } | null;
	/** Sends handed to Roblox with a scheduleTime. Null: an older backend. */
	scheduled: { pending: number; cancelQueue: number; off: { why: string; until: number } | null } | null;
	/** The last "new update" fan-outs a deploy made, newest first, with what a rollback cancelled. */
	releases: NotifyReleaseStatus[];
	/** The reply as sent (for --json). */
	raw: Record<string, unknown>;
}

export interface NotifyReleaseStatus {
	seq: number;
	kind: string;
	branch: string;
	artifact: string | null;
	deployKind: string;
	/** Unix ms. */
	at: number;
	intents: number;
	cancelledAt: number | null;
	cancelWhy: string | null;
	cancelledIntents: number;
	cancelledSends: number;
	cancelQueued: number;
	cancelFailed: number;
}

function optinCheckOf(o: Record<string, unknown>, numOrNull: (v: unknown) => number | null): NonNullable<NotifyStatus["optinCheck"]> {
	const scope = o.scope === "ok" || o.scope === "missing" ? o.scope : "unknown";
	return { on: o.on === true, scope, at: numOrNull(o.at), error: typeof o.error === "string" && o.error ? o.error : null };
}

function scheduledOf(
	o: Record<string, unknown>,
	num: (v: unknown) => number,
	numOrNull: (v: unknown) => number | null,
	obj: (v: unknown) => Record<string, unknown>,
): NonNullable<NotifyStatus["scheduled"]> {
	const off = o.off === null || o.off === undefined ? null : obj(o.off);
	const until = off ? numOrNull(off.until) : null;
	return { pending: num(o.pending), cancelQueue: num(o.cancelQueue), off: off && until !== null ? { why: String(off.why ?? "refused"), until } : null };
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
		optinCheck: json.optinCheck === undefined ? null : optinCheckOf(obj(json.optinCheck), numOrNull),
		scheduled: json.scheduled === undefined ? null : scheduledOf(obj(json.scheduled), num, numOrNull, obj),
		releases: (Array.isArray(json.releases) ? json.releases : []).map(obj).map(
			(r): NotifyReleaseStatus => ({
				seq: num(r.seq),
				kind: String(r.kind ?? "?"),
				branch: String(r.branch ?? "?"),
				artifact: typeof r.artifact === "string" ? r.artifact : null,
				deployKind: String(r.deployKind ?? "?"),
				at: num(r.at),
				intents: num(r.intents),
				cancelledAt: numOrNull(r.cancelledAt),
				cancelWhy: typeof r.cancelWhy === "string" ? r.cancelWhy : null,
				cancelledIntents: num(r.cancelledIntents),
				cancelledSends: num(r.cancelledSends),
				cancelQueued: num(r.cancelQueued),
				cancelFailed: num(r.cancelFailed),
			}),
		),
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
	/** The server variable this key was saved from (env:admin, env:fleet, ...). */
	origin?: string;
	/** A regenerated key's old value: the id of the key that replaced it (this one works until expiresAt). */
	replacedBy?: string;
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
export async function predatesRoles(options: BackendRequestOptions): Promise<boolean> {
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
				...(typeof k.origin === "string" ? { origin: safeText(k.origin).slice(0, 40) } : {}),
				...(typeof k.replacedBy === "string" ? { replacedBy: safeText(k.replacedBy).slice(0, 40) } : {}),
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

export interface RegeneratedApiKey extends CreatedApiKey {
	/** The old key and when its value stops (or stopped). */
	replaced: { id: string; name: string; stopsAt: string | number | null; origin?: string; env?: string };
	/** The backend's own line (the old key came from its environment). */
	note?: string;
}

/**
 * POST /v1/admin/keys/{id}/regenerate { keepOldHours? } (access:manage) -> 201 with a new key of the same name, roles and
 * expiry, once; the old value stops now, or keepOldHours from now. Sent once, never again: after a timeout, a 5xx or a
 * reply without a key one may exist, and the error says to look. The key is registered with the scrubber first, and no
 * error quotes a reply that has one.
 */
export async function regenerateApiKey(options: BackendRequestOptions, id: string, keepOldHours?: number): Promise<RegeneratedApiKey> {
	const path = `/v1/admin/keys/${encodeURIComponent(id)}/regenerate`;
	const check = "It may have been regenerated anyway: check `typetorch apikeys list` (a new id with the same name), and regenerate that one if its key was lost";
	let reply: Awaited<ReturnType<typeof adminRequest>>;
	try {
		reply = await adminRequest(options, "POST", path, keepOldHours === undefined ? {} : { keepOldHours }, 200_000);
	} catch (error) {
		if (error instanceof BackendError && error.status === 0) throw new BackendError(`${error.message}. ${check}`);
		throw error;
	}
	const json = reply.json ?? {};
	const key = typeof json.key === "string" ? json.key : undefined;
	if (key) registerSecret(key);
	if (reply.status === 200 || reply.status === 201) {
		if (!key || typeof json.id !== "string") throw new BackendError(`POST ${path} answered ${reply.status} without an id and a key. ${check}`, reply.status);
		const old = typeof json.replaced === "object" && json.replaced !== null ? (json.replaced as Record<string, unknown>) : {};
		const text = (value: unknown, max: number) => (typeof value === "string" ? safeText(value).slice(0, max) : undefined);
		const origin = text(old.origin, 40);
		const env = text(old.env, 80);
		const note = text(json.note, 600);
		return {
			id: safeText(json.id).slice(0, 40),
			key,
			name: text(json.name, 80) ?? "",
			roles: rolesOf(json).roles,
			permissions: permissionsOf(json),
			role: text(json.role, 40) ?? "",
			scopes: Array.isArray(json.scopes) ? strings(json.scopes) : permissionsOf(json),
			createdAt: stamp(json.createdAt),
			expiresAt: stamp(json.expiresAt),
			replaced: { id: text(old.id, 40) ?? id, name: text(old.name, 80) ?? "", stopsAt: stamp(old.stopsAt), ...(origin ? { origin } : {}), ...(env ? { env } : {}) },
			...(note ? { note } : {}),
		};
	}
	// A backend before this route answers 405 (PATCH / DELETE only) or a plain 404.
	if (reply.status === 405 || (reply.status === 404 && json.error !== "no such key")) {
		throw new BackendError("this backend can't regenerate keys yet: update it, or create another key with the same roles (typetorch apikeys create) and revoke this one. Nothing changed", reply.status);
	}
	throw new BackendError(`POST ${path} answered ${reply.status}: ${key ? "(reply hidden)" : replyError(reply)}${reply.status >= 500 ? `. ${check}` : ""}`, reply.status);
}

/** The id of the API key the CLI itself calls with (GET /v1/auth/check), or undefined (an older backend, no answer). */
export async function ownApiKeyId(options: BackendRequestOptions): Promise<string | undefined> {
	try {
		const { json } = await adminRequest(options, "GET", "/v1/auth/check");
		const id = (json?.key as { id?: unknown } | undefined)?.id;
		return typeof id === "string" ? id : undefined;
	} catch {
		return undefined;
	}
}
