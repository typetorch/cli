/**
 * `typetorch apikeys create | list | edit | regenerate | revoke` (all but regenerate also as
 * `typetorch keys create | list | edit | revoke`): named API keys on the TypeTorch backend, each in one or more roles (a role = a set of permissions: `typetorch roles`), next to the
 * prod signing keys that `keys init | rotate | resign` manage (commands/keys.ts). Every call goes to typetorch.json
 * backend.url with TYPETORCH_ADMIN_TOKEN (the routes need access:manage):
 *
 *   create   POST /v1/admin/keys { name, roles, expiresDays? }: the key (`ttk_<id>_<secret>`) is printed ONCE (--json:
 *            in `key`, for a script that pipes it into a secret store). It is registered with the scrubber the moment
 *            it arrives, and never written to disk or logged. An older backend (no roles yet) gets { name, role } with
 *            one older key role instead (backend.ts createApiKey).
 *   list     GET /v1/admin/keys [?all=1]: id, name, roles, expiry, last use, built-in / revoked (never a secret); the
 *            built-in env keys with the backend's plain-words line
 *   edit     PATCH /v1/admin/keys/{id} { roles }: a key's new roles (the key itself stays)
 *   regenerate  POST /v1/admin/keys/{id}/regenerate { keepOldHours? }: a new key with the same name, roles and expiry,
 *            printed once like create's; the old value stops at once or after --keep-old hours. A key known to be in use
 *            (the CLI's own, the games' fleet key) needs --keep-old said. `keys regenerate` is refused, naming this one:
 *            it would read like `keys rotate` (the signing keys).
 *   revoke   DELETE /v1/admin/keys/{id}; built-in ids (env:*, the env tokens) are refused here: rotate the env instead
 *
 * `keys create --name <name> --role game --expires 90d` (CLI 0.19) keeps working: --name next to the positional name,
 * --expires next to --expires-days, and the older role `game` is the fleet role.
 */
