/**
 * Checks of the endpoints that go into the signed settings record (`settings.backend`, and the old `fleet` /
 * `analytics` sections), run BEFORE anything is signed or written (`typetorch backend setup`) and again against the
 * live record by `typetorch doctor`. A record with a wrong URL or key isn't rejected by anything else: the kernel signs
 * nothing about it, game servers just fail every request (HttpService "NetFail", HTTP 401/530) and nobody notices until
 * the dev menu turns yellow. The steps, each reported pass/fail with a fix hint:
 *
 *   url      parses; https (the kernel's Fleet module and Roblox game servers only use https; analytics also takes http on
 *            localhost for Studio); no credentials in it; only the characters the kernel accepts; the base address
 *            (backend, fleet) or `.../v1/ingest` (DuckDB analytics); a key of a usable shape
 *   healthz  GET <base>/healthz answers 200 `{ ok: true }` within 5 s (a dead quick tunnel, a stopped server, a wrong host)
 *   key      (backend) / token (fleet, analytics): GET <base>/v1/auth/check with the key (the backend's role check: no
 *            side effects) says it is the GAME key (role "game", write-only; "ingest" on the first version of the route)
 *            and that the server runs the parts (fleet, analytics: `parts`); the ADMIN token is refused (it would sit in a
 *            record every server script can read). A backend with roles (typetorch/backend#93) also answers `permissions`:
 *            then the key must hold exactly ingest:write (the fleet role alone), whatever role it shows. Older servers
 *            without that route: GET /v1/settings (also read-only) proves the token is accepted.
 *   admin    (backend) GET /v1/auth/check with TYPETORCH_ADMIN_TOKEN says role "admin" (the CLI's reads and the owner
 *            list need it); the fleet API key in its place is refused.
 *
 * With a Basin analytics sink (plans/35 B) the backend's key only needs the fleet part (`parts: ["fleet"]`). The
 * optional ingest address (`backend.ingest`, plans/35 C) gets url, healthz and the fleet API key (role "game", no parts);
 * the OLD server of a move (`backend migrate --from`) url, healthz and its admin API key (`checkOldBackend`).
 *
 * Basin analytics has no /healthz and no documented side-effect-free authenticated call, so there the stream URLs must
 * answer any HTTP status and a 401/403 for the token is a failure; whether the token is right is otherwise unknown.
 *
 * Nothing here prints or returns a token (error text is scrubbed). Redirects aren't followed (the token would travel).
 * Uses only fetch, so it runs under Node 20+ and Bun.
 */
import { backendUrlError } from "./config.ts";
import { ADMIN_TOKEN_VAR, BACKEND_KEY_VAR, registerSecret } from "./env.ts";
import { fleetHint, fleetNetworkHint, GAME_KEY_HINT, LOCAL_BACKEND_HINT, safeText, shortBody } from "./httphints.ts";
import { dim, green, info, red, warn } from "./log.ts";
import { BACKEND_KEY_MAX as FLEET_TOKEN_MAX, BACKEND_KEY_MIN as FLEET_TOKEN_MIN, INGEST_PATH } from "./settings.ts";

export { INGEST_PATH };
export const CHECK_TIMEOUT_MS = 5000;
/** The kernel's Fleet module (kernel/src/server/Fleet.luau parseSettings): `^https://[%w%.%-]+[%w:%-%./_]*$`, at most 300. */
const KERNEL_FLEET_URL = /^https:\/\/[A-Za-z0-9.-]+[A-Za-z0-9:\-./_]*$/;
const KERNEL_FLEET_URL_MAX = 300;
const ANALYTICS_TOKEN_MAX = 4096;

export type EndpointTarget = "backend" | "fleet" | "analytics" | "ingest";
export type StepName = "url" | "healthz" | "token" | "key" | "admin";

export interface EndpointStep {
	step: StepName;
	ok: boolean;
	/** Not run (an earlier step failed, or nothing can be checked): not a failure by itself. */
	skipped?: boolean;
	detail: string;
	/** How to fix it (failures only). */
	hint?: string;
	ms?: number;
	/**
	 * A failure `--force` can never override (security review M2): the value would put the backend's admin API key (or
	 * anything that isn't the write-only fleet API key) into the settings record, which every server script can read.
	 */
	fatal?: boolean;
}

export interface EndpointReport {
	target: EndpointTarget;
	/** host[:port] the checks went to, when the URL parsed. */
	host?: string;
	steps: EndpointStep[];
	/** Every step passed or was skipped without an earlier failure. */
	ok: boolean;
}

export interface EndpointOptions {
	/** Tests pass a fake. */
	fetch?: typeof fetch;
	/** Per request, default 5 s. */
	timeoutMs?: number;
}

export interface FleetEndpointInput extends EndpointOptions {
	url: unknown;
	token: unknown;
	/**
	 * true (default): the rules for settings.fleet (kernel Fleet.luau: https only). false: typetorch.json `fleet.url`,
	 * which the CLI itself reads, so http on localhost is fine.
	 */
	kernelRules?: boolean;
}

// Small helpers ---------------------------------------------------------------------------------------------------------

