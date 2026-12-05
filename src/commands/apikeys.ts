/**
 * `typetorch apikeys create | list | revoke | groups` (also `typetorch keys create | list | revoke | groups`): named API
 * keys on the TypeTorch backend (plans/31), each in one or more groups since backend plans/38, next to the prod signing
 * keys that `keys init | rotate | resign` manage (commands/keys.ts). Every call goes to typetorch.json backend.url with
 * TYPETORCH_ADMIN_TOKEN (the routes need access:manage):
 *
 *   create   POST /v1/admin/keys { name, groups, role?, expiresDays? }: the key (`ttk_<id>_<secret>`) is printed ONCE
 *            (--json: in `key`, for a script that pipes it into a secret store). It is registered with the scrubber the
 *            moment it arrives, and never written to disk or logged. `--role` is kept as an alias of one group
 *            (game = fleet); a backend before groups only takes one role's group (backend.ts createApiKey).
 *   list     GET /v1/admin/keys [?all=1]: id, name, groups, expiry, last use, built-in / revoked (never a secret); the
 *            built-in env keys with the backend's plain-words line
 *   groups   PATCH /v1/admin/keys/{id} { groups }: a key's new groups (the key itself stays)
 *   revoke   DELETE /v1/admin/keys/{id}; built-in ids (env:*, the env tokens) are refused here: rotate the env instead
 */
