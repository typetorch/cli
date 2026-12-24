import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { parseArgs } from "../src/args";
import { twinCommand, twinFlags } from "../src/commands/twin";
import { validateConfig, type Project } from "../src/config";
import { Settings, useSettings } from "../src/env";
import type { GameServer, GameServers, GameServerTask, PlaceRef } from "../src/gameservers";
import { setOutputMode } from "../src/log";
import { canonicalTwinString, parseSigningKey, signTwinDual, TEST_VECTOR_FALLBACK_SEED, TEST_VECTOR_MAIN_SEED, TEST_VECTOR_PUBLIC_KEYS, verifyCanonical, type TwinFields } from "../src/signing";
import { captureServer, keepAlive, parseSnapshot, restoreOnServer, signCapture, signRestore, TASK_DATA_CHARS, TWIN_CHUNK, TWIN_TICKET_SECONDS, TwinError, type Snapshot } from "../src/twin";

afterEach(() => {
	useSettings(undefined);
	setOutputMode({ json: false, verbose: false });
	process.exitCode = 0;
});

const signer = { main: parseSigningKey(TEST_VECTOR_MAIN_SEED), fallback: parseSigningKey(TEST_VECTOR_FALLBACK_SEED) };
const place: PlaceRef = { universeId: 42, placeId: 7 };
const NOW = 1_766_600_000_000;

/** A TTW1 container like the kernel's Twin.encode: mark, u32le header length, header JSON, the parts. */
function container(meta: Record<string, unknown>, parts: { name: string; data: Buffer }[], notes: string[] = []): Buffer {
	const header = Buffer.from(JSON.stringify({ v: 1, meta, parts: parts.map((p) => ({ name: p.name, size: p.data.length, raw: p.data.length })), notes }), "utf8");
	const length = Buffer.alloc(4);
	length.writeUInt32LE(header.length);
	return Buffer.concat([Buffer.from("TTW1", "latin1"), length, header, ...parts.map((p) => p.data)]);
}

const META = { jobId: "source-job-0042", placeId: 7, placeVersion: 9, serverType: "TEAM_TEST", kernel: "0.5.13", branch: "prod", generation: "g7", artifactId: "aaaaaaa-111111", assetId: "111111", players: 2, hooks: 1 };

// Tickets ------------------------------------------------------------------------------------------------------------

