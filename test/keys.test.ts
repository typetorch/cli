/**
 * Signing keys (plans/03 "Signed prod messages and heads"): key files, `keys init` / `keys init --fallback` /
 * `keys rotate` with Open Cloud mocked (fetch), and prod-only signing in releases. Every key here is a throwaway made
 * in a temp dir; HOME/USERPROFILE point at a temp dir too, so nothing can touch ~/.config/typetorch.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "tt-home-"));
const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;

import { parseArgs } from "../src/args";
import { approveProposal, finishRelease, propose, type ReleaseRequest } from "../src/commands/approve";
import { signingStatus, withLocal } from "../src/commands/common";
import { checkPromoteChannel, ChannelGuardError } from "../src/commands/deploy";
import { asSignedHead, keysCommand, keysFlags, newestSigned, pendingRotation, signedByProject } from "../src/commands/keys";
import { fakeDataStore } from "./fixtures/fake-datastore-fetch";
import { kernelHead } from "../src/durablehead";
import { signSettings } from "../src/settings";
import { parseSigningKey, verifyCanonical } from "../src/signing";
import { deployMessage, OpenCloud as OpenCloudClient } from "../src/opencloud";
import { promoteArguments } from "../src/commands/promote";
import { messageFor, release, SIGNATURE_PLACEHOLDER, SigningRequiredError } from "../src/commands/release";
import { loadProject, type Project } from "../src/config";
import { appendLocalLog, readLocalLog } from "../src/deployments";
import { readProposals } from "../src/proposals";
import { redact, Settings, useSettings } from "../src/env";
import { scriptedInteraction } from "../src/interact";
import { keyAssetRbxm, parseKeyList, readKeyAssetRbxm } from "../src/keyasset";
import {
	assertOutsideRepos,
	defaultKeyFile,
	KeyFileError,
	keyFilePath,
	loadSigner,
	newKeyFile,
	looseKeyFileWarning,
	readKeyFile,
	SigningSetupError,
	writeKeyFile,
	type KeyRole,
} from "../src/keyfiles";
import { setOutputMode, Stopwatch } from "../src/log";
import type { OpenCloud } from "../src/opencloud";
import { generateSigningKey, TEST_VECTOR_MAIN_SEED, verifySigned } from "../src/signing";

const FAKE_API_KEY = "test-api-key-not-real-0000";
const realFetch = globalThis.fetch;

afterAll(() => {
	globalThis.fetch = realFetch;
	process.env.HOME = realHome.HOME;
	process.env.USERPROFILE = realHome.USERPROFILE;
});
afterEach(() => {
	globalThis.fetch = realFetch;
	useSettings(undefined);
	setOutputMode({ json: false, verbose: false });
	// `keys resign` sets exitCode 1 when a re-sign fails; a test that leaves it set would fail the whole run.
	process.exitCode = 0;
});

// Fixtures ----------------------------------------------------------------------------------------------------------

function project(patch: Record<string, unknown> = {}): Project {
	const root = mkdtempSync(join(tmpdir(), "tt-keys-game-"));
	const raw = { project: "game", universeId: 42, placeId: 2, creator: { groupId: 3 }, channels: { prod: "prod" }, ...patch };
	writeFileSync(join(root, "typetorch.json"), JSON.stringify(raw, null, "\t") + "\n");
	useSettings(new Settings({ startDir: root, env: { OPENCLOUD_API_KEY: FAKE_API_KEY } }));
	return loadProject(undefined, root);
}

function keyDir(): string {
	return mkdtempSync(join(tmpdir(), "tt-keys-"));
}

function paths(dir: string): Record<KeyRole, string> {
	return { main: join(dir, "42.key"), fallback: join(dir, "42.fallback.key") };
}

interface Call {
	method: string;
	path: string;
	apiKey: string | null;
	json?: any;
	rbxm?: Uint8Array;
	request?: any;
}

/** A fake apis.roblox.com: asset create/PATCH, operations, moderation and messaging. No real network. */
function mockOpenCloud(options: { patchFails?: boolean; assetId?: number; ds?: ReturnType<typeof fakeDataStore>; moderation?: string; patchModeration?: string } = {}) {
	const calls: Call[] = [];
	const assetId = options.assetId ?? 555;
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		if (url.hostname !== "apis.roblox.com") throw new Error(`unexpected host ${url.hostname}`);
		const method = init?.method ?? "GET";
		const headers = new Headers(init?.headers);
		const call: Call = { method, path: url.pathname, apiKey: headers.get("x-api-key") };
		if (init?.body instanceof FormData) {
			call.request = JSON.parse(String(init.body.get("request")));
			const file = init.body.get("fileContent") as Blob | null;
			if (file) call.rbxm = new Uint8Array(await file.arrayBuffer());
		} else if (typeof init?.body === "string") call.json = JSON.parse(init.body);
		calls.push(call);
		const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
		const stored = options.ds?.handle(url, method, typeof init?.body === "string" ? init.body : undefined);
		if (stored) return stored;
		if (method === "GET" && url.pathname === `/assets/v1/assets/${assetId}`) return json(200, { moderationResult: { moderationState: options.moderation ?? "Approved" } });
		if (method === "POST" && url.pathname === "/assets/v1/assets") return json(200, { operationId: "op-create" });
		if (method === "PATCH" && url.pathname === `/assets/v1/assets/${assetId}`) {
			return options.patchFails ? json(403, { message: "Forbidden" }) : json(200, { operationId: "op-patch" });
		}
		if (method === "GET" && url.pathname === "/assets/v1/operations/op-create") {
			return json(200, { done: true, response: { assetId: String(assetId), moderationResult: { moderationState: "Approved" } } });
		}
		if (method === "GET" && url.pathname === "/assets/v1/operations/op-patch") {
			return json(200, { done: true, response: { assetId: String(assetId), revisionId: "2", moderationResult: { moderationState: options.patchModeration ?? "Approved" } } });
		}
		if (method === "POST" && url.pathname === "/cloud/v2/universes/42:publishMessage") return json(200, {});
		// the registry: no universe:read on this key, so releases fall back to the local log
		if (url.pathname.startsWith("/creator-configs-public-api/")) return json(403, { message: "Scope not authorized" });
		return json(404, { message: `not mocked: ${method} ${url.pathname}` });
	}) as typeof fetch;
	return calls;
}

async function keys(proj: Project, argv: string[], io = scriptedInteraction({ interactive: false }), extra: { sleep?: (ms: number) => Promise<void> } = {}) {
	const args = parseArgs([...argv, "--config", proj.configPath], keysFlags);
	return keysCommand(args, { io, ...extra });
}

/** Captures console output (to check no seed is ever printed). */
async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; output: string }> {
	const lines: string[] = [];
	const original = { log: console.log, error: console.error };
	console.log = (...parts: unknown[]) => void lines.push(parts.join(" "));
	console.error = (...parts: unknown[]) => void lines.push(parts.join(" "));
	try {
		return { result: await fn(), output: lines.join("\n") };
	} finally {
		console.log = original.log;
		console.error = original.error;
	}
}

