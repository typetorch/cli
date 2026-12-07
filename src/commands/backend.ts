/**
 * `typetorch backend setup`: points game servers at the TypeTorch backend (plans/21 B). It checks the endpoint first
 * (endpoints.ts: the URL, GET /healthz, the fleet API key answers role "game" with the fleet and analytics parts
 * running, the admin API key answers role "admin") and refuses a broken one unless --force, then writes the signed
 * settings record's
 *
 *   backend   = { url, key, ingest?, analytics?: { flushSeconds, recordShare, experiments } }
 *   fleet     = { url, token: key }                                   (kernels 0.3.8/0.3.9 read this one)
 *   analytics = { backend: "duckdb", events: url/v1/ingest, token: key, ... }   (frameworks before 0.4; other fields kept)
 *            or { backend: "basin", events, recordings, token: BASIN_SEND_TOKEN, ... }   (every framework: plans/35 B)
 *
 * (the experiment overrides, `typetorch experiment`'s, are kept: backend.analytics' or else the old section's, in both)
 * The sink: `--analytics basin --events <url> --recordings <url>` writes a Basin sink (the key check then accepts a
 * fleet-only backend), `--analytics duckdb` moves analytics back to the backend, and without `--analytics` the record's
 * sink is kept (CLI 0.18 replaced a Basin sink). `--ingest <url>` / `--ingest none` sets / removes `backend.ingest`
 * (separate ingest servers, plans/35 C; checked: /healthz and the fleet API key there); without it, it is kept.
 * `backend migrate` (commands/migrate-backend.ts) moves history between servers and Basin.
 * with both prod keys, pings servers, adds typetorch.json's owners as backend users once and sets typetorch.json
 * `backend.url` (dropping CLI 0.8's `fleet`). The fleet API key: the record's while it works, else TYPETORCH_API_KEY,
 * else one setup creates with TYPETORCH_ADMIN_TOKEN (the CLI's admin API key); saved into .env when .env has none;
 * `--new-key` rotates it (backendsetup.ts). Neither key is printed or passed on a command line.
 *
 * Replaces `typetorch fleet setup` and `typetorch settings set analytics` (CLI 0.8).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { flagBool, flagString, parseArgs, UsageError, type ParsedArgs } from "../args.ts";
import { BACKEND_CONFIG_FILE, DEFAULT_PORT, readLocalBackendConfig, runLocalBackend, spawnChild } from "../backendrun.ts";
import { sleep, which } from "../runtime.ts";
import { backendCredentialsWarned, configOwners, ownersOf, type CreatedApiKey } from "../backend.ts";
import { addOwnersOnce, createFleetKey, describeOwnersAdded, fleetKeyName, fleetKeyWorks, keyIdOf, noKeysApi, revokeQuietly, type OwnersAdded } from "../backendsetup.ts";
import { experimentsOf } from "../experiments.ts";
import { extendedOf } from "../extended.ts";
import { backendUrlError, updateProjectConfig, type Project } from "../config.ts";
import { checkAnalyticsEndpoint, checkBackendEndpoint, checkIngestEndpoint, enforceEndpoints, reportsJson, type EndpointReport } from "../endpoints.ts";
import { ADMIN_TOKEN_VAR, BACKEND_KEY_VAR, BASIN_SEND_TOKEN_VAR, childEnv, registerSecret, Settings, settings, upsertDotEnv, useSettings } from "../env.ts";
import { bold, dim, emitJson, info, isJson, warn } from "../log.ts";
import type { OpenCloud } from "../opencloud.ts";
import {
	describeFields,
	encodeBody,
	FLUSH_SECONDS_BOUNDS,
	basinSinkOf,
	maskSecrets,
	readSettings,
	RECORD_SHARE_BOUNDS,
	settingsTrust,
	trustedBody,
	withBackend,
	type BackendAnalytics,
	type BasinSink,
	type SettingsBody,
} from "../settings.ts";
import type { DualSigner } from "../signing.ts";
import { loadSigner } from "../keyfiles.ts";
import { KEY_FILE_FLAGS, openCloud, project, signingKeyPaths } from "./common.ts";
import { streamUrlError } from "../migration.ts";
import { MIGRATE_FLAGS, MIGRATE_ONLY_FLAGS, MIGRATE_USAGE, migrateCommand, type MigrateDeps } from "./migrate-backend.ts";
import { changeSettings, ENDPOINT_SECTIONS, reportChange, settingsSigner } from "./settings.ts";

/** `backend bless` is gone (2026-12-06): one line instead of the command. */
export const BLESS_REMOVED = "backend bless was removed: blessing is gone, a user's roles decide access. Sign in with Roblox (typetorch users lists who may), or use an API key (typetorch apikeys create)";

