/**
 * `typetorch assets rollback`: lockfile pins from --ref / git history (no network), and --to <n> through Roblox's
 * versions:rollback + a resolve task when no committed lockfile recorded the version. Open Cloud is mocked through
 * fetch; the API key is a fake. Each test makes a throwaway git repo.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args";
import { ASSETS_LOCK_FILE, formatAssetsLock, readAssetsLock, reusableUpload, type AssetLogRecord, type AssetsLock } from "../src/assets";
import { parseRollbackResolve, rollbackResolveScript, rolledBackLock } from "../src/assetrollback";
import { assetsCommand, assetsFlags } from "../src/commands/assets";
import { Settings, useSettings } from "../src/env";
import { captureJson, setOutputMode } from "../src/log";
import { OpenCloud } from "../src/opencloud";

const FAKE_API_KEY = "test-api-key-not-real-0000";
const realFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = realFetch;
	useSettings(undefined);
	setOutputMode({ json: false, verbose: false });
	process.exitCode = 0;
});

const SHOP = { id: 700, realm: "replicated" as const, path: "ReplicatedStorage/Assets/UI", className: "ScreenGui" };
const CRATE = { id: 701, realm: "server" as const, path: "ServerStorage/Props", className: "Model" };

function lockOf(placeVersion: number, shop: { ver: number; n: number; hash: string }, crate = { ver: 60, n: 2, hash: "cccccccccccc" }): AssetsLock {
	return { v: 1, placeVersion, assets: { "ui/shop": { ...SHOP, ...shop }, "props/crate": { ...CRATE, ...crate } } };
}

const V2 = { ver: 50, n: 2, hash: "aaaaaaaaaaaa" };
const V3 = { ver: 51, n: 3, hash: "bbbbbbbbbbbb" };
const V4 = { ver: 52, n: 4, hash: "dddddddddddd" };

function git(root: string, ...argv: string[]) {
	const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...argv], { cwd: root });
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return result.stdout.toString().trim();
}

/** A game repo whose lockfile went through `history` (one commit each); the last one is the working lockfile. */
function gameRepo(history: AssetsLock[]) {
	const root = mkdtempSync(join(tmpdir(), "tt-assets-rollback-"));
	writeFileSync(join(root, "typetorch.json"), JSON.stringify({ project: "game", universeId: 42, placeId: 2, creator: { groupId: 3 }, channels: { prod: "prod" } }, null, "\t") + "\n");
	writeFileSync(join(root, ".gitignore"), ".typetorch/\n");
	git(root, "init", "-q", "-b", "main");
	const revs: string[] = [];
	for (const [i, lock] of history.entries()) {
		writeFileSync(join(root, ASSETS_LOCK_FILE), formatAssetsLock(lock));
		git(root, "add", "-A");
		git(root, "commit", "-q", "-m", `sync ${i}`);
		revs.push(git(root, "rev-parse", "HEAD"));
	}
	useSettings(new Settings({ startDir: root, env: { OPENCLOUD_API_KEY: FAKE_API_KEY } }));
	return { root, revs };
}

async function run(root: string, argv: string[]): Promise<any> {
	setOutputMode({ json: true, verbose: false });
	const args = parseArgs(["rollback", ...argv, "--config", join(root, "typetorch.json")], assetsFlags);
	return captureJson(() => assetsCommand(args, { assets: new OpenCloud(FAKE_API_KEY) }));
}

interface Call {
	method: string;
	path: string;
	json?: any;
}

/** Fetch that fails the test on any call (the lockfile-only paths must not touch the network). */
function noNetwork(calls: Call[] = []) {
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname });
		throw new Error("no network expected");
	}) as unknown as typeof fetch;
	return calls;
}