const reload = (proj: Project) => loadProject(proj.configPath);
const seedOf = (path: string) => JSON.parse(readFileSync(path, "utf8")).seed as string;

// Key files ------------------------------------------------------------------------------------------------------------

describe("key files", () => {
	test("written plaintext outside the repo (0600 on POSIX), read back; the default path is per universe", () => {
		const dir = keyDir();
		const file = newKeyFile("main", 42);
		writeKeyFile(join(dir, "k.key"), file);
		const { info, key } = readKeyFile(join(dir, "k.key"), { role: "main", universeId: 42 });
		expect(info).toMatchObject({ role: "main", universeId: 42, publicKey: file.publicKey });
		expect(key.publicKey).toBe(file.publicKey);
		expect(JSON.parse(readFileSync(join(dir, "k.key"), "utf8"))).toMatchObject({ v: 2, kind: "typetorch-signing-key", role: "main", alg: "Ed25519" });
		if (process.platform !== "win32") expect(statSync(join(dir, "k.key")).mode & 0o777).toBe(0o600);
		// A key file others can read gets a warning naming chmod 600 (audit S5); never on Windows.
		expect(looseKeyFileWarning(join(dir, "k.key"))).toBeUndefined();
		if (process.platform !== "win32") {
			chmodSync(join(dir, "k.key"), 0o644);
			expect(looseKeyFileWarning(join(dir, "k.key"))).toContain("chmod 600");
			chmodSync(join(dir, "k.key"), 0o600);
		}
		expect(looseKeyFileWarning(join(dir, "k.key"), "win32")).toBeUndefined();
		expect(() => writeKeyFile(join(dir, "k.key"), newKeyFile("main", 42))).toThrow(/already exists/);
		expect(defaultKeyFile(42, "main")).toBe(join(FAKE_HOME, ".config", "typetorch", "keys", "42.key"));
		expect(defaultKeyFile(42, "fallback")).toBe(join(FAKE_HOME, ".config", "typetorch", "keys", "42.fallback.key"));
	});
	test("refused: wrong role or universe, an edited public key, a CLI 0.3 encrypted file, a test-vector key; errors never hold the seed", () => {
		const dir = keyDir();
		const file = newKeyFile("main", 42);
		writeKeyFile(join(dir, "a.key"), file);
		expect(() => readKeyFile(join(dir, "a.key"), { role: "fallback" })).toThrow(/holds the main key/);
		expect(() => readKeyFile(join(dir, "a.key"), { role: "main", universeId: 7 })).toThrow(/universe 42, not 7/);
		writeFileSync(join(dir, "b.key"), JSON.stringify({ ...file, publicKey: generateSigningKey().publicKey }));
		expect(() => readKeyFile(join(dir, "b.key"), { role: "main" })).toThrow(/does not match/);
		writeFileSync(join(dir, "c.key"), JSON.stringify({ v: 1, kind: "typetorch-signing-key", publicKey: "x", kdf: {}, cipher: {}, ciphertext: "x" }));
		expect(() => readKeyFile(join(dir, "c.key"), { role: "main" })).toThrow(/encrypted key file from CLI 0.3/);
		const vector = { ...file, seed: TEST_VECTOR_MAIN_SEED, publicKey: "ErlwbCHDCN4WvDHY6l3plaeihIONuatx2jjqoqXZiq4=" };
		writeFileSync(join(dir, "d.key"), JSON.stringify(vector));
		expect(() => readKeyFile(join(dir, "d.key"), { role: "main" })).toThrow(/test-vector/);
		writeFileSync(join(dir, "e.key"), JSON.stringify({ ...file, seed: file.seed.slice(0, 30) }));
		try {
			readKeyFile(join(dir, "e.key"), { role: "main" });
			throw new Error("should throw");
		} catch (error) {
			expect((error as Error).message).not.toContain(file.seed.slice(0, 30));
		}
		expect(() => readKeyFile(join(dir, "missing.key"), { role: "main" })).toThrow(KeyFileError);
	});
	test("never inside the project or any git work tree", () => {
		const proj = project();
		expect(() => assertOutsideRepos(join(proj.root, ".keys", "42.key"), proj.root)).toThrow(/outside the repo/);
		const repo = keyDir();
		Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
		expect(() => assertOutsideRepos(join(repo, "nested", "dir", "42.key"), proj.root)).toThrow(/git work tree/);
		expect(() => assertOutsideRepos(join(keyDir(), "new", "42.key"), proj.root)).not.toThrow();
	});
	test("paths: the flag, else the REAL environment (never an env file), else the default", () => {
		const proj = project();
		const dir = keyDir();
		writeFileSync(join(proj.root, ".env"), `TYPETORCH_KEY_FILE=${join(dir, "from-env-file.key")}\n`);
		useSettings(new Settings({ startDir: proj.root, env: {} }));
		expect(keyFilePath(proj, "main")).toBe(defaultKeyFile(42, "main"));
		useSettings(new Settings({ startDir: proj.root, env: { TYPETORCH_KEY_FILE: join(dir, "real.key"), TYPETORCH_FALLBACK_KEY_FILE: join(dir, "real-f.key") } }));
		expect(keyFilePath(proj, "main")).toBe(join(dir, "real.key"));
		expect(keyFilePath(proj, "fallback")).toBe(join(dir, "real-f.key"));
		expect(keyFilePath(proj, "main", join(dir, "flag.key"))).toBe(join(dir, "flag.key"));
	});
	test("seeds read from a key file are redacted from any error text", () => {
		const dir = keyDir();
		const file = newKeyFile("main", 42);
		writeKeyFile(join(dir, "r.key"), file);
		readKeyFile(join(dir, "r.key"), { role: "main" });
		expect(redact(`oops ${file.seed} oops`)).toBe("oops <secret> oops");
	});
});

describe("the key asset .rbxm", () => {
	test("one Model TypeTorchKeys with PublicKeys/RevokedKeys; read back; lists parse like the kernel does", () => {
		const a = generateSigningKey().publicKey;
		const b = generateSigningKey().publicKey;
		const bytes = keyAssetRbxm({ publicKeys: [a], revokedKeys: [b] });
		expect(readKeyAssetRbxm(bytes)).toEqual({ publicKeys: [a], revokedKeys: [b] });
		expect(readKeyAssetRbxm(keyAssetRbxm({ publicKeys: [a, b], revokedKeys: [] }))).toEqual({ publicKeys: [a, b], revokedKeys: [] });
		expect(parseKeyList(` ${a} ,,${b},garbage,`)).toEqual([a, b]);
		expect(parseKeyList(undefined)).toEqual([]);
		expect(() => keyAssetRbxm({ publicKeys: ["not a key"], revokedKeys: [] })).toThrow();
	});
});

// keys init / init --fallback / rotate ------------------------------------------------------------------------------