export const backendFlags = {
	url: "string",
	"flush-seconds": "string",
	"record-share": "string",
	"dry-run": "boolean",
	"no-ping": "boolean",
	force: "boolean",
	"new-key": "boolean",
	/** Only so `backend bless --no-open` (removed) reaches its one line. */
	"no-open": "boolean",
	"backend-dir": "string",
	port: "string",
	cloudflared: "string",
	analytics: "string",
	events: "string",
	recordings: "string",
	ingest: "string",
	"inline-secrets": "boolean",
	...MIGRATE_FLAGS,
	...KEY_FILE_FLAGS,
} as const;

export const BACKEND_USAGE = `typetorch backend setup [--url <https url>] [--analytics basin|duckdb] [--events <url> --recordings <url>]
                        [--ingest <https url>|none] [--flush-seconds <5-300>] [--record-share <0-1>] [--dry-run]
                        [--new-key] [--force] [--no-ping] [--key-file <path>] [--fallback-key-file <path>]

  Points game servers at the TypeTorch backend (fleet status, analytics, error logs; one URL, one fleet API key).
  The fleet API key (role fleet, write-only): the settings record's while it still works there; else ${BACKEND_KEY_VAR};
  else setup creates one on the backend with ${ADMIN_TOKEN_VAR} (named fleet.u<universeId>.<time>). It is saved as
  ${BACKEND_KEY_VAR} in .env when .env has none. A backend too old for API keys needs the server's ${BACKEND_KEY_VAR}
  in .env.
  Checked first (--dry-run too), so a broken address or key never reaches game servers:
    url      parses, https, the server's base address, only the characters the kernel accepts
    healthz  GET <url>/healthz answers {"ok":true} within 5 s
    key      GET <url>/v1/auth/check with the fleet API key says role "game" (write-only) and that the fleet and
             analytics parts run (just fleet when analytics goes to Basin)
    ingest   with --ingest (or one in the record): <ingest>/healthz, and the fleet API key says role "game" there
    basin    with a Basin sink: both stream URLs answer and don't refuse ${BASIN_SEND_TOKEN_VAR}
    admin    GET <url>/v1/auth/check with ${ADMIN_TOKEN_VAR} says role "admin" (the CLI's reads, keys and users)
  A failure prints what is wrong and how to fix it, writes nothing and exits 1; --force writes it anyway (the failures
  print as warnings). Then it writes the signed settings record's backend = {url, key, analytics?} and, for kernels
  before 0.4, the fleet and analytics sections derived from it (experiment overrides are kept, in both sections),
  pings servers, adds typetorch.json's owners as backend users with the admin role (once: existing users are left as
  they are; edit them with typetorch users) and sets typetorch.json backend.url. Running it again changes nothing new.
  A backend before users and roles gets the record's owners the old way (PUT /v1/access), with one line saying so.
  --url            the backend's public https address (default: typetorch.json backend.url)
  --analytics      where analytics goes. basin: the record's analytics = {backend: "basin", events, recordings, token}
                   with the send token from ${BASIN_SEND_TOKEN_VAR} (env / .env, never on the command line); the
                   backend keeps the fleet API, error logs and identities, and the key check accepts a fleet-only
                   backend (TYPETORCH_PARTS=fleet). duckdb: back to the backend. Without it the record's sink is kept
  --events, --recordings  the two Basin stream URLs (https://<stream id>.ingest.cloudflare.com; default: the record's)
  --ingest         separate ingest servers' https address (backend.ingest: framework 0.7.2+ posts events there with the
                   same key; checked: /healthz and the fleet API key answers role "game" there); none removes it; without
                   it the record's is kept
  --new-key        rotate the fleet API key: create a new one, sign it into the record (servers switch at the ping),
                   save it in .env, then revoke the old one (an old key from the server's environment: remove it there)
  --flush-seconds  seconds between analytics sends (default: the record's, else the framework's ~15)
  --record-share   share (0-1) of new players whose first session is recorded in detail (default: the record's)
  --inline-secrets write the keys inline again after \`typetorch settings secrets inline off\` (without it, a token
                   whose secret the record names stays out of the record)
  API keys: ${ADMIN_TOKEN_VAR} (the CLI's admin API key) and ${BACKEND_KEY_VAR} (the fleet API key), from the
  environment or the game repo's .env (never printed, never on a command line). Needs both signing keys and the
  deploy key's DataStore read/create/update scopes. Replaces \`fleet setup\` and \`settings set analytics\` (CLI 0.8).

typetorch backend run [--backend-dir <checkout>] [--port <n>] [--cloudflared <path>]

  The backend on this PC behind a Cloudflare quick tunnel (no account): starts the backend checkout's server with
  ${ADMIN_TOKEN_VAR} (and ${BACKEND_KEY_VAR} when set: an older backend needs it to start), opens the tunnel, and runs \`backend setup --url <tunnel>\` each time the tunnel's address changes, so
  game servers follow it within seconds. Restarts the tunnel or the server when either drops; Ctrl+C stops both.
  \`typetorch init\` sets it up (.typetorch/backend.json holds the checkout folder and the port) and registers it as a
  login task. The current address is in .typetorch/backend-run.json. The explorer is http://localhost:<port> (sign in
  with the admin API key; Roblox sign-in needs a fixed address, which a quick tunnel is not).
  --backend-dir    the typetorch/backend checkout (default: .typetorch/backend.json)
  --port           the local port (default 8787)
  --cloudflared    cloudflared's path when it is not on PATH

${MIGRATE_USAGE}`;