import { flagBool, flagList, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { BackendError, backendCredentialsWarned, createApiKey, LEGACY_ROLE, listApiKeys, ownApiKeyId, regenerateApiKey, revokeApiKey, updateApiKeyRoles, type ApiKeyInfo, type BackendRequestOptions } from "../backend.ts";
import { keyIdOf } from "../backendsetup.ts";
import type { Project } from "../config.ts";
import { ADMIN_TOKEN_VAR, BACKEND_KEY_VAR, registerSecret } from "../env.ts";
import { ROLE_NAME, ROLES_PER_ENTRY } from "../roles.ts";
import { bold, dim, emitJson, info, isJson, table, yellow } from "../log.ts";
import { project } from "./common.ts";

export const API_KEY_SUBCOMMANDS = ["create", "list", "edit", "revoke"] as const;
/** Only under `typetorch apikeys` (`typetorch keys` also holds the signing keys, where `rotate` is something else). */
export const API_KEYS_ONLY = ["regenerate"] as const;
export type ApiKeySubcommand = (typeof API_KEY_SUBCOMMANDS)[number] | (typeof API_KEYS_ONLY)[number];
export const API_KEY_NAME = /^[a-z0-9._-]{1,48}$/;
export const API_KEY_ID = /^[0-9a-z]{10}$/;
export const EXPIRES_MAX_DAYS = 3650;
export const KEEP_OLD_MAX_HOURS = 168;

export const apiKeysFlags = {
	name: "string",
	role: "list",
	"expires-days": "string",
	expires: "string",
	all: "boolean",
	"keep-old": "string",
} as const;

export const API_KEYS_USAGE = `typetorch apikeys create <name> --role <role>[,<role>...] [--expires-days <1-3650>]
typetorch apikeys list [--all]
typetorch apikeys edit <id> --role <role>[,<role>...]
typetorch apikeys regenerate <id|name> [--keep-old <hours>]
typetorch apikeys revoke <id>
  (also: typetorch keys create | list | edit | revoke)

  Named API keys on the TypeTorch backend, each in one or more roles (a role is a set of permissions: typetorch roles
  list), for tools that must not hold the admin key (a support bot reading one player's rows, an analyst's notebook,
  an MCP server or LLM agent: an API key with the viewer role). Through typetorch.json backend.url with
  ${ADMIN_TOKEN_VAR} (the backend checks access:manage).
  create   makes a key "ttk_<id>_<secret>" and prints it ONCE: store it right away (a secret store, the tool's env);
           the backend keeps only its hash. --json returns it in "key". The id is public (lists, the audit log).
           <name>         1-48 characters of a-z 0-9 . _ -, unique among active keys (--name <name> also works)
           --role         built-in: fleet (send game data: what game servers hold), viewer (read the explorer and run
                          SQL), analyst (viewer + the id lookup), support (one player's rows + the id lookup), lookup
                          (the id lookup only), admin (everything but fleet:exec); or a custom role. Comma-separated
                          or repeated. "game" (the older name) is fleet. You can only give what you hold.
           A key for \`typetorch exec\` (remote exec): fleet:exec is in no built-in role, so make one that names it
                          first: typetorch roles create exec --permissions fleet:exec, then create --role exec.
                          The key can only queue signed execs and read the server it targets; the snippet must
                          still be signed with the main prod key. Exec is as powerful as a prod deploy.
           --expires-days 1-3650 (default: never); --expires 90d / 365d / 1y also works
           An older backend (no roles yet) takes one of fleet, lookup, support, analyst, admin per key.
  list     every key: id, name, roles, expiry, last use, revoked; --all includes revoked keys. Keys the server got from
           its environment (${ADMIN_TOKEN_VAR}: the first-start / recovery admin key; an older server's
           ${BACKEND_KEY_VAR} and TYPETORCH_LOOKUP_TOKEN) are listed too; an older backend shows them as built-in env:* keys
  edit     sets a key's roles (replaces them; the key string stays the same). Not for built-in env:* keys
  regenerate  a new key with the same name, roles and expiry (lost it, or it leaked): printed ONCE like create's, with a
           new id. The old value stops at once, or --keep-old <hours> later (0-${KEEP_OLD_MAX_HOURS}) so whatever uses it can switch.
           The key in your own ${ADMIN_TOKEN_VAR} needs --keep-old 1 or more: put the new one there yourself.
           The game servers' fleet key: use \`typetorch backend setup --new-key\`, which also gives it to the servers
  revoke   ends a key at once (it answers 401 from then on). An older backend's built-in env:* keys can't be revoked:
           change the variable on the server instead. The game servers' fleet key: \`typetorch backend setup --new-key\``;

/** The role a remote exec key needs (plans/37 v2): not built in, made once with this command. */
export const EXEC_ROLE_COMMAND = "typetorch roles create exec --permissions fleet:exec --description \"remote exec (typetorch exec)\"";

/**
 * A create that named the role `exec` and was refused (400 / 404 / 422: most likely no such role yet, since fleet:exec is
 * in no built-in role): the same error with the command that makes the role. Anything else passes through unchanged.
 */
export function withExecRoleHint(error: unknown, roles: readonly string[]): unknown {
	if (!(error instanceof BackendError) || !roles.includes("exec") || ![400, 404, 422].includes(error.status)) return error;
	return new BackendError(`${error.message}. A remote exec key needs a role holding fleet:exec, which no built-in role has: make it once with \`${EXEC_ROLE_COMMAND}\`, then run this again`, error.status, error.body);
}

/** `--expires 365d | 90d | 1y` as days (1-3650). */
export function parseExpires(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const match = /^(\d+)([dy])$/.exec(value.trim());
	const days = match ? Number(match[1]) * (match[2] === "y" ? 365 : 1) : NaN;
	if (!Number.isSafeInteger(days) || days < 1 || days > EXPIRES_MAX_DAYS) throw new UsageError(`--expires must be 1-${EXPIRES_MAX_DAYS} days written like 90d, 365d or 1y, got "${value}"`);
	return days;
}

/** `--expires-days N` (1-3650). */
export function parseExpiresDays(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const days = /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
	if (!Number.isSafeInteger(days) || days < 1 || days > EXPIRES_MAX_DAYS) throw new UsageError(`--expires-days must be a whole number of days, 1-${EXPIRES_MAX_DAYS}, got "${value}"`);
	return days;
}

/**
 * `--role a,b --role c` as role names: checked for shape only (custom roles exist; the backend knows which), no
 * duplicates, 1-16. `legacyGame`: the CLI 0.19 key role `game` is read as `fleet` (apikeys create only, where
 * `keys create --role game` was released).
 */
export function parseRoles(values: string[], options: { legacyGame?: boolean } = {}): string[] {
	const out: string[] = [];
	for (const raw of values.flatMap((value) => value.split(",")).map((part) => part.trim())) {
		if (!raw) continue;
		const name = options.legacyGame && raw === "game" ? LEGACY_ROLE.game : raw;
		if (!ROLE_NAME.test(name)) throw new UsageError(`--role: "${raw}" isn't a role name (1-32 characters of a-z 0-9 . _ -; typetorch roles list)`);
		if (!out.includes(name)) out.push(name);
	}
	if (out.length === 0) throw new UsageError("--role needs at least one role (fleet, viewer, analyst, support, lookup, admin, or a custom one: typetorch roles list)");
	if (out.length > ROLES_PER_ENTRY) throw new UsageError(`--role: at most ${ROLES_PER_ENTRY} roles`);
	return out;
}

/** create's name: the positional, or --name (CLI 0.19); both only when they agree. */
export function nameForCreate(args: ParsedArgs): string {
	const positional = args.positionals[1];
	const flag = flagString(args, "name");
	if (positional !== undefined && flag !== undefined && positional !== flag) throw new UsageError(`two names given ("${positional}" and --name "${flag}"): pass one`);
	return parseKeyName(positional ?? flag);
}

/** create's expiry: --expires-days N, or --expires 90d (CLI 0.19); not both. */
export function expiresForCreate(args: ParsedArgs): number | undefined {
	const days = flagString(args, "expires-days");
	const old = flagString(args, "expires");
	if (days !== undefined && old !== undefined) throw new UsageError("use --expires-days or --expires, not both");
	return days !== undefined ? parseExpiresDays(days) : parseExpires(old);
}

export function parseKeyName(value: string | undefined): string {
	if (value === undefined || !API_KEY_NAME.test(value)) throw new UsageError(`the key's name must be 1-48 characters of a-z 0-9 . _ - (typetorch apikeys create <name> --role <role>)${value === undefined ? "" : `, got "${value}"`}`);
	return value;
}

/** `--keep-old N`: whole hours, 0-168. */
export function parseKeepOld(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const hours = /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
	if (!Number.isSafeInteger(hours) || hours > KEEP_OLD_MAX_HOURS) throw new UsageError(`--keep-old must be a whole number of hours, 0-${KEEP_OLD_MAX_HOURS}, got "${value}"`);
	return hours;
}

/** regenerate's target as typed: an id or a name, never a whole key (scrubbed and refused) or a built-in env:* id. */
export function parseKeyTarget(value: string | undefined): string {
	if (!value) throw new UsageError("typetorch apikeys regenerate <id|name> (from `typetorch apikeys list`)");
	if (value.startsWith("ttk_")) {
		registerSecret(value);
		throw new UsageError("that is a whole key, not its id or name: pass its id (`typetorch apikeys list`), and treat the key you pasted as exposed");
	}
	if (value.startsWith("env:")) throw new UsageError(`${value} is a built-in key (an env token on an older backend): update the backend, or change the variable in its environment and restart it`);
	return value;
}

/** The one key an id or name means: an id first, else the name among keys that aren't revoked or already regenerated. */
export function findKey(keys: ApiKeyInfo[], target: string): ApiKeyInfo {
	const byId = keys.find((k) => k.id === target);
	if (byId) return byId;
	const named = keys.filter((k) => k.name === target && k.revokedAt === null && k.replacedBy === undefined && !k.builtIn);
	if (named.length > 1) throw new Error(`${named.length} keys are named "${target}" (${named.map((k) => k.id).join(", ")}): pass the id`);
	if (!named[0]) throw new Error(`no active API key with the id or name "${target}" (typetorch apikeys list)`);
	return named[0];
}

/** A revoke / edit target: a key id, never a whole key (that one is scrubbed and refused) or a built-in env:* id. */
export function parseKeyId(value: string | undefined, sub: "revoke" | "edit" = "revoke"): string {
	if (value === undefined) throw new UsageError(`typetorch apikeys ${sub} <id> (the id from \`typetorch apikeys list\`)`);
	if (value.startsWith("ttk_")) {
		registerSecret(value);
		throw new UsageError("that is a whole key, not its id: pass only the id (`typetorch apikeys list`), and treat the key you pasted as exposed");
	}
	if (value.startsWith("env:")) {
		throw new UsageError(
			sub === "revoke"
				? `${value} is a built-in key (an env token on the backend): it can't be revoked; change the variable in the backend's environment and restart it instead`
				: `${value} is a built-in key (an env token on the backend): its roles are fixed; create a named key with the roles you want instead`,
		);
	}
	if (!API_KEY_ID.test(value)) throw new UsageError(`"${value}" isn't a key id (10 characters of 0-9 a-z, from \`typetorch apikeys list\`)`);
	return value;
}

/** Kept for callers of the CLI 0.19 name. */
export const parseRevokeId = (value: string | undefined): string => parseKeyId(value, "revoke");

/** The backend address and the admin API key, for every access:manage call (apikeys, roles, users). */
export function backendOptions(proj: Project, fetcher?: typeof fetch, what = "API keys"): BackendRequestOptions {
	const url = proj.config.backend?.url;
	if (!url) throw new Error(`typetorch.json has no backend.url: ${what} live on the TypeTorch backend (typetorch backend setup)`);
	const admin = backendCredentialsWarned().admin;
	if (!admin) throw new Error(`${ADMIN_TOKEN_VAR} isn't set (the game repo's .env or the environment): managing ${what} is an admin call`);
	return { url, adminToken: admin.value, fetch: fetcher, timeoutMs: 20_000 };
}

/** A timestamp (ISO text, unix ms or unix seconds) as "YYYY-MM-DD HH:MM" UTC, or the fallback. */
export function when(value: string | number | null, fallback: string): string {
	if (value === null) return fallback;
	const date = typeof value === "number" ? new Date(value < 1e11 ? value * 1000 : value) : new Date(value);
	return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 16).replace("T", " ");
}