describe("keys init (main): key file, typetorch.json, key asset through Open Cloud", () => {
	test("fresh: makes the key, creates the group-owned key asset with PublicKeys = [it], records both; prints no seed", async () => {
		const proj = project();
		const dir = keyDir();
		const calls = mockOpenCloud();
		const { output } = await captureOutput(() => keys(proj, ["init", "--key-file", paths(dir).main]));
		const seed = seedOf(paths(dir).main);
		const config = reload(proj).config;
		expect(config.signingPublicKeys).toHaveLength(1);
		expect(config.keyAssetId).toBe(555);
		expect(readKeyFile(paths(dir).main, { role: "main", universeId: 42 }).info.publicKey).toBe(config.signingPublicKeys![0]);
		const create = calls.find((c) => c.method === "POST" && c.path === "/assets/v1/assets")!;
		expect(create.apiKey).toBe(FAKE_API_KEY);
		expect(create.request).toMatchObject({ assetType: "Model", displayName: "TypeTorch keys", creationContext: { creator: { groupId: "3" } } });
		expect(readKeyAssetRbxm(create.rbxm!)).toEqual({ publicKeys: config.signingPublicKeys!, revokedKeys: [] });
		expect(output).toContain(config.signingPublicKeys![0]);
		expect(output).not.toContain(seed);
		expect(readFileSync(proj.configPath, "utf8")).not.toContain(seed);
		// formatting of the rest of typetorch.json is kept
		expect(readFileSync(proj.configPath, "utf8")).toStartWith('{\n\t"project": "game",\n\t"universeId": 42,');
	});
	test("again: nothing changes and nothing is called", async () => {
		const proj = project();
		const dir = keyDir();
		mockOpenCloud();
		await captureOutput(() => keys(proj, ["init", "--key-file", paths(dir).main]));
		const before = readFileSync(proj.configPath, "utf8");
		const calls = mockOpenCloud();
		await captureOutput(() => keys(reload(proj), ["init", "--key-file", paths(dir).main]));
		expect(calls).toEqual([]);
		expect(readFileSync(proj.configPath, "utf8")).toBe(before);
	});
	test("resumes a run that stopped before the key asset existed", async () => {
		const dir = keyDir();
		const file = newKeyFile("main", 42);
		writeKeyFile(paths(dir).main, file);
		const proj = project({ signingPublicKeys: [file.publicKey] });
		const calls = mockOpenCloud();
		await captureOutput(() => keys(proj, ["init", "--key-file", paths(dir).main]));
		expect(reload(proj).config.keyAssetId).toBe(555);
		expect(calls.filter((c) => c.method === "POST" && c.path === "/assets/v1/assets")).toHaveLength(1);
	});
	test("typetorch.json lists a key but the file is gone: points at keys rotate, writes nothing", async () => {
		const proj = project({ signingPublicKeys: [generateSigningKey().publicKey], keyAssetId: 555 });
		const dir = keyDir();
		const calls = mockOpenCloud();
		await expect(keys(proj, ["init", "--key-file", paths(dir).main])).rejects.toThrow(/keys rotate/);
		expect(existsSync(paths(dir).main)).toBe(false);
		expect(calls).toEqual([]);
	});
	test("without an assets key nothing is written (no key file, no typetorch.json change)", async () => {
		const proj = project();
		useSettings(new Settings({ startDir: proj.root, env: {} }));
		const before = readFileSync(proj.configPath, "utf8");
		const dir = keyDir();
		const calls = mockOpenCloud();
		await expect(keys(proj, ["init", "--key-file", paths(dir).main])).rejects.toThrow(/no Open Cloud API key for assets/);
		expect(existsSync(paths(dir).main)).toBe(false);
		expect(readFileSync(proj.configPath, "utf8")).toBe(before);
		expect(calls).toEqual([]);
	});
	test("a key file that doesn't match typetorch.json is refused", async () => {
		const dir = keyDir();
		writeKeyFile(paths(dir).main, newKeyFile("main", 42));
		const proj = project({ signingPublicKeys: [generateSigningKey().publicKey] });
		mockOpenCloud();
		await expect(keys(proj, ["init", "--key-file", paths(dir).main])).rejects.toThrow(/not in typetorch.json "signingPublicKeys"/);
	});
});

describe("keys init --fallback", () => {
	test("makes its own key file and fallbackPublicKey; no network; again is a no-op", async () => {
		const proj = project();
		const dir = keyDir();
		const calls = mockOpenCloud();
		await captureOutput(() => keys(proj, ["init", "--fallback", "--fallback-key-file", paths(dir).fallback]));
		const config = reload(proj).config;
		expect(config.fallbackPublicKey).toBe(readKeyFile(paths(dir).fallback, { role: "fallback", universeId: 42 }).info.publicKey);
		await captureOutput(() => keys(reload(proj), ["init", "--fallback", "--fallback-key-file", paths(dir).fallback]));
		expect(reload(proj).config.fallbackPublicKey).toBe(config.fallbackPublicKey);
		expect(calls).toEqual([]);
	});
	test("a configured fallback key without its file: refused without --force", async () => {
		const proj = project({ fallbackPublicKey: generateSigningKey().publicKey });
		await expect(keys(proj, ["init", "--fallback", "--fallback-key-file", paths(keyDir()).fallback])).rejects.toThrow(/--force/);
	});
	test("--force: revokes the old fallback in the key asset (PATCH), sends the rekey hint, then makes a new pair", async () => {
		const dir = keyDir();
		const main = newKeyFile("main", 42);
		const oldFallback = newKeyFile("fallback", 42);
		writeKeyFile(paths(dir).main, main);
		writeKeyFile(paths(dir).fallback, oldFallback);
		const proj = project({ signingPublicKeys: [main.publicKey], fallbackPublicKey: oldFallback.publicKey, keyAssetId: 555 });
		// without --yes and without a terminal: refused before anything changes
		const none = mockOpenCloud();
		await expect(keys(proj, ["init", "--fallback", "--force", "--fallback-key-file", paths(dir).fallback])).rejects.toThrow(/--yes/);
		expect(none).toEqual([]);
		const calls = mockOpenCloud();
		const { output } = await captureOutput(() => keys(proj, ["init", "--fallback", "--force", "--yes", "--fallback-key-file", paths(dir).fallback]));
		const config = reload(proj).config;
		expect(config.fallbackPublicKey).not.toBe(oldFallback.publicKey);
		expect(config.revokedKeys).toEqual([oldFallback.publicKey]);
		const patch = calls.find((c) => c.method === "PATCH")!;
		expect(patch.path).toBe("/assets/v1/assets/555");
		expect(readKeyAssetRbxm(patch.rbxm!)).toEqual({ publicKeys: [main.publicKey], revokedKeys: [oldFallback.publicKey] });
		const rekey = calls.find((c) => c.path.endsWith(":publishMessage"))!;
		expect(rekey.json.topic).toBe("TypeTorch/rekey");
		expect(Object.keys(JSON.parse(rekey.json.message))).toEqual(["t"]);
		expect(readKeyFile(paths(dir).fallback, { role: "fallback" }).info.publicKey).toBe(config.fallbackPublicKey!);
		expect(output).toContain("kernel deploy");
		expect(output).not.toContain(seedOf(paths(dir).fallback));
	});
});