describe("twin tickets", () => {
	test("reproduce the kernel's twin vectors (scripts/test-signing.luau) byte for byte", () => {
		const capture: TwinFields = { o: "capture", j: "5f0c1a2b-0000-4000-8000-000000000001", a: 0, h: "", l: 0, x: 1766600000, n: "c0ffee0011223344" };
		expect(canonicalTwinString(capture)).toBe("tt1twin\ncapture\n5f0c1a2b-0000-4000-8000-000000000001\n0\n\n0\n1766600000\nc0ffee0011223344");
		expect(signTwinDual(signer, capture)).toEqual({
			sig: "WIJYtCoCI5INyOrWB/ge9GGeOHy6Ch1HqdEVlu1A6q4XEbHMS2c5G0oxNkTr8laX+ujJq70WuqN5APwm7x0jAQ==",
			sigF: "enR/ulffQee4j7CgQqsB6RpdD+sjCiPCTGyBWHK7Zccy3H2/t3yggnHEtMxnDVuLYG0ruaSLBdVdfyByFC64AA==",
		});
		const restore: TwinFields = { o: "restore", j: "5f0c1a2b-0000-4000-8000-000000000002", a: 134192491895548, h: "ab".repeat(32), l: 4096, x: 1766600000, n: "feedface55667788" };
		expect(signTwinDual(signer, restore)).toEqual({
			sig: "PDhnNXUcgHCZjl5DF2w1cvxkM367PP2nMdk4ZfjKUzYDzMpmjiHoXm8UCKRRPiauGJc7Xe5dC1ZnHMQIfmvfDQ==",
			sigF: "7W1fouQMz+/zfRg1xx1OcxZGog91JwbUqFURAtyL9K1W8EbVkJffngZy9Bqr2NW+rdfdiP2TeAzWSJxylJaoDg==",
		});
	});

	test("refuse fields the kernel would refuse", () => {
		const base: TwinFields = { o: "capture", j: "job-0001", a: 0, h: "", l: 0, x: 1766600000, n: "nonce-0001" };
		expect(() => canonicalTwinString({ ...base, a: 5 })).toThrow("names no build");
		expect(() => canonicalTwinString({ ...base, h: "ab".repeat(32) })).toThrow("names no build");
		expect(() => canonicalTwinString({ ...base, n: "short" })).toThrow("8-64");
		expect(() => canonicalTwinString({ ...base, n: "has space in it" })).toThrow("8-64");
		expect(() => canonicalTwinString({ ...base, j: "job\nother" })).toThrow("not a JobId");
		expect(() => canonicalTwinString({ ...base, o: "wipe" as "capture" })).toThrow("unknown twin order");
		const restore: TwinFields = { ...base, o: "restore", a: 1, h: "ab".repeat(32), l: 4 };
		expect(() => canonicalTwinString(restore)).not.toThrow();
		expect(() => canonicalTwinString({ ...restore, a: 0 })).toThrow("needs a build");
		expect(() => canonicalTwinString({ ...restore, h: "AB".repeat(32) })).toThrow("needs a build");
		expect(() => canonicalTwinString({ ...restore, l: 0 })).toThrow("needs a build");
	});

	test("signCapture / signRestore expire 14 minutes ahead and bind the snapshot", () => {
		const ticket = signCapture(signer, "job-0001", "nonce-0001", NOW);
		expect(ticket.x).toBe(NOW / 1000 + TWIN_TICKET_SECONDS);
		expect(TWIN_TICKET_SECONDS).toBeLessThanOrEqual(15 * 60);
		expect(verifyCanonical(TEST_VECTOR_PUBLIC_KEYS[0]!, canonicalTwinString(ticket), ticket.sig)).toBe(true);
		expect(verifyCanonical(TEST_VECTOR_PUBLIC_KEYS[1]!, canonicalTwinString(ticket), ticket.sigF)).toBe(true);
		const snapshot = parseSnapshot(container(META, [{ name: "persist:rounds", data: Buffer.from("abc") }]));
		const restore = signRestore(signer, "twin-job-01", snapshot, "nonce-0002", NOW);
		expect(restore).toMatchObject({ o: "restore", j: "twin-job-01", a: 111111, h: snapshot.hash, l: snapshot.base64.length });
		const noBuild = parseSnapshot(container({ ...META, assetId: undefined }, []));
		expect(() => signRestore(signer, "twin-job-01", noBuild, "nonce-0002", NOW)).toThrow("names no build");
	});
});

// Snapshot container ----------------------------------------------------------------------------------------------------

describe("parseSnapshot", () => {
	test("reads the kernel smoke fixture (scripts/smoke-signatures.json TWIN) with the same hash", () => {
		const base64 = "VFRXMdMAAAB7InYiOjEsIm1ldGEiOnsiam9iSWQiOiJzb3VyY2Utam9iLTAwNDIifSwicGFydHMiOlt7Im5hbWUiOiJwZXJzaXN0OnJvdW5kcyIsInNpemUiOjgsInJhdyI6Nn0seyJuYW1lIjoiaG9vazpNb2JzIiwic2l6ZSI6OCwicmF3Ijo2fSx7Im5hbWUiOiJwZXJzaXN0OnJlbW90ZUNsYXVkZSIsInNpemUiOjgsInJhdyI6Nn1dLCJub3RlcyI6WyJmcm9tIHRoZSBmaXh0dXJlIl19WjpWQUw6cjFaOlZBTDptMVo6VkFMOngx";
		const snapshot = parseSnapshot(Buffer.from(base64, "base64"));
		expect(snapshot.hash).toBe("0fd6c1da47317135f20e925e40d9afe90d58a2ec0055281bd185b6162d029992");
		expect(snapshot.base64.length).toBe(324);
		expect(snapshot.header.meta.jobId).toBe("source-job-0042");
		expect(snapshot.header.parts.map((p) => p.name)).toEqual(["persist:rounds", "hook:Mobs", "persist:remoteClaude"]);
		expect(snapshot.header.notes).toEqual(["from the fixture"]);
	});

	test("refuses what isn't a whole TTW1 container", () => {
		const good = container(META, [{ name: "a", data: Buffer.from("12345") }]);
		expect(() => parseSnapshot(good)).not.toThrow();
		expect(() => parseSnapshot(Buffer.concat([Buffer.from("XXXX"), good.subarray(4)]))).toThrow("no TTW1 mark");
		expect(() => parseSnapshot(good.subarray(0, 6))).toThrow("no TTW1 mark");
		expect(() => parseSnapshot(good.subarray(0, 20))).toThrow("cut short");
		expect(() => parseSnapshot(good.subarray(0, good.length - 1))).toThrow("don't add up");
		expect(() => parseSnapshot(Buffer.concat([good, Buffer.from("!")]))).toThrow("don't add up");
		const length = Buffer.alloc(4);
		length.writeUInt32LE(5);
		expect(() => parseSnapshot(Buffer.concat([Buffer.from("TTW1"), length, Buffer.from("{nope")]))).toThrow("not JSON");
		const header = Buffer.from(JSON.stringify({ v: 1, meta: {}, parts: [{ name: "a", size: -1 }] }));
		length.writeUInt32LE(header.length);
		expect(() => parseSnapshot(Buffer.concat([Buffer.from("TTW1"), length, header]))).toThrow("malformed");
	});
});

