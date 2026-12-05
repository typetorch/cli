/**
 * The signed settings record (kernel 0.3.8, plans/20): ONE DataStore entry, `TypeTorch` / `settings`, that replaces
 * every ConfigService key TypeTorch used (`TypeTorch`, `TypeTorchFleet`, `TypeTorchAccess`, `TypeTorchAnalytics`).
 *
 *   { v: 1, seq, at, body, sig, sigF }
 *   body = JSON text: { defaultBranch?, channels?, access?, backend?, fleet?, analytics?, game? }
 *   backend = { url, key, ingest?, analytics?: { flushSeconds?, recordShare?, experiments?, extended? }, notify?: { keys: { current,
 *   previous?, since } } } (CLI 0.9, plans/21; `typetorch backend setup`; experiments: `typetorch experiment`,
 *   experiments.ts; notify: the launch-data HMAC keys, `typetorch notify key rotate`, plans/29; ingest: CLI 0.19, the
 *   optional address of separate ingest servers, plans/35 C: framework 0.7.2 posts events there, the kernel ignores it).
 *   With a Basin sink (CLI 0.19, `backend setup --analytics basin`, plans/35 B) `analytics` = { backend: "basin", events,
 *   recordings, token, ...dials } is the real sink (frameworks 0.4+ read it whenever it names Basin) and `backend` serves
 *   the fleet API, error logs and identities.
 *   The old `fleet` = { url, token } and DuckDB `analytics` = { backend: "duckdb", events, token, ... } (kernels before
 *   0.4 and their frameworks read only those) are no longer written: `backend setup` drops them (kernel >= 0.4 reads
 *   `backend` first, Fleet.luau). Only a Basin `analytics` sink is still written.
 *   sig / sigF = Ed25519 by the main and the fallback prod key over  tt1settings \n seq \n at \n body
 *
 * The body is signed as the exact text stored, so the kernel (Settings.luau) verifies the bytes it reads: no canonical
 * JSON on either side. Same keys, key files and signing code as prod deploys (signing.ts); only the version tag is new.
 *
 * Writes are read-modify-write guarded by the entry version (`updateEntry`, like durablehead.ts): verify the current
 * record with the local keys (sig with the main public key, or sigF with the fallback public key; `force` skips it),
 * change it, seq + 1, sign with both keys, write with matchVersion / exclusiveCreate, retried on conflicts. Then a ping
 * on TypeTorch/deploy, `{"k":"settings","s":seq}`, makes 0.3.8 servers read it within seconds (older kernels ignore a
 * message without a branch). Game code can write the DataStore but can't sign, so servers refuse anything else.
 * Server-only: the record holds tokens (fleet, analytics); nothing here prints them (`maskSecrets`).
 *
 * Secrets store (`typetorch settings secrets`, commands/secrets.ts): `secrets` = { [path]: name } names an entry of the
 * experience's Roblox Secrets Store (HttpService:GetSecret) for a token at `path` (SECRET_PATHS). New kernels and
 * frameworks prefer the named Secret and fall back to the inline value, so both can sit side by side during a rollout;
 * once every server reads the map, `settings secrets inline off` drops the inline values and later writes (backend setup)
 * keep them out: a DataStore reader (a leaked Open Cloud key with datastore read) no longer gets the tokens. Each value is
 * opaque: only where it is stored changes. The notify HMAC keys stay inline (a Secret can't feed an HMAC).
 */
import { updateEntry, type KeyWrite } from "./durablehead.ts";
import type { OpenCloud } from "./opencloud.ts";
import { DEPLOY_TOPIC } from "./opencloud.ts";
import { SEQ_DATASTORE, SEQ_SANE_MAX } from "./seqstore.ts";
import { describeOverride, experimentsDiffer, experimentsOf, experimentsProblems, type Experiments } from "./experiments.ts";
import { describeExtended, extendedDiffer, extendedOf, extendedProblems, type ExtendedDials } from "./extended.ts";
import { signCanonical, verifyCanonical, type DualSigner } from "./signing.ts";

export const SETTINGS_KEY = "settings";
export const SETTINGS_CANONICAL_VERSION = "tt1settings";
/** Kernel Constants.SETTINGS_BODY_MAX / SETTINGS_GAME_MAX. */
export const SETTINGS_BODY_MAX = 32_768;
export const SETTINGS_GAME_MAX = 16_384;
/** A game key: what `TypeTorch.liveConfig(key)` reads. */
export const GAME_KEY_PATTERN = /^[A-Za-z0-9_.:/-]{1,64}$/;
/** The backend's analytics dials (`backend.analytics`), the framework's bounds (framework src/analytics/settings.ts). */
export const FLUSH_SECONDS_BOUNDS = [5, 300] as const;
export const RECORD_SHARE_BOUNDS = [0, 1] as const;
/** The kernel's token rule for `fleet.token` (Fleet.luau): 8-1000 visible characters. */
export const BACKEND_KEY_MIN = 8;
export const BACKEND_KEY_MAX = 1000;
export const INGEST_PATH = "/v1/ingest";