export function keyState(key: Pick<ApiKeyInfo, "builtIn" | "revokedAt"> & Partial<Pick<ApiKeyInfo, "replacedBy" | "expiresAt">>): string {
	if (key.builtIn) return "built-in";
	const by = key.replacedBy !== undefined ? `, replaced by ${key.replacedBy}` : "";
	if (key.revokedAt !== null) return `revoked ${when(key.revokedAt, "")}${by}`;
	return key.replacedBy !== undefined ? `replaced by ${key.replacedBy}, stops ${when(key.expiresAt ?? null, "?")}` : "active";
}

export interface ApiKeysDeps {
	fetch?: typeof fetch;
}

export async function apiKeysCommand(sub: ApiKeySubcommand, args: ParsedArgs, deps: ApiKeysDeps = {}) {
	const extra = args.positionals.slice(2);
	if (sub === "list" && args.positionals.length > 1) throw new UsageError(`unexpected argument "${args.positionals[1]}"`);
	if (extra.length) throw new UsageError(`unexpected argument "${extra[0]}"`);
	const belongs: Record<string, string> = { name: "create", "expires-days": "create", expires: "create", all: "list", "keep-old": "regenerate", role: "create` / `apikeys edit" };
	const misplaced = (flags: string[]) => {
		for (const flag of flags) if (args.flags[flag] !== undefined) throw new UsageError(`--${flag} belongs to \`typetorch apikeys ${belongs[flag]}\``);
	};
	if (sub === "create") {
		misplaced(["all", "keep-old"]);
		const name = nameForCreate(args);
		if (!flagList(args, "role").length) throw new UsageError("--role is required: fleet, viewer, analyst, support, lookup, admin, or a custom role (typetorch roles list)");
		const roles = parseRoles(flagList(args, "role"), { legacyGame: true });
		const expiresDays = expiresForCreate(args);
		const proj = project(args);
		const created = await createApiKey(backendOptions(proj, deps.fetch), { name, roles, ...(expiresDays !== undefined ? { expiresDays } : {}) }).catch((error: unknown) => {
			throw withExecRoleHint(error, roles);
		});
		if (isJson()) return emitJson(created);
		info(bold(`API key created: ${created.id} "${created.name}", roles ${created.roles.join(", ") || "?"}${created.permissions.length ? ` (${created.permissions.join(", ")})` : ""}, expires ${when(created.expiresAt, "never")}`));
		info("");
		info(`  ${created.key}`);
		info("");
		info(yellow(`Store it now: it is not shown again (the backend keeps only its hash). Lost it? typetorch apikeys regenerate ${created.id}`));
		return;
	}
	if (sub === "list") {
		misplaced(["name", "role", "expires-days", "expires", "keep-old"]);
		const proj = project(args);
		const keys = await listApiKeys(backendOptions(proj, deps.fetch), flagBool(args, "all"));
		if (isJson()) return emitJson({ keys });
		if (keys.length === 0) {
			info("no API keys (and no built-in env tokens reported)");
			return;
		}
		info(table(["id", "name", "roles", "expires", "last used", "state"], keys.map((k) => [k.id, k.name || "-", k.roles.join(",") || "-", when(k.expiresAt, "never"), when(k.lastUsedAt, "never"), keyState(k)])));
		for (const k of keys) if (k.about) info(dim(`  ${k.id}: ${k.about}`));
		if (keys.some((k) => k.rolesFromLegacy)) info(dim("  this backend is older (no roles yet): each key shows the role its key role became (game = fleet)"));
		if (!flagBool(args, "all")) info(dim("  --all also lists revoked keys"));
		return;
	}
	if (sub === "edit") {
		misplaced(["name", "expires-days", "expires", "all", "keep-old"]);
		const id = parseKeyId(args.positionals[1], "edit");
		if (!flagList(args, "role").length) throw new UsageError("typetorch apikeys edit <id> --role <role>[,<role>...] (the key's new roles; they replace the old ones)");
		const roles = parseRoles(flagList(args, "role"));
		const proj = project(args);
		const changed = await updateApiKeyRoles(backendOptions(proj, deps.fetch), id, roles);
		if (isJson()) return emitJson({ ok: true, ...changed });
		info(bold(`API key ${changed.id} now has the roles ${changed.roles.join(", ") || roles.join(", ")}${changed.permissions.length ? ` (${changed.permissions.join(", ")})` : ""}`));
		return;
	}
	if (sub === "regenerate") {
		misplaced(["name", "role", "expires-days", "expires", "all"]);
		const target = parseKeyTarget(args.positionals[1]);
		const keepOld = parseKeepOld(flagString(args, "keep-old"));
		return regenerate(backendOptions(project(args), deps.fetch), target, keepOld);
	}
	misplaced(["name", "role", "expires-days", "expires", "all", "keep-old"]);
	const id = parseKeyId(args.positionals[1], "revoke");
	const proj = project(args);
	const revoked = await revokeApiKey(backendOptions(proj, deps.fetch), id);
	if (isJson()) return emitJson({ ok: true, id: revoked.id, revokedAt: revoked.revokedAt });
	info(bold(`API key ${revoked.id} revoked${revoked.revokedAt !== null ? ` at ${when(revoked.revokedAt, "")}` : ""}: it answers 401 from now on`));
}