const pass = (step: StepName, detail: string, ms?: number): EndpointStep => ({ step, ok: true, detail, ...(ms !== undefined ? { ms } : {}) });
const fail = (step: StepName, detail: string, hint?: string, ms?: number): EndpointStep => ({ step, ok: false, detail, ...(hint ? { hint } : {}), ...(ms !== undefined ? { ms } : {}) });
const skip = (step: StepName, detail: string): EndpointStep => ({ step, ok: true, skipped: true, detail });
/** A failure no --force can override (M2). */
const fatal = (step: StepName, detail: string, hint?: string, ms?: number): EndpointStep => ({ ...fail(step, detail, hint, ms), fatal: true });

const isLoopback = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

function reportOf(target: EndpointTarget, steps: EndpointStep[], host?: string): EndpointReport {
	return { target, ...(host ? { host } : {}), steps, ok: steps.every((s) => s.ok) };
}

/** A value for a message: control characters and escape sequences stripped (L5), at most `max` characters. */
function short(value: unknown, max = 60): string {
	const text = safeText(typeof value === "string" ? value : (JSON.stringify(value) ?? "(missing)"));
	return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** `text` without the token (error messages and response bodies). */
function scrub(text: string, token: string | undefined): string {
	return token && token.length >= 4 ? text.split(token).join("<token>") : text;
}

// One GET ---------------------------------------------------------------------------------------------------------------

interface Reply {
	status: number;
	text: string;
	ms: number;
	location?: string;
}
type Outcome = { reply: Reply; error?: undefined } | { reply?: undefined; error: Error; timedOut: boolean; ms: number };

async function get(doFetch: typeof fetch, url: string, token: string | undefined, timeoutMs: number): Promise<Outcome> {
	const started = performance.now();
	try {
		const response = await doFetch(url, {
			method: "GET",
			headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
			// A redirect would carry the token to wherever it points: report it instead.
			redirect: "manual",
			signal: AbortSignal.timeout(timeoutMs),
		});
		const text = (await response.text()).slice(0, 4000);
		return { reply: { status: response.status, text, ms: Math.round(performance.now() - started), location: response.headers.get("location") ?? undefined } };
	} catch (error) {
		const err = error as Error;
		return { error: err, timedOut: err.name === "TimeoutError" || err.name === "AbortError", ms: Math.round(performance.now() - started) };
	}
}

/** The only permissions a key in the signed settings record may hold (a backend with roles: the fleet role). */
export const WRITE_ONLY: readonly string[] = ["ingest:write"];

/** `permissions` of a /v1/auth/check (or /v1/auth/me) answer: undefined from a backend before roles. */
export function permissionsOf(body: Record<string, unknown>): string[] | undefined {
	return Array.isArray(body.permissions) ? body.permissions.filter((p): p is string => typeof p === "string") : undefined;
}

function parseJson(text: string): Record<string, unknown> | undefined {
	try {
		const value = JSON.parse(text) as unknown;
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/** A failed request (no answer, a redirect, an error status) as a step, or undefined when it answered 2xx. */
function failedRequest(step: StepName, what: string, host: string, outcome: Outcome, timeoutMs: number, token?: string): EndpointStep | undefined {
	if (outcome.error) {
		const message = scrub(outcome.error.message, token);
		if (outcome.timedOut) return fail(step, `${what} didn't answer within ${timeoutMs / 1000} s`, `check that the server and its tunnel are running (a tunnel that just started can take a minute); ${LOCAL_BACKEND_HINT}`, outcome.ms);
		const hint = fleetNetworkHint(outcome.error, host) ?? `check the URL and that the server is running; ${LOCAL_BACKEND_HINT}`;
		// Node puts the code on `cause`, Bun on the error itself ("ConnectionRefused", also for names that don't resolve).
		const code = (outcome.error as { cause?: { code?: string } }).cause?.code ?? (outcome.error as { code?: string }).code;
		return fail(step, `${what} didn't answer (${code ?? message})`, hint, outcome.ms);
	}
	const { status, text } = outcome.reply;
	// The server's Location header: scrubbed of the token and of terminal escapes (L5) before anything prints it.
	const location = outcome.reply.location !== undefined ? scrub(outcome.reply.location, token) : undefined;
	if (status >= 300 && status < 400) {
		let target = location ?? "somewhere else";
		try {
			if (location) target = new URL(location, `https://${host}`).host;
		} catch {}
		return fail(step, `${what} redirects (${status}) to ${short(target, 80)}`, `use the final address directly (${location ? short(location, 80) : "see the Location header"}): game servers must not depend on a redirect, and the CLI won't send the token through one`, outcome.reply.ms);
	}
	if (status >= 200 && status < 300) return undefined;
	if (step === "healthz" && (status === 401 || status === 403)) {
		return fail(step, `${what} answered HTTP ${status}, but /healthz is public on the TypeTorch backend`, "something in front of it (Cloudflare Access, a proxy login) blocks game servers too: take that off this address", outcome.reply.ms);
	}
	const hint = fleetHint(status, text, host);
	return fail(step, `${what} answered HTTP ${status}${hint ? "" : ` ${shortBody(scrub(text, token))}`}`, hint ?? defaultStatusHint(status), outcome.reply.ms);
}

function defaultStatusHint(status: number): string | undefined {
	if (status === 401 || status === 403) return undefined;
	if (status === 404) return "that URL isn't the TypeTorch backend (wrong host or path)";
	if (status >= 500) return "the server is failing: check its log";
	return undefined;
}

// Steps -----------------------------------------------------------------------------------------------------------------

function fleetUrlStep(value: unknown, kernelRules: boolean, what: "backend" | "fleet" = "fleet"): { step: EndpointStep; base?: string; host?: string } {
	const problem = backendUrlError(value);
	if (problem) {
		const loopbackHttp = typeof value === "string" && /^http:\/\/(localhost|127\.0\.0\.1)/i.test(value);
		return {
			step: fail("url", `${short(value, 80)} ${problem}`, loopbackHttp ? undefined : `use the ${what === "backend" ? "backend" : "fleet API"}'s public https address, e.g. https://backend.<your domain> (Coolify, a VPS) or the https://*.trycloudflare.com URL "bun run local" prints`),
		};
	}
	const text = value as string;
	const url = new URL(text);
	const host = url.host;
	if (url.search || url.hash) return { step: fail("url", `${short(text, 80)} has a query or fragment`, "give the base address only: https://host[:port]"), host };
	if (/\/v1(\/|$)/.test(url.pathname)) {
		return { step: fail("url", `${short(text, 80)} is an endpoint path, not the base address`, "give the server's base address (https://host): game servers add /v1/fleet/heartbeat and the other paths themselves"), host };
	}
	if (url.protocol === "http:") {
		if (kernelRules) {
			return {
				step: fail("url", `${short(text, 80)} is http: the kernel's Fleet module only accepts https URLs, so game servers would ignore it (and can't reach ${url.hostname} anyway)`, `use the https:// address of the server or its tunnel; ${LOCAL_BACKEND_HINT}`),
				host,
			};
		}
		return { step: pass("url", `${host} over http (loopback: fine for this PC's CLI; game servers can't reach it)`), base: text.replace(/\/+$/, ""), host };
	}
	if (kernelRules && (text.length > KERNEL_FLEET_URL_MAX || !KERNEL_FLEET_URL.test(text))) {
		return {
			step: fail("url", `${short(text, 80)} has characters the kernel rejects (it accepts https://host[:port][/path] with letters, digits and . : - / _; at most ${KERNEL_FLEET_URL_MAX})`, "use the plain address, without query, spaces or user info"),
			host,
		};
	}
	return { step: pass("url", `${host} over https`), base: text.replace(/\/+$/, ""), host };
}

function fleetTokenShape(token: unknown): string | undefined {
	if (typeof token !== "string" || token === "") return "no token";
	if (/[\s\u0000-\u001f]/.test(token)) return "the token contains spaces or control characters (copy it again without the line break)";
	if (token.length < FLEET_TOKEN_MIN) return `the token is ${token.length} characters; the kernel wants ${FLEET_TOKEN_MIN} to ${FLEET_TOKEN_MAX}`;
	if (token.length > FLEET_TOKEN_MAX) return `the token is over ${FLEET_TOKEN_MAX} characters`;
	return undefined;
}

/** GET <base>/healthz: 200 and `{ ok: true }`. */
async function healthzStep(doFetch: typeof fetch, base: string, host: string, timeoutMs: number, token?: string): Promise<EndpointStep> {
	const outcome = await get(doFetch, `${base}/healthz`, undefined, timeoutMs);
	// The token isn't sent here; it only scrubs what a confused server might echo.
	const failed = failedRequest("healthz", `${host}/healthz`, host, outcome, timeoutMs, token);
	if (failed) return failed;
	const reply = outcome.reply!;
	const body = parseJson(reply.text);
	if (body?.ok !== true) {
		return fail("healthz", `${host}/healthz answered ${reply.status} but not {"ok":true}: ${shortBody(scrub(reply.text, token), 80)}`, `that address isn't the TypeTorch backend (a tunnel pointing at something else, or a wrong port); ${LOCAL_BACKEND_HINT}`, reply.ms);
	}
	return pass("healthz", `${host} answered in ${reply.ms} ms`, reply.ms);
}

export type Part = "fleet" | "analytics";
const PART_OFF = (parts: Part[]) =>
	`the backend runs without its ${parts.join(" and ")} part${parts.length === 1 ? "" : "s"}: set TYPETORCH_PARTS=analytics,fleet (or leave it unset) in its environment and restart it`;

/**
 * GET <base>/v1/auth/check with a fleet API key (older servers: /v1/settings): role "game" (write-only) and the parts it
 * writes to running. `step` names it ("token" for the old record sections, "key" for the backend).
 */
async function tokenStep(doFetch: typeof fetch, base: string, host: string, token: string, input: { parts: Part[]; target: Exclude<EndpointTarget, "ingest">; step?: "token" | "key"; note?: string }, timeoutMs: number): Promise<EndpointStep> {
	const step = input.step ?? "token";
	const hint = GAME_KEY_HINT(input.target);
	const outcome = await get(doFetch, `${base}/v1/auth/check`, token, timeoutMs);
	if (outcome.reply?.status === 404) return legacyTokenStep(doFetch, base, host, token, timeoutMs, step, hint);
	if (outcome.reply && (outcome.reply.status === 401 || outcome.reply.status === 403)) {
		return fail(step, `the server refused the ${step === "key" ? BACKEND_KEY_VAR : "token"} (HTTP ${outcome.reply.status})`, hint, outcome.reply.ms);
	}
	if (outcome.reply?.status === 429) return fail(step, "the server is rate-limiting this client (HTTP 429)", "wait a minute and run it again");
	const failed = failedRequest(step, `${host}/v1/auth/check`, host, outcome, timeoutMs, token);
	if (failed) return failed;
	const reply = outcome.reply!;
	const body = parseJson(reply.text);
	if (!body || body.ok !== true || typeof body.role !== "string") {
		return fail(step, `${host}/v1/auth/check answered something unexpected: ${shortBody(scrub(reply.text, token), 80)}`, "update the backend (this check needs /v1/auth/check), or check the URL points at it", reply.ms);
	}
	if (body.role === "admin") {
		return fatal(
			step,
			"this is the backend's admin API key (it reads everything), not the fleet API key",
			`the settings record is readable by every script in your game, so it must only hold the write-only fleet API key. ${hint}`,
			reply.ms,
		);
	}
	// A backend with roles: a key has roles and holds their permissions. The `role` it shows is derived ("game" for any key
	// with ingest:write and no explorer:read), so it can't tell a write-only key from one in a custom role that also
	// manages access or data: the permissions decide. Only the write-only set may go into the record.
	const permissions = permissionsOf(body);
	if (permissions) {
		const extra = permissions.filter((p) => !WRITE_ONLY.includes(p));
		if (extra.length) {
			return fatal(
				step,
				`this key can do more than send game data (${short(extra.join(", "), 120)}${Array.isArray(body.roles) ? `; roles ${short(body.roles.join(", "), 60)}` : ""})`,
				`the settings record is readable by every script in your game, so it must only hold a key with the fleet role alone (permission ingest:write only). ${hint}`,
				reply.ms,
			);
		}
		if (!permissions.includes("ingest:write")) return fatal(step, "this key can't send game data (no ingest:write: it doesn't have the fleet role)", hint, reply.ms);
	} else if (body.role !== "game" && body.role !== "ingest") {
		return fatal(step, `${host}/v1/auth/check says role ${short(body.role, 30)}, not a fleet API key`, hint, reply.ms);
	}
	// `parts` (what the server runs): a fleet API key writes to every part that runs. A server that doesn't say can't be asked.
	const parts = typeof body.parts === "object" && body.parts !== null ? (body.parts as Record<string, unknown>) : typeof body.valid === "object" && body.valid !== null ? (body.valid as Record<string, unknown>) : undefined;
	const off = parts ? input.parts.filter((part) => parts[part] !== true) : [];
	if (off.length) return fail(step, `the key is accepted, but the backend doesn't run its ${off.join(" and ")} part${off.length === 1 ? "" : "s"}`, PART_OFF(off), reply.ms);
	return pass(step, `accepted as the fleet API key (write-only)${parts && input.parts.length ? `, the backend runs ${input.parts.join(" and ")}` : ""}${input.note ?? ""}`, reply.ms);
}

/** Servers before /v1/auth/check: GET /v1/settings takes a fleet or admin API key and changes nothing. */
async function legacyTokenStep(doFetch: typeof fetch, base: string, host: string, token: string, timeoutMs: number, step: "token" | "key", hint: string): Promise<EndpointStep> {
	const outcome = await get(doFetch, `${base}/v1/settings`, token, timeoutMs);
	if (outcome.reply && (outcome.reply.status === 401 || outcome.reply.status === 403)) {
		return fail(step, `the server refused the token (HTTP ${outcome.reply.status})`, hint, outcome.reply.ms);
	}
	if (outcome.reply?.status === 404) return fail(step, `${host} has neither /v1/auth/check nor /v1/settings`, "that address isn't the TypeTorch backend (or it is too old): check the URL, or update the server", outcome.reply.ms);
	const failed = failedRequest(step, `${host}/v1/settings`, host, outcome, timeoutMs, token);
	if (failed) return failed;
	return pass(step, "accepted (an older server without /v1/auth/check: checked through /v1/settings, which can't tell a fleet API key from an admin API key; update the server for the full check)", outcome.reply!.ms);
}

/** GET <base>/v1/auth/check with the admin API key: role "admin". `name`: the variable it came from (messages). */
async function adminStep(doFetch: typeof fetch, base: string, host: string, token: string, timeoutMs: number, name: string = ADMIN_TOKEN_VAR): Promise<EndpointStep> {
	const outcome = await get(doFetch, `${base}/v1/auth/check`, token, timeoutMs);
	const hint = name === ADMIN_TOKEN_VAR ? `${ADMIN_TOKEN_VAR} must be an admin API key of this backend (the server's ${ADMIN_TOKEN_VAR}, or a key with the admin role), in the game repo's .env` : `${name} must be that backend's admin API key (its own ${ADMIN_TOKEN_VAR}), in the game repo's .env or the environment`;
	if (outcome.reply && (outcome.reply.status === 401 || outcome.reply.status === 403)) return fail("admin", `the backend refused ${name} (HTTP ${outcome.reply.status})`, hint, outcome.reply.ms);
	if (outcome.reply?.status === 404) {
		return fail("admin", `${host}/v1/auth/check answered 404 for the admin API key`, "the backend's admin IP allow list (TYPETORCH_ADMIN_ALLOW_IPS) doesn't include this PC's address, or the server is older than /v1/auth/check: add this address, or update it", outcome.reply.ms);
	}
	if (outcome.reply?.status === 429) return fail("admin", "the server is rate-limiting this client (HTTP 429)", "wait a minute and run it again");
	const failed = failedRequest("admin", `${host}/v1/auth/check`, host, outcome, timeoutMs, token);
	if (failed) return failed;
	const body = parseJson(outcome.reply!.text);
	if (body?.role === "admin") return pass("admin", `${name} accepted as the admin key (your CLI: reads, API keys, roles and users)`, outcome.reply!.ms);
	const permissions = body ? permissionsOf(body) : undefined;
	if (permissions && body?.ok === true) {
		// A backend with roles: a key has roles. Write-only = the fleet key; anything else short of admin is named by what it may do.
		if (permissions.length > 0 && permissions.every((p) => WRITE_ONLY.includes(p))) return fail("admin", `${name} is the backend's fleet key (game servers send data with it), not its admin API key`, hint, outcome.reply!.ms);
		return fail("admin", `${name} is accepted, but it isn't an admin key (it may only: ${short(permissions.join(", ") || "nothing", 120)})`, `${hint}; a key with the admin role also works`, outcome.reply!.ms);
	}
	if (body?.role === "game" || body?.role === "ingest") return fail("admin", `${name} is the backend's fleet API key, not its admin API key`, hint, outcome.reply!.ms);
	return fail("admin", `${host}/v1/auth/check answered something unexpected: ${shortBody(scrub(outcome.reply!.text, token), 80)}`, "update the backend, or check the URL points at it", outcome.reply!.ms);
}

// Backend ---------------------------------------------------------------------------------------------------------------

export interface BackendEndpointInput extends EndpointOptions {
	url: unknown;
	/** TYPETORCH_API_KEY (the fleet API key). */
	key: unknown;
	/** TYPETORCH_ADMIN_TOKEN; undefined = not set. */
	admin?: unknown;
	/** Fail (not skip) the admin step when there is no admin API key (`backend setup`). */
	requireAdmin?: boolean;
	/** Fail (not skip) the key step when there is no fleet API key (default true). */
	requireKey?: boolean;
	/**
	 * true (default): the rules for the record's address (the kernel's Fleet module: https only, its characters). false:
	 * typetorch.json `backend.url` that only this CLI reads (http on localhost is fine).
	 */
	kernelRules?: boolean;
	/**
	 * The parts the fleet API key must reach (default fleet and analytics). Just fleet when the record's analytics sink is
	 * Basin: a fleet-only backend (TYPETORCH_PARTS=fleet) is then right (plans/35 B).
	 */
	parts?: Part[];
}

/** The checks for the backend: url, healthz, the fleet API key (role game, parts fleet + analytics) and the admin API key. */
export async function checkBackendEndpoint(input: BackendEndpointInput): Promise<EndpointReport> {
	const doFetch = input.fetch ?? fetch;
	const timeoutMs = input.timeoutMs ?? CHECK_TIMEOUT_MS;
	const key = typeof input.key === "string" && input.key !== "" ? input.key : undefined;
	const admin = typeof input.admin === "string" && input.admin !== "" ? input.admin : undefined;
	if (key) registerSecret(key);
	if (admin) registerSecret(admin);
	const { step: url, base, host } = fleetUrlStep(input.url, input.kernelRules ?? true, "backend");
	const steps: EndpointStep[] = [url];
	// Known without asking the server, so it holds even when the server doesn't answer (--force can't skip it, M2).
	const sameAsAdmin = key !== undefined && admin !== undefined && key === admin;
	const sameStep = () => fatal("key", `${BACKEND_KEY_VAR} and ${ADMIN_TOKEN_VAR} are the same value`, "they must differ: the fleet API key sits in every game server, the admin API key must not");
	if (!url.ok || !base || !host) {
		steps.push(skip("healthz", "not checked: the URL is not usable"), sameAsAdmin ? sameStep() : skip("key", "not checked: the URL is not usable"), skip("admin", "not checked: the URL is not usable"));
		return reportOf("backend", steps, host);
	}
	const healthz = await healthzStep(doFetch, base, host, timeoutMs, key);
	steps.push(healthz);
	if (!healthz.ok) {
		steps.push(sameAsAdmin ? sameStep() : skip("key", "not checked: the server didn't answer"), skip("admin", "not checked: the server didn't answer"));
		return reportOf("backend", steps, host);
	}
	if (!key) steps.push(input.requireKey === false ? skip("key", `no ${BACKEND_KEY_VAR}`) : fail("key", `no ${BACKEND_KEY_VAR} (the backend's fleet API key)`, GAME_KEY_HINT("backend")));
	else {
		const shape = fleetTokenShape(key);
		if (sameAsAdmin) steps.push(sameStep());
		else if (shape) steps.push(fail("key", `${BACKEND_KEY_VAR}: ${shape}`, GAME_KEY_HINT("backend")));
		else {
			const parts = input.parts ?? ["fleet", "analytics"];
			const note = parts.includes("analytics") ? undefined : " (analytics goes to Basin, so the analytics part may be off)";
			steps.push(await tokenStep(doFetch, base, host, key, { parts, target: "backend", step: "key", note }, timeoutMs));
		}
	}
	if (!admin) steps.push(input.requireAdmin ? fail("admin", `no ${ADMIN_TOKEN_VAR} (the backend's admin API key)`, `put it in the game repo's .env: the CLI reads servers, reports and alerts with it, creates the fleet API key and adds the owners as backend users`) : skip("admin", `no ${ADMIN_TOKEN_VAR}`));
	else if (admin === key) steps.push(skip("admin", "not checked: the same value as the fleet API key"));
	else steps.push(await adminStep(doFetch, base, host, admin, timeoutMs));
	return reportOf("backend", steps, host);
}

/**
 * The optional ingest address (`backend.ingest`, plans/35 C): url (the kernel's rules: game servers post there),
 * healthz, and the fleet API key answers role "game" there (GET /v1/auth/check, no side effects). No parts: an ingest node
 * only takes events.
 */
export async function checkIngestEndpoint(input: EndpointOptions & { url: unknown; key: unknown }): Promise<EndpointReport> {
	const doFetch = input.fetch ?? fetch;
	const timeoutMs = input.timeoutMs ?? CHECK_TIMEOUT_MS;
	const key = typeof input.key === "string" && input.key !== "" ? input.key : undefined;
	if (key) registerSecret(key);
	const { step: url, base, host } = fleetUrlStep(input.url, true, "backend");
	if (!url.ok || !base || !host) return reportOf("ingest", [url, skip("healthz", "not checked: the URL is not usable"), skip("key", "not checked: the URL is not usable")], host);
	const healthz = await healthzStep(doFetch, base, host, timeoutMs, key);
	if (!healthz.ok) return reportOf("ingest", [url, healthz, skip("key", "not checked: the server didn't answer")], host);
	if (!key) return reportOf("ingest", [url, healthz, fail("key", `no ${BACKEND_KEY_VAR} (the backend's fleet API key)`, GAME_KEY_HINT("backend"))], host);
	const keyStep = await tokenStep(doFetch, base, host, key, { parts: [], target: "backend", step: "key", note: " at the ingest address" }, timeoutMs);
	return reportOf("ingest", [url, healthz, keyStep], host);
}

/**
 * The OLD server of a move (`backend migrate --from`): url, healthz, and its admin API key (TYPETORCH_OLD_ADMIN_TOKEN)
 * answers role "admin" there. The CLI only reads with it; the new server pulls the history with it.
 */
export async function checkOldBackend(input: EndpointOptions & { url: unknown; admin: string; name: string }): Promise<EndpointReport> {
	const doFetch = input.fetch ?? fetch;
	const timeoutMs = input.timeoutMs ?? CHECK_TIMEOUT_MS;
	registerSecret(input.admin);
	const { step: url, base, host } = fleetUrlStep(input.url, false, "backend");
	if (!url.ok || !base || !host) return reportOf("backend", [url, skip("healthz", "not checked: the URL is not usable"), skip("admin", "not checked: the URL is not usable")], host);
	const healthz = await healthzStep(doFetch, base, host, timeoutMs, input.admin);
	if (!healthz.ok) return reportOf("backend", [url, healthz, skip("admin", "not checked: the server didn't answer")], host);
	return reportOf("backend", [url, healthz, await adminStep(doFetch, base, host, input.admin, timeoutMs, input.name)], host);
}

// Fleet -----------------------------------------------------------------------------------------------------------------

/** The checks for `settings.fleet` = { url, token } (or typetorch.json `fleet.url` with `kernelRules: false`). */
export async function checkFleetEndpoint(input: FleetEndpointInput): Promise<EndpointReport> {
	const doFetch = input.fetch ?? fetch;
	const timeoutMs = input.timeoutMs ?? CHECK_TIMEOUT_MS;
	const token = typeof input.token === "string" ? input.token : undefined;
	if (token) registerSecret(token);
	const kernelRules = input.kernelRules ?? true;
	const { step: url, base, host } = fleetUrlStep(input.url, kernelRules);
	const steps: EndpointStep[] = [url];
	if (!url.ok || !base || !host) {
		steps.push(skip("healthz", "not checked: the URL is not usable"), skip("token", "not checked: the URL is not usable"));
		return reportOf("fleet", steps, host);
	}
	const healthz = await healthzStep(doFetch, base, host, timeoutMs, token);
	steps.push(healthz);
	if (!healthz.ok) {
		steps.push(skip("token", "not checked: the server didn't answer"));
		return reportOf("fleet", steps, host);
	}
	if (token === undefined && !kernelRules) {
		steps.push(skip("token", "no token given"));
		return reportOf("fleet", steps, host);
	}
	const shape = kernelRules ? fleetTokenShape(token) : undefined;
	if (shape) {
		steps.push(fail("token", shape, GAME_KEY_HINT("fleet")));
		return reportOf("fleet", steps, host);
	}
	steps.push(await tokenStep(doFetch, base, host, token as string, { parts: ["fleet"], target: "fleet" }, timeoutMs));
	return reportOf("fleet", steps, host);
}

// Analytics -------------------------------------------------------------------------------------------------------------

function analyticsUrl(value: unknown, field: string, allowHttpLoopback: boolean): { url?: URL; problem?: string } {
	if (typeof value !== "string" || value === "" || value.length > 2048) return { problem: `${field} must be a URL` };
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return { problem: `${field} ${short(value, 80)} isn't a URL` };
	}
	if (url.protocol !== "https:" && !(allowHttpLoopback && url.protocol === "http:" && isLoopback(url))) {
		return { problem: `${field} ${short(value, 80)} must be https (Roblox game servers only reach https endpoints)` };
	}
	if (url.username || url.password) return { problem: `${field} must not hold credentials (put the token in "token")` };
	if (/\s/.test(value)) return { problem: `${field} contains spaces` };
	return { url };
}

/**
 * The checks for the `analytics` settings value: { backend: "duckdb" | "basin", events, recordings?, token?, identity? ... }.
 * The shape is validated here only as far as the endpoint goes (analytics' own validateSettings checks the dials).
 */
export async function checkAnalyticsEndpoint(settings: unknown, options: EndpointOptions & { tokenInSecret?: boolean } = {}): Promise<EndpointReport> {
	const doFetch = options.fetch ?? fetch;
	const timeoutMs = options.timeoutMs ?? CHECK_TIMEOUT_MS;
	const raw = typeof settings === "object" && settings !== null && !Array.isArray(settings) ? (settings as Record<string, unknown>) : undefined;
	if (!raw) return reportOf("analytics", [fail("url", "the analytics settings must be a JSON object", 'e.g. {"backend":"duckdb","events":"https://<host>/v1/ingest","token":"<ingest token>"}'), skip("healthz", "not checked"), skip("token", "not checked")]);
	const token = typeof raw.token === "string" ? raw.token : undefined;
	if (token) registerSecret(token);
	const backend = raw.backend;
	const skipped = (reason: string): EndpointStep[] => [skip("healthz", reason), skip("token", reason)];
	if (backend !== "duckdb" && backend !== "basin") {
		return reportOf("analytics", [fail("url", `backend ${short(backend ?? "(missing)", 40)} must be "duckdb" or "basin"`, "duckdb: your own analytics server; basin: Cloudflare Basin streams"), ...skipped("not checked: the settings are not usable")]);
	}
	const problems: string[] = [];
	const events = analyticsUrl(raw.events, "events", backend === "duckdb");
	if (events.problem) problems.push(events.problem);
	let recordings: URL | undefined;
	if (raw.recordings !== undefined) {
		const checked = analyticsUrl(raw.recordings, "recordings", false);
		if (checked.problem) problems.push(checked.problem);
		else recordings = checked.url;
	} else if (backend === "basin") problems.push("basin needs a recordings stream URL too (recordings)");
	if (raw.identity !== undefined) {
		const checked = analyticsUrl(raw.identity, "identity", false);
		if (checked.problem) problems.push(checked.problem);
	}
	if (raw.token !== undefined && (typeof raw.token !== "string" || raw.token === "" || /\s/.test(raw.token) || raw.token.length > ANALYTICS_TOKEN_MAX)) {
		problems.push("token must be a non-empty string without spaces");
	}
	if (backend === "duckdb" && raw.token === undefined) problems.push("duckdb needs the server's ingest token (token): without it every upload is refused (401)");
	let base: string | undefined;
	if (events.url && backend === "duckdb") {
		const path = events.url.pathname.replace(/\/+$/, "");
		if (events.url.search || events.url.hash) problems.push("events must not have a query or fragment");
		if (!path.endsWith(INGEST_PATH)) problems.push(`events ${short(String(raw.events), 80)} must end in ${INGEST_PATH}`);
		else base = `${events.url.origin}${path.slice(0, -INGEST_PATH.length)}`;
	}
	const host = events.url?.host;
	if (problems.length) {
		return reportOf("analytics", [fail("url", problems.join("; "), backend === "duckdb" ? `events is <server address>${INGEST_PATH}, e.g. https://abc.trycloudflare.com${INGEST_PATH}; ${LOCAL_BACKEND_HINT}` : "events and recordings are the two Basin stream URLs (https://<stream id>.ingest.cloudflare.com)"), ...skipped("not checked: the settings are not usable")], host);
	}
	const url = pass("url", `${backend} at ${host}${events.url!.protocol === "http:" ? " over http (loopback: works in Studio only; live servers need https)" : " over https"}`);
	if (backend === "basin") return checkBasin(doFetch, url, events.url!, recordings, token, timeoutMs, options.tokenInSecret === true);
	const healthz = await healthzStep(doFetch, base!, host!, timeoutMs, token);
	if (!healthz.ok) return reportOf("analytics", [url, healthz, skip("token", "not checked: the server didn't answer")], host);
	return reportOf("analytics", [url, healthz, await tokenStep(doFetch, base!, host!, token!, { parts: ["analytics"], target: "analytics" }, timeoutMs)], host);
}

/** Basin: any HTTP answer from each stream URL means it exists; 401/403 with the token is a failure (see the module comment). */
async function checkBasin(doFetch: typeof fetch, url: EndpointStep, events: URL, recordings: URL | undefined, token: string | undefined, timeoutMs: number, tokenInSecret: boolean): Promise<EndpointReport> {
	const host = events.host;
	let ms = 0;
	let refused: number | undefined;
	for (const stream of [events, recordings]) {
		if (!stream) continue;
		const outcome = await get(doFetch, stream.toString(), token, timeoutMs);
		if (outcome.error) {
			const failedStep = failedRequest("healthz", stream.host, stream.host, outcome, timeoutMs, token)!;
			const wrongStream = /ENOTFOUND/.test(failedStep.detail) ? "; a wrong stream id doesn't resolve: copy the URL from the Basin dashboard (wrangler basin pipelines streams get)" : "";
			return reportOf("analytics", [url, { ...failedStep, hint: `${failedStep.hint ?? "check the stream URL"}${wrongStream}` }, skip("token", "not checked: a stream didn't answer")], host);
		}
		ms = Math.max(ms, outcome.reply.ms);
		if (outcome.reply.status === 401 || outcome.reply.status === 403) refused = outcome.reply.status;
		if (outcome.reply.status >= 500) {
			return reportOf("analytics", [url, fail("healthz", `${stream.host} answered HTTP ${outcome.reply.status}`, "Cloudflare is failing on that stream; try again in a minute, and check the stream is enabled for HTTP ingest", outcome.reply.ms), skip("token", "not checked")], host);
		}
	}
	const healthz = pass("healthz", `the Basin stream URL${recordings ? "s" : ""} answered (any HTTP status counts: Basin has no /healthz)`, ms);
	if (!token && tokenInSecret) return reportOf("analytics", [url, healthz, skip("token", "not checked: the token is in the Secrets Store, which can't be read back")], host);
	if (refused !== undefined) {
		return reportOf("analytics", [url, healthz, fail("token", `Basin refused the token (HTTP ${refused})`, "use an API token with the 'Basin Pipelines Send' permission, or switch off 'Require authentication' on the stream")], host);
	}
	const note = token ? "no side-effect-free check exists for Basin: a wrong token shows up as 401 on the first upload (dev menu > Status > Analytics)" : "no token set: right only when the stream doesn't require authentication";
	return reportOf("analytics", [url, healthz, skip("token", note)], host);
}

// Output ----------------------------------------------------------------------------------------------------------------

/** The lines for one report: "ok   url       ..." / "FAIL healthz   ..." with the fix under a failure. */
export function formatReport(report: EndpointReport, color = true): string[] {
	const paint = { ok: color ? green : (t: string) => t, fail: color ? red : (t: string) => t, skip: color ? dim : (t: string) => t };
	const lines: string[] = [];
	for (const step of report.steps) {
		const label = step.skipped ? paint.skip("skip") : step.ok ? paint.ok("ok  ") : paint.fail("FAIL");
		lines.push(`  ${label} ${report.target} ${step.step.padEnd(7)} ${step.skipped ? paint.skip(step.detail) : step.detail}`);
		if (!step.ok && step.hint) lines.push(`       fix: ${step.hint}`);
	}
	return lines;
}

/** JSON-safe form of reports (no tokens exist in them). */
export function reportsJson(reports: EndpointReport[]) {
	return reports.map((r) => ({ target: r.target, host: r.host ?? null, ok: r.ok, steps: r.steps }));
}

export class EndpointCheckError extends Error {
	override name = "EndpointCheckError";
	constructor(
		message: string,
		readonly reports: EndpointReport[],
	) {
		super(message);
	}
}

/** Failed steps over all reports. */
export function failedSteps(reports: EndpointReport[]): { target: EndpointTarget; step: EndpointStep }[] {
	return reports.flatMap((r) => r.steps.filter((s) => !s.ok).map((step) => ({ target: r.target, step })));
}

/**
 * Stops the write when a check failed: throws an error that lists every failure with its fix (the CLI prints it in
 * red, exit 1). With `force` the failures are warnings and the write goes ahead, except a `fatal` one (the admin
 * token, or anything else that isn't the fleet API key, in the key's place: security review M2), which always throws.
 * Passing reports print as dim lines.
 * Returns true when the write may go ahead with failures ignored (`force`).
 */
export function enforceEndpoints(input: { reports: EndpointReport[]; what: string; force?: boolean }): boolean {
	const failures = failedSteps(input.reports);
	for (const report of input.reports) {
		const lines = formatReport(report);
		if (failures.length === 0) for (const line of lines) info(dim(line));
	}
	if (failures.length === 0) return false;
	const detail = input.reports.flatMap((r) => formatReport(r, false).filter((line) => !line.includes(" skip "))).join("\n");
	// M2: a value that isn't the write-only fleet API key (the admin API key above all) never goes into the record, --force or not.
	const fatalFailures = failures.filter((f) => f.step.fatal);
	if (fatalFailures.length) {
		throw new EndpointCheckError(
			`refusing to write ${input.what}: ${fatalFailures.map((f) => f.step.detail).join("; ")}. --force cannot override this: the admin API key must never reach game servers (the settings record is readable by every server script); put the backend's API key (${BACKEND_KEY_VAR}) there. Nothing was signed or written\n${detail}`,
			input.reports,
		);
	}
	if (input.force) {
		warn(`--force: writing ${input.what} although ${failures.length} check${failures.length === 1 ? "" : "s"} failed (game servers will fail the same way until it is fixed):\n${detail}`);
		return true;
	}
	throw new EndpointCheckError(
		`refusing to write ${input.what}: ${failures.length} check${failures.length === 1 ? "" : "s"} failed, nothing was signed or written\n${detail}\nFix that and run it again, or pass --force to write it anyway.`,
		input.reports,
	);
}

/** One line for a report: "fleet abc.trycloudflare.com: url ok, healthz ok (212 ms), token ok" (doctor and summaries). */
export function summarizeReport(report: EndpointReport): string {
	return `${report.target}${report.host ? ` ${report.host}` : ""}: ${report.steps.map((s) => `${s.step} ${s.skipped ? "skipped" : s.ok ? "ok" : "FAILED"}`).join(", ")}`;
}