// A fake kernel behind a fake Game Server API ------------------------------------------------------------------------

interface FakeKernel {
	twin: boolean;
	/** The capture's container (what twinCapture snapshots). */
	source: Buffer;
	/** What twinRead hands out per call (the kernel's chunk). */
	readChunk: number;
	/** Corrupts what twinRead hands out. */
	corrupt?: boolean;
	/** What the restore answers. */
	hooks: Record<string, { ok: boolean; error?: string }>;
	upload: string;
	begun?: TwinFields;
	used: Set<string>;
	scripts: string[];
	stopped: string[];
	started: (number | undefined)[];
}

function config(script: string): Record<string, any> {
	const start = script.indexOf("[==[");
	const end = script.indexOf("]==]");
	return JSON.parse(script.slice(start + 4, end));
}

/** The kernel's ticket check (Twin.luau + Signing.verifyTwin), against the test vector keys. */
function verifyTicket(kernel: FakeKernel, ticket: TwinFields & { sig: string; sigF: string }, order: string, jobId: string): string | undefined {
	if (ticket.o !== order) return "wrong order";
	if (ticket.j !== jobId) return "ticket is for another server";
	if (ticket.x * 1000 < NOW) return "ticket expired";
	if (kernel.used.has(ticket.n)) return "nonce already used";
	let text: string;
	try {
		text = canonicalTwinString(ticket);
	} catch (error) {
		return (error as Error).message;
	}
	if (!verifyCanonical(TEST_VECTOR_PUBLIC_KEYS[0]!, text, ticket.sig) && !verifyCanonical(TEST_VECTOR_PUBLIC_KEYS[1]!, text, ticket.sigF)) return "bad signature";
	kernel.used.add(ticket.n);
	return undefined;
}