/** A fake apis.roblox.com for the versions:rollback path. */
function mockRoblox(options: { newest: number; rollbackStatus?: number; served?: { ver?: string; hash?: string; error?: string }; newN?: number }) {
	const calls: Call[] = [];
	const scripts: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		const call: Call = { method, path: url.pathname, ...(typeof init?.body === "string" ? { json: JSON.parse(init.body) } : {}) };
		calls.push(call);
		expect(new Headers(init?.headers).get("x-api-key")).toBe(FAKE_API_KEY);
		const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
		if (method === "GET" && url.pathname === "/assets/v1/assets/700/versions") return json(200, { assetVersions: [{ path: `assets/700/versions/${options.newest}` }] });
		if (method === "POST" && url.pathname === "/assets/v1/assets/700/versions:rollback") {
			if (options.rollbackStatus) return json(options.rollbackStatus, { message: "Scope not authorized" });
			return json(200, { path: `assets/700/versions/${options.newN ?? options.newest + 1}`, moderationResult: { moderationState: "Approved" }, published: true });
		}
		if (method === "GET" && url.pathname === "/assets/v1/assets/700") return json(200, { moderationResult: { moderationState: "Approved" } });
		if (method === "POST" && url.pathname === "/cloud/v2/universes/42/places/2/luau-execution-session-tasks") {
			scripts.push(call.json.script);
			const row = { key: "ui/shop", id: "700", tries: 2, ...(options.served ?? { ver: "53", hash: V2.hash }) };
			return json(200, { path: "universes/42/places/2/versions/60/luau-execution-sessions/s1/tasks/t1", state: "COMPLETE", output: { results: [[row]] } });
		}
		return json(404, { message: `not mocked: ${method} ${url.pathname}` });
	}) as unknown as typeof fetch;
	return { calls, scripts };
}

describe("rolledBackLock", () => {
	test("a changed entry sets place version 0; no change keeps it; --all keeps the old lockfile as is", () => {
		const lock = lockOf(57, V3);
		expect(rolledBackLock(lock, new Map([["ui/shop", { ...SHOP, ...V2 }]])).placeVersion).toBe(0);
		expect(rolledBackLock(lock, new Map([["ui/shop", lock.assets["ui/shop"]]])).placeVersion).toBe(57);
		const old = lockOf(40, V2);
		expect(rolledBackLock(lock, new Map(), old)).toBe(old);
	});
});

