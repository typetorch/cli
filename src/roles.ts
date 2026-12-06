/**
 * Roles and users on the TypeTorch backend (typetorch/backend#93), with TYPETORCH_ADMIN_TOKEN (the routes need
 * access:manage). The backend has users, roles, permissions and API keys, nothing else:
 *
 *   GET|POST /v1/admin/roles, PATCH|DELETE /v1/admin/roles/{name}       a role = a name, a description and a set of
 *                                                                        permissions. Built-in roles always exist: admin
 *                                                                        and fleet are fixed, viewer, analyst, support
 *                                                                        and lookup can be edited; custom ones freely
 *   GET|POST /v1/admin/users, PATCH|DELETE /v1/admin/users/{userId}     a Roblox UserId in roles (Sign in with Roblox:
 *                                                                        the explorer and the app); removing one ends
 *                                                                        their sessions at once
 *   GET /v1/identity?name=                                               a username -> the UserId, only for players the
 *                                                                        backend has seen (its identity rows)
 *
 * A backend before roles answers these routes 404 { error: "not found" }, which is also what a backend answers an
 * address outside its admin allow list: on that 404 the CLI asks GET /v1/auth/check whether the backend reports
 * `permissions` before saying it is older.
 */
import { adminRequest, BackendError, OLDER_BACKEND, type BackendRequestOptions } from "./backend.ts";
import { safeText, shortBody } from "./httphints.ts";

/** A role name, as the backend takes it. */
export const ROLE_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** Roles per key or user, at most. */
export const ROLES_PER_ENTRY = 16;
/** A permission name, `area:action`. */
export const PERMISSION_NAME = /^[a-z]+:[a-z]+$/;

export interface RoleInfo {
	name: string;
	description: string;
	permissions: string[];
	builtIn: boolean;
	/** false for admin and fleet (fixed); the other built-in roles and custom ones can be edited. */
	editable: boolean;
	/** Active keys and users in it (a role in use can't be deleted). */
	keys: number;
	users: number;
}

export interface PermissionInfo {
	name: string;
	description: string;
}

export interface UserInfo {
	userId: number;
	roles: string[];
	/** explorer (added in the explorer or with `typetorch users add`), cli (the owner sync after a settings write), migrated. */
	source: string;
	note: string;
	addedAt: string | null;
	addedBy: string | null;
	permissions: string[];
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").map((v) => safeText(v).slice(0, 80)) : []);
const text = (value: unknown): string => (typeof value === "string" ? safeText(value) : "");
const objects = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)) : []);
const object = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** Why a 404 { error: "not found" } came back: a backend before roles, or this PC outside the admin allow list. */
async function whyNotFound(options: BackendRequestOptions): Promise<string> {
	try {
		const check = await adminRequest(options, "GET", "/v1/auth/check");
		if (check.status === 200 && check.json?.ok === true) {
			return Array.isArray(check.json.permissions)
				? "the backend reports permissions but doesn't know this route: update it (or check typetorch.json backend.url)"
				: `${OLDER_BACKEND} (typetorch/backend#93). API keys still work there: typetorch apikeys create <name> --role <game|lookup|support|analyst|admin>`;
		}
		if (check.status === 404) return "the backend answers 404 to this PC's admin calls: its admin IP allow list (TYPETORCH_ADMIN_ALLOW_IPS) doesn't include this address, or it is very old";
	} catch {}
	return `${OLDER_BACKEND} (or typetorch.json backend.url isn't the backend)`;
}

/**
 * One call to a roles / users route that must answer `ok` (200 or 201) with a JSON object. The backend's error text is
 * shown as is (cleaned); the generic 404 is explained (whyNotFound).
 */