function fakeServers(kernel: FakeKernel): GameServers {
	const base64 = () => kernel.source.toString("base64");
	const task = (results: unknown[]): GameServerTask => ({ taskId: `t${kernel.scripts.length}`, path: "", state: "COMPLETE", done: true, results });
	const fake = {
		async probe() {
			return { ok: true };
		},
		async runTask(server: Pick<GameServer, "jobId" | "place">, script: string): Promise<GameServerTask> {
			kernel.scripts.push(script);
			if (script === "return game.JobId") return task([server.jobId]);
			if (script.includes("--user")) return task([JSON.stringify({ tt: 1, ok: true, n: 1, v: [JSON.stringify("user ran")] })]);
			const cfg = config(script);
			const out: Record<string, unknown> = { jobId: server.jobId, kernel: kernel.twin ? "0.5.13" : "0.5.11" };
			if ("status" in cfg) {
				out.twin = kernel.twin ? 1 : null;
				out.status = { ok: true, generation: "g1", busy: false };
				return task([JSON.stringify(out)]);
			}
			if ("budget" in cfg) {
				if (!kernel.twin) {
					out.error = "the kernel has no twin (needs kernel 0.5.13+)";
					return task([JSON.stringify(out)]);
				}
				out.twin = 1;
				let offset: number;
				if (cfg.capture) {
					const body = JSON.parse(cfg.capture);
					const refused = verifyTicket(kernel, body.args.ticket, "capture", server.jobId);
					if (refused) {
						out.capture = { ok: false, error: refused };
						return task([JSON.stringify(out)]);
					}
					out.capture = { ok: true, capture: "cap-1", size: kernel.source.length, length: base64().length, parts: 1, notes: 0, hash: createHash("sha256").update(kernel.source).digest("hex") };
					offset = 0;
				} else {
					if (cfg.read.capture !== "cap-1") throw new Error("read of an unknown capture");
					offset = cfg.read.offset;
				}
				let text = base64();
				if (kernel.corrupt) text = text.replace(/[A-Z]/, "z");
				let data = "";
				while (data.length < cfg.budget) {
					const piece = text.slice(offset, offset + kernel.readChunk);
					data += piece;
					offset += piece.length;
					if (offset >= text.length) {
						out.done = true;
						break;
					}
				}
				out.data = data;
				out.next = offset;
				return task([JSON.stringify(out)]);
			}
			// The restore script.
			if (cfg.begin) {
				const body = JSON.parse(cfg.begin);
				const refused = verifyTicket(kernel, body.args.ticket, "restore", server.jobId);
				out.begin = refused ? { ok: false, error: refused } : { ok: true };
				if (refused) return task([JSON.stringify(out)]);
				kernel.begun = body.args.ticket;
				kernel.upload = "";
			}
			for (const put of cfg.puts as { offset: number; data: string }[]) {
				if (!kernel.begun) throw new Error("put before begin");
				if (put.data.length > TWIN_CHUNK) throw new Error("put over the chunk size");
				if (put.offset !== kernel.upload.length) {
					out.putError = `out of order (offset ${put.offset})`;
					return task([JSON.stringify(out)]);
				}
				kernel.upload += put.data;
			}
			if (cfg.restore) {
				const bytes = Buffer.from(kernel.upload, "base64");
				const hash = createHash("sha256").update(bytes).digest("hex");
				if (kernel.upload.length !== kernel.begun!.l || hash !== kernel.begun!.h) out.restore = { ok: false, error: "the snapshot doesn't match the ticket" };
				else out.restore = { ok: true, seconds: 0.5, generation: "g2", persist: 3, parts: 2, notes: 0, hooks: kernel.hooks, artifact: JSON.parse(cfg.restore).args.artifactId };
			}
			return task([JSON.stringify(out)]);
		},
		async taskLogs() {
			return [{ severity: 1, message: "hello from the twin" }];
		},
		async withServer<T>(_place: PlaceRef, version: number | undefined, fn: (server: GameServer) => Promise<T>): Promise<T> {
			kernel.started.push(version);
			const server: GameServer = { jobId: "twin-job-01", path: "", status: "ACTIVE", serverType: "TEAM_TEST", placeVersion: version, place };
			try {
				return await fn(server);
			} finally {
				kernel.stopped.push(server.jobId);
			}
		},
	};
	return fake as unknown as GameServers;
}

function fakeKernel(source: Buffer, patch: Partial<FakeKernel> = {}): FakeKernel {
	return { twin: true, source, readChunk: 200_000, hooks: { Mobs: { ok: true } }, upload: "", used: new Set(), scripts: [], stopped: [], started: [], ...patch };
}

const small = () => container(META, [{ name: "persist:rounds", data: Buffer.from("rounds") }, { name: "hook:Mobs", data: Buffer.from("mobs") }], ["persist:apiToken: <redacted>"]);
/** Over TASK_DATA_CHARS as base64 (random bytes: incompressible, so the size is real). */
const big = () => container(META, [{ name: "hook:World", data: randomBytes(5 * 1024 * 1024) }]);

describe("captureServer", () => {
	test("captures with a signed ticket and reads back a small snapshot in one task", async () => {
		const kernel = fakeKernel(small());
		const report = await captureServer(fakeServers(kernel), place, "source-job-0042", signer, { nonce: "nonce-cap-01", now: NOW });
		expect(report.tasks).toBe(1);
		expect(report.snapshot.bytes.equals(kernel.source)).toBe(true);
		expect(report.kernel).toBe("0.5.13");
		expect(kernel.used.has("nonce-cap-01")).toBe(true);
	});

	test("reads a snapshot over the task budget across several tasks", async () => {
		const kernel = fakeKernel(big());
		const length = kernel.source.toString("base64").length;
		expect(length).toBeGreaterThan(2 * TASK_DATA_CHARS);
		const report = await captureServer(fakeServers(kernel), place, "source-job-0042", signer, { nonce: "nonce-cap-02", now: NOW });
		expect(report.tasks).toBeGreaterThanOrEqual(2);
		expect(report.tasks).toBeLessThanOrEqual(Math.ceil(length / TASK_DATA_CHARS));
		expect(report.snapshot.bytes.equals(kernel.source)).toBe(true);
	});

	test("stops on a kernel without twin, a refused ticket and a hash mismatch", async () => {
		await expect(captureServer(fakeServers(fakeKernel(small(), { twin: false })), place, "source-job-0042", signer, { now: NOW })).rejects.toThrow("kernel 0.5.11");
		const kernel = fakeKernel(small());
		kernel.used.add("nonce-reused");
		await expect(captureServer(fakeServers(kernel), place, "source-job-0042", signer, { nonce: "nonce-reused", now: NOW })).rejects.toThrow("refused the capture: nonce already used");
		await expect(captureServer(fakeServers(fakeKernel(small())), place, "source-job-0042", signer, { now: NOW - 20 * 60_000 })).rejects.toThrow("ticket expired");
		await expect(captureServer(fakeServers(fakeKernel(small(), { corrupt: true })), place, "source-job-0042", signer, { now: NOW })).rejects.toThrow(TwinError);
	});
});