function dial(args: ParsedArgs, flag: string, [low, high]: readonly [number, number]): number | undefined {
	const raw = flagString(args, flag);
	if (raw === undefined) return undefined;
	const value = Number(raw);
	if (raw.trim() === "" || !Number.isFinite(value) || value < low || value > high) throw new UsageError(`--${flag} must be a number from ${low} to ${high}, got "${raw}"`);
	return value;
}

/**
 * The analytics dials to write: the flags, else what the record has (its backend section, else the old analytics).
 * The experiment overrides always carry over (`typetorch experiment` owns them): the backend's, else the old
 * section's, so a record from before they moved to `backend.analytics` keeps them. So do the extended recording dials
 * (`typetorch analytics extended`; with a Basin sink the analytics section's, extended.ts `extendedOf`).
 */
export function analyticsDials(body: SettingsBody, flags: BackendAnalytics): BackendAnalytics | undefined {
	const old: BackendAnalytics = body.backend?.analytics ?? {
		...(typeof body.analytics?.flushSeconds === "number" ? { flushSeconds: body.analytics.flushSeconds } : {}),
		...(typeof body.analytics?.recordShare === "number" ? { recordShare: body.analytics.recordShare } : {}),
	};
	const experiments = experimentsOf(body);
	const extended = extendedOf(body);
	const dials: BackendAnalytics = { ...old, ...flags };
	delete dials.experiments;
	delete dials.extended;
	if (Object.keys(experiments).length) dials.experiments = JSON.parse(JSON.stringify(experiments)) as BackendAnalytics["experiments"];
	if (Object.keys(extended).length) dials.extended = extended;
	return Object.keys(dials).length ? dials : undefined;
}

/** How long a rotated-out fleet key keeps working: the servers' 60 s settings refresh, and some. */
const OLD_KEY_GRACE_MS = 75_000;