describe("keys rotate (two phases) and keys resign: from the LIVE heads and settings", () => {
	const dual = (main: { seed: string }, fallback: { seed: string }) => ({ main: parseSigningKey(main.seed), fallback: parseSigningKey(fallback.seed) });
	/** A head as the kernel stores it, signed like a CLI release (or not). */
	const liveHead = (branch: string, seq: number, signer?: ReturnType<typeof dual>, patch: Record<string, unknown> = {}) =>
		({ ...kernelHead(deployMessage({ b: branch, a: 900000000 + seq, i: `12b63b9-00000${seq}`, s: seq, c: "12b63b9", ch: "prod" }, signer)), ...patch }) as Record<string, unknown>;
	const logRow = (branch: string, seq: number, channel: "prod" | "dev" = "prod") => ({
		seq,
		at: `2026-10-04T12:00:0${seq}.000Z`,
		action: "deploy" as const,
		branch,
		channel,
		artifactId: `12b63b9-00000${seq}`,
		assetId: 900000000 + seq,
		commit: "12b63b9",
		commitHash: "12b63b9".padEnd(40, "0"),
		dirty: false,
		by: "me",
		universeId: 42,
	});
	function setup(approval: "none" | "all" = "none") {
		const dir = keyDir();
		const main = newKeyFile("main", 42);
		const fallback = newKeyFile("fallback", 42);
		writeKeyFile(paths(dir).main, main);
		writeKeyFile(paths(dir).fallback, fallback);
		const signer = dual(main, fallback);
		const proj = project({ signingPublicKeys: [main.publicKey], fallbackPublicKey: fallback.publicKey, keyAssetId: 555, approval, channels: { prod: "prod", staging: "prod" } });
		const state = join(proj.root, ".typetorch");
		appendLocalLog(state, logRow("prod", 1));
		appendLocalLog(state, logRow("staging", 2));
		appendLocalLog(state, logRow("dev", 3, "dev"));
		appendLocalLog(state, logRow("prod", 4));
		const ds = fakeDataStore({
			heads: { prod: liveHead("prod", 4, signer), staging: liveHead("staging", 2, signer), dev: { ...liveHead("dev", 3), channel: "dev" } },
			seq: 4,
			settings: signSettings(signer, 3, "2026-12-01T00:00:00.000Z", { defaultBranch: "prod" }),
		});
		return { dir, main, fallback, signer, proj, state, ds };
	}
	const deployMessages = (calls: Call[]) => calls.filter((c) => c.json?.topic === "TypeTorch/deploy").map((c) => JSON.parse(c.json.message)).filter((m) => m.k === undefined);
	const keyFlags = (dir: string) => ["--key-file", paths(dir).main, "--fallback-key-file", paths(dir).fallback];
	const patches = (calls: Call[]) => calls.filter((c) => c.method === "PATCH").map((c) => readKeyAssetRbxm(c.rbxm!));
	const settingsSig = (ds: ReturnType<typeof fakeDataStore>, key: string) => {
		const record = ds.values.settings as { seq: number; at: string; body: string; sig: string };
		return verifyCanonical(key, `tt1settings\n${record.seq}\n${record.at}\n${record.body}`, record.sig);
	};

	test("phase 1: the key asset trusts old AND new (nothing revoked), waits, then the live prod heads and the settings are re-signed with the new key", async () => {
		const { dir, main, proj, ds } = setup();
		const calls = mockOpenCloud({ ds });
		const waits: number[] = [];
		await captureOutput(() => keys(proj, ["rotate", "--yes", ...keyFlags(dir)], undefined, { sleep: async (ms) => void waits.push(ms) }));
		const config = reload(proj).config;
		const fresh = readKeyFile(paths(dir).main, { role: "main", universeId: 42 }).info.publicKey;
		expect(config.signingPublicKeys).toEqual([main.publicKey, fresh]);
		expect(config.revokedKeys ?? []).toEqual([]);
		expect(patches(calls)).toEqual([{ publicKeys: [main.publicKey, fresh], revokedKeys: [] }]);
		expect(waits).toEqual([60_000]); // PROPAGATION_SECONDS, before anything is signed with the new key
		const messages = deployMessages(calls);
		expect(messages.map((m) => [m.b, m.a, m.i, m.s, m.r])).toEqual([
			["prod", 900000004, "12b63b9-000004", 5, "resign"],
			["staging", 900000002, "12b63b9-000002", 6, "resign"],
		]);
		// Servers on the overlap key asset accept the new signature; servers still on the old one accept the old heads.
		for (const m of messages) expect(verifySigned({ assetLoaded: true, publicKeys: [main.publicKey, fresh], revokedKeys: [] }, m, m)).toBe("sig");
		for (const m of messages) expect(verifySigned({ assetLoaded: true, publicKeys: [fresh], revokedKeys: [main.publicKey] }, m, m)).toBe("sig");
		expect(settingsSig(ds, fresh)).toBe(true);
		expect((ds.values.settings as { seq: number }).seq).toBe(4);
		// the order: PATCH, the rekey hint, the re-signed heads (then the settings ping)
		const order = calls.map((c) => (c.method === "PATCH" ? "patch" : c.json?.topic)).filter(Boolean);
		expect(order.slice(0, 4)).toEqual(["patch", "TypeTorch/rekey", "TypeTorch/deploy", "TypeTorch/deploy"]);
		expect(pendingRotation(config, fresh)).toEqual({ fresh, old: [main.publicKey] });
		// running it again while both keys are trusted points at --finish
		await expect(keys(reload(proj), ["rotate", "--yes", "--propagation-wait", "0", ...keyFlags(dir)])).rejects.toThrow(/--finish/);
	});

	test("phase 1 with the key asset not Approved: the old key file keeps signing; running it again goes on with the same new key", async () => {
		const { dir, main, proj, ds } = setup();
		const stuck = mockOpenCloud({ ds, moderation: "Rejected", patchModeration: "Rejected" });
		const before = readFileSync(proj.configPath, "utf8");
		await expect(captureOutput(() => keys(proj, ["rotate", "--yes", "--propagation-wait", "0", ...keyFlags(dir)]))).rejects.toThrow(/moderation is Rejected/);
		expect(readKeyFile(paths(dir).main, { role: "main" }).info.publicKey).toBe(main.publicKey);
		expect(readFileSync(proj.configPath, "utf8")).toBe(before);
		expect(stuck.some((c) => c.path.endsWith(":publishMessage"))).toBe(false);
		const waiting = readKeyFile(`${paths(dir).main}.new`, { role: "main" }).info.publicKey;
		mockOpenCloud({ ds });
		await captureOutput(() => keys(reload(proj), ["rotate", "--yes", "--propagation-wait", "0", ...keyFlags(dir)]));
		expect(readKeyFile(paths(dir).main, { role: "main" }).info.publicKey).toBe(waiting);
		expect(reload(proj).config.signingPublicKeys).toEqual([main.publicKey, waiting]);
	});

	test("--finish: nothing left to re-sign (current), the live records verify with the new key: trust only it, revoke the old one", async () => {
		const { dir, main, proj, ds } = setup();
		const calls = mockOpenCloud({ ds });
		await captureOutput(() => keys(proj, ["rotate", "--yes", "--propagation-wait", "0", ...keyFlags(dir)]));
		const fresh = readKeyFile(paths(dir).main, { role: "main", universeId: 42 }).info.publicKey;
		const before = deployMessages(calls).length;
		const { output } = await captureOutput(() => keys(reload(proj), ["rotate", "--finish", "--yes", ...keyFlags(dir)]));
		expect(deployMessages(calls).length).toBe(before); // heads and settings already carry the new key
		expect(output).toContain("already signed with the current key");
		expect(patches(calls).at(-1)).toEqual({ publicKeys: [fresh], revokedKeys: [main.publicKey] });
		const config = reload(proj).config;
		expect(config.signingPublicKeys).toEqual([fresh]);
		expect(config.revokedKeys).toEqual([main.publicKey]);
		expect(calls.filter((c) => c.json?.topic === "TypeTorch/rekey").length).toBe(2);
		// again: nothing to finish
		const again = await captureOutput(() => keys(reload(proj), ["rotate", "--finish", "--yes", ...keyFlags(dir)]));
		expect(again.output).toContain("no rotation to finish");
	});

	test("--finish refuses to revoke while a live record is still signed with the old key; both keys stay trusted", async () => {
		const { dir, main, proj, ds, state } = setup("all");
		const calls = mockOpenCloud({ ds });
		// approval "all" and nobody at a terminal: the head re-signs become proposals (not live)
		await captureOutput(() => keys(proj, ["rotate", "--yes", "--propagation-wait", "0", ...keyFlags(dir)]));
		expect(deployMessages(calls)).toEqual([]);
		expect(readProposals(state).filter((p) => p.status === "pending").length).toBe(2);
		await expect(captureOutput(() => keys(reload(proj), ["rotate", "--finish", "--yes", ...keyFlags(dir)]))).rejects.toThrow(/not revoking yet: 2 live record/);
		expect(patches(calls).length).toBe(1);
		expect(reload(proj).config.signingPublicKeys!.length).toBe(2);
		expect(reload(proj).config.revokedKeys ?? []).not.toContain(main.publicKey);
	});

	test("--finish waits for the overlap key asset's moderation: not Approved, nothing is re-signed or revoked", async () => {
		const { dir, proj, ds } = setup();
		mockOpenCloud({ ds });
		await captureOutput(() => keys(proj, ["rotate", "--yes", "--propagation-wait", "0", ...keyFlags(dir)]));
		const calls = mockOpenCloud({ ds, moderation: "Rejected" });
		await expect(captureOutput(() => keys(reload(proj), ["rotate", "--finish", "--yes", ...keyFlags(dir)]))).rejects.toThrow(/moderation is Rejected/);
		expect(calls.some((c) => c.method === "PATCH" || c.path.endsWith(":publishMessage"))).toBe(false);
	});

	test("a live head newer than this machine's log is the one re-signed, never the log's older head (audit C1)", async () => {
		const { dir, signer, proj, ds } = setup();
		(ds.values.heads as Record<string, unknown>).prod = liveHead("prod", 7, signer); // deployed from another machine
		ds.values.seq = 7;
		const calls = mockOpenCloud({ ds });
		await captureOutput(() => keys(proj, ["resign", ...keyFlags(dir)]));
		// the current key already signed both: nothing to do
		expect(deployMessages(calls)).toEqual([]);
		await captureOutput(() => keys(proj, ["rotate", "--yes", "--propagation-wait", "0", ...keyFlags(dir)]));
		expect(deployMessages(calls).map((m) => [m.b, m.a, m.s])).toEqual([
			["prod", 900000007, 8],
			["staging", 900000002, 9],
		]);
	});

	test("forged, unsigned or junk live heads are skipped with a warning and never block the rotation; a forged head falls back to its signed prev", async () => {
		const { dir, signer, proj, ds } = setup();
		const attacker = dual(newKeyFile("main", 42), newKeyFile("fallback", 42));
		const real = liveHead("prod", 4, signer);
		(ds.values.heads as Record<string, unknown>).prod = { ...liveHead("prod", 9, attacker), prev: [real] };
		(ds.values.heads as Record<string, unknown>).staging = liveHead("staging", 2); // unsigned, and this log's staging line is unsigned too
		(ds.values.heads as Record<string, unknown>).hotfix = { ...liveHead("hotfix", 5, signer), seq: 2 ** 50 }; // absurd
		writeFileSync(proj.configPath, JSON.stringify({ ...JSON.parse(readFileSync(proj.configPath, "utf8")), channels: { prod: "prod", staging: "prod", hotfix: "prod" } }));
		const calls = mockOpenCloud({ ds });
		const { output } = await captureOutput(() => keys(reload(proj), ["rotate", "--yes", "--propagation-wait", "0", ...keyFlags(dir)]));
		expect(deployMessages(calls).map((m) => [m.b, m.a])).toEqual([["prod", 900000004]]);
		expect(output).toContain("#9 (the live head) isn't signed by your keys");
		expect(output).toContain("not re-signing staging");
		expect(output).toContain("not re-signing hotfix");
		// --finish isn't blocked by them either
		await captureOutput(() => keys(reload(proj), ["rotate", "--finish", "--yes", ...keyFlags(dir)]));
		expect(reload(proj).config.signingPublicKeys!.length).toBe(1);
	});

	test("--revoke-now (a leaked key): one step, the old key revoked first, then the heads both keys signed are re-signed; a head with only the leaked key's sig is not", async () => {
		const { dir, main, fallback, signer, proj, ds } = setup();
		const leaked = { main: signer.main, fallback: parseSigningKey(newKeyFile("fallback", 42).seed) }; // the attacker has the main key only
		(ds.values.heads as Record<string, unknown>).staging = liveHead("staging", 6, leaked);
		const calls = mockOpenCloud({ ds });
		const { output } = await captureOutput(() => keys(proj, ["rotate", "--revoke-now", "--yes", ...keyFlags(dir)]));
		const fresh = readKeyFile(paths(dir).main, { role: "main", universeId: 42 }).info.publicKey;
		expect(output).toContain("--revoke-now: the old key is revoked BEFORE");
		expect(patches(calls)).toEqual([{ publicKeys: [fresh], revokedKeys: [main.publicKey] }]);
		expect(reload(proj).config.fallbackPublicKey).toBe(fallback.publicKey); // the fallback is never revoked by a rotation
		// staging's live head is the leaked key's: skipped (this machine's staging line is unsigned, so nothing to fall back to)
		expect(deployMessages(calls).map((m) => [m.b, m.a])).toEqual([["prod", 900000004]]);
		expect(settingsSig(ds, fresh)).toBe(true);
	});

	test("approval all: the re-signs become proposals; approve publishes them signed with the new key", async () => {
		const { dir, proj, state, ds } = setup("all");
		mockOpenCloud({ ds });
		await captureOutput(() => keys(proj, ["rotate", "--yes", "--propagation-wait", "0", ...keyFlags(dir)]));
		const pending = readProposals(state).filter((p) => p.status === "pending");
		expect(pending.map((p) => [p.proposal.kind, p.proposal.branch, p.proposal.artifact.assetId])).toEqual([
			["resign", "prod", 900000004],
			["resign", "staging", 900000002],
		]);
		const published: string[] = [];
		const oc = { publishMessage: async (_u: number, _t: string, m: string) => void published.push(m) } as unknown as OpenCloud;
		const fresh = reload(proj);
		await captureOutput(() => approveProposal(fresh, pending[0], { io: scriptedInteraction({ answers: ["y"] }), oc, keyPaths: paths(dir) }));
		const message = JSON.parse(published[0]);
		expect(message).toMatchObject({ b: "prod", a: 900000004, r: "resign", s: 5 });
		expect(verifySigned({ assetLoaded: true, publicKeys: [fresh.config.signingPublicKeys!.at(-1)!], revokedKeys: [] }, message, message)).toBe("sig");
	});

	test("a re-sign proposal whose branch moved since is refused (the live head when readable, else this machine's log)", async () => {
		const { dir, signer, proj, state, ds } = setup("all");
		writeKeyFile(paths(dir).main, newKeyFile("main", 42), { replace: true }); // not the key the heads carry: they need a re-sign
		writeFileSync(proj.configPath, JSON.stringify({ ...JSON.parse(readFileSync(proj.configPath, "utf8")), signingPublicKeys: [...reload(proj).config.signingPublicKeys!, readKeyFile(paths(dir).main, { role: "main" }).info.publicKey] }));
		mockOpenCloud({ ds });
		await captureOutput(() => keys(reload(proj), ["resign", ...keyFlags(dir)]));
		const pending = readProposals(state).find((p) => p.status === "pending" && p.proposal.branch === "prod")!;
		expect(pending).toBeDefined();
		appendLocalLog(state, logRow("prod", 9));
		const local = { publishMessage: async () => {} } as unknown as OpenCloud;
		await expect(approveProposal(reload(proj), pending, { io: scriptedInteraction({ answers: ["y"] }), oc: local, keyPaths: paths(dir) })).rejects.toThrow(/moved since/);
		// with a deploy key that reads the DataStore, the live head decides
		(ds.values.heads as Record<string, unknown>).prod = liveHead("prod", 10, signer);
		const live = new OpenCloudClient(FAKE_API_KEY);
		await expect(approveProposal(reload(proj), pending, { io: scriptedInteraction({ answers: ["y"] }), oc: live, keyPaths: paths(dir) })).rejects.toThrow(/runs 12b63b9-0000010, asset 900000010/);
		// a forged head naming the proposal's old build doesn't pass for what is live
		const signed = liveHead("prod", 10, signer);
		(ds.values.heads as Record<string, unknown>).prod = { ...liveHead("prod", 11), assetId: pending.proposal.artifact.assetId, prev: [signed] };
		await expect(approveProposal(reload(proj), pending, { io: scriptedInteraction({ answers: ["y"] }), oc: live, keyPaths: paths(dir) })).rejects.toThrow(/runs 12b63b9-0000010, asset 900000010/);
	});

	test("keys resign: heads already signed with the current key are left alone; a failure exits 1", async () => {
		const { dir, proj, ds } = setup();
		const calls = mockOpenCloud({ ds });
		const { output } = await captureOutput(() => keys(proj, ["resign", ...keyFlags(dir)]));
		expect(deployMessages(calls)).toEqual([]);
		expect(output).toContain("prod: #4 is already signed with the current key");
		expect(process.exitCode ?? 0).toBe(0);
		ds.fail = { heads: 500, deployments: 500, seq: 500 };
		await captureOutput(() => keys(proj, ["resign", ...keyFlags(dir)]));
		expect(process.exitCode).toBe(1);
		process.exitCode = 0;
	});

	test("signedByProject / newestSigned / asSignedHead", () => {
		const main = newKeyFile("main", 42);
		const fallback = newKeyFile("fallback", 42);
		const signer = dual(main, fallback);
		const head = asSignedHead(liveHead("prod", 4, signer))!;
		expect(signedByProject("prod", head, [main.publicKey], fallback.publicKey)).toBe(true);
		expect(signedByProject("staging", head, [main.publicKey], fallback.publicKey)).toBe(false); // the branch is signed too
		expect(signedByProject("prod", head, [fallback.publicKey], fallback.publicKey)).toBe(false);
		expect(signedByProject("prod", head, [main.publicKey], main.publicKey)).toBe(false);
		expect(signedByProject("prod", asSignedHead(liveHead("prod", 4))!, [main.publicKey], fallback.publicKey)).toBe(false);
		expect(asSignedHead({ ...liveHead("prod", 4, signer), seq: 2 ** 50 })).toBeUndefined();
		expect(asSignedHead({ ...liveHead("prod", 4, signer), artifactId: 5 })).toBeUndefined();
		expect(asSignedHead("x")).toBeUndefined();
		const older = liveHead("prod", 3, signer);
		expect(newestSigned("prod", { ...liveHead("prod", 4, signer), prev: [older] }, undefined, [main.publicKey], fallback.publicKey)).toMatchObject({ source: "live", head: { seq: 4 } });
		expect(newestSigned("prod", { ...liveHead("prod", 9), prev: [older] }, undefined, [main.publicKey], fallback.publicKey)).toMatchObject({ source: "prev", head: { seq: 3 } });
		expect(newestSigned("prod", undefined, older as never, [main.publicKey], fallback.publicKey)).toMatchObject({ source: "log", note: "has no live head in the DataStore" });
		expect(newestSigned("prod", liveHead("prod", 9), undefined, [main.publicKey], fallback.publicKey).head).toBeUndefined();
	});
});