async function accessCall(options: BackendRequestOptions, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<Record<string, unknown>> {
	const reply = await adminRequest(options, method, path, body, 200_000);
	if ((reply.status === 200 || reply.status === 201) && reply.json) return reply.json;
	const error = typeof reply.json?.error === "string" ? safeText(reply.json.error).slice(0, 300) : undefined;
	if (reply.status === 404 && (error === undefined || error === "not found")) throw new BackendError(`${method} ${path} answered 404: ${await whyNotFound(options)}`, 404, reply.json);
	throw new BackendError(`${method} ${path} answered ${reply.status}: ${error ?? shortBody(reply.text)}`, reply.status, reply.json);
}

function roleOf(r: Record<string, unknown>): RoleInfo {
	const builtIn = r.builtIn === true;
	return {
		name: text(r.name) || "?",
		description: text(r.description),
		permissions: strings(r.permissions),
		builtIn,
		editable: typeof r.editable === "boolean" ? r.editable : !builtIn,
		keys: typeof r.keys === "number" ? r.keys : 0,
		users: typeof r.users === "number" ? r.users : 0,
	};
}

function userOf(u: Record<string, unknown>): UserInfo {
	return {
		userId: typeof u.userId === "number" ? u.userId : Number(u.userId),
		roles: strings(u.roles),
		source: text(u.source) || "?",
		note: text(u.note),
		addedAt: typeof u.addedAt === "string" ? u.addedAt : null,
		addedBy: typeof u.addedBy === "string" ? text(u.addedBy) : null,
		permissions: strings(u.permissions),
	};
}

const sessions = (json: Record<string, unknown>): number => (typeof json.sessionsEnded === "number" ? json.sessionsEnded : 0);

/** GET /v1/admin/roles: every role (built-in first) and the permission list with descriptions. */
export async function listRoles(options: BackendRequestOptions): Promise<{ roles: RoleInfo[]; permissions: PermissionInfo[] }> {
	const json = await accessCall(options, "GET", "/v1/admin/roles");
	return {
		roles: objects(json.roles).map(roleOf),
		permissions: objects(json.permissions).map((p) => ({ name: text(p.name), description: text(p.description) })),
	};
}

/** POST /v1/admin/roles { name, description?, permissions } -> the new custom role. */
export async function createRole(options: BackendRequestOptions, input: { name: string; description?: string; permissions: string[] }): Promise<RoleInfo> {
	const json = await accessCall(options, "POST", "/v1/admin/roles", input);
	return roleOf(object(json.role));
}

/** PATCH /v1/admin/roles/{name} { description?, permissions? } -> the role after. admin and fleet are refused (400: fixed). */
export async function updateRole(options: BackendRequestOptions, name: string, input: { description?: string; permissions?: string[] }): Promise<RoleInfo> {
	const json = await accessCall(options, "PATCH", `/v1/admin/roles/${encodeURIComponent(name)}`, input);
	return roleOf(object(json.role));
}

/** DELETE /v1/admin/roles/{name}: a custom role no key or user is in (400 built-in, 409 in use). */
export async function deleteRole(options: BackendRequestOptions, name: string): Promise<void> {
	await accessCall(options, "DELETE", `/v1/admin/roles/${encodeURIComponent(name)}`);
}

/** GET /v1/admin/users: every user. */
export async function listUsers(options: BackendRequestOptions): Promise<UserInfo[]> {
	const json = await accessCall(options, "GET", "/v1/admin/users");
	return objects(json.users).map(userOf);
}

/** POST /v1/admin/users { userId, roles, note? } -> the user. */
export async function addUser(options: BackendRequestOptions, input: { userId: number; roles: string[]; note?: string }): Promise<UserInfo> {
	const json = await accessCall(options, "POST", "/v1/admin/users", input);
	return userOf(object(json.user));
}

/** PATCH /v1/admin/users/{userId} { roles?, note? } -> the user after and how many of their sessions ended. */
export async function updateUser(options: BackendRequestOptions, userId: number, input: { roles?: string[]; note?: string }): Promise<{ user: UserInfo; sessionsEnded: number }> {
	const json = await accessCall(options, "PATCH", `/v1/admin/users/${userId}`, input);
	return { user: userOf(object(json.user)), sessionsEnded: sessions(json) };
}

/** DELETE /v1/admin/users/{userId} -> how many of their sessions ended. */
export async function removeUser(options: BackendRequestOptions, userId: number): Promise<{ sessionsEnded: number }> {
	const json = await accessCall(options, "DELETE", `/v1/admin/users/${userId}`);
	return { sessionsEnded: sessions(json) };
}

/**
 * GET /v1/identity?name=<username>: the UserId behind a Roblox username, only when that player has played (the
 * backend's identity rows; it looks the name up on Roblox and returns that user's rows). undefined: unknown here.
 */
export async function userIdForName(options: BackendRequestOptions, name: string): Promise<number | undefined> {
	const json = await accessCall(options, "GET", `/v1/identity?name=${encodeURIComponent(name)}`);
	const uid = objects(json.identities).map((row) => row.uid).find((v) => typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v)));
	return uid === undefined ? undefined : Number(uid);
}