export class SettingsError extends Error {
	override name = "SettingsError";
}

export interface AccessLists {
	members: Record<string, "owner" | "dev">;
	revoked: Record<string, true>;
	devBadgeId: number | null;
}

export interface BackendAnalytics {
	flushSeconds?: number;
	recordShare?: number;
	/** Live experiment overrides (`typetorch experiment`; the framework's parseExperiments). */
	experiments?: Experiments;
	/** The extended recording's dials (`typetorch analytics extended`, extended.ts; framework 0.7.2+, plans/36). */
	extended?: ExtendedDials;
}

/** The backend section (CLI 0.9): one URL and the fleet API key for heartbeats, reports, alerts, events and errors. */
export interface BackendSection {
	url: string;
	/**
	 * The backend's write-only fleet API key (TYPETORCH_API_KEY). Never the admin API key. Missing from a stored record after
	 * `settings secrets inline off` (then `secrets["backend.key"]` names it); always given to withBackend.
	 */
	key?: string;
	analytics?: BackendAnalytics;
	/**
	 * Optional separate ingest servers (plans/35 C, CLI 0.19): framework 0.7.2 posts events to `<ingest>/v1/ingest` with
	 * the same key; the kernel keeps `url`. Absent: everything goes to `url` (the default, one server).
	 */
	ingest?: string;
	/** Experience notifications (plans/29): the launch-data HMAC keys (`typetorch notify key rotate`). Server only. */
	notify?: BackendNotify;
	/** Remote exec (plans/37, kernel 0.6): off unless enabled; "prod" must be named. `typetorch exec enable|disable`. */
	exec?: BackendExec;
}

/** `backend.exec`: whether servers run signed exec snippets, and on which rules. */
export interface BackendExec {
	enabled: boolean;
	rules: ("dev" | "prod")[];
}

/** `backend.exec`'s problems, or []. */
export function execProblems(value: unknown): string[] {
	const raw = plainObject(value);
	if (!raw) return ["backend.exec must be { enabled, rules }"];
	const problems: string[] = [];
	if (typeof raw.enabled !== "boolean") problems.push("backend.exec.enabled must be true or false");
	if (!Array.isArray(raw.rules) || raw.rules.length > 2 || raw.rules.some((r) => r !== "dev" && r !== "prod") || new Set(raw.rules).size !== raw.rules.length) {
		problems.push('backend.exec.rules must be ["dev"], ["prod"] or ["dev", "prod"]');
	}
	return problems;
}

/** The launch-data HMAC keys: 43-character base64url strings (32 random bytes), `since` = unix seconds of the rotation. */
export interface NotifyKeys {
	current: string;
	previous?: string;
	since: number;
}

export interface BackendNotify {
	keys: NotifyKeys;
}

/** A notify key as `notify key rotate` makes it: base64url (no padding) of 32 random bytes. */
export const NOTIFY_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface SettingsBody {
	defaultBranch?: string;
	channels?: Record<string, "prod" | "dev">;
	access?: AccessLists;
	backend?: BackendSection;
	/** Before kernel 0.4: what the kernel's Fleet module reads. No longer written: `backend setup` drops it. */
	fleet?: { url: string; token?: string };
	/** Before framework 0.4: the analytics sink settings. Now written only for a Basin sink. */
	analytics?: Record<string, unknown>;
	game?: Record<string, unknown>;
	/** Secrets store: { [path]: Secrets Store name } (SECRET_PATHS). Names only, never values. */
	secrets?: Record<string, string>;
}

/** The token paths a `secrets` entry may name (the kernel reads backend.key / fleet.token, the framework all four). */
export const SECRET_PATHS = ["backend.key", "fleet.token", "analytics.token", "analytics.identityToken"] as const;
export type SecretPath = (typeof SECRET_PATHS)[number];
/** What Roblox accepts as a secret id: alphanumeric or underscore, 1-64 characters, not starting with a digit. */
export const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function isSecretPath(path: string): path is SecretPath {
	return (SECRET_PATHS as readonly string[]).includes(path);
}

/** The inline value at a token path ("backend.key" -> body.backend.key), or undefined. */
export function inlineSecret(body: SettingsBody, path: SecretPath): unknown {
	const [section, field] = path.split(".") as [string, string];
	return plainObject((body as Record<string, unknown>)[section])?.[field];
}

/** `secrets`'s problems (never a value), or []. */
export function secretsProblems(value: unknown): string[] {
	const map = plainObject(value);
	if (!map) return ["secrets must be { [path]: secret name }"];
	const problems: string[] = [];
	for (const [path, name] of Object.entries(map)) {
		if (!isSecretPath(path)) problems.push(`secrets.${path}: not a token path (${SECRET_PATHS.join(", ")})`);
		else if (typeof name !== "string" || !SECRET_NAME_PATTERN.test(name)) problems.push(`secrets.${path} must be a secret name (letters, digits, _; 1-64; not starting with a digit)`);
	}
	return problems;
}