export async function backendCommand(args: ParsedArgs, deps: { oc?: Pick<OpenCloud, "request" | "publishMessage">; signer?: DualSigner; fetch?: typeof fetch; wait?: (ms: number) => Promise<void> } & Omit<MigrateDeps, "oc" | "fetch"> = {}) {
	const [sub, extra] = args.positionals;
	if (sub === "bless") throw new Error(BLESS_REMOVED);
	if (sub === "run") {
		if (extra !== undefined) throw new UsageError(`unexpected argument "${extra}"`);
		return backendRun(args);
	}
	if (sub === "migrate") return migrateCommand(args, deps);
	if (sub !== "setup") throw new UsageError(`unknown backend subcommand "${sub ?? ""}" (setup, run, migrate)`);
	for (const flag of ["backend-dir", "port", "cloudflared"]) if (flagString(args, flag) !== undefined) throw new UsageError(`--${flag} belongs to \`backend run\``);
	if (flagBool(args, "no-open")) throw new UsageError("--no-open belonged to `backend bless`, which was removed");
	for (const flag of MIGRATE_ONLY_FLAGS) if (args.flags[flag] !== undefined) throw new UsageError(`--${flag} belongs to \`backend migrate\``);
	if (extra !== undefined) throw new UsageError(`unexpected argument "${extra}"`);
	const proj = project(args);
	const url = (flagString(args, "url") ?? proj.config.backend?.url)?.replace(/\/+$/, "");
	if (!url) throw new UsageError("which backend? pass --url https://<host> (it is then kept in typetorch.json backend.url)");
	const problem = backendUrlError(url);
	if (problem) throw new UsageError(`--url ${problem}`);
	const flags: BackendAnalytics = {};
	const flush = dial(args, "flush-seconds", FLUSH_SECONDS_BOUNDS);
	const share = dial(args, "record-share", RECORD_SHARE_BOUNDS);
	if (flush !== undefined) flags.flushSeconds = flush;
	if (share !== undefined) flags.recordShare = share;
	const dryRun = flagBool(args, "dry-run");
	const force = flagBool(args, "force");
	const request = sinkRequest(args);
	const ingestFlag = ingestRequest(args);
	const inlineSecrets = flagBool(args, "inline-secrets");

	// The Open Cloud deploy key first: without it nothing can be written (and a CLI 0.8 env, where TYPETORCH_API_KEY was
	// the Roblox key, gets the rename hint here before anything is sent to the backend).
	const oc = deps.oc ?? openCloud("deploy")!;
	const creds = backendCredentialsWarned();
	if (creds.refused) throw new Error(`${creds.refused}. Nothing was written`);
	const admin = creds.admin?.value;
	const newKey = flagBool(args, "new-key");
	if (newKey && !admin) throw new Error(`--new-key needs ${ADMIN_TOKEN_VAR} (the CLI's admin API key) in ${settings().dotEnv}: it creates the new fleet key with it. Nothing was written`);
	if (!creds.key && !admin) {
		throw new Error(`${ADMIN_TOKEN_VAR} isn't set: backend setup calls the backend with that admin API key (it creates the game servers' fleet API key and adds the owners). Put it in ${settings().dotEnv}. Nothing was written`);
	}
	const adminOptions = admin ? { url, adminToken: admin, fetch: deps.fetch } : undefined;
	// The record as it is now: which sink and ingest address it keeps when no flag changes them (plans/35 B, C), and its
	// fleet key. Only to choose: the write itself starts from the record verified with your keys, and refuses when that
	// one's sink, ingest address or key isn't the one checked here.
	const read = await readSettings(oc, proj.config.universeId);
	if (read.error) throw new Error(`reading the settings record failed: ${read.error}. Nothing was written`);
	// Addresses we send TYPETORCH_API_KEY / BASIN_SEND_TOKEN to come from the flags or a record that verifies with
	// typetorch.json's public keys or your key files (audit S1: game code can write the entry). An unverified record
	// counts as empty here, as it does for the write (which refuses it without --force and drops its fields with it).
	let localSigner = deps.signer;
	if (!localSigner) {
		try {
			localSigner = loadSigner(proj, signingKeyPaths(proj, args));
		} catch {}
	}
	const current = trustedBody(read, settingsTrust(proj.config, localSigner)) ?? {};
	if (read.record && current !== read.body) warn("the stored settings record isn't signed by your keys: its addresses are ignored here (typetorch settings status shows why)");
	const plan = sinkPlan(request, current, inlineSecrets);
	const ingest = ingestFlag === undefined ? current.backend?.ingest : (ingestFlag ?? undefined);

	// The fleet API key (backendsetup.ts): the record's while it still works here, else TYPETORCH_API_KEY, else a new one.
	// The record wins over .env, so a stale .env (another PC, a rotation since) never undoes a rotation.
	const recordKey = current.backend?.key;
	const recordHere = typeof recordKey === "string" && recordKey !== "" && sameUrl(current.backend!.url, url);
	const recordWorks = !newKey && recordHere ? await fleetKeyWorks({ url, key: recordKey!, fetch: deps.fetch }) : "no";
	let choice: { value?: string; source: "env" | "record" | "new"; from: string };
	if (recordWorks !== "no") choice = { value: recordKey!, source: "record", from: `settings record #${read.record?.seq ?? "?"}` };
	// TYPETORCH_API_KEY, unless it is the record's own key that was just refused (revoked): then a new one.
	else if (!newKey && creds.key && !(recordHere && creds.key.value === recordKey)) choice = { value: creds.key.value, source: "env", from: creds.key.name };
	else choice = { source: "new", from: fleetKeyName(proj.config.universeId) };
	if (choice.source === "record" && creds.key && creds.key.value !== recordKey) {
		warn(`${BACKEND_KEY_VAR} (${creds.key.source === "environment" ? "your environment" : creds.key.source}) differs from the settings record's fleet API key, which still works: the record's is kept. Remove ${BACKEND_KEY_VAR} there to have the record's saved, or rotate with --new-key`);
	}
	// The key a rotation replaces (revoked after the record holds the new one). A key of another backend isn't this one's to revoke.
	const replaced = newKey ? (recordHere ? recordKey : current.backend ? undefined : creds.key?.value) : undefined;
	const keyLine = choice.source === "env" ? `fleet key: ${choice.from}` : choice.source === "record" ? `fleet key: the record's (${recordWorks === "yes" ? "still works" : "the server couldn't say"}; kept)` : `fleet key: a new API key ${choice.from} (role fleet)${newKey ? ", replacing the current one" : ""}`;
	// Servers take the key from the secret the record names, which the CLI can't write: a new key would never reach them
	// (and a rotation would revoke the one they use).
	const fleetSecret = (body: SettingsBody): string | undefined => body.secrets?.["backend.key"] ?? body.secrets?.["fleet.token"] ?? (plan.sink === "duckdb" ? body.secrets?.["analytics.token"] : undefined);
	const secretName = fleetSecret(current);
	if (choice.source === "new" && secretName !== undefined) {
		throw new Error(`game servers read the fleet API key from the Roblox secret ${secretName}, which the CLI can't change. Create a key (typetorch apikeys create <name> --role fleet), put it in that secret (Creator Hub) and in ${settings().dotEnv} as ${BACKEND_KEY_VAR}, then run backend setup${newKey ? " without --new-key and revoke the old key" : " again"}. Nothing was written`);
	}

	if (dryRun) {
		const reports: EndpointReport[] = [
			await checkBackendEndpoint({ url, key: choice.value, admin, requireAdmin: true, requireKey: choice.source !== "new", kernelRules: true, fetch: deps.fetch, parts: plan.sink === "duckdb" ? ["fleet", "analytics"] : ["fleet"] }),
		];
		if (plan.sink !== "duckdb") reports.push(await checkAnalyticsEndpoint(plan.sink, { fetch: deps.fetch, tokenInSecret: current.secrets?.["analytics.token"] !== undefined }));
		if (ingest && choice.value) reports.push(await checkIngestEndpoint({ url: ingest, key: choice.value, fetch: deps.fetch }));
		enforceEndpoints({ reports, what: "settings.backend", force });
		const before = current;
		const next = withBackend(JSON.parse(JSON.stringify(before)) as SettingsBody, { url, key: choice.value ?? "(new fleet key)", analytics: analyticsDials(before, flags) }, { sink: plan.sink, ingest: ingestFlag, inlineSecrets });
		const changed = encodeBody(next) !== encodeBody(before);
		const owners = configOwners(proj.config);
		if (isJson()) {
			return emitJson({ dryRun: true, url, changed, key: { source: choice.source, ...(choice.source === "new" ? { name: choice.from } : {}) }, owners: { typetorchJson: owners }, analytics: plan.sink === "duckdb" ? "duckdb" : "basin", ingest: ingest ?? null, seq: read.record ? read.record.seq + (changed ? 1 : 0) : 1, after: maskSecrets(next), checks: reportsJson(reports) });
		}
		info(bold(`dry run: ${changed ? `would write settings #${read.record ? read.record.seq + 1 : 1} (backend ${new URL(url).host})` : "the record already holds this backend"}; then ping servers, add typetorch.json's owners as backend users once, set typetorch.json backend.url`));
		info(dim(`  ${keyLine}${choice.source === "new" ? " (not created in a dry run)" : ""}`));
		info(dim(`  ${sinkLine(plan, request, current)}${ingestLine(ingest, ingestFlag, current) ? `; ${ingestLine(ingest, ingestFlag, current)}` : ""}`));
		info(dim(`  owners in typetorch.json: ${owners.length ? owners.join(", ") : "none"}`));
		for (const line of describeFields(next)) info(`  ${line}`);
		return;
	}

	// Both signing keys first: a PC without them must not make (and revoke) a key on every run.
	const signer = localSigner ?? settingsSigner(proj, args);
	// A new key is made only once the address and the admin key answer, so a broken backend gets no stray key.
	let created: CreatedApiKey | undefined;
	if (choice.source === "new") {
		const pre = await checkBackendEndpoint({ url, key: undefined, admin, requireAdmin: true, requireKey: false, kernelRules: true, fetch: deps.fetch, parts: [] });
		enforceEndpoints({ reports: [pre], what: "settings.backend", force: false });
		try {
			created = await createFleetKey(adminOptions!, choice.from);
		} catch (error) {
			if (noKeysApi(error)) throw new Error(`this backend can't make API keys (it predates them, or its admin allow list leaves this PC out): put the server's ${BACKEND_KEY_VAR} in ${settings().dotEnv}, as before, and run backend setup again (or update the backend). Nothing was written`);
			throw new Error(`creating the fleet API key failed: ${(error as Error).message}. Nothing was written`);
		}
		registerSecret(created.key);
		choice.value = created.key;
	}
	const key = choice.value!;
	const dropCreated = async (why: string) => {
		if (!created) return;
		const undo = await revokeQuietly(adminOptions!, created.id);
		if (undo.ok) warn(`revoked the new fleet key ${created.id} again (${why})`);
		else warn(`the new fleet key ${created.id} wasn't used (${why}) and revoking it failed (${undo.message}): typetorch apikeys revoke ${created.id}`);
	};

	let result: Awaited<ReturnType<typeof changeSettings>>;
	let reports: EndpointReport[];
	let raced = false;
	try {
		// Game servers will post to these addresses with this key: test them before anything is signed or written.
		reports = [
			await checkBackendEndpoint({ url, key, admin, requireAdmin: true, kernelRules: true, fetch: deps.fetch, parts: plan.sink === "duckdb" ? ["fleet", "analytics"] : ["fleet"] }),
		];
		if (plan.sink !== "duckdb") reports.push(await checkAnalyticsEndpoint(plan.sink, { fetch: deps.fetch, tokenInSecret: current.secrets?.["analytics.token"] !== undefined }));
		if (ingest) reports.push(await checkIngestEndpoint({ url: ingest, key, fetch: deps.fetch }));
		enforceEndpoints({ reports, what: "settings.backend", force });

		const mutate = (body: SettingsBody): SettingsBody | undefined => {
			// The verified record's sink must be the one checked above (another machine may have switched it meanwhile).
			if (plan.keep && encodeBody({ analytics: basinSinkOf(body) as Record<string, unknown> | undefined }) !== encodeBody({ analytics: plan.keptFrom as Record<string, unknown> | undefined })) {
				raced = true;
				return undefined;
			}
			// So must a kept ingest address: one that appeared meanwhile would be written unchecked.
			if (ingestFlag === undefined && (body.backend?.ingest ?? null) !== (current.backend?.ingest ?? null)) {
				raced = true;
				return undefined;
			}
			// And the record's key, when that is the one kept (another machine may have rotated it meanwhile).
			if (choice.source === "record" && body.backend?.key !== key) {
				raced = true;
				return undefined;
			}
			// And a new key still needs servers that read it from the record.
			if (choice.source === "new" && fleetSecret(body) !== undefined) {
				raced = true;
				return undefined;
			}
			return withBackend(body, { url, key, analytics: analyticsDials(body, flags) }, { sink: plan.sink, ingest: ingestFlag, inlineSecrets });
		};
		result = await changeSettings({ proj, oc, signer, what: `backend setup ${new URL(url).host}`, noPing: flagBool(args, "no-ping"), checked: ENDPOINT_SECTIONS, fetch: deps.fetch, mutate });
		if (raced) throw new Error("the settings record's analytics sink, ingest address, fleet key or secrets changed while the checks ran (another machine wrote it): nothing was written. Run it again");
	} catch (error) {
		await dropCreated("nothing was written");
		throw error;
	}

	// The key goes into .env too (a new one, or the record's when .env has none): the CLI's alerts and chart marks post
	// with it.
	let savedTo: string | undefined;
	if (created || (choice.source === "record" && !creds.key)) {
		const config = settings();
		const file = config.envFile ?? config.dotEnv;
		try {
			upsertDotEnv(file, { [BACKEND_KEY_VAR]: key });
			savedTo = file;
			if (config.get(BACKEND_KEY_VAR)?.source === "environment") warn(`${BACKEND_KEY_VAR} is also set in your environment, which wins over ${file}: remove it there (the fleet API key is in ${file})`);
		} catch (error) {
			warn(`the fleet API key${created ? ` (${created.id})` : ""} is in the settings record, but saving it into ${file} failed (${(error as Error).message}): the CLI posts no alerts until ${BACKEND_KEY_VAR} is set`);
		}
	}

	// A rotation: the old key goes once servers hold the new record (the ping), else later by hand.
	let revoked: { id: string } | { hint: string } | undefined;
	if (newKey && replaced && replaced !== key) {
		const oldId = keyIdOf(replaced);
		if (!oldId) revoked = { hint: `the old fleet key came from the server's environment (${BACKEND_KEY_VAR}): revoke the key named "fleet (from env)" (typetorch apikeys list, then apikeys revoke <id>) and remove ${BACKEND_KEY_VAR} / ${BACKEND_KEY_VAR}_PREVIOUS from the server's environment (an older backend: remove them there and restart it)` };
		else if (!result.pinged) revoked = { hint: `servers weren't pinged, so they may still use the old key for about a minute: typetorch apikeys revoke ${oldId} after that` };
		else {
			// A server that missed the ping reads the record every 60 s, and one refused its key stops posting for minutes.
			info(dim(`waiting ${OLD_KEY_GRACE_MS / 1000} s for every server to take the new key, then revoking ${oldId}...`));
			await (deps.wait ?? sleep)(OLD_KEY_GRACE_MS);
			const undo = await revokeQuietly(adminOptions!, oldId);
			revoked = undo.ok ? { id: oldId } : { hint: `revoking the old fleet key ${oldId} failed (${undo.message}): typetorch apikeys revoke ${oldId}` };
		}
	}

	// typetorch.json's owners as admin users, once (an older backend: the record's owners the old way).
	const owners = adminOptions ? await addOwnersOnce(adminOptions, configOwners(proj.config), { seq: result.seq, recordOwners: ownersOf(result.after?.access) }) : ({ state: "failed", message: `no ${ADMIN_TOKEN_VAR}` } as OwnersAdded);

	const configChanged = setConfigUrl(proj, url);
	if (isJson()) {
		return emitJson({
			field: "backend",
			url,
			key: { source: choice.source === "new" ? (newKey ? "rotated" : "created") : choice.source, ...(created ? { id: created.id, name: created.name } : {}), savedTo: savedTo ?? null, ...(revoked ? ("id" in revoked ? { revoked: revoked.id } : { revoked: null, revokeHint: revoked.hint }) : {}) },
			owners,
			analytics: plan.sink === "duckdb" ? "duckdb" : "basin",
			ingest: ingest ?? null,
			settingsSeq: result.seq ?? null,
			outcome: result.outcome ?? null,
			pinged: result.pinged ?? false,
			configChanged,
			checks: reportsJson(reports),
		});
	}
	reportChange(result, `backend setup: game servers use ${new URL(url).host}`);
	info(dim(`  ${created ? `fleet key: created ${created.name} (${created.id}, role fleet)` : keyLine}${savedTo ? `, saved as ${BACKEND_KEY_VAR} in ${savedTo}` : ""}`));
	if (revoked) {
		if ("id" in revoked) info(dim(`  the old fleet key ${revoked.id} is revoked`));
		else warn(revoked.hint);
	}
	const ownerLine = describeOwnersAdded(owners);
	if (ownerLine?.level === "warn") warn(ownerLine.text);
	else if (ownerLine) info(dim(`  ${ownerLine.text}`));
	info(dim(`  ${sinkLine(plan, request, current)}${ingestLine(ingest, ingestFlag, current) ? `; ${ingestLine(ingest, ingestFlag, current)}` : ""}`));
	info(dim(`  typetorch.json backend.url = ${url}${configChanged ? "" : " (unchanged)"}. The keys sit in the signed settings record, never printed.`));
}

const sameUrl = (a: unknown, b: string) => typeof a === "string" && a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();

function sinkLine(plan: SinkPlan, request: SinkRequest, current: SettingsBody): string {
	return plan.sink === "duckdb" ? `analytics: the backend (DuckDB)${request === "duckdb" && basinSinkOf(current) ? ", moved back from Basin" : ""}` : `analytics: Basin (${hostOf(plan.sink.events)})${plan.keep ? ", kept" : ""}`;
}

function ingestLine(ingest: string | undefined, ingestFlag: string | null | undefined, current: SettingsBody): string | undefined {
	return ingest ? `ingest: ${hostOf(ingest)}${ingestFlag === undefined ? " (kept)" : ""}` : ingestFlag === null && current.backend?.ingest ? "ingest: removed (events go to the backend)" : undefined;
}

function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return "?";
	}
}

