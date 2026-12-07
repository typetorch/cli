/**
 * `typetorch users list | add | edit | remove`: the Roblox users who may Sign in with Roblox on the TypeTorch backend
 * (the explorer, the app) and their roles. Through typetorch.json backend.url with TYPETORCH_ADMIN_TOKEN (access:manage).
 * Removing a user, or giving them roles with no permissions, ends their sessions at once. The calls are in src/roles.ts.
 */
import { flagList, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { ADMIN_TOKEN_VAR } from "../env.ts";
import { addUser, listUsers, removeUser, updateUser, userIdForName } from "../roles.ts";
import type { BackendRequestOptions } from "../backend.ts";
import { bold, dim, emitJson, info, isJson, table } from "../log.ts";
import { backendOptions, parseRoles } from "./apikeys.ts";
import { project } from "./common.ts";
import { extraArgs, parseText, type AccessDeps } from "./roles.ts";

export const USER_SUBCOMMANDS = ["list", "add", "edit", "remove"] as const;
export const NOTE_MAX = 200;
/** A Roblox username (the backend's own check). */
export const USERNAME = /^@?[A-Za-z0-9_]{3,20}$/;

export const usersFlags = { role: "list", note: "string" } as const;

export const USERS_USAGE = `typetorch users list
typetorch users add <UserId|username> --role <role>[,<role>...] [--note <text>]
typetorch users edit <UserId|username> [--role <role>[,<role>...]] [--note <text>]
typetorch users remove <UserId|username>

  Roblox users who may Sign in with Roblox on the TypeTorch backend (the explorer, the app), and what they may do: their
  roles (typetorch roles list). Through typetorch.json backend.url with ${ADMIN_TOKEN_VAR} (access:manage).
  A username is looked up on the backend (GET /v1/identity?name=), which only knows players who have joined the game:
  pass the UserId for anyone else.
  list     every user: UserId, roles, source, note. Source "explorer" = added here, in the explorer or by
           \`typetorch backend setup\` (typetorch.json's owners, once, with the admin role); "cli" = given the admin role
           by an older CLI's owner sync; "migrated" = carried over once from the backend's older access lists
  add      a user with the roles (e.g. viewer, analyst, admin); you can only give permissions you hold
  edit     their roles (replaced; at least one: to take all access away, remove them) and / or note
  remove   takes them out: their explorer sessions and app logins end at once`;

/** A user target: a UserId (digits), else a Roblox username looked up on the backend (players it has seen only). */
export async function resolveUser(options: BackendRequestOptions, value: string | undefined, usage: string): Promise<{ userId: number; name?: string }> {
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

const ended = (n: number) => (n > 0 ? `; ${n} session${n === 1 ? "" : "s"} ended` : "");

export async function usersCommand(args: ParsedArgs, deps: AccessDeps = {}) {
	const sub = args.positionals[0];
	if (!(USER_SUBCOMMANDS as readonly string[]).includes(sub ?? "")) throw new UsageError(`unknown users subcommand "${sub ?? ""}" (${USER_SUBCOMMANDS.join(", ")})`);
	const only = (flags: string[]) => {
		for (const flag of Object.keys(usersFlags)) if (!flags.includes(flag) && args.flags[flag] !== undefined) throw new UsageError(`--${flag} doesn't go with \`typetorch users ${sub}\``);
	};
	if (sub === "list") {
		extraArgs(args, 1);
		only([]);
		const users = await listUsers(backendOptions(project(args), deps.fetch, "users"));
		if (isJson()) return emitJson({ users });
		if (users.length === 0) {
			info("no users yet (typetorch users add <UserId> --role viewer; typetorch backend setup adds typetorch.json's owners with the admin role)");
			return;
		}
		info(table(["UserId", "roles", "source", "note"], users.map((u) => [String(u.userId), u.roles.join(",") || "-", u.source, u.note || "-"])));
		return;
	}
	if (sub === "add") {
		extraArgs(args, 2);
		only(["role", "note"]);
		if (!flagList(args, "role").length) throw new UsageError("typetorch users add <UserId|username> --role <role>[,<role>...]");
		const roles = parseRoles(flagList(args, "role"));
		const note = parseText(flagString(args, "note"), "note", NOTE_MAX);
		const options = backendOptions(project(args), deps.fetch, "users");
		const target = await resolveUser(options, args.positionals[1], "typetorch users add <UserId|username> --role <role>[,<role>...]");
		if (target.name && !isJson()) info(dim(`${target.name} is UserId ${target.userId}`));
		const made = await addUser(options, { userId: target.userId, roles, ...(note !== undefined ? { note } : {}) });
		if (isJson()) return emitJson({ ok: true, user: made });
		info(bold(`user ${made.userId} added with the roles ${made.roles.join(", ")}${made.permissions.length ? ` (${made.permissions.join(", ")})` : ""}`));
		return;
	}
	if (sub === "edit") {
		extraArgs(args, 2);
		only(["role", "note"]);
		const roles = flagList(args, "role").length ? parseRoles(flagList(args, "role")) : undefined;
		const note = parseText(flagString(args, "note"), "note", NOTE_MAX);
		if (roles === undefined && note === undefined) throw new UsageError("nothing to change: pass --role and / or --note");
		const options = backendOptions(project(args), deps.fetch, "users");
		const target = await resolveUser(options, args.positionals[1], "typetorch users edit <UserId|username> [--role ...] [--note ...]");
		if (target.name && !isJson()) info(dim(`${target.name} is UserId ${target.userId}`));
		const { user, sessionsEnded } = await updateUser(options, target.userId, { ...(roles ? { roles } : {}), ...(note !== undefined ? { note } : {}) });
		if (isJson()) return emitJson({ ok: true, user, sessionsEnded });
		info(bold(`user ${user.userId} has the roles ${user.roles.join(", ")}${user.permissions.length ? ` (${user.permissions.join(", ")})` : ""}${ended(sessionsEnded)}`));
		return;
	}
	extraArgs(args, 2);
	only([]);
	const options = backendOptions(project(args), deps.fetch, "users");
	const target = await resolveUser(options, args.positionals[1], "typetorch users remove <UserId|username>");
	if (target.name && !isJson()) info(dim(`${target.name} is UserId ${target.userId}`));
	const { sessionsEnded } = await removeUser(options, target.userId);
	if (isJson()) return emitJson({ ok: true, userId: target.userId, sessionsEnded });
	info(bold(`user ${target.userId} removed: their sessions ended at once${ended(sessionsEnded)}`));
}