/**
 * The token paths whose inline value was dropped (`settings secrets inline off`): named in `secrets`, the section is
 * there, the value isn't. Later writes keep them out (withBackend).
 */
export function inlineDropped(body: SettingsBody): SecretPath[] {
	const map = plainObject(body.secrets) ?? {};
	return SECRET_PATHS.filter((path) => {
		if (typeof map[path] !== "string") return false;
		const section = plainObject((body as Record<string, unknown>)[path.split(".")[0]!]);
		return section !== undefined && inlineSecret(body, path) === undefined;
	});
}

/** A copy without the inline values at `paths` (the sections stay). */
export function withoutInline(body: SettingsBody, paths: readonly SecretPath[]): SettingsBody {
	const next = JSON.parse(JSON.stringify(body)) as Record<string, Record<string, unknown> | undefined>;
	for (const path of paths) {
		const [section, field] = path.split(".") as [string, string];
		const value = plainObject(next[section]);
		if (value) delete value[field];
	}
	return next as SettingsBody;
}

/**
 * The paths that hold the same value as `backend.key` because an older CLI copied it there (`fleet.token`, and
 * `analytics.token` with the DuckDB sink; `backend setup` drops both): the same secret serves them (the value is the same string, not reinterpreted).
 */
export function copiesOfBackendKey(body: SettingsBody): SecretPath[] {
	const key = body.backend?.key;
	const copies: SecretPath[] = [];
	if (body.fleet && (key === undefined ? body.fleet.token === undefined : body.fleet.token === key)) copies.push("fleet.token");
	const analytics = plainObject(body.analytics);
	if (analytics && analytics.backend === "duckdb" && (key === undefined ? analytics.token === undefined : analytics.token === key)) copies.push("analytics.token");
	return copies;
}

/** The fields of the old `analytics` section that name where events go (the sink); the rest are dials. */
export const SINK_FIELDS = ["backend", "events", "recordings", "token", "identity", "identityToken"] as const;

/**
 * A Basin sink (plans/35 B): the two stream URLs and the send token (BASIN_SEND_TOKEN), plus `identity` /
 * `identityToken` when a kept sink had them (a new one leaves identities to the backend's /v1/identity).
 */
export interface BasinSink {
	backend: "basin";
	events: string;
	recordings: string;
	token?: string;
	identity?: string;
	identityToken?: string;
}

/** The record's Basin sink (its `analytics` section's sink fields when it names Basin), or undefined. */
export function basinSinkOf(body: SettingsBody): BasinSink | undefined {
	const analytics = plainObject(body.analytics);
	if (!analytics || analytics.backend !== "basin") return undefined;
	const sink: Record<string, unknown> = {};
	for (const field of SINK_FIELDS) if (analytics[field] !== undefined) sink[field] = analytics[field];
	return sink as unknown as BasinSink;
}

export interface WithBackendOptions {
	/** Where analytics goes: undefined or "duckdb" = the backend's DuckDB ingest (the default); a Basin sink = Basin. */
	sink?: "duckdb" | BasinSink;
	/** `backend.ingest`: a URL sets it, null removes it, undefined keeps the record's. */
	ingest?: string | null;
	/** Secrets store: write every token inline even where `settings secrets inline off` dropped it (backend setup --inline-secrets). */
	inlineSecrets?: boolean;
}

/**
 * The body with `backend` set. The old `fleet` section and a DuckDB `analytics` section (what kernels and frameworks
 * before 0.4 read) are dropped: kernels >= 0.4 read `backend` (a fleet.token there would also keep a revoked key in the
 * record). With a Basin sink (plans/35 B) `analytics` = the sink plus the dials (every framework reads it then); the
 * old section's other fields (experiments, techEvery) carry over into it. `analyticsDials` has already moved the dials
 * and experiment overrides into `backend.analytics`.
 */
export function withBackend(body: SettingsBody, backend: BackendSection, options: WithBackendOptions = {}): SettingsBody {
	const url = backend.url.replace(/\/+$/, "");
	// The notify keys (notify key rotate) stay unless the caller sets them: `backend setup` must not drop them.
	const notify = backend.notify ?? body.backend?.notify;
	// So does remote exec (typetorch exec enable|disable).
	const exec = backend.exec ?? body.backend?.exec;
	const ingest = options.ingest === null ? undefined : (options.ingest ?? backend.ingest ?? body.backend?.ingest)?.replace(/\/+$/, "");
	const section: BackendSection = {
		url,
		key: backend.key,
		...(ingest ? { ingest } : {}),
		...(backend.analytics && Object.keys(backend.analytics).length ? { analytics: { ...backend.analytics } } : {}),
		...(notify ? { notify: JSON.parse(JSON.stringify(notify)) as BackendNotify } : {}),
		...(exec ? { exec: { enabled: exec.enabled, rules: [...exec.rules] } } : {}),
	};
	const next: SettingsBody = { ...body, backend: section };
	delete next.fleet;
	if (options.sink && options.sink !== "duckdb") {
		const previous = { ...(body.analytics ?? {}) };
		for (const sink of SINK_FIELDS) delete previous[sink];
		next.analytics = { ...previous, ...(JSON.parse(JSON.stringify(options.sink)) as Record<string, unknown>), ...(section.analytics ?? {}) };
	} else delete next.analytics;
	return keepSecretsMode(body, next, options.inlineSecrets === true);
}

