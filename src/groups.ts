/**
 * Groups and members on the TypeTorch backend (backend plans/38, typetorch/backend#93), with TYPETORCH_ADMIN_TOKEN (the
 * routes need access:manage):
 *
 *   GET|POST /v1/admin/groups, PATCH|DELETE /v1/admin/groups/{name}       a group = a set of permissions; the built-in
 *                                                                          ones (admin, fleet, viewer, analyst, support,
 *                                                                          lookup) are fixed, custom ones editable
 *   GET|POST /v1/admin/members, PATCH|DELETE /v1/admin/members/{userId}   a Roblox UserId in groups (Sign in with
 *                                                                          Roblox); owners and viewers come from the
 *                                                                          signed access list / the Viewers setting and
 *                                                                          are read-only there
 *   GET /v1/identity?name=                                                 a username -> the UserId, only for players
 *                                                                          the backend has seen (its identity rows)
 *
 * A backend before groups answers these routes 404 { error: "not found" }, which is also what a backend answers an
 * address outside its admin allow list: on that 404 the CLI asks GET /v1/auth/check whether the backend reports
 * `permissions` (plans/38) before saying it is too old.
 */
import { adminRequest, BackendError, PREDATES_GROUPS, type BackendRequestOptions } from "./backend.ts";
import { safeText, shortBody } from "./httphints.ts";

/** A group name, as the backend takes it. */
export const GROUP_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** Groups per key or member, at most. */
export const GROUPS_PER_ENTRY = 16;
/** A permission name, `area:action`. */
export const PERMISSION_NAME = /^[a-z]+:[a-z]+$/;

export interface GroupInfo {
	name: string;
	description: string;
	permissions: string[];
	builtIn: boolean;
	/** Active keys and stored members in it (a group in use can't be deleted). */
	keys: number;
	members: number;
}

export interface PermissionInfo {
	name: string;
	description: string;
}

export interface MemberInfo {
	userId: number;
	groups: string[];
	/** explorer (stored, editable), settings (the signed access list's owners), env (the Viewers setting). */
	source: string;
	note: string;
	addedAt: string | null;
	addedBy: string | null;
	readOnly: boolean;
	permissions: string[];
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
const text = (value: unknown): string => (typeof value === "string" ? safeText(value) : "");
const objects = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)) : []);
const object = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** Why a 404 { error: "not found" } came back: a backend before groups, or this PC outside the admin allow list. */
async function whyNotFound(options: BackendRequestOptions): Promise<string> {
	try {
		const check = await adminRequest(options, "GET", "/v1/auth/check");
		if (check.status === 200 && check.json?.ok === true) {
			return Array.isArray(check.json.permissions)
				? "the backend reports permissions but doesn't know this route: update it (or check typetorch.json backend.url)"
				: `${PREDATES_GROUPS} (typetorch/backend#93). API keys still work there: typetorch apikeys create --role`;
		}
		if (check.status === 404) return "the backend answers 404 to this PC's admin calls: its admin IP allow list (TYPETORCH_ADMIN_ALLOW_IPS) doesn't include this address, or it is very old";
	} catch {}
	return `${PREDATES_GROUPS} (or typetorch.json backend.url isn't the backend)`;
}

/**
 * One call to a plans/38 route that must answer `ok` (200 or 201) with a JSON object. The backend's error text is
 * shown as is (cleaned); the generic 404 is explained (whyNotFound).
 */
async function accessCall(options: BackendRequestOptions, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<Record<string, unknown>> {
	const reply = await adminRequest(options, method, path, body, 200_000);
	if ((reply.status === 200 || reply.status === 201) && reply.json) return reply.json;
	const error = typeof reply.json?.error === "string" ? safeText(reply.json.error).slice(0, 300) : undefined;
	if (reply.status === 404 && (error === undefined || error === "not found")) throw new BackendError(`${method} ${path} answered 404: ${await whyNotFound(options)}`, 404, reply.json);
	throw new BackendError(`${method} ${path} answered ${reply.status}: ${error ?? shortBody(reply.text)}`, reply.status, reply.json);
}

function groupOf(g: Record<string, unknown>): GroupInfo {
	return {
		name: text(g.name) || "?",
		description: text(g.description),
		permissions: strings(g.permissions),
		builtIn: g.builtIn === true,
		keys: typeof g.keys === "number" ? g.keys : 0,
		members: typeof g.members === "number" ? g.members : 0,
	};
}

function memberOf(m: Record<string, unknown>): MemberInfo {
	return {
		userId: typeof m.userId === "number" ? m.userId : Number(m.userId),
		groups: strings(m.groups),
		source: text(m.source) || "?",
		note: text(m.note),
		addedAt: typeof m.addedAt === "string" ? m.addedAt : null,
		addedBy: typeof m.addedBy === "string" ? text(m.addedBy) : null,
		readOnly: m.readOnly === true,
		permissions: strings(m.permissions),
	};
}

/** GET /v1/admin/groups: every group (built-in first) and the permission list with descriptions. */
export async function listGroups(options: BackendRequestOptions): Promise<{ groups: GroupInfo[]; permissions: PermissionInfo[] }> {
	const json = await accessCall(options, "GET", "/v1/admin/groups");
	return {
		groups: objects(json.groups).map(groupOf),
		permissions: objects(json.permissions).map((p) => ({ name: text(p.name), description: text(p.description) })),
	};
}

/** POST /v1/admin/groups { name, description?, permissions } -> the new custom group. */
export async function createGroup(options: BackendRequestOptions, input: { name: string; description?: string; permissions: string[] }): Promise<GroupInfo> {
	const json = await accessCall(options, "POST", "/v1/admin/groups", input);
	return groupOf(object(json.group));
}

/** PATCH /v1/admin/groups/{name} { description?, permissions? } -> the group after. Built-in groups are refused (400). */
export async function updateGroup(options: BackendRequestOptions, name: string, input: { description?: string; permissions?: string[] }): Promise<GroupInfo> {
	const json = await accessCall(options, "PATCH", `/v1/admin/groups/${encodeURIComponent(name)}`, input);
	return groupOf(object(json.group));
}

/** DELETE /v1/admin/groups/{name}: a custom group nobody is in (else 409). */
export async function deleteGroup(options: BackendRequestOptions, name: string): Promise<void> {
	await accessCall(options, "DELETE", `/v1/admin/groups/${encodeURIComponent(name)}`);
}

/** GET /v1/admin/members: stored members and the derived owners / viewers. */
export async function listMembers(options: BackendRequestOptions): Promise<MemberInfo[]> {
	const json = await accessCall(options, "GET", "/v1/admin/members");
	return objects(json.members).map(memberOf);
}

/** POST /v1/admin/members { userId, groups, note? } -> the member. */
export async function addMember(options: BackendRequestOptions, input: { userId: number; groups: string[]; note?: string }): Promise<MemberInfo> {
	const json = await accessCall(options, "POST", "/v1/admin/members", input);
	return memberOf(object(json.member));
}

/** PATCH /v1/admin/members/{userId} { groups?, note? } -> the member after. */
export async function updateMember(options: BackendRequestOptions, userId: number, input: { groups?: string[]; note?: string }): Promise<MemberInfo> {
	const json = await accessCall(options, "PATCH", `/v1/admin/members/${userId}`, input);
	return memberOf(object(json.member));
}

/** DELETE /v1/admin/members/{userId}. */
export async function removeMember(options: BackendRequestOptions, userId: number): Promise<void> {
	await accessCall(options, "DELETE", `/v1/admin/members/${userId}`);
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