describe("keys rotate: the key asset and the key file", () => {
	function rotated() {
		const dir = keyDir();
		const main = newKeyFile("main", 42);
		const fallback = newKeyFile("fallback", 42);
		writeKeyFile(paths(dir).main, main);
		writeKeyFile(paths(dir).fallback, fallback);
		const proj = project({ signingPublicKeys: [main.publicKey], fallbackPublicKey: fallback.publicKey, keyAssetId: 555 });
		return { dir, main, fallback, proj };
	}
	const rotate = ["rotate", "--yes", "--propagation-wait", "0"];
	test("phase 1: PATCH (PublicKeys = old + new), key file replaced, typetorch.json updated, TypeTorch/rekey {t}; prints no seed", async () => {
		const { dir, main, fallback, proj } = rotated();
		const calls = mockOpenCloud();
		const { output } = await captureOutput(() => keys(proj, [...rotate, "--key-file", paths(dir).main, "--fallback-key-file", paths(dir).fallback]));
		const config = reload(proj).config;
		const fresh = readKeyFile(paths(dir).main, { role: "main", universeId: 42 }).info.publicKey;
		expect(fresh).not.toBe(main.publicKey);
		expect(config.signingPublicKeys).toEqual([main.publicKey, fresh]);
		expect(config.fallbackPublicKey).toBe(fallback.publicKey);
		const patch = calls.find((c) => c.method === "PATCH")!;
		expect(patch.request).toEqual({ assetId: 555 });
		expect(readKeyAssetRbxm(patch.rbxm!)).toEqual({ publicKeys: [main.publicKey, fresh], revokedKeys: [] });
		const rekey = calls.find((c) => c.json?.topic === "TypeTorch/rekey")!;
		expect(JSON.parse(rekey.json.message).t).toBeNumber();
		expect(calls.findIndex((c) => c.method === "PATCH")).toBeLessThan(calls.indexOf(rekey));
		expect(existsSync(`${paths(dir).main}.new`)).toBe(false);
		expect(output).not.toContain(seedOf(paths(dir).main));
		// prod deploys now sign with the new main key (and the same fallback), trusted while both are listed
		expect(loadSigner(reload(proj), paths(dir)).main.publicKey).toBe(fresh);
	});
	test("a lost main key: phase 1 works without the old file (the old key stays trusted until --finish)", async () => {
		const { main, proj } = rotated();
		const lost = join(keyDir(), "gone.key");
		mockOpenCloud();
		await captureOutput(() => keys(proj, [...rotate, "--key-file", lost]));
		const config = reload(proj).config;
		expect(config.signingPublicKeys).toEqual([main.publicKey, readKeyFile(lost, { role: "main" }).info.publicKey]);
	});
	test("a failed PATCH changes nothing: same key file, same typetorch.json, no rekey, no leftover", async () => {
		const { dir, proj } = rotated();
		const before = { key: readFileSync(paths(dir).main, "utf8"), config: readFileSync(proj.configPath, "utf8") };
		const calls = mockOpenCloud({ patchFails: true });
		await expect(captureOutput(() => keys(proj, [...rotate, "--key-file", paths(dir).main]))).rejects.toThrow(/nothing changed/);
		expect(readFileSync(paths(dir).main, "utf8")).toBe(before.key);
		expect(readFileSync(proj.configPath, "utf8")).toBe(before.config);
		expect(calls.some((c) => c.path.endsWith(":publishMessage"))).toBe(false);
		expect(existsSync(`${paths(dir).main}.new`)).toBe(false);
	});
	test("asks y/N at a terminal; refuses without --yes when nobody can answer; needs keys init first; flag combinations", async () => {
		const { dir, proj } = rotated();
		const calls = mockOpenCloud();
		await expect(keys(proj, ["rotate", "--key-file", paths(dir).main])).rejects.toThrow(/--yes/);
		await expect(keys(proj, ["rotate", "--key-file", paths(dir).main], scriptedInteraction({ answers: ["n"] }))).rejects.toThrow(/cancelled/);
		expect(calls).toEqual([]);
		await expect(keys(proj, ["rotate", "--finish", "--revoke-now", "--yes"])).rejects.toThrow(/pick one/);
		await expect(keys(proj, ["resign", "--finish"])).rejects.toThrow(/belongs to/);
		await captureOutput(() => keys(proj, ["rotate", "--propagation-wait", "0", "--key-file", paths(dir).main], scriptedInteraction({ answers: ["y"] })));
		expect(calls.some((c) => c.method === "PATCH")).toBe(true);
		await expect(keys(project(), ["rotate", "--yes", "--key-file", paths(keyDir()).main])).rejects.toThrow(/keys init/);
	});
});