type SinkRequest = undefined | "duckdb" | { events?: string; recordings?: string };

/** --analytics basin|duckdb with --events / --recordings (Basin only). undefined: keep the record's sink. */
function sinkRequest(args: ParsedArgs): SinkRequest {
	const analytics = flagString(args, "analytics");
	const events = flagString(args, "events");
	const recordings = flagString(args, "recordings");
	if (analytics === undefined) {
		if (events !== undefined || recordings !== undefined) throw new UsageError("--events and --recordings go with --analytics basin");
		return undefined;
	}
	if (analytics === "duckdb") {
		if (events !== undefined || recordings !== undefined) throw new UsageError("--events and --recordings go with --analytics basin, not duckdb");
		return "duckdb";
	}
	if (analytics !== "basin") throw new UsageError(`--analytics must be basin or duckdb, got "${analytics}"`);
	for (const [flag, value] of [["events", events], ["recordings", recordings]] as const) {
		if (value === undefined) continue;
		const problem = streamUrlError(value);
		if (problem) throw new UsageError(`--${flag} ${problem}`);
	}
	return { events, recordings };
}

/** --ingest <url> | none: a URL, null (remove), or undefined (keep the record's). */
function ingestRequest(args: ParsedArgs): string | null | undefined {
	const raw = flagString(args, "ingest");
	if (raw === undefined) return undefined;
	if (raw === "none") return null;
	const value = raw.replace(/\/+$/, "");
	const problem = backendUrlError(value);
	if (problem) throw new UsageError(`--ingest ${problem}`);
	if (!value.startsWith("https://")) throw new UsageError("--ingest must be https (game servers post events there)");
	return value;
}