describe("restoreOnServer", () => {
	const server: GameServer = { jobId: "twin-job-01", path: "", status: "ACTIVE", serverType: "TEAM_TEST", placeVersion: 9, place };

	test("uploads in order under a signed ticket and returns the hooks' answers", async () => {
		const kernel = fakeKernel(small());
		const snapshot = parseSnapshot(kernel.source);
		const report = await restoreOnServer(fakeServers(kernel), server, snapshot, signer, { nonce: "nonce-res-01", now: NOW });
		expect(report.restore).toMatchObject({ ok: true, generation: "g2", persist: 3, hooks: { Mobs: { ok: true } } });
		expect(report.tasks).toBe(2);
		expect(kernel.begun).toMatchObject({ o: "restore", j: "twin-job-01", a: 111111, h: snapshot.hash });
		expect(JSON.parse(config(kernel.scripts.at(-1)!).restore).args.artifactId).toBe("aaaaaaa-111111");
	});

	test("a big snapshot takes several upload tasks of at most 3 MiB, in 1 MiB puts", async () => {
		const kernel = fakeKernel(big());
		const snapshot = parseSnapshot(kernel.source);
		const report = await restoreOnServer(fakeServers(kernel), server, snapshot, signer, { nonce: "nonce-res-02", now: NOW });
		expect(report.restore.ok).toBe(true);
		expect(report.tasks).toBe(1 + Math.ceil(snapshot.base64.length / TASK_DATA_CHARS));
		expect(kernel.upload).toBe(snapshot.base64);
		const uploads = kernel.scripts.slice(1).map(config);
		expect(uploads.filter((c) => c.begin).length).toBe(1);
		expect(uploads.filter((c) => c.restore).length).toBe(1);
		for (const c of uploads) expect(c.puts.reduce((n: number, p: { data: string }) => n + p.data.length, 0)).toBeLessThanOrEqual(TASK_DATA_CHARS);
	});

	test("stops on a kernel without twin, a refused ticket, a snapshot without a build", async () => {
		const snapshot = parseSnapshot(small());
		await expect(restoreOnServer(fakeServers(fakeKernel(small(), { twin: false })), server, snapshot, signer, { now: NOW })).rejects.toThrow("has no twin");
		const kernel = fakeKernel(small());
		kernel.used.add("nonce-reused");
		await expect(restoreOnServer(fakeServers(kernel), server, snapshot, signer, { nonce: "nonce-reused", now: NOW })).rejects.toThrow("refused the restore ticket: nonce already used");
		await expect(restoreOnServer(fakeServers(fakeKernel(small())), { ...server, jobId: "other-job-0" }, snapshot, { main: parseSigningKey(randomBytes(32).toString("base64")), fallback: parseSigningKey(randomBytes(32).toString("base64")) }, { now: NOW })).rejects.toThrow("bad signature");
		const noBuild = parseSnapshot(container({ ...META, assetId: undefined }, []));
		await expect(restoreOnServer(fakeServers(fakeKernel(small())), server, noBuild, signer, { now: NOW })).rejects.toThrow("names no build");
	});

	test("reports a hook that failed (not thrown: the twin still runs)", async () => {
		const kernel = fakeKernel(small(), { hooks: { Mobs: { ok: false, error: "boom" } } });
		const report = await restoreOnServer(fakeServers(kernel), server, parseSnapshot(kernel.source), signer, { now: NOW });
		expect(report.restore.hooks).toEqual({ Mobs: { ok: false, error: "boom" } });
	});
});

