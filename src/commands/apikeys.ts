/**
 * `typetorch apikeys create | list | edit | revoke` (also `typetorch keys create | list | edit | revoke`): named API keys
 * on the TypeTorch backend, each in one or more roles (a role = a set of permissions: `typetorch roles`), next to the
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
 *   revoke   DELETE /v1/admin/keys/{id}; built-in ids (env:*, the env tokens) are refused here: rotate the env instead
 *
 * `keys create --name <name> --role game --expires 90d` (CLI 0.19) keeps working: --name next to the positional name,
 * --expires next to --expires-days, and the older role `game` is the fleet role.
 */
import { flagBool, flagList, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { backendCredentialsWarned, createApiKey, LEGACY_ROLE, listApiKeys, revokeApiKey, updateApiKeyRoles, type ApiKeyInfo, type BackendRequestOptions } from "../backend.ts";
import type { Project } from "../config.ts";
import { ADMIN_TOKEN_VAR, BACKEND_KEY_VAR, registerSecret } from "../env.ts";
import { ROLE_NAME, ROLES_PER_ENTRY } from "../roles.ts";
import { bold, dim, emitJson, info, isJson, table, yellow } from "../log.ts";
import { project } from "./common.ts";

export const API_KEY_SUBCOMMANDS = ["create", "list", "edit", "revoke"] as const;
export type ApiKeySubcommand = (typeof API_KEY_SUBCOMMANDS)[number];
export const API_KEY_NAME = /^[a-z0-9._-]{1,48}$/;
export const API_KEY_ID = /^[0-9a-z]{10}$/;
export const EXPIRES_MAX_DAYS = 3650;

export const apiKeysFlags = {
	name: "string",
	role: "list",
	"expires-days": "string",
	expires: "string",
	all: "boolean",
} as const;

export const API_KEYS_USAGE = `typetorch apikeys create <name> --role <role>[,<role>...] [--expires-days <1-3650>]
typetorch apikeys list [--all]
typetorch apikeys edit <id> --role <role>[,<role>...]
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
                          (the id lookup only), admin (everything); or a custom role. Comma-separated or repeated.
                          "game" (the older name) is fleet. You can only give what you hold.
           --expires-days 1-3650 (default: never); --expires 90d / 365d / 1y also works
           An older backend (no roles yet) takes one of fleet, lookup, support, analyst, admin per key.
  list     every key: id, name, roles, expiry, last use, revoked; --all includes revoked keys. Keys the server got from
           its environment (${ADMIN_TOKEN_VAR}: the first-start / recovery admin key; an older server's
           ${BACKEND_KEY_VAR} and TYPETORCH_LOOKUP_TOKEN) are listed too; an older backend shows them as built-in env:* keys
  edit     sets a key's roles (replaces them; the key string stays the same). Not for built-in env:* keys
  revoke   ends a key at once (it answers 401 from then on). An older backend's built-in env:* keys can't be revoked:
           change the variable on the server instead. The game servers' fleet key: \`typetorch backend setup --new-key\``;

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

export function keyState(key: Pick<ApiKeyInfo, "builtIn" | "revokedAt">): string {
	return key.builtIn ? "built-in" : key.revokedAt !== null ? `revoked ${when(key.revokedAt, "")}` : "active";
}

export interface ApiKeysDeps {
	fetch?: typeof fetch;
}

export async function apiKeysCommand(sub: ApiKeySubcommand, args: ParsedArgs, deps: ApiKeysDeps = {}) {
	const extra = args.positionals.slice(2);
	if (sub === "list" && args.positionals.length > 1) throw new UsageError(`unexpected argument "${args.positionals[1]}"`);
	if (extra.length) throw new UsageError(`unexpected argument "${extra[0]}"`);
	const belongs: Record<string, string> = { name: "create", "expires-days": "create", expires: "create", all: "list", role: "create` / `apikeys edit" };
	const misplaced = (flags: string[]) => {
		for (const flag of flags) if (args.flags[flag] !== undefined) throw new UsageError(`--${flag} belongs to \`typetorch apikeys ${belongs[flag]}\``);
	};
	if (sub === "create") {
		misplaced(["all"]);
		const name = nameForCreate(args);
		if (!flagList(args, "role").length) throw new UsageError("--role is required: fleet, viewer, analyst, support, lookup, admin, or a custom role (typetorch roles list)");
		const roles = parseRoles(flagList(args, "role"), { legacyGame: true });
		const expiresDays = expiresForCreate(args);
		const proj = project(args);
		const created = await createApiKey(backendOptions(proj, deps.fetch), { name, roles, ...(expiresDays !== undefined ? { expiresDays } : {}) });
		if (isJson()) return emitJson(created);
		info(bold(`API key created: ${created.id} "${created.name}", roles ${created.roles.join(", ") || "?"}${created.permissions.length ? ` (${created.permissions.join(", ")})` : ""}, expires ${when(created.expiresAt, "never")}`));
		info("");
		info(`  ${created.key}`);
		info("");
		info(yellow("Store it now: it is not shown again (the backend keeps only its hash). Lost it? Revoke it and create another."));
		return;
	}
	if (sub === "list") {
		misplaced(["name", "role", "expires-days", "expires"]);
		const proj = project(args);
		const keys = await listApiKeys(backendOptions(proj, deps.fetch), flagBool(args, "all"));
		if (isJson()) return emitJson({ keys });
		if (keys.length === 0) {
			info("no API keys (and no built-in env tokens reported)");
			return;
		}
		info(table(["id", "name", "roles", "expires", "last used", "state"], keys.map((k) => [k.id, k.name || "-", k.roles.join(",") || "-", when(k.expiresAt, "never"), when(k.lastUsedAt, "never"), keyState(k)])));
		for (const k of keys) if (k.builtIn && k.about) info(dim(`  ${k.id}: ${k.about}`));
		if (keys.some((k) => k.rolesFromLegacy)) info(dim("  this backend is older (no roles yet): each key shows the role its key role became (game = fleet)"));
		if (!flagBool(args, "all")) info(dim("  --all also lists revoked keys"));
		return;
	}
	if (sub === "edit") {
		misplaced(["name", "expires-days", "expires", "all"]);
		const id = parseKeyId(args.positionals[1], "edit");
		if (!flagList(args, "role").length) throw new UsageError("typetorch apikeys edit <id> --role <role>[,<role>...] (the key's new roles; they replace the old ones)");
		const roles = parseRoles(flagList(args, "role"));
		const proj = project(args);
		const changed = await updateApiKeyRoles(backendOptions(proj, deps.fetch), id, roles);
		if (isJson()) return emitJson({ ok: true, ...changed });
		info(bold(`API key ${changed.id} now has the roles ${changed.roles.join(", ") || roles.join(", ")}${changed.permissions.length ? ` (${changed.permissions.join(", ")})` : ""}`));
		return;
	}
	misplaced(["name", "role", "expires-days", "expires", "all"]);
	const id = parseKeyId(args.positionals[1], "revoke");
	const proj = project(args);
	const revoked = await revokeApiKey(backendOptions(proj, deps.fetch), id);
	if (isJson()) return emitJson({ ok: true, id: revoked.id, revokedAt: revoked.revokedAt });
	info(bold(`API key ${revoked.id} revoked${revoked.revokedAt !== null ? ` at ${when(revoked.revokedAt, "")}` : ""}: it answers 401 from now on`));
}

/** `typetorch apikeys <sub>`: the standalone command (the same as `typetorch keys <sub>` for these). */
export async function apiKeysEntry(args: ParsedArgs, deps: ApiKeysDeps = {}) {
	const sub = args.positionals[0];
	if (!(API_KEY_SUBCOMMANDS as readonly string[]).includes(sub ?? "")) throw new UsageError(`unknown apikeys subcommand "${sub ?? ""}" (${API_KEY_SUBCOMMANDS.join(", ")})`);
	return apiKeysCommand(sub as ApiKeySubcommand, args, deps);
}