import { flagBool, flagList, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { API_KEY_ROLES, backendCredentialsWarned, createApiKey, listApiKeys, revokeApiKey, ROLE_GROUP, updateApiKeyGroups, type ApiKeyInfo, type ApiKeyRole, type BackendRequestOptions } from "../backend.ts";
import type { Project } from "../config.ts";
import { ADMIN_TOKEN_VAR, BACKEND_KEY_VAR, FLEET_KEY_VAR, registerSecret } from "../env.ts";
import { GROUP_NAME, GROUPS_PER_ENTRY } from "../groups.ts";
import { bold, dim, emitJson, info, isJson, table, yellow } from "../log.ts";
import { project } from "./common.ts";

export const API_KEY_SUBCOMMANDS = ["create", "list", "revoke", "groups"] as const;
export type ApiKeySubcommand = (typeof API_KEY_SUBCOMMANDS)[number];
export const API_KEY_NAME = /^[a-z0-9._-]{1,48}$/;
export const API_KEY_ID = /^[0-9a-z]{10}$/;
export const EXPIRES_MAX_DAYS = 3650;

export const apiKeysFlags = {
	name: "string",
	group: "list",
	role: "string",
	expires: "string",
	all: "boolean",
} as const;

export const API_KEYS_USAGE = `typetorch apikeys create --name <name> --group <fleet|viewer|analyst|support|lookup|admin|custom>[,<group>...] [--expires <365d|90d|1y>]
typetorch apikeys list [--all]
typetorch apikeys groups <id> --group <group>[,<group>...]
typetorch apikeys revoke <id>
  (also: typetorch keys create | list | groups | revoke)

  Named API keys on the TypeTorch backend, each in one or more groups (a group is a set of permissions: typetorch groups
  list), for tools that must not hold the admin token (a support bot reading one player's rows, an analyst's notebook,
  an LLM agent). Through typetorch.json backend.url with ${ADMIN_TOKEN_VAR} (the backend checks access:manage).
  create   makes a key "ttk_<id>_<secret>" and prints it ONCE: store it right away (a secret store, the tool's env);
           the backend keeps only its hash. --json returns it in "key". The id is public (lists, the audit log).
           --name     1-48 characters of a-z 0-9 . _ -, unique among active keys
           --group    built-in: fleet (send game data: what game servers hold), viewer (read the explorer), analyst
                      (viewer + the id lookup), support (one player's rows + the id lookup), lookup (the id lookup only),
                      admin (everything); or a custom group. Comma-separated or repeated. You can only give what you hold.
           --role     the old way, kept: game (= fleet), lookup, support, analyst, admin; one of --group or --role
           --expires  1-3650 days: 90d, 365d, 1y (default: never)
           A backend before groups (plans/38) takes one group per key, and only fleet, lookup, support, analyst or admin.
  list     every key: id, name, groups, expiry, last use, built-in / revoked; --all includes revoked keys. The env tokens
           show as built-in keys: env:fleet (${BACKEND_KEY_VAR} / ${FLEET_KEY_VAR}, the fleet key: game servers send data
           with it), env:admin (${ADMIN_TOKEN_VAR}: your CLI), env:lookup (TYPETORCH_LOOKUP_TOKEN)
  groups   sets a key's groups (replaces them; the key string stays the same). Not for built-in env:* keys
  revoke   ends a key at once (it answers 401 from then on). Built-in env:* keys can't be revoked: change the env
           variable on the backend instead`;

/** `--expires 365d | 90d | 1y` as days (1-3650). */
export function parseExpires(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const match = /^(\d+)([dy])$/.exec(value.trim());
	const days = match ? Number(match[1]) * (match[2] === "y" ? 365 : 1) : NaN;
	if (!Number.isSafeInteger(days) || days < 1 || days > EXPIRES_MAX_DAYS) throw new UsageError(`--expires must be 1-${EXPIRES_MAX_DAYS} days written like 90d, 365d or 1y, got "${value}"`);
	return days;
}

export function parseRole(value: string | undefined): ApiKeyRole {
	if (value === undefined || !(API_KEY_ROLES as readonly string[]).includes(value)) throw new UsageError(`--role must be one of ${API_KEY_ROLES.join(", ")}${value === undefined ? "" : `, got "${value}"`}`);
	return value as ApiKeyRole;
}

/**
 * `--group a,b --group c` as group names: checked for shape only (custom groups exist; the backend knows which), no
 * duplicates, 1-16. `flag` names the option in messages.
 */
export function parseGroups(values: string[], flag = "--group"): string[] {
	const out: string[] = [];
	for (const name of values.flatMap((value) => value.split(",")).map((part) => part.trim())) {
		if (!name) continue;
		if (!GROUP_NAME.test(name)) throw new UsageError(`${flag}: "${name}" isn't a group name (1-32 characters of a-z 0-9 . _ -; typetorch groups list)`);
		if (!out.includes(name)) out.push(name);
	}
	if (out.length === 0) throw new UsageError(`${flag} needs at least one group (fleet, viewer, analyst, support, lookup, admin, or a custom one: typetorch groups list)`);
	if (out.length > GROUPS_PER_ENTRY) throw new UsageError(`${flag}: at most ${GROUPS_PER_ENTRY} groups`);
	return out;
}

/** create's groups: --group, or --role mapped to its group (one of the two). */
export function groupsForCreate(args: ParsedArgs): string[] {
	const role = flagString(args, "role");
	const groups = flagList(args, "group");
	if (role !== undefined && groups.length) throw new UsageError("use --group or --role, not both (--role is the old name: game = fleet)");
	if (role !== undefined) return [ROLE_GROUP[parseRole(role)]];
	if (!groups.length) throw new UsageError("--group is required: fleet, viewer, analyst, support, lookup, admin, or a custom group (typetorch groups list)");
	return parseGroups(groups);
}

export function parseKeyName(value: string | undefined): string {
	if (value === undefined || !API_KEY_NAME.test(value)) throw new UsageError(`--name must be 1-48 characters of a-z 0-9 . _ -${value === undefined ? "" : `, got "${value}"`}`);
	return value;
}

/** A revoke / groups target: a key id, never a whole key (that one is scrubbed and refused) or a built-in env:* id. */
export function parseKeyId(value: string | undefined, sub: "revoke" | "groups" = "revoke"): string {
	if (value === undefined) throw new UsageError(`typetorch apikeys ${sub} <id> (the id from \`typetorch apikeys list\`)`);
	if (value.startsWith("ttk_")) {
		registerSecret(value);
		throw new UsageError("that is a whole key, not its id: pass only the id (`typetorch apikeys list`), and treat the key you pasted as exposed");
	}
	if (value.startsWith("env:")) {
		throw new UsageError(
			sub === "revoke"
				? `${value} is a built-in key (an env token on the backend): it can't be revoked; change the variable in the backend's environment and restart it instead`
				: `${value} is a built-in key (an env token on the backend): its groups are fixed; create a named key in the groups you want instead`,
		);
	}
	if (!API_KEY_ID.test(value)) throw new UsageError(`"${value}" isn't a key id (10 characters of 0-9 a-z, from \`typetorch apikeys list\`)`);
	return value;
}

/** Kept for callers of the CLI 0.19 name. */
export const parseRevokeId = (value: string | undefined): string => parseKeyId(value, "revoke");

/** The backend address and the admin token, for every access:manage call (apikeys, groups, members). */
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
	const extra = args.positionals.slice(sub === "revoke" || sub === "groups" ? 2 : 1);
	if (extra.length) throw new UsageError(`unexpected argument "${extra[0]}"`);
	const belongs: Record<string, string> = { name: "create", role: "create", expires: "create", all: "list", group: "create` / `apikeys groups" };
	const misplaced = (flags: string[]) => {
		for (const flag of flags) if (args.flags[flag] !== undefined) throw new UsageError(`--${flag} belongs to \`typetorch apikeys ${belongs[flag]}\``);
	};
	if (sub === "create") {
		misplaced(["all"]);
		const name = parseKeyName(flagString(args, "name"));
		const groups = groupsForCreate(args);
		const expiresDays = parseExpires(flagString(args, "expires"));
		const proj = project(args);
		const created = await createApiKey(backendOptions(proj, deps.fetch), { name, groups, ...(expiresDays !== undefined ? { expiresDays } : {}) });
		if (isJson()) return emitJson(created);
		info(bold(`API key created: ${created.id} "${created.name}", groups ${created.groups.join(", ") || "?"}${created.permissions.length ? ` (${created.permissions.join(", ")})` : ""}, expires ${when(created.expiresAt, "never")}`));
		info("");
		info(`  ${created.key}`);
		info("");
		info(yellow("Store it now: it is not shown again (the backend keeps only its hash). Lost it? Revoke it and create another."));
		return;
	}
	if (sub === "list") {
		misplaced(["name", "role", "expires", "group"]);
		const proj = project(args);
		const keys = await listApiKeys(backendOptions(proj, deps.fetch), flagBool(args, "all"));
		if (isJson()) return emitJson({ keys });
		if (keys.length === 0) {
			info("no API keys (and no built-in env tokens reported)");
			return;
		}
		info(table(["id", "name", "groups", "expires", "last used", "state"], keys.map((k) => [k.id, k.name || "-", k.groups.join(",") || "-", when(k.expiresAt, "never"), when(k.lastUsedAt, "never"), keyState(k)])));
		for (const k of keys) if (k.builtIn && k.about) info(dim(`  ${k.id}: ${k.about}`));
		if (keys.some((k) => k.groupsFromRole)) info(dim("  this backend predates groups (plans/38): each key's group is its role's (game = fleet)"));
		if (!flagBool(args, "all")) info(dim("  --all also lists revoked keys"));
		return;
	}
	if (sub === "groups") {
		misplaced(["name", "role", "expires", "all"]);
		const id = parseKeyId(args.positionals[1], "groups");
		if (!flagList(args, "group").length) throw new UsageError("typetorch apikeys groups <id> --group <group>[,<group>...] (the key's new groups; they replace the old ones)");
		const groups = parseGroups(flagList(args, "group"));
		const proj = project(args);
		const changed = await updateApiKeyGroups(backendOptions(proj, deps.fetch), id, groups);
		if (isJson()) return emitJson({ ok: true, ...changed });
		info(bold(`API key ${changed.id} is now in ${changed.groups.join(", ") || groups.join(", ")}${changed.permissions.length ? ` (${changed.permissions.join(", ")})` : ""}`));
		return;
	}
	misplaced(["name", "role", "expires", "all", "group"]);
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