async function regenerate(options: BackendRequestOptions, target: string, keepOld: number | undefined) {
	const key = findKey(await listApiKeys(options), target);
	const own = (await ownApiKeyId(options)) ?? keyIdOf(options.adminToken);
	const fleet = backendCredentialsWarned().key;
	const isOwn = key.id === own;
	// The key the game servers hold: the one in .env, one backend setup made, or the server's own from its environment.
	const isFleet = (fleet !== undefined && keyIdOf(fleet.value) === key.id) || key.origin?.startsWith("env:fleet") === true || (/^fleet\.u\d+\./.test(key.name) && key.roles.includes("fleet"));
	const label = `${key.id} "${key.name}"`;
	if (isOwn && !keepOld) {
		throw new UsageError(`${label} is the key this CLI calls the backend with (${ADMIN_TOKEN_VAR}): add --keep-old <1-${KEEP_OLD_MAX_HOURS}> hours, so it keeps working while you put the new one in its place`);
	}
	if (isFleet && keepOld === undefined) {
		throw new UsageError(`${label} looks like the fleet key your game servers send data with, and they can't be given the new one here: use \`typetorch backend setup --new-key\`, which makes a key and hands it to them. To regenerate this one anyway, add --keep-old <0-${KEEP_OLD_MAX_HOURS}> hours (0: the old value stops now, and servers using it stop reporting)`);
	}
	const made = await regenerateApiKey(options, key.id, keepOld);
	const stops = when(made.replaced.stopsAt, "now");
	const next: string[] = [];
	if (isOwn) next.push(`This is the key the CLI itself uses: put the new one in ${ADMIN_TOKEN_VAR} (your .env, and anywhere else it is set) before ${stops} UTC`);
	if (isFleet || made.roles.includes("fleet")) next.push(`Game servers using the old key stop reporting at ${stops} UTC unless they get another: \`typetorch backend setup --new-key\` makes one and hands it to them (then revoke ${made.id}, which nothing uses)`);
	if (made.note) next.push(made.note);
	if (isJson()) return emitJson({ ...made, next });
	info(bold(`API key ${made.replaced.id} regenerated: ${made.id} "${made.name}", roles ${made.roles.join(", ") || "?"}${made.permissions.length ? ` (${made.permissions.join(", ")})` : ""}, expires ${when(made.expiresAt, "never")}`));
	info("");
	info(`  ${made.key}`);
	info("");
	info(yellow("Store it now: it is not shown again (the backend keeps only its hash)."));
	info(keepOld ? `The old key ${made.replaced.id} keeps working until ${stops} UTC (sooner: typetorch apikeys revoke ${made.replaced.id})` : `The old key ${made.replaced.id} no longer works`);
	for (const line of next) info(yellow(line));
}

/** `typetorch apikeys <sub>`: the standalone command (the same as `typetorch keys <sub>`, but for regenerate). */
export async function apiKeysEntry(args: ParsedArgs, deps: ApiKeysDeps = {}) {
	const sub = args.positionals[0];
	const known: readonly string[] = [...API_KEY_SUBCOMMANDS, ...API_KEYS_ONLY];
	if (!known.includes(sub ?? "")) throw new UsageError(`unknown apikeys subcommand "${sub ?? ""}" (${known.join(", ")})`);
	return apiKeysCommand(sub as ApiKeySubcommand, args, deps);
}