// Releases: prod signed, dev unsigned ---------------------------------------------------------------------------------

describe("prod-only signing in releases", () => {
	const artifact = { artifactId: "12b63b9-8be210", assetId: 777, channel: "prod" as const, commit: "12b63b9", commitHash: "12b63b9".padEnd(40, "0"), dirty: false };

	function signedProject() {
		const dir = keyDir();
		const main = newKeyFile("main", 42);
		const fallback = newKeyFile("fallback", 42);
		writeKeyFile(paths(dir).main, main);
		writeKeyFile(paths(dir).fallback, fallback);
		const proj = project({ signingPublicKeys: [main.publicKey], fallbackPublicKey: fallback.publicKey, keyAssetId: 555, approval: "none" });
		const published: string[] = [];
		const oc = { publishMessage: async (_u: number, _t: string, m: string) => void published.push(m) } as unknown as OpenCloud;
		const trust = { assetLoaded: true, publicKeys: [main.publicKey], revokedKeys: [], fallbackPublicKey: fallback.publicKey };
		return { dir, main, fallback, proj, oc, published, trust };
	}
	const request = (patch: Partial<ReleaseRequest> = {}): ReleaseRequest => ({ kind: "deploy", branch: "prod", branchChannel: "prod", artifact, force: false, by: "me", ...patch });

	test("a prod-channel release is signed with both keys; the local log keeps sig", async () => {
		const { dir, proj, oc, published, trust } = signedProject();
		const signer = loadSigner(proj, paths(dir));
		await captureOutput(() => release({ proj, oc, history: withLocal(proj), action: "deploy", branch: "prod", artifact, by: "me", force: false, watch: new Stopwatch(), branchChannel: "prod", signer }));
		const message = JSON.parse(published[0]);
		expect(Object.keys(message)).toEqual(["b", "a", "i", "s", "c", "ch", "t", "sig", "sigF"]);
		expect(verifySigned(trust, message, message)).toBe("sig");
		expect(verifySigned({ ...trust, assetLoaded: false, publicKeys: [] }, message, message)).toBe("sigF");
		expect(readLocalLog(join(proj.root, ".typetorch"))[0].sig).toBe(message.sig);
	});
	test("prod without a signer is refused before anything is published", async () => {
		const { proj, oc, published } = signedProject();
		await expect(release({ proj, oc, history: withLocal(proj), action: "deploy", branch: "prod", artifact, by: "me", force: false, watch: new Stopwatch(), branchChannel: "prod" })).rejects.toThrow(SigningRequiredError);
		expect(published).toEqual([]);
	});
	test("a dev-channel release is unsigned even when a signer is around", async () => {
		const { dir, proj, oc, published } = signedProject();
		await captureOutput(() =>
			release({ proj, oc, history: withLocal(proj), action: "deploy", branch: "dev", artifact: { ...artifact, channel: "dev" }, by: "me", force: false, watch: new Stopwatch(), branchChannel: "dev", signer: loadSigner(proj, paths(dir)) }),
		);
		expect(JSON.parse(published[0]).sig).toBeUndefined();
		expect(JSON.parse(published[0]).sigF).toBeUndefined();
	});
	test("finishRelease (approval none): prod reads the key files and signs; dev never reads them", async () => {
		const { dir, proj, oc, published, trust } = signedProject();
		const missing = paths(keyDir()); // no files there
		await captureOutput(() => finishRelease({ proj, mode: { kind: "publish" }, proposer: { name: "cli", explicit: false }, request: request({ branch: "dev", branchChannel: "dev", artifact: { ...artifact, channel: "dev" } }), oc, history: withLocal(proj), watch: new Stopwatch(), keyPaths: missing }));
		expect(JSON.parse(published[0]).sig).toBeUndefined();
		await expect(finishRelease({ proj, mode: { kind: "publish" }, proposer: { name: "cli", explicit: false }, request: request(), oc, history: withLocal(proj), watch: new Stopwatch(), keyPaths: missing })).rejects.toThrow(SigningSetupError);
		expect(published).toHaveLength(1);
		await captureOutput(() => finishRelease({ proj, mode: { kind: "publish" }, proposer: { name: "agent", explicit: false }, request: request(), oc, history: withLocal(proj), watch: new Stopwatch(), keyPaths: paths(dir) }));
		expect(verifySigned(trust, JSON.parse(published[1]), JSON.parse(published[1]))).toBe("sig");
	});
	test("the dev-server never publishes to a prod-channel branch", async () => {
		const { dir, proj, oc, published } = signedProject();
		await expect(finishRelease({ proj, mode: { kind: "publish" }, proposer: { name: "dev-server/claude", explicit: true }, request: request(), oc, history: withLocal(proj), watch: new Stopwatch(), keyPaths: paths(dir) })).rejects.toThrow(/dev-server never publishes/);
		expect(published).toEqual([]);
	});
	test("approve: a prod proposal is signed at publish; missing keys fail before the y/N", async () => {
		const { dir, proj, oc, published, trust } = signedProject();
		// (the cloud test is recorded as skipped: this test is about signing; test/cloudtest.test.ts covers the gate)
		const p = propose(proj, { ...request(), test: { skipped: "signing test", at: new Date().toISOString() } }, { name: "agent", explicit: false });
		const early = scriptedInteraction({ answers: ["y"] });
		await expect(approveProposal(proj, { proposal: p, status: "pending" }, { io: early, oc, keyPaths: paths(keyDir()) })).rejects.toThrow(SigningSetupError);
		expect(early.asked).toEqual([]);
		await captureOutput(() => approveProposal(proj, { proposal: p, status: "pending" }, { io: scriptedInteraction({ answers: ["y"] }), oc, keyPaths: paths(dir) }));
		const message = JSON.parse(published[0]);
		expect(verifySigned(trust, message, message)).toBe("sig");
		// the proposal itself never holds a signature
		expect(readFileSync(join(proj.root, ".typetorch", "proposals.jsonl"), "utf8")).not.toContain(message.sig);
	});
	test("loadSigner: keys must match typetorch.json, not be revoked, and differ", () => {
		const { dir, main, fallback } = signedProject();
		const base = { universeId: 42, signingPublicKeys: [main.publicKey], fallbackPublicKey: fallback.publicKey } as any;
		expect(loadSigner({ config: base }, paths(dir)).files.main.publicKey).toBe(main.publicKey);
		expect(() => loadSigner({ config: { ...base, signingPublicKeys: [generateSigningKey().publicKey] } }, paths(dir))).toThrow(/not in typetorch.json "signingPublicKeys"/);
		expect(() => loadSigner({ config: { ...base, fallbackPublicKey: generateSigningKey().publicKey } }, paths(dir))).toThrow(/not typetorch.json "fallbackPublicKey"/);
		expect(() => loadSigner({ config: { ...base, revokedKeys: [main.publicKey] } }, paths(dir))).toThrow(/revoked/);
		expect(() => loadSigner({ config: { ...base, signingPublicKeys: undefined } }, paths(dir))).toThrow(/keys init/);
		expect(() => loadSigner({ config: base }, { main: paths(dir).main, fallback: join(keyDir(), "none.key") })).toThrow(/keys init --fallback --force/);
	});
	test("dry runs never sign: placeholders of signature size, and a readiness report", () => {
		const { dir, proj } = signedProject();
		const entry = { seq: 3, at: "", action: "deploy" as const, branch: "prod", channel: "prod" as const, artifactId: artifact.artifactId, assetId: 1, commit: "12b63b9", commitHash: "", dirty: false, by: "me" };
		const message = messageFor({ ...entry }, undefined, { placeholders: true });
		expect(message.sig).toBe(SIGNATURE_PLACEHOLDER);
		expect(SIGNATURE_PLACEHOLDER).toHaveLength(88);
		expect(signingStatus(proj, "prod", paths(dir))).toMatchObject({ required: true, ready: true });
		expect(signingStatus(proj, "prod", paths(keyDir()))).toMatchObject({ required: true, ready: false });
		expect(signingStatus(proj, "dev", paths(keyDir()))).toEqual({ required: false });
	});
});