describe("keepAlive", () => {
	test("pings once a minute and stops early when asked", async () => {
		const kernel = fakeKernel(small());
		const gs = fakeServers(kernel);
		const server = { jobId: "twin-job-01", path: "", status: "ACTIVE", serverType: "TEAM_TEST", place };
		const sleeps: number[] = [];
		expect(await keepAlive(gs, server, 3, { sleep: async (ms) => void sleeps.push(ms) })).toBe(3);
		expect(sleeps).toEqual([60_000, 60_000, 60_000]);
		let n = 0;
		expect(await keepAlive(gs, server, 10, { sleep: async () => {}, stop: () => ++n > 3 })).toBe(1);
	});
});

// The command ------------------------------------------------------------------------------------------------------------

function project(): Project {
	const root = mkdtempSync(join(tmpdir(), "tt-twin-"));
	const raw = { project: "game", universeId: 42, placeId: 7, creator: { groupId: 3 }, channels: { prod: "prod" }, approval: "none" };
	writeFileSync(join(root, "typetorch.json"), JSON.stringify(raw, null, "\t") + "\n");
	const { config, warnings } = validateConfig(raw);
	useSettings(new Settings({ startDir: root, env: {} }));
	return { root, configPath: join(root, "typetorch.json"), config: config!, warnings };
}

async function run(proj: Project, argv: string[], kernel: FakeKernel, sleep: (ms: number) => Promise<void> = async () => {}): Promise<unknown[]> {
	const printed: unknown[] = [];
	const origLog = console.log;
	const origErr = console.error;
	console.log = (text: string) => void printed.push(text);
	console.error = () => {};
	const cwd = process.cwd();
	process.chdir(proj.root);
	try {
		await twinCommand(parseArgs(argv, twinFlags), { gameServers: fakeServers(kernel), signer, sleep });
	} finally {
		console.log = origLog;
		console.error = origErr;
		process.chdir(cwd);
	}
	return printed;
}

