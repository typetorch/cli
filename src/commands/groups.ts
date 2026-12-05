/**
 * `typetorch groups list | create | edit | delete` and `typetorch members list | add | edit | remove`: who may do what on
 * the TypeTorch backend (backend plans/38). A group is a set of permissions; keys (`typetorch apikeys`) and Roblox users
 * (members, for Sign in with Roblox in the explorer and the app) are in groups. Through typetorch.json backend.url with
 * TYPETORCH_ADMIN_TOKEN; the backend checks access:manage and that nobody gives permissions they don't hold. The calls
 * are in src/groups.ts; a backend before groups is named as such.
 */
import { flagList, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { ADMIN_TOKEN_VAR } from "../env.ts";
import { addMember, createGroup, deleteGroup, GROUP_NAME, listGroups, listMembers, PERMISSION_NAME, removeMember, updateGroup, updateMember, userIdForName, type GroupInfo } from "../groups.ts";
import type { BackendRequestOptions } from "../backend.ts";
import { bold, dim, emitJson, info, isJson, table } from "../log.ts";
import { backendOptions, parseGroups } from "./apikeys.ts";
import { project } from "./common.ts";

export const GROUP_SUBCOMMANDS = ["list", "create", "edit", "delete"] as const;
export const MEMBER_SUBCOMMANDS = ["list", "add", "edit", "remove"] as const;
export const DESCRIPTION_MAX = 200;
export const NOTE_MAX = 200;
/** A Roblox username (the backend's own check). */
export const USERNAME = /^@?[A-Za-z0-9_]{3,20}$/;

export const groupsFlags = { permission: "list", description: "string" } as const;
export const membersFlags = { group: "list", note: "string" } as const;

export const GROUPS_USAGE = `typetorch groups list
typetorch groups create <name> --permission <perm>[,<perm>...] [--description <text>]
typetorch groups edit <name> [--permission <perm>[,<perm>...]] [--description <text>]
typetorch groups delete <name>

  Groups on the TypeTorch backend (plans/38): a group is a set of permissions; API keys (typetorch apikeys) and Roblox
  users (typetorch members) are in groups and may do what their groups allow. Through typetorch.json backend.url with
  ${ADMIN_TOKEN_VAR} (the backend checks access:manage).
  Built-in groups, fixed: admin (everything; ${ADMIN_TOKEN_VAR} and the owners are in it), fleet (send game data: the
  fleet key game servers hold), viewer (read the explorer), analyst (viewer + the id lookup), support (one player's rows
  + the id lookup), lookup (the id lookup only).
  list     every group with its permissions and how many keys and members are in it, then every permission in words
  create   a custom group: --permission takes the names from \`groups list\` (comma-separated or repeated); you can only
           give permissions you hold. Name: 1-32 characters of a-z 0-9 . _ -, not a built-in's
  edit     a custom group's permissions (replaced) and / or description
  delete   a custom group nobody is in (move its keys and members first)`;

export const MEMBERS_USAGE = `typetorch members list
typetorch members add <UserId|username> --group <group>[,<group>...] [--note <text>]
typetorch members edit <UserId|username> [--group <group>[,<group>...]] [--note <text>]
typetorch members remove <UserId|username>

  Roblox users who may Sign in with Roblox on the TypeTorch backend (the explorer, the app), and what they may do: the
  groups their UserId is in (plans/38). Through typetorch.json backend.url with ${ADMIN_TOKEN_VAR} (access:manage).
  A username is looked up on the backend (GET /v1/identity?name=), which only knows players who have joined the game:
  pass the UserId for anyone else.
  list     every member: UserId, groups, source, note. Source "settings" = an owner from the signed access list
           (typetorch.json members, \`typetorch access push\`), "env" = a viewer from the backend's Viewers setting: those
           are read-only here. "explorer" = added here or in the explorer's Settings
  add      a member in the groups (e.g. viewer, analyst, admin); you can only give permissions you hold
  edit     their groups (replaced) and / or note
  remove   takes them out: their sessions lose access on the next request`;

function parseGroupName(value: string | undefined, usage: string): string {
	if (value === undefined) throw new UsageError(usage);
	if (!GROUP_NAME.test(value)) throw new UsageError(`"${value}" isn't a group name (1-32 characters of a-z 0-9 . _ -)`);
	return value;
}

export function parsePermissions(values: string[]): string[] {
	const out: string[] = [];
	for (const name of values.flatMap((value) => value.split(",")).map((part) => part.trim())) {
		if (!name) continue;
		if (!PERMISSION_NAME.test(name)) throw new UsageError(`--permission: "${name}" isn't a permission name (area:action, e.g. explorer:read; typetorch groups list shows them)`);
		if (!out.includes(name)) out.push(name);
	}
	if (out.length === 0) throw new UsageError("--permission needs at least one permission (typetorch groups list shows them)");
	return out;
}

function parseText(value: string | undefined, flag: string, max: number): string | undefined {
	if (value === undefined) return undefined;
	if (value.length > max || /[\u0000-\u001f\u007f]/.test(value)) throw new UsageError(`--${flag} is one line of up to ${max} characters`);
	return value;
}

function extraArgs(args: ParsedArgs, allowed: number) {
	const extra = args.positionals.slice(allowed);
	if (extra.length) throw new UsageError(`unexpected argument "${extra[0]}"`);
}

export interface AccessDeps {
	fetch?: typeof fetch;
}

const describeGroup = (g: GroupInfo) => `${g.name}: ${g.permissions.join(", ") || "no permissions"}`;

export async function groupsCommand(args: ParsedArgs, deps: AccessDeps = {}) {
	const sub = args.positionals[0];
	if (!(GROUP_SUBCOMMANDS as readonly string[]).includes(sub ?? "")) throw new UsageError(`unknown groups subcommand "${sub ?? ""}" (${GROUP_SUBCOMMANDS.join(", ")})`);
	const only = (flags: string[]) => {
		for (const flag of Object.keys(groupsFlags)) if (!flags.includes(flag) && args.flags[flag] !== undefined) throw new UsageError(`--${flag} doesn't go with \`typetorch groups ${sub}\``);
	};
	if (sub === "list") {
		extraArgs(args, 1);
		only([]);
		const options = backendOptions(project(args), deps.fetch, "groups");
		const { groups, permissions } = await listGroups(options);
		if (isJson()) return emitJson({ groups, permissions });
		info(table(["group", "kind", "permissions", "keys", "members"], groups.map((g) => [g.name, g.builtIn ? "built-in" : "custom", g.permissions.join(",") || "-", String(g.keys), String(g.members)])));
		for (const g of groups) if (g.description) info(dim(`  ${g.name}: ${g.description}`));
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
		only(["permission", "description"]);
		const name = parseGroupName(args.positionals[1], "typetorch groups create <name> --permission <perm>[,<perm>...]");
		const permissions = parsePermissions(flagList(args, "permission"));
		const description = parseText(flagString(args, "description"), "description", DESCRIPTION_MAX);
		const made = await createGroup(backendOptions(project(args), deps.fetch, "groups"), { name, permissions, ...(description !== undefined ? { description } : {}) });
		if (isJson()) return emitJson({ ok: true, group: made });
		info(bold(`group created: ${describeGroup(made)}`));
		return;
	}
	if (sub === "edit") {
		extraArgs(args, 2);
		only(["permission", "description"]);
		const name = parseGroupName(args.positionals[1], "typetorch groups edit <name> [--permission ...] [--description ...]");
		const permissions = flagList(args, "permission").length ? parsePermissions(flagList(args, "permission")) : undefined;
		const description = parseText(flagString(args, "description"), "description", DESCRIPTION_MAX);
		if (permissions === undefined && description === undefined) throw new UsageError("nothing to change: pass --permission and / or --description");
		const changed = await updateGroup(backendOptions(project(args), deps.fetch, "groups"), name, { ...(permissions ? { permissions } : {}), ...(description !== undefined ? { description } : {}) });
		if (isJson()) return emitJson({ ok: true, group: changed });
		info(bold(`group changed: ${describeGroup(changed)}`));
		return;
	}
	extraArgs(args, 2);
	only([]);
	const name = parseGroupName(args.positionals[1], "typetorch groups delete <name>");
	await deleteGroup(backendOptions(project(args), deps.fetch, "groups"), name);
	if (isJson()) return emitJson({ ok: true, name });
	info(bold(`group ${name} deleted`));
}

/** A member target: a UserId (digits), else a Roblox username looked up on the backend (players it has seen only). */
export async function resolveMember(options: BackendRequestOptions, value: string | undefined, usage: string): Promise<{ userId: number; name?: string }> {
	if (value === undefined) throw new UsageError(usage);
	if (/^\d+$/.test(value)) {
		const userId = Number(value);
		if (!Number.isSafeInteger(userId) || userId < 1) throw new UsageError(`"${value}" isn't a Roblox UserId`);
		return { userId };
	}
	if (!USERNAME.test(value)) throw new UsageError(`"${value}" is neither a Roblox UserId (digits) nor a username (3-20 characters of A-Z a-z 0-9 _)`);
	const name = value.replace(/^@/, "");
	const userId = await userIdForName(options, name);
	if (userId === undefined) throw new Error(`the backend doesn't know a player named ${name} (it only knows players who joined the game): pass their Roblox UserId instead (it is in their profile URL, roblox.com/users/<UserId>/profile)`);
	return { userId, name };
}

export async function membersCommand(args: ParsedArgs, deps: AccessDeps = {}) {
	const sub = args.positionals[0];
	if (!(MEMBER_SUBCOMMANDS as readonly string[]).includes(sub ?? "")) throw new UsageError(`unknown members subcommand "${sub ?? ""}" (${MEMBER_SUBCOMMANDS.join(", ")})`);
	const only = (flags: string[]) => {
		for (const flag of Object.keys(membersFlags)) if (!flags.includes(flag) && args.flags[flag] !== undefined) throw new UsageError(`--${flag} doesn't go with \`typetorch members ${sub}\``);
	};
	if (sub === "list") {
		extraArgs(args, 1);
		only([]);
		const members = await listMembers(backendOptions(project(args), deps.fetch, "members"));
		if (isJson()) return emitJson({ members });
		if (members.length === 0) {
			info("no members (owners come from typetorch.json members via `typetorch access push`)");
			return;
		}
		info(table(["UserId", "groups", "source", "note"], members.map((m) => [String(m.userId), m.groups.join(",") || "-", m.readOnly ? `${m.source} (read-only)` : m.source, m.note || "-"])));
		if (members.some((m) => m.readOnly)) info(dim("  read-only rows: owners come from the signed access list (typetorch.json members + access push), viewers from the backend's Viewers setting"));
		return;
	}
	if (sub === "add") {
		extraArgs(args, 2);
		only(["group", "note"]);
		if (!flagList(args, "group").length) throw new UsageError("typetorch members add <UserId|username> --group <group>[,<group>...]");
		const groups = parseGroups(flagList(args, "group"));
		const note = parseText(flagString(args, "note"), "note", NOTE_MAX);
		const options = backendOptions(project(args), deps.fetch, "members");
		const target = await resolveMember(options, args.positionals[1], "typetorch members add <UserId|username> --group <group>[,<group>...]");
		if (target.name && !isJson()) info(dim(`${target.name} is UserId ${target.userId}`));
		const made = await addMember(options, { userId: target.userId, groups, ...(note !== undefined ? { note } : {}) });
		if (isJson()) return emitJson({ ok: true, member: made });
		info(bold(`member ${made.userId} added in ${made.groups.join(", ")}${made.permissions.length ? ` (${made.permissions.join(", ")})` : ""}`));
		return;
	}
	if (sub === "edit") {
		extraArgs(args, 2);
		only(["group", "note"]);
		const groups = flagList(args, "group").length ? parseGroups(flagList(args, "group")) : undefined;
		const note = parseText(flagString(args, "note"), "note", NOTE_MAX);
		if (groups === undefined && note === undefined) throw new UsageError("nothing to change: pass --group and / or --note");
		const options = backendOptions(project(args), deps.fetch, "members");
		const target = await resolveMember(options, args.positionals[1], "typetorch members edit <UserId|username> [--group ...] [--note ...]");
		if (target.name && !isJson()) info(dim(`${target.name} is UserId ${target.userId}`));
		const changed = await updateMember(options, target.userId, { ...(groups ? { groups } : {}), ...(note !== undefined ? { note } : {}) });
		if (isJson()) return emitJson({ ok: true, member: changed });
		info(bold(`member ${changed.userId} is in ${changed.groups.join(", ")}${changed.permissions.length ? ` (${changed.permissions.join(", ")})` : ""}`));
		return;
	}
	extraArgs(args, 2);
	only([]);
	const options = backendOptions(project(args), deps.fetch, "members");
	const target = await resolveMember(options, args.positionals[1], "typetorch members remove <UserId|username>");
	if (target.name && !isJson()) info(dim(`${target.name} is UserId ${target.userId}`));
	await removeMember(options, target.userId);
	if (isJson()) return emitJson({ ok: true, userId: target.userId });
	info(bold(`member ${target.userId} removed: their sessions lose access on the next request`));
}