interface SinkPlan {
	sink: "duckdb" | BasinSink;
	/** No --analytics: the record's own sink is kept (keptFrom: the one the checks ran on, re-compared at write time). */
	keep: boolean;
	keptFrom?: BasinSink;
}

/**
 * Which analytics sink to write. --analytics basin: the flags' streams (else the record's Basin streams) and
 * BASIN_SEND_TOKEN; --analytics duckdb: the backend; no flag: what the record has (plans/35 B: a Basin sink is kept).
 */
function sinkPlan(request: SinkRequest, body: SettingsBody, inlineSecrets: boolean): SinkPlan {
	const inSecret = body.secrets?.["analytics.token"] !== undefined;
	const existing = basinSinkOf(body);
	if (request === undefined) {
		if (!existing) return { sink: "duckdb", keep: true };
		// Its token is only in the Secrets Store (settings secrets inline off): --inline-secrets writes it back from the env.
		if (existing.token === undefined && inSecret) {
			const token = settings().get(BASIN_SEND_TOKEN_VAR);
			if (token) registerSecret(token.value);
			else if (inlineSecrets) throw new Error(`--inline-secrets needs ${BASIN_SEND_TOKEN_VAR} in ${settings().dotEnv} or the environment: the Basin sink's token is only in the Secrets Store, which can't be read back. Nothing was written`);
			return { sink: token ? { ...existing, token: token.value } : existing, keep: true, keptFrom: existing };
		}
		return { sink: existing, keep: true, keptFrom: existing };
	}
	if (request === "duckdb") return { sink: "duckdb", keep: false };
	const events = request.events ?? existing?.events;
	const recordings = request.recordings ?? existing?.recordings;
	if (!events || !recordings) throw new UsageError("--analytics basin needs the two stream URLs: --events <url> --recordings <url> (Basin dashboard, or wrangler pipelines streams get)");
	const token = settings().get(BASIN_SEND_TOKEN_VAR);
	if (!token) throw new Error(`--analytics basin needs ${BASIN_SEND_TOKEN_VAR} (a Cloudflare API token with Pipelines Send) in ${settings().dotEnv} or the environment: never on the command line. Nothing was written`);
	registerSecret(token.value);
	if (token.value.length > 4096 || /\s/.test(token.value)) throw new Error(`${BASIN_SEND_TOKEN_VAR} must be one token without spaces or line breaks. Nothing was written`);
	return { sink: { backend: "basin", events, recordings, token: token.value }, keep: false };
}

