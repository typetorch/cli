/** Soft shutdown orders (kernel 0.5.12, softshutdown.ts): the signed string shared with the kernel, the permission rule, the fleet picture. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs, UsageError } from "../src/args";
import { kernelFlags, kernelSoftShutdown } from "../src/commands/kernel";
import { loadProject } from "../src/config";
import { Settings, useSettings } from "../src/env";
import { newKeyFile, writeKeyFile } from "../src/keyfiles";
import { setOutputMode } from "../src/log";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedInteraction } from "../src/interact";
import { canonicalSoftString, parseSigningKey, signSoftDual, TEST_VECTOR_FALLBACK_SEED, TEST_VECTOR_MAIN_SEED, TEST_VECTOR_PUBLIC_KEYS, verifyCanonicalStrict } from "../src/signing";
import { deploySoftDecision, fleetPicture, lastKernelPublish, SOFT_LOG, sendSoftShutdown, softOrder, versionBelow } from "../src/softshutdown";
import type { ServerRow } from "../src/fleet";

const signer = { main: parseSigningKey(TEST_VECTOR_MAIN_SEED), fallback: parseSigningKey(TEST_VECTOR_FALLBACK_SEED) };
const vector = { pl: 42, pv: 8, by: 1, t: 1759580200000, n: "softsmoke0001" };

describe("signed string (shared with kernel Signing.softCanonical)", () => {
	test("tt1ss \\n pl \\n pv \\n by \\n t \\n n", () => {
		expect(canonicalSoftString(vector)).toBe("tt1ss\n42\n8\n1\n1759580200000\nsoftsmoke0001");
	});
	test("the kernel's smoke vector SS1 (kernel scripts/smoke-signatures.json) is exactly what the CLI signs", () => {
		const sigs = signSoftDual(signer, vector);
		expect(sigs.sig).toBe("kAM+weekGEd7GmV5DpkwkQtQtaC9HfjtSt8pQ3cKKal/wywuTgXaGFcuh1Pj85C1MiZhqd/7RQ+v9OrC8i3iDw==");
		expect(sigs.sigF).toBe("rYFDJ7UtYhBiK4x18PEVEDpWCjdmj+06cg7xKnQ7yJ/9iZz4HIxKnc8RqYC3xDUU7fqHge9jadYYU0vYIQNKBA==");
		const trust = { assetLoaded: true, publicKeys: [TEST_VECTOR_PUBLIC_KEYS[0]], revokedKeys: [], fallbackPublicKey: TEST_VECTOR_PUBLIC_KEYS[1] };
		expect(verifyCanonicalStrict(trust, canonicalSoftString(vector), sigs)).toBe("sig");
		expect(verifyCanonicalStrict(trust, canonicalSoftString({ ...vector, pv: 9 }), sigs)).toBeUndefined();
	});
	test("bad fields are refused", () => {
		expect(() => canonicalSoftString({ ...vector, n: "short" })).toThrow();
		expect(() => canonicalSoftString({ ...vector, n: "has space1" })).toThrow();
		expect(() => canonicalSoftString({ ...vector, pv: 1.5 })).toThrow();
		expect(() => softOrder({ ...vector, pv: 0 })).toThrow();
		expect(() => softOrder({ ...vector, pl: 0 })).toThrow();
	});
	test("the order has no numeric `a` (kernels before 0.5.12 never take it for a deploy)", () => {
		const order = softOrder(vector, signer);
		expect(order.k).toBe("ss");
		expect("a" in order).toBe(false);
		expect(Buffer.byteLength(JSON.stringify(order))).toBeLessThan(1024);
	});
});

describe("permission: never by default", () => {
	const base = { flag: false, dryRun: false, kernelVersion: "0.5.12", published: true, json: false, devServer: false };
	test("no flag, no terminal: not sent, never asked", async () => {
		const io = scriptedInteraction({ interactive: false });
		const decision = await deploySoftDecision({ ...base, io });
		expect(decision.send).toBe(false);
		expect(io.asked).toHaveLength(0);
	});
	test("a terminal: asked y/N; anything but y is no", async () => {
		for (const [answer, send] of [["y", true], ["", false], ["n", false], ["yes", true], ["sure", false]] as const) {
			const io = scriptedInteraction({ answers: [answer] });
			expect((await deploySoftDecision({ ...base, io })).send).toBe(send);
			expect(io.asked).toHaveLength(1);
		}
	});
	test("--soft-shutdown sends without asking", async () => {
		const io = scriptedInteraction({ interactive: false });
		expect(await deploySoftDecision({ ...base, flag: true, io })).toEqual({ send: true, why: "--soft-shutdown" });
	});
	test("--json without the flag: not asked", async () => {
		const io = scriptedInteraction({ answers: ["y"] });
		expect((await deploySoftDecision({ ...base, json: true, io })).send).toBe(false);
		expect(io.asked).toHaveLength(0);
	});
	test("a dry run, a publish without a version, an older kernel, the dev-server: never, even with the flag", async () => {
		const io = scriptedInteraction({ answers: ["y"] });
		expect((await deploySoftDecision({ ...base, flag: true, dryRun: true, io })).send).toBe(false);
		expect((await deploySoftDecision({ ...base, flag: true, published: false, io })).send).toBe(false);
		expect((await deploySoftDecision({ ...base, flag: true, kernelVersion: "0.5.10", io })).send).toBe(false);
		expect((await deploySoftDecision({ ...base, flag: true, devServer: true, io })).send).toBe(false);
		expect(io.asked).toHaveLength(0);
	});
});

describe("sending", () => {
	test("signed, on TypeTorch/deploy, logged", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-soft-"));
		const sent: { universeId: number; topic: string; text: string }[] = [];
		const order = await sendSoftShutdown({ universeId: 77, placeId: 42, placeVersion: 8, by: 1, signer, stateDir: dir, reason: "--soft-shutdown", kernelVersion: "0.5.12" }, { publish: async (universeId, topic, text) => void sent.push({ universeId, topic, text }), now: () => 1759580200000, nonce: () => "softsmoke0001" });
		expect(sent).toHaveLength(1);
		expect(sent[0].topic).toBe("TypeTorch/deploy");
		expect(sent[0].universeId).toBe(77);
		const message = JSON.parse(sent[0].text);
		expect(message).toEqual({ k: "ss", pl: 42, pv: 8, by: 1, t: 1759580200000, n: "softsmoke0001", sig: order.sig, sigF: order.sigF });
		expect(order.sig).toBe(signSoftDual(signer, vector).sig);
		const log = readFileSync(join(dir, SOFT_LOG), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(log[0]).toMatchObject({ event: "soft-shutdown-sent", placeVersion: 8, by: 1, n: "softsmoke0001" });
		expect(JSON.stringify(log)).not.toContain(order.sig!); // the log keeps no signatures
	});
	test("a failed publish throws and logs nothing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-soft-"));
		await expect(sendSoftShutdown({ universeId: 1, placeId: 3, placeVersion: 2, by: 1, signer, stateDir: dir, reason: "x" }, { publish: async () => { throw new Error("403"); } })).rejects.toThrow("403");
		expect(() => readFileSync(join(dir, SOFT_LOG))).toThrow();
	});
	test("the last kernel deploy's place version and kernel", () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-soft-"));
		writeFileSync(join(dir, "kernel-deploys.jsonl"), [{ event: "kernel-published", placeVersionAfter: 5, kernelVersion: "0.5.10" }, { event: "kernel-failed" }, { event: "kernel-published", placeVersionAfter: 9, kernelVersion: "0.5.12" }, { event: "kernel-publishing" }].map((r) => JSON.stringify(r)).join("\n") + "\n{torn");
		expect(lastKernelPublish(dir)).toMatchObject({ placeVersion: 9, kernelVersion: "0.5.12" });
		expect(lastKernelPublish(mkdtempSync(join(tmpdir(), "tt-soft-")))).toBeUndefined();
	});
});

describe("fleet picture", () => {
	test("who moves, who can't, who is skipped", () => {
		const row = (jobId: string, serverType: string, kernelVersion: string, players: number): ServerRow => ({ jobId, serverType, kernelVersion, players, accessCode: false, experiment: false });
		const p = fleetPicture([row("a", "public", "0.5.12", 10), row("b", "public", "0.5.10", 4), row("c", "reserved", "0.5.12", 2), row("d", "public", "0.5.13", 7), row("e", "private", "0.5.12", 1)], "0.5.13");
		expect(p).toEqual({ willMove: 1, cannot: 1, skipped: 2, current: 1, players: { willMove: 10, cannot: 4, skipped: 3 } });
	});
	test("versions", () => {
		expect(versionBelow("0.5.10", "0.5.12")).toBe(true);
		expect(versionBelow("0.5.12", "0.5.12")).toBe(false);
		expect(versionBelow("0.10.0", "0.5.12")).toBe(false);
		expect(versionBelow("0.5.12-next.0", "0.5.12")).toBe(false);
	});
});

describe("typetorch kernel soft-shutdown", () => {
	afterEach(() => {
		useSettings(undefined);
		setOutputMode({ json: false, verbose: false });
	});
	function setup(kernelVersion = "0.5.12") {
		const keys = mkdtempSync(join(tmpdir(), "tt-soft-keys-"));
		const main = newKeyFile("main", 42);
		const fallback = newKeyFile("fallback", 42);
		const paths = { main: join(keys, "42.key"), fallback: join(keys, "42.fallback.key") };
		writeKeyFile(paths.main, main);
		writeKeyFile(paths.fallback, fallback);
		const root = mkdtempSync(join(tmpdir(), "tt-soft-game-"));
		writeFileSync(join(root, "typetorch.json"), JSON.stringify({ project: "game", universeId: 42, placeId: 2, creator: { groupId: 3 }, channels: { prod: "prod" }, members: { "12345": "owner" }, signingPublicKeys: [main.publicKey], fallbackPublicKey: fallback.publicKey, keyAssetId: 555, approval: "none" }));
		useSettings(new Settings({ startDir: root, env: {} }));
		const proj = loadProject(undefined, root);
		const state = join(root, ".typetorch");
		mkdirSync(state, { recursive: true });
		writeFileSync(join(state, "kernel-deploys.jsonl"), JSON.stringify({ event: "kernel-published", placeVersionAfter: 31, kernelVersion }) + "\n");
		const published: { topic: string; message: any }[] = [];
		const oc = { publishMessage: async (_u: number, topic: string, m: string) => void published.push({ topic, message: JSON.parse(m) }) };
		const trust = { assetLoaded: true, publicKeys: [main.publicKey], revokedKeys: [] as string[], fallbackPublicKey: fallback.publicKey };
		const run = (argv: string[], deps: Parameters<typeof kernelSoftShutdown>[1]) => kernelSoftShutdown(parseArgs(["soft-shutdown", ...argv, "--config", proj.configPath, "--key-file", paths.main, "--fallback-key-file", paths.fallback], kernelFlags), { oc, ...deps });
		return { published, trust, run, state };
	}
	const quiet = async <T>(fn: () => Promise<T>) => {
		const original = { log: console.log, error: console.error };
		console.log = () => {};
		console.error = () => {};
		try {
			return await fn();
		} finally {
			console.log = original.log;
			console.error = original.error;
		}
	};
	test("without a terminal it needs --yes; nothing is sent", async () => {
		const { published, run } = setup();
		await expect(quiet(() => run([], { io: scriptedInteraction({ interactive: false }) }))).rejects.toThrow(UsageError);
		expect(published).toHaveLength(0);
	});
	test("a terminal: y/N; no sends nothing", async () => {
		const { published, run } = setup();
		await quiet(() => run([], { io: scriptedInteraction({ answers: ["n"] }) }));
		expect(published).toHaveLength(0);
	});
	test("y: one signed order for the last kernel deploy's place version, by the owner", async () => {
		const { published, run, trust, state } = setup();
		await quiet(() => run([], { io: scriptedInteraction({ answers: ["y"] }), now: () => 1759580200000 }));
		expect(published).toHaveLength(1);
		const m = published[0].message;
		expect(published[0].topic).toBe("TypeTorch/deploy");
		expect(m).toMatchObject({ k: "ss", pl: 2, pv: 31, by: 12345, t: 1759580200000 });
		expect(verifyCanonicalStrict(trust, canonicalSoftString(m), m)).toBe("sig");
		expect(verifyCanonicalStrict({ ...trust, assetLoaded: false }, canonicalSoftString(m), m)).toBe("sigF");
		expect(readFileSync(join(state, SOFT_LOG), "utf8")).toContain(m.n);
	});
	test("--yes without a terminal sends; --place-version overrides", async () => {
		const { published, run } = setup();
		await quiet(() => run(["--yes", "--place-version", "40"], { io: scriptedInteraction({ interactive: false }) }));
		expect(published[0].message.pv).toBe(40);
	});
	test("--dry-run sends nothing", async () => {
		const { published, run } = setup();
		await quiet(() => run(["--dry-run"], { io: scriptedInteraction({ interactive: false }) }));
		expect(published).toHaveLength(0);
	});
	test("a place version whose recorded kernel predates soft shutdown is refused", async () => {
		const { published, run } = setup("0.5.10");
		await expect(quiet(() => run(["--yes"], { io: scriptedInteraction({ interactive: false }) }))).rejects.toThrow(/0\.5\.12/);
		expect(published).toHaveLength(0);
	});
});