describe("promote: prod branches take only prod-channel artifacts", () => {
	test("a dev-channel artifact to a prod-channel branch says rebuild for prod, even with --force", () => {
		expect(() => checkPromoteChannel({ branch: "prod", branchChannel: "prod", artifactId: "12b63b9-3fa91c", artifactChannel: "dev" })).toThrow(/rebuild for prod/i);
		expect(() => checkPromoteChannel({ branch: "prod", branchChannel: "prod", artifactId: "12b63b9-3fa91c", artifactChannel: "dev" })).toThrow(ChannelGuardError);
		expect(() => checkPromoteChannel({ branch: "prod", branchChannel: "prod", artifactId: "12b63b9-8be210", artifactChannel: "prod" })).not.toThrow();
		expect(() => checkPromoteChannel({ branch: "dev", branchChannel: "dev", artifactId: "12b63b9-3fa91c", artifactChannel: "dev" })).not.toThrow();
	});
	test("an approval of an old dev-artifact promote proposal is refused the same way", async () => {
		const proj = project({ approval: "all" });
		const p = propose(proj, { kind: "promote", branch: "prod", branchChannel: "prod", artifact: { artifactId: "12b63b9-3fa91c", assetId: 5, channel: "dev", commit: "12b63b9", commitHash: "", dirty: false }, force: true, by: "me" }, { name: "agent", explicit: false });
		const oc = { publishMessage: async () => {} } as unknown as OpenCloud;
		await expect(approveProposal(proj, { proposal: p, status: "pending" }, { io: scriptedInteraction({ answers: ["y"] }), oc })).rejects.toThrow(/rebuild for prod/);
	});
	test("promote <artifact> <branch> works when only the second argument is a known branch", () => {
		const known = new Set(["prod", "dev"]);
		expect(promoteArguments("prod", "12b63b9-8be210", known)).toEqual({ branch: "prod", wanted: "12b63b9-8be210", swapped: false });
		expect(promoteArguments("12b63b9-8be210", "prod", known)).toEqual({ branch: "prod", wanted: "12b63b9-8be210", swapped: true });
		expect(promoteArguments("dev", "prod", known)).toEqual({ branch: "dev", wanted: "prod", swapped: false });
	});
});

beforeAll(() => mkdirSync(join(FAKE_HOME, ".config"), { recursive: true }));
