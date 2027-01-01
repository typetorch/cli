/**
 * `typetorch roles list | create | edit | delete`: who may do what on the TypeTorch backend. A role is a set of
 * permissions; API keys (`typetorch apikeys`) and Roblox users (`typetorch users`, for Sign in with Roblox in the
 * explorer and the app) have roles. Through typetorch.json backend.url with TYPETORCH_ADMIN_TOKEN; the backend checks
 * access:manage and that nobody gives permissions they don't hold. The calls are in src/roles.ts; an older backend
 * (no roles yet) is named as such.
 */
import { flagList, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { ADMIN_TOKEN_VAR } from "../env.ts";
import { createRole, deleteRole, listRoles, PERMISSION_NAME, ROLE_NAME, updateRole, type RoleInfo } from "../roles.ts";
import { bold, dim, emitJson, info, isJson, table } from "../log.ts";
import { backendOptions } from "./apikeys.ts";
import { project } from "./common.ts";

export const ROLE_SUBCOMMANDS = ["list", "create", "edit", "delete"] as const;
export const DESCRIPTION_MAX = 200;

export const rolesFlags = { permissions: "list", description: "string" } as const;

export const ROLES_USAGE = `typetorch roles list
typetorch roles create <name> --permissions <perm>[,<perm>...] [--description <text>]
typetorch roles edit <name> [--permissions <perm>[,<perm>...]] [--description <text>]
typetorch roles delete <name>

  Roles on the TypeTorch backend: a role is a set of permissions; API keys (typetorch apikeys) and Roblox users
  (typetorch users) have roles and may do what their roles allow. Through typetorch.json backend.url with
  ${ADMIN_TOKEN_VAR} (the backend checks access:manage).
  Built-in roles: admin (everything; ${ADMIN_TOKEN_VAR} is in it) and fleet (send game data: the fleet key game servers
  hold) are fixed; viewer (read the explorer, run SQL), analyst (viewer + the id lookup), support (one player's rows +
  the id lookup) and lookup (the id lookup only) can be edited but not deleted or renamed.
  exec (backend 2027-01+) is fixed too: it holds fleet:exec (remote exec) only, and no key or user has it by default;
  admin doesn't include fleet:exec. The admin token and owner sessions hold it; give a key the exec role with
  typetorch apikeys create <name> --role exec (only the admin token or an owner can grant it).
  list     every role with its permissions and how many keys and users have it, then every permission in words
  create   a custom role: --permissions takes the names from \`roles list\` (comma-separated or repeated); you can only
           give permissions you hold. Name: 1-32 characters of a-z 0-9 . _ -, not a built-in's
  edit     a role's permissions (replaced) and / or description (not admin or fleet)
  delete   a custom role no key or user has (move them to another role first)`;

function parseRoleName(value: string | undefined, usage: string): string {
	if (value === undefined) throw new UsageError(usage);
	if (!ROLE_NAME.test(value)) throw new UsageError(`"${value}" isn't a role name (1-32 characters of a-z 0-9 . _ -)`);
	return value;
}

export function parsePermissions(values: string[]): string[] {
	const out: string[] = [];
	for (const name of values.flatMap((value) => value.split(",")).map((part) => part.trim())) {
		if (!name) continue;
		if (!PERMISSION_NAME.test(name)) throw new UsageError(`--permissions: "${name}" isn't a permission name (area:action, e.g. explorer:read; typetorch roles list shows them)`);
		if (!out.includes(name)) out.push(name);
	}
	if (out.length === 0) throw new UsageError("--permissions needs at least one permission (typetorch roles list shows them)");
	return out;
}

/** One line of up to `max` characters (a description or a note). */
export function parseText(value: string | undefined, flag: string, max: number): string | undefined {
	if (value === undefined) return undefined;
	if (value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new UsageError(`--${flag} is one line of up to ${max} characters`);
	return value;
}

export function extraArgs(args: ParsedArgs, allowed: number) {
	const extra = args.positionals.slice(allowed);
	if (extra.length) throw new UsageError(`unexpected argument "${extra[0]}"`);
}

export interface AccessDeps {
	fetch?: typeof fetch;
}

const describeRole = (r: RoleInfo) => `${r.name}: ${r.permissions.join(", ") || "no permissions"}`;
const kindOf = (r: RoleInfo) => (r.builtIn ? (r.editable ? "built-in" : "built-in, fixed") : "custom");

export async function rolesCommand(args: ParsedArgs, deps: AccessDeps = {}) {
	const sub = args.positionals[0];
	if (!(ROLE_SUBCOMMANDS as readonly string[]).includes(sub ?? "")) throw new UsageError(`unknown roles subcommand "${sub ?? ""}" (${ROLE_SUBCOMMANDS.join(", ")})`);
	const only = (flags: string[]) => {
		for (const flag of Object.keys(rolesFlags)) if (!flags.includes(flag) && args.flags[flag] !== undefined) throw new UsageError(`--${flag} doesn't go with \`typetorch roles ${sub}\``);
	};
	if (sub === "list") {
		extraArgs(args, 1);
		only([]);
		const { roles, permissions } = await listRoles(backendOptions(project(args), deps.fetch, "roles"));
		if (isJson()) return emitJson({ roles, permissions });
		info(table(["role", "kind", "permissions", "keys", "users"], roles.map((r) => [r.name, kindOf(r), r.permissions.join(",") || "-", String(r.keys), String(r.users)])));
		for (const r of roles) if (r.description) info(dim(`  ${r.name}: ${r.description}`));
		if (permissions.length) {
			info("");
			info(bold("Permissions"));
			const width = Math.max(...permissions.map((p) => p.name.length));
			for (const p of permissions) info(`  ${p.name.padEnd(width)}  ${dim(p.description)}`);
		}
		return;
	}
	if (sub === "create") {
		extraArgs(args, 2);
		only(["permissions", "description"]);
		const name = parseRoleName(args.positionals[1], "typetorch roles create <name> --permissions <perm>[,<perm>...]");
		const permissions = parsePermissions(flagList(args, "permissions"));
		const description = parseText(flagString(args, "description"), "description", DESCRIPTION_MAX);
		const made = await createRole(backendOptions(project(args), deps.fetch, "roles"), { name, permissions, ...(description !== undefined ? { description } : {}) });
		if (isJson()) return emitJson({ ok: true, role: made });
		info(bold(`role created: ${describeRole(made)}`));
		return;
	}
	if (sub === "edit") {
		extraArgs(args, 2);
		only(["permissions", "description"]);
		const name = parseRoleName(args.positionals[1], "typetorch roles edit <name> [--permissions ...] [--description ...]");
		const permissions = flagList(args, "permissions").length ? parsePermissions(flagList(args, "permissions")) : undefined;
		const description = parseText(flagString(args, "description"), "description", DESCRIPTION_MAX);
		if (permissions === undefined && description === undefined) throw new UsageError("nothing to change: pass --permissions and / or --description");
		const changed = await updateRole(backendOptions(project(args), deps.fetch, "roles"), name, { ...(permissions ? { permissions } : {}), ...(description !== undefined ? { description } : {}) });
		if (isJson()) return emitJson({ ok: true, role: changed });
		info(bold(`role changed: ${describeRole(changed)}`));
		return;
	}
	extraArgs(args, 2);
	only([]);
	const name = parseRoleName(args.positionals[1], "typetorch roles delete <name>");
	await deleteRole(backendOptions(project(args), deps.fetch, "roles"), name);
	if (isJson()) return emitJson({ ok: true, name });
	info(bold(`role ${name} deleted`));
}