/**
 * Secrets store: after a rewrite of backend / fleet / analytics, the `secrets` map follows the copies of backend.key
 * (a Basin sink's own token is not one), and values dropped by `settings secrets inline off` stay dropped.
 */
function keepSecretsMode(before: SettingsBody, next: SettingsBody, inline: boolean): SettingsBody {
	const map = plainObject(before.secrets);
	if (!map) return next;
	const secrets: Record<string, string> = { ...(map as Record<string, string>) };
	const keyName = secrets["backend.key"];
	const copies = copiesOfBackendKey(next);
	for (const path of ["fleet.token", "analytics.token"] as const) {
		if (keyName !== undefined && copies.includes(path)) secrets[path] = keyName;
		else if (keyName !== undefined && secrets[path] === keyName) delete secrets[path];
	}
	const dropped = new Set(inline ? [] : inlineDropped(before));
	if (dropped.has("backend.key")) for (const path of copies) dropped.add(path);
	return withoutInline({ ...next, secrets }, [...dropped].filter((path) => typeof secrets[path] === "string"));
}

/** The backend section's problems (shape and the kernel's rules), or []. */
export function backendProblems(value: unknown, secrets?: unknown): string[] {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return ["backend must be { url, key, analytics? }"];
	const raw = value as Record<string, unknown>;
	const problems: string[] = [];
	if (typeof raw.url !== "string" || !/^https:\/\/[A-Za-z0-9.-]+[A-Za-z0-9:\-./_]*$/.test(raw.url) || raw.url.length > 300) problems.push("backend.url must be the backend's https base address");
	// Secrets store: no inline key is fine when `secrets["backend.key"]` names a Secrets Store entry.
	const named = typeof plainObject(secrets)?.["backend.key"] === "string";
	if (raw.key === undefined && named) {
		// the key lives in the Secrets Store
	} else if (typeof raw.key !== "string" || raw.key.length < BACKEND_KEY_MIN || raw.key.length > BACKEND_KEY_MAX || /[\s\u0000-\u001f]/.test(raw.key)) {
		problems.push(`backend.key must be ${BACKEND_KEY_MIN}-${BACKEND_KEY_MAX} visible characters`);
	}
	if (raw.analytics !== undefined) {
		const a = raw.analytics as Record<string, unknown>;
		if (typeof a !== "object" || a === null || Array.isArray(a)) problems.push("backend.analytics must be { flushSeconds?, recordShare?, experiments? }");
		else {
			const inRange = (v: unknown, [low, high]: readonly [number, number]) => typeof v === "number" && Number.isFinite(v) && v >= low && v <= high;
			if (a.flushSeconds !== undefined && !inRange(a.flushSeconds, FLUSH_SECONDS_BOUNDS)) problems.push(`backend.analytics.flushSeconds must be ${FLUSH_SECONDS_BOUNDS[0]}-${FLUSH_SECONDS_BOUNDS[1]}`);
			if (a.recordShare !== undefined && !inRange(a.recordShare, RECORD_SHARE_BOUNDS)) problems.push(`backend.analytics.recordShare must be ${RECORD_SHARE_BOUNDS[0]}-${RECORD_SHARE_BOUNDS[1]}`);
			if (a.experiments !== undefined) problems.push(...experimentsProblems(a.experiments, "backend.analytics.experiments"));
			if (a.extended !== undefined) problems.push(...extendedProblems(a.extended, "backend.analytics.extended"));
		}
	}
	if (raw.notify !== undefined) problems.push(...notifyProblems(raw.notify));
	if (raw.exec !== undefined) problems.push(...execProblems(raw.exec));
	if (raw.ingest !== undefined && (typeof raw.ingest !== "string" || !/^https:\/\/[A-Za-z0-9.-]+[A-Za-z0-9:\-./_]*$/.test(raw.ingest) || raw.ingest.length > 300 || /\/v1(\/|$)/.test(new URL(raw.ingest).pathname))) {
		problems.push("backend.ingest must be the ingest servers' https base address");
	}
	return problems;
}

