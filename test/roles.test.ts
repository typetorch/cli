/**
 * Users, roles, permissions and API keys (typetorch/backend#93) from the CLI: `apikeys create --role` / `apikeys edit` /
 * `apikeys list` with roles, `roles` and `users` against a fake backend, and an older backend (no roles, no users,
 * one `role` per key) named as such. Fake keys and made-up UserIds only.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args";
import { apiKeysEntry, apiKeysFlags } from "../src/commands/apikeys";
import { parsePermissions, rolesCommand, rolesFlags } from "../src/commands/roles";
import { usersCommand, usersFlags } from "../src/commands/users";
import { validateConfig, type Project } from "../src/config";
import { Settings, useSettings } from "../src/env";
import { setOutputMode } from "../src/log";

const HOST = "https://backend.example.com";
const ADMIN = "admin-token-for-tests-0123456789ab";
const ID = "a1b2c3d4e5";
const KEY = `ttk_${ID}_${"S".repeat(20)}_secret-part_${"x".repeat(10)}`;

function project(): Project {
	const root = mkdtempSync(join(tmpdir(), "tt-roles-"));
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
const roles = (argv: string[]) => parseArgs(argv, rolesFlags);
const users = (argv: string[]) => parseArgs(argv, usersFlags);
const NEW_CHECK: [number, unknown] = [200, { ok: true, role: "admin", permissions: ["access:manage"], roles: ["admin"] }];
const OLD_CHECK: [number, unknown] = [200, { ok: true, role: "admin" }];
const OLD_REFUSAL: [number, unknown] = [400, { error: "role is one of game, lookup, support, analyst, admin" }];

describe("apikeys create <name> --role", () => {
	test("several roles: { name, roles } only (never role), the key shown once with its roles and permissions", async () => {
		const backend = fakeBackend({ "POST /v1/admin/keys": [201, { id: ID, key: KEY, name: "agent", roles: ["fleet", "viewer"], permissions: ["ingest:write", "explorer:read"], role: "game", scopes: ["ingest:write", "explorer:read"], createdAt: null, expiresAt: null }] });
		const { out, error } = await run(project(), () => apiKeysEntry(apikeys(["create", "agent", "--role", "fleet,viewer", "--expires-days", "30"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(backend.calls).toEqual([{ method: "POST", path: "/v1/admin/keys", body: { name: "agent", roles: ["fleet", "viewer"], expiresDays: 30 } }]);
		expect(out).toContain("roles fleet, viewer (ingest:write, explorer:read)");
		expect(out.split(KEY).length - 1).toBe(1);
	});
	test("repeated --role; game is the fleet role; --name and --expires (CLI 0.19) still work", async () => {
		const backend = fakeBackend({ "POST /v1/admin/keys": [201, { id: ID, key: KEY, name: "a", roles: ["fleet"], permissions: ["ingest:write"], createdAt: null, expiresAt: null }] });
		await run(project(), () => apiKeysEntry(apikeys(["create", "a", "--role", "viewer", "--role", "ops"]), { fetch: backend.fetch }));
		expect(backend.calls[0].body).toEqual({ name: "a", roles: ["viewer", "ops"] });
		await run(project(), () => apiKeysEntry(apikeys(["create", "--name", "a", "--role", "game", "--expires", "90d"]), { fetch: backend.fetch }));
		expect(backend.calls[1].body).toEqual({ name: "a", roles: ["fleet"], expiresDays: 90 });
		expect(backend.calls).toHaveLength(2);
	});
	test("an older backend (400, then 404 on /v1/admin/roles): one older key role is sent again as { name, role }", async () => {
		const calls: string[] = [];
		const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			calls.push(`${init?.method ?? "GET"} ${url.pathname} ${body ? JSON.stringify(body) : ""}`.trim());
			if (url.pathname === "/v1/admin/roles") return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
			if (body?.role === "game") return new Response(JSON.stringify({ id: ID, key: KEY, name: "ci", role: "game", scopes: ["ingest"], createdAt: null, expiresAt: null }), { status: 201 });
			return new Response(JSON.stringify(OLD_REFUSAL[1]), { status: 400 });
		}) as typeof fetch;
		const { out, error } = await run(project(), () => apiKeysEntry(apikeys(["create", "ci", "--role", "fleet", "--expires-days", "7"]), { fetch: fetcher }));
		expect(error).toBeUndefined();
		expect(calls).toEqual([`POST /v1/admin/keys {"name":"ci","roles":["fleet"],"expiresDays":7}`, "GET /v1/admin/roles", `POST /v1/admin/keys {"name":"ci","role":"game","expiresDays":7}`]);
		expect(out).toContain(`${ID} "ci", roles fleet (ingest)`);
	});
	test("an older backend and roles it can't make (several, or viewer): no key, said plainly, never sent again", async () => {
		for (const set of ["fleet,viewer", "viewer"]) {
			const backend = fakeBackend({ "POST /v1/admin/keys": OLD_REFUSAL });
			const { error } = await run(project(), () => apiKeysEntry(apikeys(["create", "a", "--role", set]), { fetch: backend.fetch }));
			expect(error?.message).toContain("this backend is older");
			expect(error?.message).toContain("No key was made");
			expect(backend.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /v1/admin/keys", "GET /v1/admin/roles"]);
		}
	});
	test("a 400 from a backend with roles (unknown role) is shown as is, never sent again as { role }", async () => {
		const backend = fakeBackend({ "POST /v1/admin/keys": [400, { error: "unknown role: ops" }], "GET /v1/admin/roles": [200, { roles: [], permissions: [] }] });
		const { error } = await run(project(), () => apiKeysEntry(apikeys(["create", "a", "--role", "admin"]), { fetch: backend.fetch }));
		expect(error?.message).toContain("answered 400: unknown role: ops");
		expect(backend.calls.filter((c) => c.method === "POST")).toHaveLength(1);
	});
	test("a 403 with a reason shows the reason and the permission (can't grant up), not 'wrong admin token'", async () => {
		const backend = fakeBackend({ "POST /v1/admin/keys": [403, { error: "you can't give permissions you don't hold", permission: "access:manage" }] });
		const { error } = await run(project(), () => apiKeysEntry(apikeys(["create", "a", "--role", "admin"]), { fetch: backend.fetch }));
		expect(error?.message).toContain("refused this (403): you can't give permissions you don't hold (needs access:manage");
	});
	test("unknown subcommand; the dropped names are gone", async () => {
		for (const sub of ["rotate", "groups"]) expect((await run(project(), () => apiKeysEntry(apikeys([sub])))).error?.message).toContain("unknown apikeys subcommand");
	});
});

describe("apikeys list and apikeys edit", () => {
	test("roles from the backend; built-in keys with their plain-words line; no 'older' note", async () => {
		const backend = fakeBackend({
			"GET /v1/admin/keys": [200, { keys: [
				{ id: "env:fleet", name: "TYPETORCH_FLEET_KEY / TYPETORCH_API_KEY", roles: ["fleet"], permissions: ["ingest:write"], role: "game", builtIn: true, about: "Fleet key: game servers use it to send data.", revokedAt: null, expiresAt: null, lastUsedAt: null },
				{ id: ID, name: "agent", roles: ["viewer", "ops"], permissions: ["explorer:read"], role: "none", builtIn: false, revokedAt: null, expiresAt: null, lastUsedAt: null },
			] }],
		});
		const { out, error } = await run(project(), () => apiKeysEntry(apikeys(["list"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(out).toMatch(/env:fleet\s+TYPETORCH_FLEET_KEY \/ TYPETORCH_API_KEY\s+fleet\s+never/);
		expect(out).toMatch(/a1b2c3d4e5\s+agent\s+viewer,ops/);
		expect(out).toContain("env:fleet: Fleet key: game servers use it to send data.");
		expect(out).not.toContain("older");
		expect(out).not.toContain("none");
	});
	test("PATCH /v1/admin/keys/{id} { roles }; an older backend (405) is named; env:* and whole keys refused locally", async () => {
		const backend = fakeBackend({ [`PATCH /v1/admin/keys/${ID}`]: [200, { ok: true, key: { id: ID, roles: ["analyst"], permissions: ["explorer:read", "analytics:sql", "identity:resolve"] } }] });
		const { out, error } = await run(project(), () => apiKeysEntry(apikeys(["edit", ID, "--role", "analyst"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(backend.calls[0]).toEqual({ method: "PATCH", path: `/v1/admin/keys/${ID}`, body: { roles: ["analyst"] } });
		expect(out).toContain(`API key ${ID} now has the roles analyst`);
		const old = fakeBackend({ [`PATCH /v1/admin/keys/${ID}`]: [405, { error: "DELETE only" }] });
		expect((await run(project(), () => apiKeysEntry(apikeys(["edit", ID, "--role", "analyst"]), { fetch: old.fetch }))).error?.message).toContain("this backend is older");
		const none = fakeBackend({});
		expect((await run(project(), () => apiKeysEntry(apikeys(["edit", "env:fleet", "--role", "viewer"]), { fetch: none.fetch }))).error?.message).toContain("roles are fixed");
		expect((await run(project(), () => apiKeysEntry(apikeys(["edit", KEY, "--role", "viewer"]), { fetch: none.fetch }))).error?.message).toContain("whole key");
		expect((await run(project(), () => apiKeysEntry(apikeys(["edit", ID]), { fetch: none.fetch }))).error?.message).toContain("--role");
		expect((await run(project(), () => apiKeysEntry(apikeys(["edit", ID, "--role", "viewer", "--expires-days", "3"]), { fetch: none.fetch }))).error?.message).toContain("--expires-days belongs to");
		expect(none.calls).toHaveLength(0);
	});
});

describe("roles", () => {
	const ROLES = {
		roles: [
			{ name: "admin", description: "Everything.", permissions: ["ingest:write", "access:manage"], builtIn: true, editable: false, keys: 1, users: 2 },
			{ name: "viewer", description: "Read the explorer.", permissions: ["explorer:read", "analytics:sql"], builtIn: true, editable: true, keys: 0, users: 3 },
			{ name: "ops", description: "On call.", permissions: ["explorer:read", "fleet:debug"], builtIn: false, editable: true, keys: 0, users: 1 },
		],
		permissions: [{ name: "explorer:read", description: "See the explorer." }],
	};
	test("list: roles (fixed, editable built-in, custom), their descriptions, then the permissions in words", async () => {
		const backend = fakeBackend({ "GET /v1/admin/roles": [200, ROLES] });
		const { out, error } = await run(project(), () => rolesCommand(roles(["list"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(out).toMatch(/^role\s+kind\s+permissions\s+keys\s+users$/m);
		expect(out).toMatch(/admin\s+built-in, fixed\s+/);
		expect(out).toMatch(/viewer\s+built-in\s+explorer:read,analytics:sql\s+0\s+3/);
		expect(out).toMatch(/ops\s+custom\s+explorer:read,fleet:debug\s+0\s+1/);
		expect(out).toContain("explorer:read  See the explorer.");
	});
	test("the remote exec role (plans/37 v2): the command apikeys prints sends name exec with fleet:exec", async () => {
		const backend = fakeBackend({ "POST /v1/admin/roles": [201, { role: { name: "exec", permissions: ["fleet:exec"], builtIn: false, editable: true, description: "remote exec (typetorch exec)", keys: 0, users: 0 } }] });
		const proj = project();
		expect((await run(proj, () => rolesCommand(roles(["create", "exec", "--permissions", "fleet:exec", "--description", "remote exec (typetorch exec)"]), { fetch: backend.fetch }))).error).toBeUndefined();
		expect(backend.calls).toEqual([{ method: "POST", path: "/v1/admin/roles", body: { name: "exec", permissions: ["fleet:exec"], description: "remote exec (typetorch exec)" } }]);
	});

	test("create, edit (a built-in editable one too), delete: the requests", async () => {
		const backend = fakeBackend({
			"POST /v1/admin/roles": [201, { role: ROLES.roles[2] }],
			"PATCH /v1/admin/roles/ops": [200, { ok: true, role: ROLES.roles[2] }],
			"PATCH /v1/admin/roles/viewer": [200, { ok: true, role: ROLES.roles[1] }],
			"DELETE /v1/admin/roles/ops": [200, { ok: true, name: "ops" }],
		});
		const proj = project();
		expect((await run(proj, () => rolesCommand(roles(["create", "ops", "--permissions", "explorer:read,fleet:debug", "--description", "On call."]), { fetch: backend.fetch }))).error).toBeUndefined();
		expect((await run(proj, () => rolesCommand(roles(["edit", "ops", "--permissions", "explorer:read"]), { fetch: backend.fetch }))).error).toBeUndefined();
		expect((await run(proj, () => rolesCommand(roles(["edit", "viewer", "--permissions", "explorer:read", "--permissions", "analytics:sql"]), { fetch: backend.fetch }))).error).toBeUndefined();
		expect((await run(proj, () => rolesCommand(roles(["delete", "ops"]), { fetch: backend.fetch }))).error).toBeUndefined();
		expect(backend.calls).toEqual([
			{ method: "POST", path: "/v1/admin/roles", body: { name: "ops", permissions: ["explorer:read", "fleet:debug"], description: "On call." } },
			{ method: "PATCH", path: "/v1/admin/roles/ops", body: { permissions: ["explorer:read"] } },
			{ method: "PATCH", path: "/v1/admin/roles/viewer", body: { permissions: ["explorer:read", "analytics:sql"] } },
			{ method: "DELETE", path: "/v1/admin/roles/ops", body: undefined },
		]);
	});
	test("bad input never reaches the backend; the backend's refusal is shown", async () => {
		const none = fakeBackend({});
		for (const [argv, message] of [
			[["create", "Ops", "--permissions", "explorer:read"], "isn't a role name"],
			[["create", "ops"], "at least one permission"],
			[["create", "ops", "--permissions", "read"], "isn't a permission name"],
			[["edit", "ops"], "nothing to change"],
			[["list", "--permissions", "x:y"], "doesn't go with"],
			[["nope"], "unknown roles subcommand"],
		] as [string[], string][]) {
			expect((await run(project(), () => rolesCommand(roles(argv), { fetch: none.fetch }))).error?.message).toContain(message);
		}
		expect(none.calls).toHaveLength(0);
		expect(parsePermissions(["a:b,c:d", "a:b"])).toEqual(["a:b", "c:d"]);
		const fixed = fakeBackend({ "PATCH /v1/admin/roles/admin": [400, { error: "admin is a built-in role: its permissions are fixed" }] });
		expect((await run(project(), () => rolesCommand(roles(["edit", "admin", "--description", "x"]), { fetch: fixed.fetch }))).error?.message).toContain("built-in role");
		const used = fakeBackend({ "DELETE /v1/admin/roles/ops": [409, { error: "ops is in use by 2 keys" }] });
		expect((await run(project(), () => rolesCommand(roles(["delete", "ops"]), { fetch: used.fetch }))).error?.message).toContain("answered 409: ops is in use");
	});
	test("an older backend (404 there, no permissions in /v1/auth/check) is named; an allow-list 404 is told apart", async () => {
		const old = fakeBackend({ "GET /v1/auth/check": OLD_CHECK });
		expect((await run(project(), () => rolesCommand(roles(["list"]), { fetch: old.fetch }))).error?.message).toContain("this backend is older: it has no roles and users yet");
		const blocked = fakeBackend({});
		expect((await run(project(), () => rolesCommand(roles(["list"]), { fetch: blocked.fetch }))).error?.message).toContain("allow list");
		const newer = fakeBackend({ "GET /v1/auth/check": NEW_CHECK });
		expect((await run(project(), () => rolesCommand(roles(["list"]), { fetch: newer.fetch }))).error?.message).toContain("doesn't know this route");
		// A 404 with the backend's own reason (no such role) is shown as is.
		const missing = fakeBackend({ "PATCH /v1/admin/roles/ops": [404, { error: "no such role" }] });
		expect((await run(project(), () => rolesCommand(roles(["edit", "ops", "--description", "x"]), { fetch: missing.fetch }))).error?.message).toContain("answered 404: no such role");
	});
});

describe("users", () => {
	const USER = { userId: 1234, roles: ["viewer"], permissions: ["explorer:read", "analytics:sql"], source: "explorer", note: "QA", addedAt: null, addedBy: "admin token" };
	test("list: UserId, roles, source, note", async () => {
		const backend = fakeBackend({ "GET /v1/admin/users": [200, { users: [USER, { ...USER, userId: 99, roles: ["admin"], source: "cli", note: "" }] }] });
		const { out, error } = await run(project(), () => usersCommand(users(["list"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(out).toMatch(/^UserId\s+roles\s+source\s+note$/m);
		expect(out).toMatch(/1234\s+viewer\s+explorer\s+QA/);
		expect(out).toMatch(/99\s+admin\s+cli\s+-/);
		expect(out).not.toContain("read-only");
	});
	test("add / edit / remove by UserId; the sessions that ended are shown", async () => {
		const backend = fakeBackend({
			"POST /v1/admin/users": [201, { user: USER }],
			"PATCH /v1/admin/users/1234": [200, { ok: true, user: { ...USER, roles: ["analyst"] }, sessionsEnded: 0 }],
			"DELETE /v1/admin/users/1234": [200, { ok: true, userId: 1234, sessionsEnded: 2 }],
		});
		const proj = project();
		const added = await run(proj, () => usersCommand(users(["add", "1234", "--role", "viewer", "--note", "QA"]), { fetch: backend.fetch }));
		expect(added.out).toContain("user 1234 added with the roles viewer");
		const edited = await run(proj, () => usersCommand(users(["edit", "1234", "--role", "analyst"]), { fetch: backend.fetch }));
		expect(edited.out).toContain("user 1234 has the roles analyst");
		expect(edited.out).not.toContain("ended");
		const removed = await run(proj, () => usersCommand(users(["remove", "1234"]), { fetch: backend.fetch }));
		expect(removed.out).toContain("their sessions ended at once; 2 sessions ended");
		const json = await run(proj, () => usersCommand(users(["remove", "1234"]), { fetch: backend.fetch }), true);
		expect(JSON.parse(json.out)).toEqual({ ok: true, userId: 1234, sessionsEnded: 2 });
		expect(backend.calls.slice(0, 3)).toEqual([
			{ method: "POST", path: "/v1/admin/users", body: { userId: 1234, roles: ["viewer"], note: "QA" } },
			{ method: "PATCH", path: "/v1/admin/users/1234", body: { roles: ["analyst"] } },
			{ method: "DELETE", path: "/v1/admin/users/1234", body: undefined },
		]);
	});
	test("a username is looked up on the backend (GET /v1/identity?name=); one it doesn't know is refused before any change", async () => {
		const backend = fakeBackend({
			"GET /v1/identity?name=builder_man": [200, { identities: [{ pid: "p1", uid: 156, firstSeen: "", lastSeen: "" }] }],
			"GET /v1/identity?name=stranger": [200, { identities: [] }],
			"POST /v1/admin/users": [201, { user: { ...USER, userId: 156 } }],
		});
		const { out, error } = await run(project(), () => usersCommand(users(["add", "@builder_man", "--role", "viewer"]), { fetch: backend.fetch }));
		expect(error).toBeUndefined();
		expect(out).toContain("builder_man is UserId 156");
		expect(backend.calls.at(-1)).toEqual({ method: "POST", path: "/v1/admin/users", body: { userId: 156, roles: ["viewer"] } });
		const unknown = await run(project(), () => usersCommand(users(["add", "stranger", "--role", "viewer"]), { fetch: backend.fetch }));
		expect(unknown.error?.message).toContain("pass their Roblox UserId");
		expect(backend.calls.filter((c) => c.method === "POST")).toHaveLength(1);
	});
	test("bad input never reaches the backend; an older backend is named", async () => {
		const none = fakeBackend({});
		for (const [argv, message] of [
			[["add", "1234"], "--role"],
			[["add", "a b", "--role", "viewer"], "neither a Roblox UserId"],
			[["add", "0", "--role", "viewer"], "isn't a Roblox UserId"],
			[["add", "1234", "--role", "Viewer"], "isn't a role name"],
			[["edit", "1234"], "nothing to change"],
			[["remove"], "typetorch users remove"],
			[["list", "--role", "x"], "doesn't go with"],
			[["nope"], "unknown users subcommand"],
		] as [string[], string][]) {
			expect((await run(project(), () => usersCommand(users(argv), { fetch: none.fetch }))).error?.message).toContain(message);
		}
		expect(none.calls).toHaveLength(0);
		const old = fakeBackend({ "GET /v1/auth/check": OLD_CHECK });
		expect((await run(project(), () => usersCommand(users(["list"]), { fetch: old.fetch }))).error?.message).toContain("this backend is older");
	});
});