describe("typetorch twin", () => {
	test("checks its arguments before touching anything", async () => {
		const proj = project();
		const kernel = fakeKernel(small());
		await expect(run(proj, [], kernel)).rejects.toThrow("<jobId>");
		await expect(run(proj, ["bad job"], kernel)).rejects.toThrow("not a JobId");
		await expect(run(proj, ["job-1", "--from-file", "x.ttw"], kernel)).rejects.toThrow("not both");
		await expect(run(proj, ["job-1", "--keep", "61"], kernel)).rejects.toThrow("--keep");
		await expect(run(proj, ["job-1", "--keep", "1.5"], kernel)).rejects.toThrow("--keep");
		await expect(run(proj, ["job-1", "--capture-only"], kernel)).rejects.toThrow("needs --save");
		await expect(run(proj, ["job-1", "--run", "nope.luau"], kernel)).rejects.toThrow("no file");
		writeFileSync(join(proj.root, "huge.luau"), "-".repeat(70 * 1024));
		await expect(run(proj, ["job-1", "--run", "huge.luau"], kernel)).rejects.toThrow("over 64 KB");
		expect(kernel.scripts).toEqual([]);
	});

	test("captures, restores, runs --run files, keeps it as a preview until idle, always stops, and writes no snapshot file", async () => {
		const proj = project();
		writeFileSync(join(proj.root, "check.luau"), "--user\nreturn 1");
		const kernel = fakeKernel(small());
		setOutputMode({ json: true, verbose: false });
		const previews = join(proj.root, ".typetorch", "previews.json");
		const seen: unknown[] = [];
		let sleeps = 0;
		// The keeper's minute: the first one finds the twin in previews.json; on the second an exec happened an hour ago (idle).
		const sleep = async () => {
			const records = JSON.parse(readFileSync(previews, "utf8"));
			seen.push(records[0]);
			if (++sleeps === 2) writeFileSync(previews, JSON.stringify([{ ...records[0], lastUsedAt: new Date(Date.now() - 3_600_000).toISOString() }]));
		};
		const printed = await run(proj, ["source-job-0042", "--run", "check.luau", "--keep", "2"], kernel, sleep);
		const out = JSON.parse(String(printed.at(-1)));
		expect(out.ok).toBe(true);
		expect(out.twin).toMatchObject({ jobId: "twin-job-01", restore: { ok: true } });
		expect(out.runs).toMatchObject([{ file: "check.luau", ok: true, state: "COMPLETE", returns: ["user ran"], output: [{ kind: "info", text: "hello from the twin" }] }]);
		expect(seen[0]).toMatchObject({ jobId: "twin-job-01", universeId: 42, placeId: 7, branch: "twin:prod", artifactId: "aaaaaaa-111111", assetId: 111111, keepMinutes: 2, owner: "cli" });
		expect(sleeps).toBe(2);
		expect(JSON.parse(readFileSync(previews, "utf8"))).toEqual([]);
		expect(out.notes).toEqual(["persist:apiToken: <redacted>"]);
		expect(kernel.started).toEqual([9]);
		expect(kernel.stopped).toEqual(["twin-job-01"]);
		expect(kernel.scripts.filter((s) => s === "return game.JobId").length).toBe(1);
		const temp = join(proj.root, ".typetorch", "twin");
		expect(existsSync(temp) ? readdirSync(temp) : []).toEqual([]);
	});

	test("`preview stop` (the record gone) ends the keep at once", async () => {
		const proj = project();
		const kernel = fakeKernel(small());
		const previews = join(proj.root, ".typetorch", "previews.json");
		let sleeps = 0;
		await run(proj, ["source-job-0042", "--keep", "30"], kernel, async () => {
			sleeps++;
			writeFileSync(previews, "[]");
		});
		expect(sleeps).toBe(1);
		expect(kernel.stopped).toEqual(["twin-job-01"]);
	});

	test("--capture-only --save writes a 0600 file (replacing an old one) and starts no server; --from-file restores it", async () => {
		const proj = project();
		const kernel = fakeKernel(small());
		const file = join(proj.root, "snap.ttw");
		writeFileSync(file, "an older, world-readable file", { mode: 0o644 });
		await run(proj, ["source-job-0042", "--capture-only", "--save", "snap.ttw"], kernel);
		expect(readFileSync(file).equals(kernel.source)).toBe(true);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(kernel.started).toEqual([]);
		await run(proj, ["--from-file", "snap.ttw"], kernel);
		expect(kernel.started).toEqual([9]);
		expect(kernel.stopped).toEqual(["twin-job-01"]);
		expect(process.exitCode).toBe(0);
	});

	test("a failed restore still stops the server, writes no snapshot file and exits 1", async () => {
		const proj = project();
		const kernel = fakeKernel(small());
		const fake = fakeServers(kernel);
		const runTask = fake.runTask.bind(fake);
		fake.runTask = async (server, script, timeout) => {
			const task = await runTask(server, script, timeout);
			if (script.includes("twinRestore")) {
				const out = JSON.parse(task.results[0] as string);
				out.restore = { ok: false, error: "swap failed" };
				task.results = [JSON.stringify(out)];
			}
			return task;
		};
		const cwd = process.cwd();
		process.chdir(proj.root);
		const origLog = console.log;
		console.log = () => {};
		try {
			await twinCommand(parseArgs(["source-job-0042"], twinFlags), { gameServers: fake, signer });
		} finally {
			console.log = origLog;
			process.chdir(cwd);
		}
		expect(process.exitCode).toBe(1);
		expect(kernel.stopped).toEqual(["twin-job-01"]);
		const temp = join(proj.root, ".typetorch", "twin");
		expect(existsSync(temp) ? readdirSync(temp) : []).toEqual([]);
	});

	test("a failed restore hook exits 1 (the twin is incomplete) and still stops the server", async () => {
		const proj = project();
		const kernel = fakeKernel(small(), { hooks: { Mobs: { ok: false, error: "boom" } } });
		setOutputMode({ json: true, verbose: false });
		const printed = await run(proj, ["source-job-0042"], kernel);
		const out = JSON.parse(String(printed.at(-1)));
		expect(out.ok).toBe(false);
		expect(out.twin.restore.hooks).toEqual({ Mobs: { ok: false, error: "boom" } });
		expect(process.exitCode).toBe(1);
		expect(kernel.stopped).toEqual(["twin-job-01"]);
	});

	test("refuses a snapshot of another place", async () => {
		const proj = project();
		writeFileSync(join(proj.root, "other.ttw"), container({ ...META, placeId: 8 }, []));
		await expect(run(proj, ["--from-file", "other.ttw"], fakeKernel(small()))).rejects.toThrow("of place 8");
	});
});