/** `backend.notify`'s problems (never naming a key's value), or []. */
export function notifyProblems(value: unknown): string[] {
	const raw = plainObject(value);
	const keys = plainObject(raw?.keys);
	if (!raw || !keys) return ["backend.notify must be { keys: { current, previous?, since } }"];
	const problems: string[] = [];
	if (typeof keys.current !== "string" || !NOTIFY_KEY_PATTERN.test(keys.current)) problems.push("backend.notify.keys.current must be 43 base64url characters (typetorch notify key rotate)");
	if (keys.previous !== undefined && (typeof keys.previous !== "string" || !NOTIFY_KEY_PATTERN.test(keys.previous))) problems.push("backend.notify.keys.previous must be 43 base64url characters");
	if (keys.previous !== undefined && keys.previous === keys.current) problems.push("backend.notify.keys.previous must differ from current");
	if (typeof keys.since !== "number" || !Number.isSafeInteger(keys.since) || keys.since < 0) problems.push("backend.notify.keys.since must be unix seconds");
	return problems;
}

export interface SettingsRecord {
	v: 1;
	seq: number;
	at: string;
	body: string;
	sig: string;
	sigF: string;
}

/** The signed string: tt1settings \n seq \n at \n body. Throws on a bad seq or an `at` with a newline. */
export function settingsCanonical(seq: number, at: string, body: string): string {
	if (!Number.isSafeInteger(seq) || seq < 1) throw new SettingsError(`seq must be a whole number >= 1, got ${seq}`);
	if (at.includes("\n")) throw new SettingsError("`at` can't hold a newline");
	return `${SETTINGS_CANONICAL_VERSION}\n${seq}\n${at}\n${body}`;
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Keys sorted at every level, so the same settings always give the same text (stable diffs and hashes). */
function sorted(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sorted);
	const object = plainObject(value);
	if (!object) return value;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(object).sort()) if (object[key] !== undefined) out[key] = sorted(object[key]);
	return out;
}

/** The body's JSON text (sorted keys, no spaces). */
export function encodeBody(body: SettingsBody): string {
	return JSON.stringify(sorted(body));
}

/** What is wrong with a body (the kernel's caps and shapes), or []. */
export function bodyProblems(body: SettingsBody): string[] {
	const problems: string[] = [];
	const text = encodeBody(body);
	if (Buffer.byteLength(text, "utf8") > SETTINGS_BODY_MAX) problems.push(`the settings are ${Buffer.byteLength(text, "utf8")} bytes of JSON, over ${SETTINGS_BODY_MAX}`);
	if (body.defaultBranch !== undefined && (typeof body.defaultBranch !== "string" || body.defaultBranch.length === 0 || body.defaultBranch.length > 64)) {
		problems.push("defaultBranch must be a branch name");
	}
	if (body.channels !== undefined) {
		for (const [branch, channel] of Object.entries(body.channels)) if (channel !== "prod" && channel !== "dev") problems.push(`channels.${branch} must be prod or dev`);
	}
	if (body.backend !== undefined) problems.push(...backendProblems(body.backend, body.secrets));
	if (body.secrets !== undefined) problems.push(...secretsProblems(body.secrets));
	const oldExtended = plainObject(body.analytics)?.extended;
	if (oldExtended !== undefined) problems.push(...extendedProblems(oldExtended, "analytics.extended"));
	if (body.game !== undefined) {
		const size = Buffer.byteLength(JSON.stringify(body.game), "utf8");
		if (size > SETTINGS_GAME_MAX) problems.push(`game is ${size} bytes of JSON, over ${SETTINGS_GAME_MAX}`);
		for (const key of Object.keys(body.game)) if (!GAME_KEY_PATTERN.test(key)) problems.push(`game key "${key}" must be 1-64 characters of letters, digits and _ . : / -`);
	}
	return problems;
}

/** A record signed with both keys. */
export function signSettings(signer: DualSigner, seq: number, at: string, body: SettingsBody | string): SettingsRecord {
	const text = typeof body === "string" ? body : encodeBody(body);
	const canonical = settingsCanonical(seq, at, text);
	return { v: 1, seq, at, body: text, sig: signCanonical(signer.main, canonical), sigF: signCanonical(signer.fallback, canonical) };
}

/** A stored value as a record, or why it isn't one. */
export function parseRecord(value: unknown): { record?: SettingsRecord; body?: SettingsBody; problem?: string } {
	const raw = plainObject(value);
	if (!raw) return { problem: "not a settings record" };
	if (raw.v !== 1) return { problem: "not a v1 settings record" };
	if (typeof raw.seq !== "number" || !Number.isSafeInteger(raw.seq) || raw.seq < 1) return { problem: "bad seq" };
	if (typeof raw.at !== "string" || raw.at.includes("\n")) return { problem: "bad at" };
	if (typeof raw.body !== "string") return { problem: "the body isn't JSON text" };
	let body: unknown;
	try {
		body = JSON.parse(raw.body);
	} catch {
		return { problem: "the body isn't valid JSON" };
	}
	if (!plainObject(body)) return { problem: "the body isn't a JSON object" };
	const record: SettingsRecord = { v: 1, seq: raw.seq, at: raw.at, body: raw.body, sig: typeof raw.sig === "string" ? raw.sig : "", sigF: typeof raw.sigF === "string" ? raw.sigF : "" };
	return { record, body: body as SettingsBody };
}

