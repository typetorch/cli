/**
 * CLI 0.9 (plans/21 B) and keys only (2026-12-06): `typetorch backend setup` against a fake backend (checks, the
 * record's backend section and the old fleet / analytics sections derived from it, typetorch.json backend.url, the
 * ping), the fleet API key it creates / keeps / rotates, typetorch.json's owners added as backend users once (an older
 * backend: the old PUT /v1/access), no owner sync after other settings writes, the backend's two API keys and the
 * removed env names, and the cleanup (removed commands are gone from the help or say where they moved). Fake keys only.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args";
import { backendCredentials, backendCredentialsWarned, ownersOf, putAccessList } from "../src/backend";
import { configRows } from "../src/commands/doctor";
import { fleetFor } from "../src/commands/fleet";
import { accessCommand, accessFlags } from "../src/commands/access";
import { analyticsDials, backendCommand, backendFlags } from "../src/commands/backend";
import { settingsCommand, settingsFlags } from "../src/commands/settings";
import { validateConfig, type Project } from "../src/config";
import { Settings, useSettings } from "../src/env";
import { setOutputMode } from "../src/log";
import { withBackend, type SettingsRecord } from "../src/settings";
import { generateSigningKey, parseSigningKey, type DualSigner } from "../src/signing";
import { ADMIN, fakeServer, HOST, INGEST } from "./fixtures/fake-analytics";
import { fakeDataStoreCloud } from "./fixtures/fake-datastore";

const CLI = join(import.meta.dir, "..", "src", "index.ts");
const KEYS = { TYPETORCH_API_KEY: INGEST, TYPETORCH_ADMIN_TOKEN: ADMIN, OPENCLOUD_API_KEY: "fake-open-cloud-key-0000" };

function newSigner(): DualSigner {
	return { main: parseSigningKey(generateSigningKey().seed), fallback: parseSigningKey(generateSigningKey().seed) };
}

function project(patch: Record<string, unknown> = {}, env: Record<string, string> = KEYS): Project {
	const root = mkdtempSync(join(tmpdir(), "tt-backend-"));
	const raw = { project: "game", universeId: 42, placeId: 7, creator: { groupId: 3 }, channels: { prod: "prod", dev: "dev" }, approval: "none", members: { "15": "owner", "16": "dev" }, ...patch };
	writeFileSync(join(root, "typetorch.json"), JSON.stringify(raw, null, "\t"));
	const { config, errors, warnings } = validateConfig(raw);
	if (!config) throw new Error(errors.join("; "));
	useSettings(new Settings({ startDir: root, env }));
	return { root, configPath: join(root, "typetorch.json"), config, warnings };
}

async function run<T>(proj: Project, fn: () => Promise<T>): Promise<{ result?: T; out: string; error?: Error }> {
	const lines: string[] = [];
	const log = console.log;
	const err = console.error;
	console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
	console.error = (...parts: unknown[]) => void lines.push(parts.join(" "));
	const cwd = process.cwd();
	process.chdir(proj.root);
	try {
		return { result: await fn(), out: lines.join("\n") };
	} catch (error) {
		return { error: error as Error, out: lines.join("\n") };
	} finally {
		process.chdir(cwd);
		console.log = log;
		console.error = err;
	}
}

const bodyOf = (cloud: ReturnType<typeof fakeDataStoreCloud>) => JSON.parse((cloud.values.settings as SettingsRecord).body);

describe("backend setup", () => {
	setOutputMode({ json: false, verbose: false });

	test("checks pass: backend + the old fleet/analytics sections, typetorch.json backend.url (fleet dropped), ping, owner list; no secret printed", async () => {
		const proj = project({ fleet: { url: "https://old-tunnel.trycloudflare.com" } });
		const cloud = fakeDataStoreCloud();
		const server = fakeServer();
		const done = await run(proj, () => backendCommand(parseArgs(["setup", "--url", `${HOST}/`, "--flush-seconds", "15", "--record-share", "1"], backendFlags), { oc: cloud.oc, signer: newSigner(), fetch: server.fetch }));
		expect(done.error).toBeUndefined();
		expect(bodyOf(cloud)).toEqual({
			access: undefined,
			backend: { url: HOST, key: INGEST, analytics: { flushSeconds: 15, recordShare: 1 } },
			fleet: { url: HOST, token: INGEST },
			analytics: { backend: "duckdb", events: `${HOST}/v1/ingest`, token: INGEST, flushSeconds: 15, recordShare: 1 },
		});
		const config = JSON.parse(readFileSync(proj.configPath, "utf8"));
		expect(config.backend).toEqual({ url: HOST });
		expect(config.fleet).toBeUndefined();
		expect(cloud.published.map((p) => JSON.parse(p.message))).toEqual([{ k: "settings", s: 1 }]);
		// The owner list went to the backend with the record's seq; the record holds no access yet, so no owners.
		expect(server.puts).toEqual([{ seq: 1, owners: [] }]);
		expect(done.out).toContain("backend setup: game servers use fleet.example.com: written as settings #1");
		expect(done.out).not.toContain(INGEST);
		expect(done.out).not.toContain(ADMIN);
		// The checks were GETs with the right roles, then one PUT.
		expect(server.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /v1/access"]);
	});

	test("a removed env name (TYPETORCH_FLEET_KEY) fails, naming the new variable; nothing is written", async () => {
		const proj = project({}, { TYPETORCH_FLEET_KEY: INGEST, TYPETORCH_ADMIN_TOKEN: ADMIN, OPENCLOUD_API_KEY: "fake-open-cloud-key-0000" });
		const cloud = fakeDataStoreCloud();
		const server = fakeServer();
		const done = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud.oc, signer: newSigner(), fetch: server.fetch }));
		expect(done.error?.message).toContain("TYPETORCH_FLEET_KEY is no longer read");
		expect(done.error?.message).toContain("rename it to TYPETORCH_API_KEY");
		expect(done.error?.message).not.toContain(INGEST);
		expect(cloud.values.settings).toBeUndefined();
		expect(server.calls).toEqual([]);
	});

	test("a dead address writes nothing; --force writes it with warnings; the admin token as the key is refused even with --force (M2)", async () => {
		const proj = project();
		const cloud = fakeDataStoreCloud();
		const before = readFileSync(proj.configPath, "utf8");
		const dead = fakeServer({ throws: () => Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }) });
		const refused = await run(proj, () => backendCommand(parseArgs(["setup", "--url", "https://stale.trycloudflare.com"], backendFlags), { oc: cloud.oc, signer: newSigner(), fetch: dead.fetch }));
		expect(refused.error?.message).toContain("refusing to write settings.backend");
		expect(cloud.values.settings).toBeUndefined();
		expect(cloud.published).toEqual([]);
		expect(readFileSync(proj.configPath, "utf8")).toBe(before);
		const forced = await run(proj, () => backendCommand(parseArgs(["setup", "--url", "https://stale.trycloudflare.com", "--force"], backendFlags), { oc: cloud.oc, signer: newSigner(), fetch: dead.fetch }));
		expect(forced.error).toBeUndefined();
		expect(forced.out).toContain("--force: writing settings.backend although");
		expect(bodyOf(cloud).backend.url).toBe("https://stale.trycloudflare.com");

		// TYPETORCH_API_KEY holding the admin token: refused, --force or not, and nothing is written.
		const swapped = project({}, { ...KEYS, TYPETORCH_API_KEY: ADMIN, TYPETORCH_ADMIN_TOKEN: "another-admin-token-0123456789abcd" });
		const cloud2 = fakeDataStoreCloud();
		const admin = await run(swapped, () => backendCommand(parseArgs(["setup", "--url", HOST, "--force"], backendFlags), { oc: cloud2.oc, signer: newSigner(), fetch: fakeServer().fetch }));
		expect(admin.error?.message).toContain("--force cannot override this");
		expect(admin.error?.message).not.toContain(ADMIN);
		expect(cloud2.values.settings).toBeUndefined();
		// The same value for both: refused without asking the server, even when it is down.
		const same = project({}, { ...KEYS, TYPETORCH_ADMIN_TOKEN: INGEST });
		const cloud3 = fakeDataStoreCloud();
		const both = await run(same, () => backendCommand(parseArgs(["setup", "--url", "https://stale.trycloudflare.com", "--force"], backendFlags), { oc: cloud3.oc, signer: newSigner(), fetch: dead.fetch }));
		expect(both.error?.message).toContain("are the same value");
		expect(cloud3.values.settings).toBeUndefined();
	});

	test("--dry-run runs the checks and writes nothing; no key: a clear error with the .env path; bad dials are usage errors", async () => {
		const proj = project();
		const cloud = fakeDataStoreCloud();
		const dry = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST, "--dry-run"], backendFlags), { oc: cloud.oc, signer: newSigner(), fetch: fakeServer().fetch }));
		expect(dry.error).toBeUndefined();
		expect(dry.out).toContain("dry run: would write settings #1");
		expect(cloud.values.settings).toBeUndefined();
		expect(JSON.parse(readFileSync(proj.configPath, "utf8")).backend).toBeUndefined();
		// No fleet key: a dry run says it would create one, and creates nothing.
		const nokey = project({}, { TYPETORCH_ADMIN_TOKEN: ADMIN, OPENCLOUD_API_KEY: "fake-open-cloud-key-0000" });
		const server = fakeServer();
		const wouldCreate = await run(nokey, () => backendCommand(parseArgs(["setup", "--url", HOST, "--dry-run"], backendFlags), { oc: cloud.oc, signer: newSigner(), fetch: server.fetch }));
		expect(wouldCreate.error).toBeUndefined();
		expect(wouldCreate.out).toContain("fleet key: a new API key fleet.u42.");
		expect(wouldCreate.out).toContain("not created in a dry run");
		expect(server.calls.filter((c) => c.method !== "GET")).toEqual([]);
		// Neither key: a clear error naming the admin API key and the .env path.
		const neither = project({}, { OPENCLOUD_API_KEY: "fake-open-cloud-key-0000" });
		const missing = await run(neither, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud.oc, signer: newSigner(), fetch: fakeServer().fetch }));
		expect(missing.error?.message).toContain("TYPETORCH_ADMIN_TOKEN isn't set");
		expect(missing.error?.message).toContain(join(neither.root, ".env"));
		const bad = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST, "--record-share", "2"], backendFlags), { oc: cloud.oc, signer: newSigner(), fetch: fakeServer().fetch }));
		expect(bad.error?.message).toContain("--record-share must be a number from 0 to 1");
		const http = await run(proj, () => backendCommand(parseArgs(["setup", "--url", "http://backend.example.com"], backendFlags), { oc: cloud.oc, signer: newSigner() }));
		expect(http.error?.message).toMatch(/must be https/);
	});

	test("the old analytics section keeps its experiments; the dials carry over from the record when no flag is given", () => {
		const old = { analytics: { backend: "basin", events: "https://x.ingest.cloudflare.com", recordings: "https://y.ingest.cloudflare.com", token: "t", recordShare: 0.5, experiments: { onboarding_hint: { weights: [1, 3] } } } };
		const next = withBackend(old, { url: `${HOST}/`, key: INGEST, analytics: analyticsDials(old, {}) });
		// `typetorch experiment`: the overrides also move to backend.analytics (frameworks 0.4+ read only that one).
		expect(next.backend).toEqual({ url: HOST, key: INGEST, analytics: { recordShare: 0.5, experiments: { onboarding_hint: { weights: [1, 3] } } } });
		expect(next.analytics).toEqual({ backend: "duckdb", events: `${HOST}/v1/ingest`, token: INGEST, recordShare: 0.5, experiments: { onboarding_hint: { weights: [1, 3] } } });
		expect(analyticsDials({ backend: { url: HOST, key: INGEST, analytics: { flushSeconds: 30 } } }, { recordShare: 1 })).toEqual({ flushSeconds: 30, recordShare: 1 });
		expect(analyticsDials({}, {})).toBeUndefined();
	});
});

describe("backend setup: the fleet API key and the owners (keys only)", () => {
	setOutputMode({ json: false, verbose: false });
	const ADMIN_ONLY = { TYPETORCH_ADMIN_TOKEN: ADMIN, OPENCLOUD_API_KEY: "fake-open-cloud-key-0000" };
	const envFile = (proj: Project) => readFileSync(join(proj.root, ".env"), "utf8");

	test("no TYPETORCH_API_KEY: creates a fleet key named for the game, signs it into the record, saves it in .env; owners added once as admin users", async () => {
		const proj = project({ members: { "15": "owner", "16": "dev", "7": "owner" } }, ADMIN_ONLY);
		writeFileSync(join(proj.root, ".env"), "OTHER=1\n");
		const cloud = fakeDataStoreCloud();
		const server = fakeServer({ users: [{ userId: 7, roles: ["viewer"] }] });
		const signer = newSigner();
		const done = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud.oc, signer, fetch: server.fetch }));
		expect(done.error).toBeUndefined();
		expect(server.keys).toHaveLength(1);
		const made = server.keys[0];
		expect(made.name).toMatch(/^fleet\.u42\.\d{14}$/);
		expect(made.roles).toEqual(["fleet"]);
		expect(bodyOf(cloud).backend.key).toBe(made.key);
		expect(envFile(proj)).toContain(`TYPETORCH_API_KEY=${made.key}`);
		expect(envFile(proj)).toContain("OTHER=1");
		// 15 is new (admin); 7 already was a user and keeps the roles it has (never edited).
		expect(server.users).toEqual([{ userId: 7, roles: ["viewer"] }, { userId: 15, roles: ["admin"] }]);
		expect(server.puts).toEqual([]);
		expect(done.out).toContain(`fleet key: created ${made.name} (${made.id}, role fleet)`);
		expect(done.out).toContain("added 1 owner(s) from typetorch.json as admin users (15); 1 already user(s), left as they are");
		expect(done.out).not.toContain(made.key);
		expect(done.out).not.toContain(ADMIN);

		// Again (the key is now in .env): nothing new is made or added.
		useSettings(new Settings({ startDir: proj.root, env: ADMIN_ONLY }));
		const again = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud.oc, signer, fetch: server.fetch }));
		expect(again.error).toBeUndefined();
		expect(again.out).toContain("already set");
		expect(server.keys).toHaveLength(1);
		expect(server.users).toHaveLength(2);
		expect(server.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/v1/admin/keys", "/v1/admin/users"]);
	});

	test("the record's key is kept while it still works there; a revoked one is replaced", async () => {
		const proj = project({}, ADMIN_ONLY);
		const cloud = fakeDataStoreCloud();
		const server = fakeServer({ users: [] });
		const signer = newSigner();
		await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud.oc, signer, fetch: server.fetch }));
		const first = server.keys[0];
		// .env lost the key (another PC): the record's still works, so it is kept and no key is made.
		writeFileSync(join(proj.root, ".env"), "");
		useSettings(new Settings({ startDir: proj.root, env: ADMIN_ONLY }));
		const kept = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud.oc, signer, fetch: server.fetch }));
		expect(kept.error).toBeUndefined();
		expect(kept.out).toContain("fleet key: the record's (still works; kept)");
		expect(server.keys).toHaveLength(1);
		// The record's key was saved into the empty .env.
		expect(envFile(proj)).toContain(`TYPETORCH_API_KEY=${first.key}`);
		expect(kept.out).toContain("saved as TYPETORCH_API_KEY in");
		// Revoked on the backend (the same value in .env): a new one replaces it in the record and .env.
		useSettings(new Settings({ startDir: proj.root, env: ADMIN_ONLY }));
		server.ingest.splice(server.ingest.indexOf(first.key), 1);
		const replaced = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud.oc, signer, fetch: server.fetch }));
		expect(replaced.error).toBeUndefined();
		expect(server.keys).toHaveLength(2);
		expect(bodyOf(cloud).backend.key).toBe(server.keys[1].key);
		expect(envFile(proj)).toContain(`TYPETORCH_API_KEY=${server.keys[1].key}`);
		// A stale TYPETORCH_API_KEY (another PC, before a rotation) never replaces the record's working key.
		const stale = project({}, { ...ADMIN_ONLY, TYPETORCH_API_KEY: INGEST });
		const cloud2 = fakeDataStoreCloud();
		await run(stale, () => backendCommand(parseArgs(["setup", "--url", HOST, "--new-key"], backendFlags), { wait: async () => {}, oc: cloud2.oc, signer, fetch: server.fetch }));
		const rotatedKey = bodyOf(cloud2).backend.key;
		expect(rotatedKey).not.toBe(INGEST);
		const again = await run(stale, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud2.oc, signer, fetch: server.fetch }));
		expect(again.error).toBeUndefined();
		expect(bodyOf(cloud2).backend.key).toBe(rotatedKey);
		expect(again.out).toContain("differs from the settings record's fleet API key, which still works: the record's is kept");
	});

	test("--new-key rotates: a new key in the record and .env, then the old one is revoked", async () => {
		const proj = project({}, ADMIN_ONLY);
		const cloud = fakeDataStoreCloud();
		const server = fakeServer({ users: [] });
		const signer = newSigner();
		await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud.oc, signer, fetch: server.fetch }));
		useSettings(new Settings({ startDir: proj.root, env: ADMIN_ONLY }));
		const waits: [number, boolean][] = []; // how long it waited, and whether the old key still worked then
		const wait = async (ms: number) => void waits.push([ms, !server.keys[0].revoked]);
		const rotated = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST, "--new-key"], backendFlags), { wait, oc: cloud.oc, signer, fetch: server.fetch }));
		expect(rotated.error).toBeUndefined();
		expect(waits).toEqual([[75_000, true]]);
		const [old, fresh] = server.keys;
		expect(bodyOf(cloud).backend.key).toBe(fresh.key);
		expect(envFile(proj)).toContain(`TYPETORCH_API_KEY=${fresh.key}`);
		expect(envFile(proj)).not.toContain(old.key);
		expect(old.revoked).toBe(true);
		expect(fresh.revoked).toBe(false);
		expect(rotated.out).toContain(`the old fleet key ${old.id} is revoked`);
		// An old key from the server's environment (not ttk_): not revoked here, the line says what to do.
		const envKey = project({}, KEYS);
		const cloud2 = fakeDataStoreCloud();
		const server2 = fakeServer({ users: [] });
		const fromEnv = await run(envKey, () => backendCommand(parseArgs(["setup", "--url", HOST, "--new-key"], backendFlags), { wait: async () => {}, oc: cloud2.oc, signer: newSigner(), fetch: server2.fetch }));
		expect(fromEnv.error).toBeUndefined();
		expect(bodyOf(cloud2).backend.key).toBe(server2.keys[0].key);
		expect(fromEnv.out).toContain("the old fleet key came from the server's environment");
	});

	test("the record takes the key from a Roblox secret: a new key is refused before one is made", async () => {
		const proj = project({}, ADMIN_ONLY);
		const cloud = fakeDataStoreCloud();
		const server = fakeServer({ users: [] });
		const signer = newSigner();
		await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud.oc, signer, fetch: server.fetch }));
		await run(proj, () => settingsCommand(parseArgs(["secrets", "set", "backend.key", "tt_key"], settingsFlags), { oc: cloud.oc, signer, fetch: server.fetch }));
		expect(bodyOf(cloud).secrets["backend.key"]).toBe("tt_key");
		const rotated = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST, "--new-key"], backendFlags), { wait: async () => {}, oc: cloud.oc, signer, fetch: server.fetch }));
		expect(rotated.error?.message).toContain("from the Roblox secret tt_key");
		expect(server.keys).toHaveLength(1);
		expect(server.keys[0].revoked).toBe(false);
	});

	test("--new-key on a new address leaves the old backend's key alone", async () => {
		const proj = project({}, ADMIN_ONLY);
		const cloud = fakeDataStoreCloud();
		const server = fakeServer({ users: [] });
		const signer = newSigner();
		await run(proj, () => backendCommand(parseArgs(["setup", "--url", "https://old.example.com"], backendFlags), { oc: cloud.oc, signer, fetch: server.fetch }));
		useSettings(new Settings({ startDir: proj.root, env: ADMIN_ONLY }));
		const moved = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST, "--new-key"], backendFlags), { wait: async () => {}, oc: cloud.oc, signer, fetch: server.fetch }));
		expect(moved.error).toBeUndefined();
		expect(server.keys.map((k: { revoked: boolean }) => k.revoked)).toEqual([false, false]);
	});

	test("a failed check after the key was made revokes it again; nothing is written", async () => {
		const proj = project({}, ADMIN_ONLY);
		const cloud = fakeDataStoreCloud();
		// The analytics part is off: the new key's check fails (DuckDB sink).
		const server = fakeServer({ users: [], parts: { analytics: false, fleet: true } });
		const done = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud.oc, signer: newSigner(), fetch: server.fetch }));
		expect(done.error?.message).toContain("refusing to write settings.backend");
		expect(server.keys).toHaveLength(1);
		expect(server.keys[0].revoked).toBe(true);
		expect(done.out).toContain(`revoked the new fleet key ${server.keys[0].id} again`);
		expect(cloud.values.settings).toBeUndefined();
	});

	test("an older backend: no users API, so the record's owners go the old way (one line); no keys API, so TYPETORCH_API_KEY is needed as before", async () => {
		const proj = project({ members: { "15": "owner" } });
		const cloud = fakeDataStoreCloud();
		const older = fakeServer();
		const done = await run(proj, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud.oc, signer: newSigner(), fetch: older.fetch }));
		expect(done.error).toBeUndefined();
		expect(older.puts).toEqual([{ seq: 1, owners: [] }]);
		expect(done.out).toContain("the backend predates users and roles: the record's owners were sent the old way (PUT /v1/access)");
		// A released backend with API keys (plans/31) but no users: the key is made with the older role name.
		const released = project({}, ADMIN_ONLY);
		const server = fakeServer();
		const made = await run(released, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: fakeDataStoreCloud().oc, signer: newSigner(), fetch: server.fetch }));
		expect(made.error).toBeUndefined();
		expect(server.keys).toHaveLength(1);
		// No keys API at all: a clear error, nothing written.
		const ancient = project({}, ADMIN_ONLY);
		const cloud3 = fakeDataStoreCloud();
		const none = await run(ancient, () => backendCommand(parseArgs(["setup", "--url", HOST], backendFlags), { oc: cloud3.oc, signer: newSigner(), fetch: fakeServer({ keysApi: false }).fetch }));
		expect(none.error?.message).toContain("this backend can't make API keys (it predates them, or its admin allow list leaves this PC out): put the server's TYPETORCH_API_KEY in");
		expect(cloud3.values.settings).toBeUndefined();
	});

	test("other settings writes (settings set, access push) send nothing to the backend: no owner sync", async () => {
		const proj = project({ backend: { url: HOST }, members: { "15": "owner", "7": "owner" } });
		const cloud = fakeDataStoreCloud();
		const server = fakeServer({ users: [] });
		const signer = newSigner();
		const pushed = await run(proj, () => accessCommand(parseArgs(["push"], accessFlags), { oc: cloud.oc, signer, fetch: server.fetch }));
		expect(pushed.error).toBeUndefined();
		await run(proj, () => settingsCommand(parseArgs(["set", "game.coins", "5"], settingsFlags), { oc: cloud.oc, signer, fetch: server.fetch }));
		expect(bodyOf(cloud).game).toEqual({ coins: 5 });
		expect(server.calls).toEqual([]);
		expect(pushed.out).not.toContain("backend users");
	});

	test("putAccessList / ownersOf: the body, the outcomes, and the cap", async () => {
		expect(ownersOf({ members: { "16": "dev", "15": "owner", "3": "owner" }, revoked: {}, devBadgeId: null })).toEqual([3, 15]);
		expect(ownersOf(undefined)).toEqual([]);
		const server = fakeServer();
		expect(await putAccessList({ url: HOST, adminToken: ADMIN, seq: 3, owners: [1], fetch: server.fetch })).toMatchObject({ state: "updated", seq: 3 });
		expect(await putAccessList({ url: HOST, adminToken: ADMIN, seq: 3, owners: [1], fetch: server.fetch })).toMatchObject({ state: "same" });
		expect(await putAccessList({ url: HOST, adminToken: ADMIN, seq: 2, owners: [1], fetch: server.fetch })).toMatchObject({ state: "conflict", backendSeq: 3 });
		expect(await putAccessList({ url: HOST, adminToken: INGEST, seq: 4, owners: [1], fetch: server.fetch })).toMatchObject({ state: "failed" });
		expect(await putAccessList({ url: HOST, adminToken: ADMIN, seq: 5, owners: Array.from({ length: 201 }, (_, i) => i + 1), fetch: server.fetch })).toMatchObject({ state: "failed" });
	});
});

describe("the backend's API keys and the removed env names", () => {
	const settingsWith = (env: Record<string, string>) => new Settings({ startDir: mkdtempSync(join(tmpdir(), "tt-creds-")), env });

	test("the two names; a removed name without its new one is a failure naming the new variable (never a value)", () => {
		const fresh = backendCredentials(settingsWith(KEYS));
		expect(fresh).toMatchObject({ key: { name: "TYPETORCH_API_KEY", value: INGEST }, admin: { name: "TYPETORCH_ADMIN_TOKEN", value: ADMIN }, notes: [], removed: [] });
		const old = backendCredentials(settingsWith({ TYPETORCH_FLEET_INGEST_TOKEN: INGEST, TYPETORCH_FLEET_TOKEN: ADMIN, OPENCLOUD_API_KEY: "fake-open-cloud-key-0000" }));
		expect(old.key).toBeUndefined();
		expect(old.admin).toBeUndefined();
		expect(old.removed?.join("\n")).toContain("TYPETORCH_FLEET_TOKEN is no longer read (removed in CLI 0.20): rename it to TYPETORCH_ADMIN_TOKEN");
		expect(old.removed?.join("\n")).toContain("TYPETORCH_FLEET_INGEST_TOKEN is no longer read (removed in CLI 0.20): rename it to TYPETORCH_API_KEY");
		expect(JSON.stringify(old.removed)).not.toContain(INGEST);
		expect(() => backendCredentialsWarned(settingsWith({ TYPETORCH_FLEET_KEY: INGEST, TYPETORCH_ADMIN_TOKEN: ADMIN }))).toThrow("rename it to TYPETORCH_API_KEY");
		// Commands that look the backend up mid-run (deploy --wait, approve) get it as "not configured", never a throw.
		const proj = project({ backend: { url: HOST } }, { TYPETORCH_FLEET_TOKEN: ADMIN, OPENCLOUD_API_KEY: "fake-open-cloud-key-0000" });
		expect(fleetFor(proj)).toEqual({ missing: expect.stringContaining("rename it to TYPETORCH_ADMIN_TOKEN") });
		// Next to the new name, an old one is only left over (doctor lists it), not a failure.
		expect(backendCredentials(settingsWith({ ...KEYS, TYPETORCH_FLEET_KEY: INGEST })).removed).toEqual([]);
	});

	test("ROBLOX_API_KEY is no longer the Open Cloud key: a job needing one fails, naming OPENCLOUD_API_KEY", () => {
		const config = settingsWith({ ROBLOX_API_KEY: "roblox-open-cloud-key-0000" });
		expect(config.apiKey("deploy")).toBeUndefined();
		expect(() => config.requireApiKey("deploy")).toThrow("ROBLOX_API_KEY is set, but it is no longer read: rename it to OPENCLOUD_API_KEY");
		expect(config.secrets()).toContain("roblox-open-cloud-key-0000");
	});

	test("a TYPETORCH_API_KEY that is a Roblox key is never used as the fleet key", () => {
		const same = backendCredentials(settingsWith({ TYPETORCH_API_KEY: "roblox-open-cloud-key-0000", OPENCLOUD_DEPLOY_KEY: "roblox-open-cloud-key-0000", TYPETORCH_ADMIN_TOKEN: ADMIN }));
		expect(same.key).toBeUndefined();
		expect(same.refused).toContain("same value as OPENCLOUD_DEPLOY_KEY");
	});

	test("doctor's Config section says which key is which, in plain words; removed names fail (and never a value)", () => {
		const rowsFor = (env: Record<string, string>) => {
			const config = settingsWith(env);
			return configRows({ config, creds: backendCredentials(config) });
		};
		const rows = rowsFor({ TYPETORCH_API_KEY: INGEST, TYPETORCH_ADMIN_TOKEN: ADMIN });
		expect(rows.find((r) => r.name === "TYPETORCH_API_KEY")?.note).toContain("fleet API key: game servers send data with it (role fleet)");
		expect(rows.find((r) => r.name === "TYPETORCH_ADMIN_TOKEN")?.note).toContain("admin API key: your CLI (role admin)");
		expect(rows.find((r) => r.name === "TYPETORCH_ADMIN_TOKEN")?.note).toContain("an API key with the viewer role");
		const old = rowsFor({ TYPETORCH_FLEET_KEY: INGEST, TYPETORCH_ADMIN_TOKEN: ADMIN });
		expect(old.find((r) => r.name === "TYPETORCH_FLEET_KEY")).toMatchObject({ status: "fail", note: "no longer read: rename it to TYPETORCH_API_KEY" });
		const both = rowsFor({ TYPETORCH_API_KEY: INGEST, TYPETORCH_FLEET_KEY: INGEST, TYPETORCH_ADMIN_TOKEN: ADMIN });
		expect(both.find((r) => r.name === "TYPETORCH_FLEET_KEY")).toMatchObject({ status: "warn", note: "no longer read: delete it" });
		expect(JSON.stringify([rows, old, both])).not.toContain(INGEST);
	});
});

describe("cleanup (CLI 0.9)", () => {
	const cli = (args: string[], cwd: string) => {
		const result = Bun.spawnSync(["bun", CLI, ...args], { cwd, env: { PATH: process.env.PATH ?? "", PATHEXT: process.env.PATHEXT ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", NO_COLOR: "1" } });
		return { code: result.exitCode, out: `${result.stdout.toString()}${result.stderr.toString()}` };
	};
	const dir = () => mkdtempSync(join(tmpdir(), "tt-cleanup-"));

	test("help lists backend, not config or fleet; the keys section names the new variables", () => {
		const help = cli(["--help"], dir());
		expect(help.code).toBe(0);
		expect(help.out).toMatch(/\n {2}backend +point game servers at the TypeTorch backend/);
		expect(help.out).not.toMatch(/\n {2}config /);
		expect(help.out).not.toMatch(/\n {2}fleet /);
		expect(help.out).toContain("TYPETORCH_ADMIN_TOKEN");
		expect(help.out).not.toContain("else TYPETORCH_API_KEY");
	});
	test("config is an unknown command; fleet setup and settings set analytics point at backend setup; --require-shared-seq is unknown", () => {
		const cwd = dir();
		const config = cli(["config", "push"], cwd);
		expect(config.code).toBe(2);
		expect(config.out).toContain('unknown command "config"');
		const fleet = cli(["fleet", "setup", "--url", "https://x.example.com"], cwd);
		expect(fleet.code).toBe(2);
		expect(fleet.out).toContain("moved to `typetorch backend setup");
		const analytics = cli(["settings", "set", "analytics", "-"], cwd);
		expect(analytics.code).toBe(2);
		expect(analytics.out).toContain("moved to `typetorch backend setup");
		const seq = cli(["deploy", "--require-shared-seq"], cwd);
		expect(seq.code).toBe(2);
		expect(seq.out).toContain("unknown option --require-shared-seq");
	});
});