/** typetorch.json backend.url (and CLI 0.8's `fleet` dropped). Returns whether the file changed. */
function setConfigUrl(proj: Project, url: string): boolean {
	let raw: { backend?: { url?: unknown }; fleet?: unknown } = {};
	try {
		raw = JSON.parse(readFileSync(proj.configPath, "utf8")) as typeof raw;
	} catch {}
	if (raw.backend?.url === url && raw.fleet === undefined) return false;
	updateProjectConfig(proj, { backend: { url } });
	return true;
}

/** `backend run`: the local backend and its quick tunnel (backendrun.ts), until Ctrl+C. */
async function backendRun(args: ParsedArgs) {
	if (isJson()) throw new UsageError("backend run keeps running and has no --json");
	const proj = project(args);
	const gameDir = dirname(proj.configPath);
	const saved = readLocalBackendConfig(gameDir);
	const backendDir = flagString(args, "backend-dir") ?? saved?.dir;
	if (!backendDir) throw new UsageError(`which backend checkout? pass --backend-dir <folder> (\`typetorch init\` writes it to ${BACKEND_CONFIG_FILE})`);
	if (!existsSync(join(backendDir, "src", "server", "main.ts"))) throw new UsageError(`${backendDir} is not a typetorch/backend checkout (no src/server/main.ts)`);
	const portRaw = flagString(args, "port");
	const port = portRaw !== undefined ? Number(portRaw) : (saved?.port ?? DEFAULT_PORT);
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`--port must be a number from 1 to 65535, got "${portRaw}"`);
	const cloudflared = flagString(args, "cloudflared") ?? saved?.cloudflared ?? which("cloudflared");
	if (!cloudflared) throw new Error("cloudflared is not installed (Windows: winget install --id Cloudflare.cloudflared -e; macOS: brew install cloudflared; Linux: https://pkg.cloudflare.com)");
	const bun = which("bun") ?? process.execPath;
	const creds = backendCredentialsWarned();
	const key = creds.key?.value;
	const admin = creds.admin?.value;
	if (!admin) throw new Error(`${ADMIN_TOKEN_VAR} must be in ${settings().dotEnv} (\`typetorch init\` writes it): the server's first admin API key`);
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	const stamp = () => new Date().toTimeString().slice(0, 8);
	try {
		await runLocalBackend(
			{ gameDir, backendDir: resolve(backendDir), port, cloudflared, bun, key, admin, baseEnv: childEnv(), signal: controller.signal },
			{
				spawn: spawnChild,
				fetch: globalThis.fetch,
				setup: (url) => {
					// An earlier setup may have saved a new fleet key: without it every tunnel restart would make another.
					useSettings(new Settings({ gameDir, envFile: settings().envFile }));
					return backendCommand(parseArgs(["setup", "--url", url, "--config", proj.configPath], backendFlags));
				},
				sleep,
				log: (line) => info(`${dim(stamp())} ${line}`),
				now: () => new Date(),
				pid: process.pid,
			},
		);
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}