/** Which of the local keys signed it ("sig": the main key, "sigF": the fallback key), or undefined. */
export function verifySettingsRecord(record: SettingsRecord, keys: { main?: string; fallback?: string }): "sig" | "sigF" | undefined {
	let canonical: string;
	try {
		canonical = settingsCanonical(record.seq, record.at, record.body);
	} catch {
		return undefined;
	}
	if (keys.main && record.sig && verifyCanonical(keys.main, canonical, record.sig)) return "sig";
	if (keys.fallback && record.sigF && verifyCanonical(keys.fallback, canonical, record.sigF)) return "sigF";
	return undefined;
}

/**
 * The public keys a stored record is trusted under (audit 2026-12-05, S1): typetorch.json `signingPublicKeys` (minus
 * `revokedKeys`) and `fallbackPublicKey`, the keys the kernel trusts, plus the local key files' when they loaded. Game
 * code can write the DataStore entry, so any URL in an unverified record may be anyone's: nothing that sends one of
 * our secrets (admin token, game key, Basin token) may take an address from it.
 */
export interface SettingsTrust {
	main: string[];
	fallback: string[];
}

export function settingsTrust(
	config: { signingPublicKeys?: string[]; revokedKeys?: string[]; fallbackPublicKey?: string },
	signer?: { main: { publicKey: string }; fallback: { publicKey: string } },
): SettingsTrust {
	const revoked = new Set(config.revokedKeys ?? []);
	const main = [...(config.signingPublicKeys ?? []), ...(signer ? [signer.main.publicKey] : [])].filter((key) => key && !revoked.has(key));
	const fallback = [...(config.fallbackPublicKey ? [config.fallbackPublicKey] : []), ...(signer ? [signer.fallback.publicKey] : [])].filter((key) => key && !revoked.has(key));
	return { main: [...new Set(main)], fallback: [...new Set(fallback)] };
}

/** Which trusted key signed the record ("sig": a main key, "sigF": a fallback key), or undefined. */
export function verifySettingsTrusted(record: SettingsRecord, trust: SettingsTrust): "sig" | "sigF" | undefined {
	for (const main of trust.main) if (verifySettingsRecord(record, { main }) === "sig") return "sig";
	for (const fallback of trust.fallback) if (verifySettingsRecord(record, { fallback }) === "sigF") return "sigF";
	return undefined;
}

/**
 * The body of a read record when it is safe to take addresses from: the record verifies under `trust`, or there is no
 * record yet ({}). Undefined when it was stored but doesn't verify (or isn't a record), or couldn't be read.
 */
export function trustedBody(read: SettingsRead, trust: SettingsTrust): SettingsBody | undefined {
	if (read.missing) return {};
	if (!read.record || !read.body) return undefined;
	return verifySettingsTrusted(read.record, trust) ? read.body : undefined;
}

const SECRET_KEY = /token|secret|password|apikey|api_key|key$/i;

/** A copy with every token-like value replaced by a short note (never the value). */
export function maskSecrets(value: unknown, key = ""): unknown {
	if (Array.isArray(value)) return value.map((item) => maskSecrets(item));
	const object = plainObject(value);
	// Secrets store: the `secrets` map holds names, never values (its keys end in "key" / "token").
	if (object && key === "secrets") return { ...object };
	if (object) {
		const out: Record<string, unknown> = {};
		for (const [name, inner] of Object.entries(object)) {
			// The notify HMAC keys (backend.notify.keys: current, previous) are secrets whatever their names.
			const keyBag = name === "keys" && key === "notify" ? plainObject(inner) : undefined;
			out[name] = keyBag ? Object.fromEntries(Object.entries(keyBag).map(([k, v]) => [k, typeof v === "string" ? `<hidden, ${v.length} characters>` : v])) : maskSecrets(inner, name);
		}
		return out;
	}
	if (typeof value === "string" && SECRET_KEY.test(key) && key !== "devBadgeId") return `<hidden, ${value.length} characters>`;
	return value;
}

