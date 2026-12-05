/**
 * Backend plans/38 from the CLI: `apikeys create --group` / `apikeys groups` / `apikeys list` with groups, `groups` and
 * `members` against a fake backend, and an older backend (no groups, no members, `role` only) named as such. Fake keys
 * and made-up UserIds only.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args";
import { apiKeysEntry, apiKeysFlags } from "../src/commands/apikeys";
import { groupsCommand, groupsFlags, membersCommand, membersFlags, parsePermissions } from "../src/commands/groups";
import { validateConfig, type Project } from "../src/config";
import { Settings, useSettings } from "../src/env";
import { setOutputMode } from "../src/log";

const HOST = "https://backend.example.com";
const ADMIN = "admin-token-for-tests-0123456789ab";
const ID = "a1b2c3d4e5";
const KEY = `ttk_${ID}_${"S".repeat(20)}_secret-part_${"x".repeat(10)}`;

function project(): Project {
	const root = mkdtempSync(join(tmpdir(), "tt-groups-"));
	const raw = { project: "game", universeId: 42, placeId: 7, creator: { groupId: 3 }, approval: "none", backend: { url: HOST } };
	writeFileSync(join(root, "typetorch.json"), JSON.stringify(raw, null, "\t"));
	const { config, errors, warnings } = validateConfig(raw);
	if (!config) throw new Error(errors.join("; "));
	useSettings(new Settings({ startDir: root, env: { TYPETORCH_ADMIN_TOKEN: ADMIN } }));
	return { root, configPath: join(root, "typetorch.json"), config, warnings };
}

interface Call {
	method: string;
	path: string;
	body: unknown;
}

function fakeBackend(routes: Record<string, [number, unknown]>) {
	const calls: Call[] = [];
	const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		calls.push({ method, path: url.pathname + url.search, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
		const [status, json] = routes[`${method} ${url.pathname}${url.search}`] ?? [404, { error: "not found" }];
		return new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	return { fetch: fetcher, calls };
}

async function run(proj: Project, fn: () => Promise<unknown>, json = false): Promise<{ out: string; error?: Error }> {
	const lines: string[] = [];
	const log = console.log;
	const err = console.error;
	console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
	console.error = (...parts: unknown[]) => void lines.push(parts.join(" "));
	const cwd = process.cwd();
	process.chdir(proj.root);
	setOutputMode({ json, verbose: false });
	try {
		await fn();
		return { out: lines.join("\n") };
	} catch (error) {
		return { error: error as Error, out: lines.join("\n") };
	} finally {
		setOutputMode({ json: false, verbose: false });
		process.chdir(cwd);
		console.log = log;
		console.error = err;
	}
}

const apikeys = (argv: string[]) => parseArgs(argv, apiKeysFlags);
const groups = (argv: string[]) => parseArgs(argv, groupsFlags);
const members = (argv: string[]) => parseArgs(argv, membersFlags);
const NEW_CHECK: [number, unknown] = [200, { ok: true, role: "admin", permissions: ["access:manage"], groups: ["admin"] }];
const OLD_CHECK: [number, unknown] = [200, { ok: true, role: "admin" }];

describe("apikeys create --group", () => {
	test("several groups: groups only (no role), the key shown once with its groups and permissions", async () => {
		const backend = fakeBackend({ "POST /v1/admin/keys": [201, { id: ID, key: KEY, name: "agent", groups: ["fleet", "viewer"], permissions: ["ingest:write", "explorer:read"], role: "game", scopes: ["ingest:write", "explorer:read"], createdAt: null, expiresAt: null }] });
		const { out, error } = await run(project(), () => apiKeysEntry(apikeys(["create", "--name", "agent", "--group", "fleet,viewer"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(backend.calls[0].body).toEqual({ name: "agent", groups: ["fleet", "viewer"] });
		expect(out).toContain("groups fleet, viewer (ingest:write, explorer:read)");
		expect(out.split(KEY).length - 1).toBe(1);
	});
	test("repeated --group, --role game = the fleet group; one role's group also sends role (an old backend makes the same key)", async () => {
		const backend = fakeBackend({ "POST /v1/admin/keys": [201, { id: ID, key: KEY, name: "a", role: "game", scopes: ["ingest"], createdAt: null, expiresAt: null }] });
		await run(project(), () => apiKeysEntry(apikeys(["create", "--name", "a", "--group", "viewer", "--group", "ops"]), { fetch: backend.fetch }));
		expect(backend.calls[0].body).toEqual({ name: "a", groups: ["viewer", "ops"] });
		await run(project(), () => apiKeysEntry(apikeys(["create", "--name", "a", "--role", "game"]), { fetch: backend.fetch }));
		expect(backend.calls[1].body).toEqual({ name: "a", groups: ["fleet"], role: "game" });
		await run(project(), () => apiKeysEntry(apikeys(["create", "--name", "a", "--group", "fleet"]), { fetch: backend.fetch }));
		expect(backend.calls[2].body).toEqual({ name: "a", groups: ["fleet"], role: "game" });
	});
	test("an old backend (role required) answering a group set it can't make: no key made, said plainly", async () => {
		const backend = fakeBackend({ "POST /v1/admin/keys": [400, { error: "role is one of game, lookup, support, analyst, admin" }] });
		const { error } = await run(project(), () => apiKeysEntry(apikeys(["create", "--name", "a", "--group", "fleet,viewer"]), { fetch: backend.fetch }));
		expect(error?.message).toContain("predates groups");
		expect(error?.message).toContain("No key was made");
	});
	test("a 403 with a reason shows the reason (can't grant up), not 'wrong admin token'", async () => {
		const backend = fakeBackend({ "POST /v1/admin/keys": [403, { error: "you can't give permissions you don't hold: access:manage" }] });
		const { error } = await run(project(), () => apiKeysEntry(apikeys(["create", "--name", "a", "--group", "admin"]), { fetch: backend.fetch }));
		expect(error?.message).toContain("refused this (403): you can't give permissions you don't hold");
	});
	test("unknown subcommand", async () => {
		expect((await run(project(), () => apiKeysEntry(apikeys(["rotate"])))).error?.message).toContain("unknown apikeys subcommand");
	});
});

describe("apikeys list and apikeys groups", () => {
	test("groups from the backend; built-in keys with their plain-words line; no 'predates' note", async () => {
		const backend = fakeBackend({
			"GET /v1/admin/keys": [200, { keys: [
				{ id: "env:fleet", name: "TYPETORCH_FLEET_KEY / TYPETORCH_API_KEY", groups: ["fleet"], permissions: ["ingest:write"], role: "game", builtIn: true, about: "Fleet key: game servers use it to send data.", revokedAt: null, expiresAt: null, lastUsedAt: null },
				{ id: ID, name: "agent", groups: ["viewer", "ops"], permissions: ["explorer:read"], role: "none", builtIn: false, revokedAt: null, expiresAt: null, lastUsedAt: null },
			] }],
		});
		const { out, error } = await run(project(), () => apiKeysEntry(apikeys(["list"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(out).toMatch(/env:fleet\s+TYPETORCH_FLEET_KEY \/ TYPETORCH_API_KEY\s+fleet\s+never/);
		expect(out).toMatch(/a1b2c3d4e5\s+agent\s+viewer,ops/);
		expect(out).toContain("env:fleet: Fleet key: game servers use it to send data.");
		expect(out).not.toContain("predates");
		expect(out).not.toContain("none");
	});
	test("PATCH /v1/admin/keys/{id} { groups }; an old backend (405) is named; env:* and whole keys refused locally", async () => {
		const backend = fakeBackend({ [`PATCH /v1/admin/keys/${ID}`]: [200, { ok: true, key: { id: ID, groups: ["analyst"], permissions: ["explorer:read", "analytics:sql", "identity:resolve"] } }] });
		const { out, error } = await run(project(), () => apiKeysEntry(apikeys(["groups", ID, "--group", "analyst"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(backend.calls[0]).toEqual({ method: "PATCH", path: `/v1/admin/keys/${ID}`, body: { groups: ["analyst"] } });
		expect(out).toContain(`API key ${ID} is now in analyst`);
		const old = fakeBackend({ [`PATCH /v1/admin/keys/${ID}`]: [405, { error: "DELETE only" }] });
		expect((await run(project(), () => apiKeysEntry(apikeys(["groups", ID, "--group", "analyst"]), { fetch: old.fetch }))).error?.message).toContain("predates groups");
		const none = fakeBackend({});
		expect((await run(project(), () => apiKeysEntry(apikeys(["groups", "env:fleet", "--group", "viewer"]), { fetch: none.fetch }))).error?.message).toContain("groups are fixed");
		expect((await run(project(), () => apiKeysEntry(apikeys(["groups", KEY, "--group", "viewer"]), { fetch: none.fetch }))).error?.message).toContain("whole key");
		expect((await run(project(), () => apiKeysEntry(apikeys(["groups", ID]), { fetch: none.fetch }))).error?.message).toContain("--group");
		expect(none.calls).toHaveLength(0);
	});
});

describe("groups", () => {
	const GROUPS = {
		groups: [
			{ name: "admin", description: "Everything.", permissions: ["ingest:write", "access:manage"], builtIn: true, keys: 1, members: 2 },
			{ name: "ops", description: "On call.", permissions: ["explorer:read", "fleet:debug"], builtIn: false, keys: 0, members: 1 },
		],
		permissions: [{ name: "explorer:read", description: "See the explorer." }],
	};
	test("list: groups, their descriptions, then the permissions in words", async () => {
		const backend = fakeBackend({ "GET /v1/admin/groups": [200, GROUPS] });
		const { out, error } = await run(project(), () => groupsCommand(groups(["list"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(out).toMatch(/ops\s+custom\s+explorer:read,fleet:debug\s+0\s+1/);
		expect(out).toContain("explorer:read  See the explorer.");
	});
	test("create, edit, delete: the requests", async () => {
		const backend = fakeBackend({
			"POST /v1/admin/groups": [201, { group: GROUPS.groups[1] }],
			"PATCH /v1/admin/groups/ops": [200, { ok: true, group: GROUPS.groups[1] }],
			"DELETE /v1/admin/groups/ops": [200, { ok: true, name: "ops" }],
		});
		const proj = project();
		expect((await run(proj, () => groupsCommand(groups(["create", "ops", "--permission", "explorer:read,fleet:debug", "--description", "On call."]), { fetch: backend.fetch }))).error).toBeUndefined();
		expect((await run(proj, () => groupsCommand(groups(["edit", "ops", "--permission", "explorer:read"]), { fetch: backend.fetch }))).error).toBeUndefined();
		expect((await run(proj, () => groupsCommand(groups(["delete", "ops"]), { fetch: backend.fetch }))).error).toBeUndefined();
		expect(backend.calls).toEqual([
			{ method: "POST", path: "/v1/admin/groups", body: { name: "ops", permissions: ["explorer:read", "fleet:debug"], description: "On call." } },
			{ method: "PATCH", path: "/v1/admin/groups/ops", body: { permissions: ["explorer:read"] } },
			{ method: "DELETE", path: "/v1/admin/groups/ops", body: undefined },
		]);
	});
	test("bad input never reaches the backend; the backend's refusal is shown", async () => {
		const none = fakeBackend({});
		for (const [argv, message] of [
			[["create", "Ops", "--permission", "explorer:read"], "isn't a group name"],
			[["create", "ops"], "at least one permission"],
			[["create", "ops", "--permission", "read"], "isn't a permission name"],
			[["edit", "ops"], "nothing to change"],
			[["list", "--permission", "x:y"], "doesn't go with"],
			[["nope"], "unknown groups subcommand"],
		] as [string[], string][]) {
			expect((await run(project(), () => groupsCommand(groups(argv), { fetch: none.fetch }))).error?.message).toContain(message);
		}
		expect(none.calls).toHaveLength(0);
		expect(parsePermissions(["a:b,c:d", "a:b"])).toEqual(["a:b", "c:d"]);
		const builtIn = fakeBackend({ "DELETE /v1/admin/groups/admin": [400, { error: "admin is a built-in group: its permissions are fixed and it can't be deleted" }] });
		expect((await run(project(), () => groupsCommand(groups(["delete", "admin"]), { fetch: builtIn.fetch }))).error?.message).toContain("built-in group");
	});
	test("an old backend (404 there, no permissions in /v1/auth/check) is named; an allow-list 404 is told apart", async () => {
		const old = fakeBackend({ "GET /v1/auth/check": OLD_CHECK });
		expect((await run(project(), () => groupsCommand(groups(["list"]), { fetch: old.fetch }))).error?.message).toContain("predates groups and members");
		const blocked = fakeBackend({});
		expect((await run(project(), () => groupsCommand(groups(["list"]), { fetch: blocked.fetch }))).error?.message).toContain("allow list");
		const newer = fakeBackend({ "GET /v1/auth/check": NEW_CHECK });
		expect((await run(project(), () => groupsCommand(groups(["list"]), { fetch: newer.fetch }))).error?.message).toContain("doesn't know this route");
		// A 404 with the backend's own reason (no such group) is shown as is.
		const missing = fakeBackend({ "PATCH /v1/admin/groups/ops": [404, { error: "no such group" }] });
		expect((await run(project(), () => groupsCommand(groups(["edit", "ops", "--description", "x"]), { fetch: missing.fetch }))).error?.message).toContain("answered 404: no such group");
	});
});

describe("members", () => {
	const MEMBER = { userId: 1234, groups: ["viewer"], source: "explorer", note: "QA", addedAt: null, addedBy: "admin token", readOnly: false, permissions: ["explorer:read"] };
	test("list: source and read-only rows", async () => {
		const backend = fakeBackend({ "GET /v1/admin/members": [200, { members: [MEMBER, { ...MEMBER, userId: 99, groups: ["admin"], source: "settings", note: "", readOnly: true }] }] });
		const { out, error } = await run(project(), () => membersCommand(members(["list"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(out).toMatch(/1234\s+viewer\s+explorer\s+QA/);
		expect(out).toMatch(/99\s+admin\s+settings \(read-only\)/);
	});
	test("add / edit / remove by UserId", async () => {
		const backend = fakeBackend({
			"POST /v1/admin/members": [201, { member: MEMBER }],
			"PATCH /v1/admin/members/1234": [200, { ok: true, member: { ...MEMBER, groups: ["analyst"] } }],
			"DELETE /v1/admin/members/1234": [200, { ok: true, userId: 1234 }],
		});
		const proj = project();
		expect((await run(proj, () => membersCommand(members(["add", "1234", "--group", "viewer", "--note", "QA"]), { fetch: backend.fetch }))).error).toBeUndefined();
		expect((await run(proj, () => membersCommand(members(["edit", "1234", "--group", "analyst"]), { fetch: backend.fetch }))).error).toBeUndefined();
		const removed = await run(proj, () => membersCommand(members(["remove", "1234"]), { fetch: backend.fetch }));
		expect(removed.out).toContain("lose access on the next request");
		expect(backend.calls).toEqual([
			{ method: "POST", path: "/v1/admin/members", body: { userId: 1234, groups: ["viewer"], note: "QA" } },
			{ method: "PATCH", path: "/v1/admin/members/1234", body: { groups: ["analyst"] } },
			{ method: "DELETE", path: "/v1/admin/members/1234", body: undefined },
		]);
	});
	test("a username is looked up on the backend (GET /v1/identity?name=); one it doesn't know is refused before any change", async () => {
		const backend = fakeBackend({
			"GET /v1/identity?name=builder_man": [200, { identities: [{ pid: "p1", uid: 156, firstSeen: "", lastSeen: "" }] }],
			"GET /v1/identity?name=stranger": [200, { identities: [] }],
			"POST /v1/admin/members": [201, { member: { ...MEMBER, userId: 156 } }],
		});
		const { out, error } = await run(project(), () => membersCommand(members(["add", "@builder_man", "--group", "viewer"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(out).toContain("builder_man is UserId 156");
		expect(backend.calls.at(-1)).toEqual({ method: "POST", path: "/v1/admin/members", body: { userId: 156, groups: ["viewer"] } });
		const unknown = await run(project(), () => membersCommand(members(["add", "stranger", "--group", "viewer"]), { fetch: backend.fetch }));
		expect(unknown.error?.message).toContain("pass their Roblox UserId");
		expect(backend.calls.filter((c) => c.method === "POST")).toHaveLength(1);
	});
	test("bad input never reaches the backend; an old backend is named", async () => {
		const none = fakeBackend({});
		for (const [argv, message] of [
			[["add", "1234"], "--group"],
			[["add", "a b", "--group", "viewer"], "neither a Roblox UserId"],
			[["add", "0", "--group", "viewer"], "isn't a Roblox UserId"],
			[["edit", "1234"], "nothing to change"],
			[["remove"], "typetorch members remove"],
			[["list", "--group", "x"], "doesn't go with"],
		] as [string[], string][]) {
			expect((await run(project(), () => membersCommand(members(argv), { fetch: none.fetch }))).error?.message).toContain(message);
		}
		expect(none.calls).toHaveLength(0);
		const old = fakeBackend({ "GET /v1/auth/check": OLD_CHECK });
		expect((await run(project(), () => membersCommand(members(["list"]), { fetch: old.fetch }))).error?.message).toContain("predates groups and members");
	});
});