describe("typetorch assets rollback (lockfile only)", () => {
	test("--ref <rev> <key>: that commit's entry, current location, place version 0, the other keys untouched, no network", async () => {
		const { root, revs } = gameRepo([lockOf(40, V2), lockOf(57, V3)]);
		// the key moved since: the rolled-back entry keeps where it lives now
		const current = lockOf(57, V3);
		current.assets["ui/shop"].path = "ReplicatedStorage/UI";
		writeFileSync(join(root, ASSETS_LOCK_FILE), formatAssetsLock(current));
		const calls = noNetwork();
		const json = await run(root, ["ui/shop", "--ref", revs[0]]);
		expect(calls).toEqual([]);
		expect(json).toMatchObject({ dryRun: false, written: true, lock: { placeVersion: 0 } });
		expect(json.rolledBack).toEqual([{ key: "ui/shop", from: { n: 3, ver: 51, hash: V3.hash }, to: { n: 2, ver: 50, hash: V2.hash }, source: `--ref ${revs[0]}` }]);
		const lock = readAssetsLock(root)!;
		expect(lock.placeVersion).toBe(0);
		expect(lock.assets["ui/shop"]).toEqual({ ...SHOP, ...V2, path: "ReplicatedStorage/UI" });
		expect(lock.assets["props/crate"]).toEqual(current.assets["props/crate"]);
		const log = readFileSync(join(root, ".typetorch", "assets.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		expect(log.at(-1)).toMatchObject({ event: "rolledback", keys: ["ui/shop"], placeVersion: 0 });
	});

	test("--all --ref HEAD~1: the whole lockfile at that commit, its place version kept", async () => {
		const { root } = gameRepo([lockOf(40, V2), lockOf(57, V3, { ver: 61, n: 3, hash: "eeeeeeeeeeee" })]);
		noNetwork();
		const json = await run(root, ["--all", "--ref", "HEAD~1"]);
		expect(json.lock).toEqual({ placeVersion: 40 });
		expect(json.rolledBack.map((r: any) => r.key).sort()).toEqual(["props/crate", "ui/shop"]);
		expect(readAssetsLock(root)).toEqual(lockOf(40, V2));
	});

	test("--to <n>: found in the lockfile's git history, no call to Roblox", async () => {
		const { root } = gameRepo([lockOf(40, V2), lockOf(50, V3), lockOf(57, V4)]);
		const calls = noNetwork();
		const json = await run(root, ["ui/shop", "--to", "2"]);
		expect(calls).toEqual([]);
		expect(json.rolledBack[0]).toMatchObject({ to: { n: 2, ver: 50, hash: V2.hash }, source: expect.stringMatching(/^git [0-9a-f]{7}$/) });
		expect(readAssetsLock(root)!.assets["ui/shop"]).toEqual({ ...SHOP, ...V2 });
	});

	test("--dry-run writes nothing; the version already pinned is a no-op", async () => {
		const { root, revs } = gameRepo([lockOf(40, V2), lockOf(57, V3)]);
		noNetwork();
		const before = readFileSync(join(root, ASSETS_LOCK_FILE), "utf8");
		const json = await run(root, ["ui/shop", "--ref", revs[0], "--dry-run"]);
		expect(json).toMatchObject({ dryRun: true, remote: null, lock: { placeVersion: 0 } });
		expect(readFileSync(join(root, ASSETS_LOCK_FILE), "utf8")).toBe(before);
		const same = await run(root, ["ui/shop", "--to", "3"]);
		expect(same).toMatchObject({ rolledBack: [], written: false });
		const sameRef = await run(root, ["ui/shop", "--ref", "HEAD"]);
		expect(sameRef).toMatchObject({ rolledBack: [], written: false });
		expect(readFileSync(join(root, ASSETS_LOCK_FILE), "utf8")).toBe(before);
	});

	test("usage errors", async () => {
		const { root, revs } = gameRepo([lockOf(57, V3)]);
		noNetwork();
		await expect(run(root, ["ui/shop"])).rejects.toThrow("exactly one of --ref");
		await expect(run(root, ["ui/shop", "--ref", "HEAD", "--to", "2"])).rejects.toThrow("exactly one of --ref");
		await expect(run(root, ["--all", "--to", "2"])).rejects.toThrow("--to <n> rolls back one key");
		await expect(run(root, ["ui/shop", "props/crate", "--to", "2"])).rejects.toThrow("--to <n> rolls back one key");
		await expect(run(root, ["ui/nope", "--ref", revs[0]])).rejects.toThrow(`"ui/nope" isn't in`);
		await expect(run(root, ["ui/shop", "--ref", "main;rm"])).rejects.toThrow("isn't a git revision");
		await expect(run(root, ["ui/shop", "--ref", "nosuchbranch"])).rejects.toThrow("no such commit");
		await expect(run(root, ["ui/shop", "--to", "1"])).rejects.toThrow("placeholder");
	});
});

describe("typetorch assets rollback --to <n> through versions:rollback", () => {
	test("not recorded anywhere: checks the newest version, rolls back, resolves the new version id and hash, pins it", async () => {
		// version 2 was synced on another machine and never committed
		const { root } = gameRepo([lockOf(57, V3)]);
		const { calls, scripts } = mockRoblox({ newest: 3 });
		const json = await run(root, ["ui/shop", "--to", "2"]);
		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			"GET /assets/v1/assets/700/versions",
			"POST /assets/v1/assets/700/versions:rollback",
			"POST /cloud/v2/universes/42/places/2/luau-execution-session-tasks",
		]);
		expect(calls[1].json).toEqual({ assetVersion: "assets/700/versions/2" });
		// the resolve task waits for a version other than the one the lockfile pinned
		expect(scripts[0]).toContain("{ key = \"ui/shop\", id = 700, notVer = 51 }");
		expect(json.rolledBack).toEqual([{ key: "ui/shop", from: { n: 3, ver: 51, hash: V3.hash }, to: { n: 4, ver: 53, hash: V2.hash }, source: "versions:rollback to v2" }]);
		expect(readAssetsLock(root)).toEqual({ v: 1, placeVersion: 0, assets: { ...lockOf(57, V3).assets, "ui/shop": { ...SHOP, ver: 53, n: 4, hash: V2.hash } } });
		const log: AssetLogRecord[] = readFileSync(join(root, ".typetorch", "assets.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		expect(log[0]).toMatchObject({ event: "rolledback", key: "ui/shop", assetId: 700, to: 2, n: 4 });
		// an earlier approved upload of the same key is no longer reused after a rollback
		const uploaded = { event: "uploaded", at: "", universeId: 42, key: "ui/shop", assetId: 700, n: 3, hash: V3.hash, moderation: "Approved" } as AssetLogRecord;
		expect(reusableUpload([uploaded], "ui/shop", V3.hash)).toBeDefined();
		expect(reusableUpload([uploaded, ...log], "ui/shop", V3.hash)).toBeUndefined();
	});

	test("--dry-run only reads the version list", async () => {
		const { root } = gameRepo([lockOf(57, V3)]);
		const { calls } = mockRoblox({ newest: 3 });
		const json = await run(root, ["ui/shop", "--to", "2", "--dry-run"]);
		expect(calls.map((c) => c.method)).toEqual(["GET"]);
		expect(json).toMatchObject({ dryRun: true, remote: { key: "ui/shop", assetId: 700, to: 2 } });
	});

	test("refuses when Roblox holds versions the lockfile doesn't know (the resolve couldn't tell them apart)", async () => {
		const { root } = gameRepo([lockOf(57, V3)]);
		const { calls } = mockRoblox({ newest: 5 });
		await expect(run(root, ["ui/shop", "--to", "2"])).rejects.toThrow("newest version of asset 700 is 5, the lockfile pins 3");
		expect(calls.some((c) => c.method === "POST")).toBe(false);
	});

	test("a version without TypeTorchAssetHash, or a lagging lookup: lockfile NOT written", async () => {
		const { root } = gameRepo([lockOf(57, V3)]);
		const before = readFileSync(join(root, ASSETS_LOCK_FILE), "utf8");
		mockRoblox({ newest: 3, served: { ver: "53" } });
		await expect(run(root, ["ui/shop", "--to", "2"])).rejects.toThrow("carries no TypeTorchAssetHash");
		mockRoblox({ newest: 3, served: { ver: "51", hash: V3.hash, error: "Roblox still serves the version from before the rollback" } });
		await expect(run(root, ["ui/shop", "--to", "2"])).rejects.toThrow("still serves the version from before");
		expect(readFileSync(join(root, ASSETS_LOCK_FILE), "utf8")).toBe(before);
	});

	test("a failed resolve after the rollback: running it again resolves without a second versions:rollback", async () => {
		const { root } = gameRepo([lockOf(57, V3)]);
		mockRoblox({ newest: 3, served: { error: "GetLatestAssetVersionAsync: HTTP 500" } });
		await expect(run(root, ["ui/shop", "--to", "2"])).rejects.toThrow("again in a minute");
		expect(readAssetsLock(root)).toEqual(lockOf(57, V3));
		// Roblox's newest is now the rollback (v4); another --to still refuses
		mockRoblox({ newest: 4 });
		await expect(run(root, ["ui/shop", "--to", "5"])).rejects.toThrow("newest version of asset 700 is 4");
		const { calls } = mockRoblox({ newest: 4 });
		const json = await run(root, ["ui/shop", "--to", "2"]);
		expect(calls.filter((c) => c.path.endsWith("versions:rollback"))).toEqual([]);
		expect(json.rolledBack[0]).toMatchObject({ to: { n: 4, ver: 53, hash: V2.hash } });
		expect(readAssetsLock(root)!.assets["ui/shop"]).toEqual({ ...SHOP, ver: 53, n: 4, hash: V2.hash });
	});

	test("a refused rollback names asset:write", async () => {
		const { root } = gameRepo([lockOf(57, V3)]);
		mockRoblox({ newest: 3, rollbackStatus: 403 });
		await expect(run(root, ["ui/shop", "--to", "2"])).rejects.toThrow("needs asset:write");
	});
});

describe("the rollback resolve task", () => {
	test("script and parsing", () => {
		const script = rollbackResolveScript([{ key: "ui/shop", id: 700, notVer: 51 }]);
		expect(script).toContain("GetLatestAssetVersionAsync");
		expect(script).toContain("version ~= item.notVer");
		expect(() => rollbackResolveScript([{ key: "Bad Key", id: 1, notVer: 1 }])).toThrow();
		const item = { key: "ui/shop", id: 700, notVer: 51 };
		expect(parseRollbackResolve([[{ key: "ui/shop", ver: "53", hash: "ABCDEFABCDEF" }]], item)).toEqual({ ver: 53, hash: "abcdefabcdef" });
		expect(parseRollbackResolve([[{ key: "ui/shop", ver: "51", hash: V3.hash }]], item).error).toBeDefined();
		expect(parseRollbackResolve([[]], item).error).toBe("the resolve task returned nothing for it");
	});
});