/** One line per field for `settings status` and doctor (no values that could be secret). */
export function describeFields(body: SettingsBody): string[] {
	const lines: string[] = [];
	if (body.defaultBranch !== undefined) lines.push(`defaultBranch  ${body.defaultBranch}`);
	if (body.channels) lines.push(`channels       ${Object.entries(body.channels).map(([b, c]) => `${b}=${c}`).join(", ") || "(none)"}`);
	if (body.access) {
		const members = Object.keys(body.access.members ?? {}).length;
		const owners = Object.values(body.access.members ?? {}).filter((role) => role === "owner").length;
		const revoked = Object.keys(body.access.revoked ?? {}).length;
		lines.push(`access         ${members} member${members === 1 ? "" : "s"} (${owners} owner${owners === 1 ? "" : "s"}), ${revoked} revoked${body.access.devBadgeId ? `, dev badge ${body.access.devBadgeId}` : ""}`);
	}
	const hostOf = (url: unknown) => {
		try {
			return new URL(String(url)).host;
		} catch {
			return "?";
		}
	};
	if (body.backend) {
		const dials = body.backend.analytics;
		const extra = [
			dials?.flushSeconds !== undefined ? `flush ${dials.flushSeconds} s` : undefined,
			dials?.recordShare !== undefined ? `record ${Math.round(dials.recordShare * 100)}%` : undefined,
		].filter(Boolean);
		const keyWhere = body.backend.key !== undefined ? "key hidden" : body.secrets?.["backend.key"] ? `key in secret ${body.secrets["backend.key"]}` : "NO KEY";
		lines.push(`backend        ${hostOf(body.backend.url)} (${keyWhere})${extra.length ? `, analytics ${extra.join(", ")}` : ""}`);
		if (body.backend.ingest !== undefined) lines.push(`ingest         ${hostOf(body.backend.ingest)} (events; the rest goes to the backend)`);
		const keys = body.backend.notify?.keys;
		if (keys) lines.push(`notify keys    set (hidden) since ${typeof keys.since === "number" ? new Date(keys.since * 1000).toISOString() : "?"}${keys.previous ? ", previous kept" : ""}`);
		const exec = body.backend.exec;
		if (exec) lines.push(`remote exec    ${exec.enabled ? `on (${Array.isArray(exec.rules) ? exec.rules.join(" + ") : "?"} rules)` : "off"}`);
	}
	if (body.fleet) {
		const same = body.backend && body.fleet.url === body.backend.url && body.fleet.token === body.backend.key;
		lines.push(`fleet          ${hostOf(body.fleet.url)} (token hidden)${same ? " = backend, for kernels before 0.4" : body.backend ? " DIFFERS from backend: run typetorch backend setup" : ""}`);
	}
	if (body.analytics) {
		const backend = typeof body.analytics.backend === "string" ? body.analytics.backend : "?";
		let host = "";
		try {
			host = typeof body.analytics.events === "string" ? ` ${new URL(body.analytics.events).host}` : "";
		} catch {}
		lines.push(`analytics      ${backend}${host}${body.analytics.token !== undefined ? " (token hidden)" : ""}`);
	}
	const experiments = Object.entries(experimentsOf(body)).sort(([a], [b]) => a.localeCompare(b));
	const differ = experimentsDiffer(body) ? " (the old analytics section's differ: the next experiment change or backend setup rewrites them)" : "";
	if (experiments.length) {
		lines.push(`experiments    ${experiments.length} override${experiments.length === 1 ? "" : "s"}${differ}`);
		for (const [name, override] of experiments) lines.push(`  ${name}: ${describeOverride(override)}`);
	}
	const extended = extendedOf(body);
	if (Object.keys(extended).length) {
		const differ = extendedDiffer(body) ? " (the two analytics sections differ: `typetorch analytics extended set` rewrites both)" : "";
		lines.push(`extended rec.  ${describeExtended(extended)}${differ}`);
	}
	if (body.secrets && Object.keys(body.secrets).length) {
		const dropped = new Set(inlineDropped(body));
		lines.push(`secrets        ${Object.entries(body.secrets).map(([path, name]) => `${path}=${name}${dropped.has(path as SecretPath) ? " (secret only)" : " (+ inline)"}`).join(", ")}`);
	}
	if (body.game) {
		const keys = Object.keys(body.game);
		lines.push(`game           ${keys.length} key${keys.length === 1 ? "" : "s"}${keys.length ? `: ${keys.slice(0, 8).join(", ")}${keys.length > 8 ? ", ..." : ""}` : ""} (${Buffer.byteLength(JSON.stringify(body.game), "utf8")} bytes)`);
	}
	return lines;
}

// Open Cloud ------------------------------------------------------------------------------------------------------------

type Requester = Pick<OpenCloud, "request">;

function entryPath(universeId: number, key: string): string {
	return `/datastores/v1/universes/${universeId}/standard-datastores/datastore/entries/entry?datastoreName=${encodeURIComponent(SEQ_DATASTORE)}&entryKey=${encodeURIComponent(key)}`;
}

export interface SettingsRead {
	missing: boolean;
	record?: SettingsRecord;
	body?: SettingsBody;
	/** The stored value isn't a usable record. */
	problem?: string;
	error?: string;
	scopeMissing?: boolean;
}

/** Reads the record (universe-datastores.objects:read). Never throws. */
export async function readSettings(oc: Requester, universeId: number): Promise<SettingsRead> {
	try {
		const read = await oc.request("GET", entryPath(universeId, SETTINGS_KEY), { label: `DataStore ${SEQ_DATASTORE}/${SETTINGS_KEY}` });
		if (read.status === 401 || read.status === 403) return { missing: false, scopeMissing: true, error: `${read.status} ${read.text.slice(0, 160)}` };
		if (read.status === 404 || read.status === 204) return { missing: true };
		if (!read.ok) return { missing: false, error: `read ${SETTINGS_KEY}: ${read.status} ${read.text.slice(0, 160)}` };
		let value: unknown = read.body;
		if (typeof value === "string") {
			try {
				value = JSON.parse(value);
			} catch {}
		}
		const parsed = parseRecord(value);
		return { missing: false, ...parsed };
	} catch (error) {
		return { missing: false, error: (error as Error).message };
	}
}

export interface SettingsWrite {
	outcome?: "written" | "unchanged";
	seq?: number;
	before?: SettingsBody;
	after?: SettingsBody;
	error?: string;
	scopeMissing?: boolean;
	/** The current record isn't signed by these keys (refused unless `force`). */
	untrusted?: boolean;
	/** `force` replaced an untrusted record: its fields, dropped (never re-signed). */
	dropped?: string[];
}

export interface WriteSettingsOptions {
	/**
	 * Overwrite a record these keys didn't sign (after losing both keys, or over game-written junk). Its fields are
	 * dropped, never re-signed (they could be anyone's): only the change is written, at a seq above the stored one.
	 */
	force?: boolean;
	/** Re-sign with a new seq even when nothing changed (`keys rotate`). */
	resign?: boolean;
	/**
	 * More main keys whose `sig` makes the stored record ours (`keys rotate`: the old main key, still trusted by the key
	 * asset, after the key file moved to the new one; needed when the fallback was replaced too, so sigF can't vouch).
	 */
	alsoTrust?: readonly string[];
	now?: () => Date;
}

/**
 * Read, verify, change (`mutate` gets a copy of the current body, {} when there is none, and returns the new one, or
 * undefined for "no change"), sign, write, retried on conflicts. Never throws (problems come back in `error`).
 */
export async function writeSettings(
	oc: Requester,
	universeId: number,
	signer: DualSigner,
	mutate: (body: SettingsBody) => SettingsBody | undefined,
	options: WriteSettingsOptions = {},
): Promise<SettingsWrite> {
	const result: SettingsWrite = {};
	let refusal: string | undefined;
	const write: KeyWrite = await updateEntry(oc, universeId, SETTINGS_KEY, (value) => {
		refusal = undefined;
		let current: SettingsBody = {};
		let seq = 0;
		if (value !== undefined) {
			const parsed = parseRecord(value);
			if (parsed.record && parsed.body) {
				const record = parsed.record;
				const by =
					verifySettingsRecord(record, { main: signer.main.publicKey, fallback: signer.fallback.publicKey }) ??
					((options.alsoTrust ?? []).some((key) => verifySettingsRecord(record, { main: key }) === "sig") ? "sig" : undefined);
				if (!by && !options.force) {
					refusal = "the stored settings record isn't signed by your keys (neither sig with your main key nor sigF with your fallback key); if you lost both keys, or game code wrote it, run again with --force to replace it (its fields are dropped)";
					result.untrusted = true;
					return undefined;
				}
				if (by) current = parsed.body;
				else {
					result.untrusted = true;
					result.dropped = Object.keys(parsed.body).sort();
				}
				// --force over an untrusted record: its seq may be junk near MAX_SAFE_INTEGER (audit S2), so it is
				// capped; the next seq still stays above any real one.
				seq = by ? parsed.record.seq : Math.min(parsed.record.seq, SEQ_SANE_MAX);
			} else if (!options.force) {
				refusal = `the stored settings entry isn't a usable record (${parsed.problem}); run again with --force to replace it`;
				result.untrusted = true;
				return undefined;
			} else result.untrusted = true;
		}
		result.before = current;
		const next = mutate(JSON.parse(JSON.stringify(current)) as SettingsBody);
		if (next === undefined || (!options.resign && encodeBody(next) === encodeBody(current) && value !== undefined)) {
			result.after = current;
			result.seq = seq || undefined;
			return undefined;
		}
		const problems = bodyProblems(next);
		if (problems.length) {
			refusal = problems.join("; ");
			return undefined;
		}
		result.after = next;
		result.seq = seq + 1;
		return signSettings(signer, seq + 1, (options.now ?? (() => new Date()))().toISOString(), next);
	});
	if (refusal) return { ...result, error: refusal };
	if (write.scopeMissing) return { ...result, scopeMissing: true, error: write.error };
	if (write.error) return { ...result, error: write.error };
	return { ...result, outcome: write.outcome };
}

/** The ping 0.3.8 kernels re-read the record on (DEPLOY_TOPIC: every kernel subscribes it). */
export function settingsPing(seq: number): string {
	return JSON.stringify({ k: "settings", s: seq });
}

export async function pingSettings(oc: Pick<OpenCloud, "publishMessage">, universeId: number, seq: number): Promise<void> {
	await oc.publishMessage(universeId, DEPLOY_TOPIC, settingsPing(seq));
}
