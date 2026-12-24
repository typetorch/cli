import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args";
import type { GateClient, GateInput, GateRun } from "../src/cloudtest";
import { cloudGate, GATE_FLAGS, gateRelease, testCommand, testFlags, type GateRunOptions } from "../src/commands/test";
import { validateConfig, type Project } from "../src/config";
import { Settings, useSettings } from "../src/env";
import { GameServers, parseTask, probeReason, taskSucceeded, type Requester } from "../src/gameservers";
import { setOutputMode } from "../src/log";
import type { ApiResponse } from "../src/opencloud";
import { judgeRehearsal, parseRehearsal, prepareScript, rehearseScript, signTicket, TICKET_SECONDS } from "../src/rehearsal";
import { canonicalRehearsalString, parseSigningKey, TEST_VECTOR_FALLBACK_SEED, TEST_VECTOR_MAIN_SEED, TEST_VECTOR_PUBLIC_KEYS, verifyCanonical } from "../src/signing";

afterEach(() => {
	useSettings(undefined);
	setOutputMode({ json: false, verbose: false });
	process.exitCode = 0;
});

const place = { universeId: 42, placeId: 7 };
const SERVERS = "/game-runtime/v1/universes/42/places/7/game-servers";

type Call = { method: string; path: string; json?: unknown };
type Handler = (call: Call) => { status: number; body?: unknown; headers?: Record<string, string> } | undefined;

/** A fake Open Cloud: answers by the first handler that returns something; records every call. */
function fakeCloud(...handlers: Handler[]): Requester & { calls: Call[] } {
	const calls: Call[] = [];
	return {
		calls,
		async request(method, path, options = {}): Promise<ApiResponse> {
			const call = { method, path, json: options.json };
			calls.push(call);
			for (const handler of handlers) {
				const answer = handler(call);
				if (answer) {
					const text = answer.body === undefined ? "" : JSON.stringify(answer.body);
					return { status: answer.status, ok: answer.status >= 200 && answer.status < 300, body: answer.body, text, headers: new Headers(answer.headers ?? {}) };
				}
			}
			throw new Error(`unexpected ${method} ${path}`);
		},
	};
}

const noSleep = { sleep: async () => {}, createSpacingMs: 0, callSpacingMs: 0 };

const serverBody = (jobId = "job-1", version = 9) => ({ path: `universes/42/places/7/versions/${version}/game-servers/${jobId}`, serverType: "TEAM_TEST", status: "ACTIVE", placeVersion: version });
const taskBody = (id: string, state: string, results?: unknown[], error?: unknown) => ({
	path: `universes/42/places/7/game-servers/job-1/tasks/${id}`,
	state,
	createTime: "2026-12-24T00:00:00Z",
	updateTime: "2026-12-24T00:00:01Z",
	...(results ? { output: { results } } : {}),
	...(error ? { error } : {}),
});

describe("GameServers client", () => {
	test("probe: 200 is ok; 401/403/404 and network failures give a reason to fall back", async () => {
		const ok = new GameServers(fakeCloud(() => ({ status: 200, body: { gameServers: [] } })), noSleep);
		expect(await ok.probe(place)).toEqual({ ok: true });
		for (const [status, words] of [
			[401, "Roblox refused the key (401"],
			[403, "universe.place.luau-execution-session:read"],
			[404, "isn't available"],
		] as const) {
			const gs = new GameServers(fakeCloud(() => ({ status, body: { errors: [{ code: 0, message: "Invalid API Key" }] } })), noSleep);
			const probe = await gs.probe(place);
			expect(probe.ok).toBe(false);
			if (!probe.ok) {
				expect(probe.reason).toContain(words);
				expect(probe.status).toBe(status);
			}
		}
		const down = new GameServers({ request: async () => { throw new Error("socket hang up"); } }, noSleep);
		const probe = await down.probe(place);
		expect(probe.ok).toBe(false);
		if (!probe.ok) expect(probe.reason).toContain("didn't answer");
		expect(probeReason(401, '{"errors":[{"code":0,"message":"Invalid API Key"}]}')).toContain("Invalid API Key");
	});

	test("start: only TEAM_TEST, on the versioned path; the JobId is the path's last segment", async () => {
		const cloud = fakeCloud(({ method }) => (method === "POST" ? { status: 201, body: serverBody("abc-123") } : undefined));
		const server = await new GameServers(cloud, noSleep).start(place, 9);
		expect(cloud.calls[0]).toEqual({ method: "POST", path: `/game-runtime/v1/universes/42/places/7/versions/9/game-servers`, json: { serverType: "TEAM_TEST" } });
		expect(server.jobId).toBe("abc-123");
		expect(server.placeVersion).toBe(9);
	});

	test("runTask: a 404 while the server registers is retried; polls until the task finishes", async () => {
		let posts = 0;
		let gets = 0;
		const cloud = fakeCloud(({ method, path }) => {
			if (method === "POST" && path.endsWith("/tasks")) return ++posts === 1 ? { status: 404, body: {} } : { status: 201, body: taskBody("t1", "QUEUED") };
			if (method === "GET" && path.endsWith("/tasks/t1")) return ++gets < 2 ? { status: 200, body: taskBody("t1", "RUNNING") } : { status: 200, body: taskBody("t1", "COMPLETE", ['{"ok":true}']) };
			return undefined;
		});
		const task = await new GameServers(cloud, noSleep).runTask({ jobId: "job-1", place }, "return 1", 30);
		expect(cloud.calls.find((c) => c.method === "POST")?.json).toEqual({ script: "return 1", timeoutSeconds: 30 });
		expect(cloud.calls.filter((c) => c.method === "POST").every((c) => c.path === `${SERVERS}/job-1/tasks`)).toBe(true);
		expect(task.done).toBe(true);
		expect(taskSucceeded(task)).toBe(true);
		expect(task.results).toEqual(['{"ok":true}']);
	});

	test("task states: queued/running are not done; a failed or erroring task is not a success", () => {
		expect(parseTask(taskBody("t", "QUEUED")).done).toBe(false);
		expect(parseTask(taskBody("t", "RUNNING")).done).toBe(false);
		expect(taskSucceeded(parseTask(taskBody("t", "FAILED")))).toBe(false);
		expect(taskSucceeded(parseTask(taskBody("t", "COMPLETE", [], { code: "SCRIPT_ERROR", message: "boom" })))).toBe(false);
	});

	test("429: waits Retry-After seconds, then tries again", async () => {
		const waits: number[] = [];
		let n = 0;
		const cloud = fakeCloud(() => (++n === 1 ? { status: 429, body: {}, headers: { "retry-after": "7" } } : { status: 200, body: { gameServers: [serverBody()] } }));
		const gs = new GameServers(cloud, { createSpacingMs: 0, callSpacingMs: 0, sleep: async (ms) => void waits.push(ms) });
		const servers = await gs.list(place);
		expect(servers.map((s) => s.jobId)).toEqual(["job-1"]);
		expect(waits).toContain(7000);
	});

	test("logs: severity is a number, the timestamp an ISO string", async () => {
		const cloud = fakeCloud(() => ({ status: 200, body: { gameServerLogs: [{ messageTimestampMs: "2026-12-24T10:00:00Z", severity: 3, message: "boom" }] } }));
		const logs = await new GameServers(cloud, noSleep).taskLogs({ jobId: "job-1", place }, "t1");
		expect(logs).toEqual([{ at: "2026-12-24T10:00:00Z", severity: 3, message: "boom" }]);
		expect(cloud.calls[0].path).toBe(`${SERVERS}/job-1/tasks/t1/logs`);
	});

	test("withServer: the server is stopped (DELETE) after a throw, exactly once", async () => {
		const cloud = fakeCloud(({ method }) => (method === "POST" ? { status: 201, body: serverBody() } : method === "DELETE" ? { status: 200, body: {} } : undefined));
		const gs = new GameServers(cloud, noSleep);
		await expect(gs.withServer(place, 9, async () => { throw new Error("mid-run"); })).rejects.toThrow("mid-run");
		expect(cloud.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([`${SERVERS}/job-1`]);
	});

	test("stop: a 404 right after create is retried, and a later 404 means it is gone", async () => {
		let n = 0;
		const cloud = fakeCloud(({ method }) => (method === "DELETE" ? (++n < 3 ? { status: 404, body: {} } : { status: 200, body: {} }) : undefined));
		expect(await new GameServers(cloud, noSleep).stop({ jobId: "job-1", place })).toBe(true);
		expect(n).toBe(3);
	});
});

// The choice: rehearsal by default, the classic test when it can't start or with --classic-test ---------------------

const input: GateInput = { assetId: 222, artifactId: "bbb-222", branch: "prod", channel: "prod", requireChannel: "prod", seconds: 5, swap: true };
const from = { assetId: 111, artifactId: "aaa-111", from: "the live head of prod (#5)" };
/** The public test vector keys (never used for a real place). */
const signer = { main: parseSigningKey(TEST_VECTOR_MAIN_SEED), fallback: parseSigningKey(TEST_VECTOR_FALLBACK_SEED) };

/** A classic gate client that records whether it ran. */
function classicClient(): GateClient & { ran: number } {
	const client = {
		ran: 0,
		placeVersions: async () => [{ version: 9, published: true, hasPublishedField: true }],
		runLuau: async () => {
			client.ran++;
			return { state: "COMPLETE", results: [{ v: 1, events: [], warnings: [], output: [], errorCount: 0, warningCount: 0, generations: [], checks: [] }], path: "universes/42/places/7/versions/9/luau-execution-sessions/s/tasks/t" };
		},
	};
	return client as unknown as GateClient & { ran: number };
}

const passingRehearsal = (patch: Record<string, unknown> = {}) =>
	JSON.stringify({
		events: [],
		warnings: [],
		errorCount: 0,
		output: [],
		from: { artifactId: "aaa-111", assetId: 111, loaded: true },
		swap: { ok: true, seconds: 1.25, generation: "bbb-222#2" },
		persist: { ok: true, seen: "n" },
		stop: { ok: true, seconds: 0.2 },
		leaks: [],
		leakCount: 0,
		memory: { before: 600, afterSwap: 640, afterStop: 610 },
		seconds: 9,
		...patch,
	});

/** A Game Server API that starts job-1 and answers the prepare and rehearse tasks. */
function rehearsalCloud(prepare: unknown, rehearsal: string, options: { probe?: number; create?: number } = {}) {
	let task = 0;
	return fakeCloud(({ method, path }) => {
		if (method === "GET" && path.endsWith("/game-servers?maxPageSize=1")) return { status: options.probe ?? 200, body: options.probe && options.probe !== 200 ? { errors: [{ code: 0, message: "Invalid API Key" }] } : { gameServers: [] } };
		if (method === "POST" && path.endsWith("/game-servers")) return options.create && options.create !== 201 ? { status: options.create, body: { errors: [{ message: "nope" }] } } : { status: 201, body: serverBody() };
		if (method === "POST" && path.endsWith("/tasks")) return { status: 201, body: taskBody(`t${++task}`, "QUEUED") };
		if (method === "GET" && path.endsWith("/tasks/t1")) return { status: 200, body: taskBody("t1", "COMPLETE", [JSON.stringify(prepare)]) };
		if (method === "GET" && path.endsWith("/tasks/t2")) return { status: 200, body: taskBody("t2", "COMPLETE", [rehearsal]) };
		if (method === "GET" && path.includes("/logs")) return { status: 200, body: { gameServerLogs: [] } };
		if (method === "DELETE") return { status: 200, body: {} };
		return undefined;
	});
}

const hookPrepare = { hook: true, protocol: 2, kernel: "0.9.0", branch: "prod", assetId: 111, isStudio: false, privateServer: false, placeVersion: 9, jobId: "job-1" };

describe("cloudGate: rehearsal by default, classic fallback", () => {
	test("--classic-test runs only the classic test: the Game Server API is never called", async () => {
		const cloud = rehearsalCloud(hookPrepare, passingRehearsal());
		const classic = classicClient();
		const lines: string[] = [];
		const run = await cloudGate(classic, new GameServers(cloud, noSleep), place, input, { classicOnly: true, from, signer }, { onLine: (l) => lines.push(l) });
		expect(run.mode).toBe("classic");
		expect(run.classicWhy).toBe("--classic-test");
		expect(classic.ran).toBe(1);
		expect(cloud.calls).toHaveLength(0);
		expect(lines).toHaveLength(0);
	});

	test("an invalid key (401) falls back with one line saying why", async () => {
		const cloud = rehearsalCloud(hookPrepare, passingRehearsal(), { probe: 401 });
		const classic = classicClient();
		const lines: string[] = [];
		const run = await cloudGate(classic, new GameServers(cloud, noSleep), place, input, { classicOnly: false, from, signer }, { onLine: (l) => lines.push(l) });
		expect(run.mode).toBe("classic");
		expect(run.ok).toBe(true);
		expect(classic.ran).toBe(1);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("swap rehearsal not run: Roblox refused the key (401");
		expect(lines[0]).toContain("Invalid API Key");
		expect(cloud.calls.some((c) => c.method === "POST")).toBe(false);
	});

	test("403 (scopes) and 404 (feature unavailable) fall back too", async () => {
		for (const status of [403, 404]) {
			const classic = classicClient();
			const lines: string[] = [];
			const run = await cloudGate(classic, new GameServers(rehearsalCloud(hookPrepare, passingRehearsal(), { probe: status }), noSleep), place, input, { classicOnly: false, from, signer }, { onLine: (l) => lines.push(l) });
			expect(run.mode).toBe("classic");
			expect(lines[0]).toContain(`(${status}`);
		}
	});

	test("nothing to swap from (no live head): classic, with the reason", async () => {
		const classic = classicClient();
		const lines: string[] = [];
		const run = await cloudGate(classic, new GameServers(rehearsalCloud(hookPrepare, passingRehearsal()), noSleep), place, input, { classicOnly: false, noFrom: "prod has no live build to swap from" }, { onLine: (l) => lines.push(l) });
		expect(run.classicWhy).toBe("prod has no live build to swap from");
		expect(lines[0]).toContain("no live build");
	});

	test("no signing keys on this machine: classic, with the reason; no server is started", async () => {
		const cloud = rehearsalCloud(hookPrepare, passingRehearsal());
		const classic = classicClient();
		const lines: string[] = [];
		const run = await cloudGate(classic, new GameServers(cloud, noSleep), place, input, { classicOnly: false, from, noSigner: "this machine can't sign the rehearsal ticket (no key file)" }, { onLine: (l) => lines.push(l) });
		expect(run.mode).toBe("classic");
		expect(run.classicWhy).toContain("can't sign the rehearsal ticket");
		expect(lines[0]).toContain("can't sign");
		expect(cloud.calls.some((c) => c.method === "POST")).toBe(false);
	});

	test("the server can't be created (refused): classic; nothing to stop", async () => {
		const cloud = rehearsalCloud(hookPrepare, passingRehearsal(), { create: 403 });
		const classic = classicClient();
		const run = await cloudGate(classic, new GameServers(cloud, noSleep), place, input, { classicOnly: false, from, signer });
		expect(run.mode).toBe("classic");
		expect(run.classicWhy).toContain("couldn't start");
		expect(cloud.calls.some((c) => c.method === "DELETE")).toBe(false);
	});

	test("a kernel without the rehearsal hook: the server is stopped, then classic", async () => {
		const cloud = rehearsalCloud({ hook: false, kernel: "0.8.3" }, passingRehearsal());
		const classic = classicClient();
		const run = await cloudGate(classic, new GameServers(cloud, noSleep), place, input, { classicOnly: false, from, signer });
		expect(run.mode).toBe("classic");
		expect(run.classicWhy).toContain("kernel 0.8.3 has no rehearsal box");
		expect(cloud.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
	});

	test("a kernel that keeps the hook off, a kernel on another branch, or an unreadable prepare result: classic", async () => {
		for (const [prepare, words] of [
			[{ hook: false, off: true, kernel: "0.5.11" }, "keeps its rehearsal box off"],
			[{ ...hookPrepare, branch: "main" }, "runs main, not prod"],
			["not json", "not JSON"],
		] as const) {
			let task = 0;
			const cloud = fakeCloud(({ method, path }) => {
				if (method === "GET" && path.endsWith("?maxPageSize=1")) return { status: 200, body: {} };
				if (method === "POST" && path.endsWith("/game-servers")) return { status: 201, body: serverBody() };
				if (method === "POST" && path.endsWith("/tasks")) return { status: 201, body: taskBody(`t${++task}`, "QUEUED") };
				if (method === "GET" && path.endsWith("/tasks/t1")) return { status: 200, body: taskBody("t1", "COMPLETE", [typeof prepare === "string" ? prepare : JSON.stringify(prepare)]) };
				if (method === "DELETE") return { status: 200, body: {} };
				return undefined;
			});
			const classic = classicClient();
			const run = await cloudGate(classic, new GameServers(cloud, noSleep), place, input, { classicOnly: false, from, signer });
			expect(run.mode).toBe("classic");
			expect(run.classicWhy).toContain(words);
			expect(task).toBe(1);
			expect(cloud.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
		}
	});

	test("task results arrive JSON-encoded (live shape: a returned JSON string comes as a JSON string literal)", async () => {
		const cloud = rehearsalCloud("", "");
		const wrapped = fakeCloud(({ method, path }) => {
			if (method === "GET" && path.endsWith("/tasks/t1")) return { status: 200, body: taskBody("t1", "COMPLETE", [JSON.stringify(JSON.stringify(hookPrepare))]) };
			if (method === "GET" && path.endsWith("/tasks/t2")) return { status: 200, body: taskBody("t2", "COMPLETE", [JSON.stringify(passingRehearsal())]) };
			return undefined;
		});
		const both: Requester = { request: async (m, p, o) => ((await wrapped.request(m, p, o).catch(() => undefined)) ?? cloud.request(m, p, o)) };
		const run = await cloudGate(classicClient(), new GameServers(both, noSleep), place, input, { classicOnly: false, from, signer });
		expect(run.mode).toBe("rehearsal");
		expect(run.ok).toBe(true);
	});

	test("the kernel's stop deadline is the one judged", async () => {
		const cloud = rehearsalCloud({ ...hookPrepare, stopDeadline: 10 }, passingRehearsal({ stop: { ok: true, seconds: 7 } }));
		const run = await cloudGate(classicClient(), new GameServers(cloud, noSleep), place, input, { classicOnly: false, from, signer });
		expect(run.ok).toBe(true);
	});

	test("a passing rehearsal: real swap measured, persist checked, server stopped, no classic task", async () => {
		const cloud = rehearsalCloud(hookPrepare, passingRehearsal());
		const classic = classicClient();
		const run = await cloudGate(classic, new GameServers(cloud, noSleep), place, input, { classicOnly: false, from, signer });
		expect(run.mode).toBe("rehearsal");
		expect(run.ok).toBe(true);
		expect(run.rehearsal?.raw?.swap?.seconds).toBe(1.25);
		expect(run.rehearsal?.kernel).toBe("0.9.0");
		expect(run.placeVersion).toBe(9);
		expect(classic.ran).toBe(0);
		expect(cloud.calls.find((c) => c.method === "POST" && c.path.endsWith("/game-servers"))?.path).toBe("/game-runtime/v1/universes/42/places/7/versions/9/game-servers");
		expect(cloud.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([`${SERVERS}/job-1`]);
		// The rehearse task carries a ticket for this server's JobId and the two builds, valid for the kernel's keys.
		const script = String((cloud.calls.filter((c) => c.method === "POST" && c.path.endsWith("/tasks"))[1]?.json as { script?: string })?.script);
		const config = JSON.parse(script.match(/\[==\[(.*)\]==\]/s)![1]!);
		const ticket = JSON.parse(config.requests.begin).args.ticket;
		expect(ticket).toMatchObject({ j: "job-1", f: 111, t: 222 });
		expect(verifyCanonical(TEST_VECTOR_PUBLIC_KEYS[0]!, canonicalRehearsalString(ticket), ticket.sig)).toBe(true);
	});

	test("a failing rehearsal stays a failure: never replaced by a classic pass", async () => {
		const cloud = rehearsalCloud(hookPrepare, passingRehearsal({ persist: { ok: false, seen: "other" }, events: [{ p: "run", m: "CoinService.onStart: boom" }], errorCount: 1 }));
		const classic = classicClient();
		const run = await cloudGate(classic, new GameServers(cloud, noSleep), place, input, { classicOnly: false, from, signer });
		expect(run.mode).toBe("rehearsal");
		expect(run.ok).toBe(false);
		expect(run.verdict.problems.map((p) => p.phase).sort()).toEqual(["persist", "run"]);
		expect(classic.ran).toBe(0);
		expect(cloud.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
	});

	test("a rehearsal task that throws mid-run is a failure, and the server is still stopped", async () => {
		let task = 0;
		const cloud = fakeCloud(({ method, path }) => {
			if (method === "GET" && path.endsWith("?maxPageSize=1")) return { status: 200, body: {} };
			if (method === "POST" && path.endsWith("/game-servers")) return { status: 201, body: serverBody() };
			if (method === "POST" && path.endsWith("/tasks")) return ++task === 1 ? { status: 201, body: taskBody("t1", "QUEUED") } : { status: 500, body: { error: "internal" } };
			if (method === "GET" && path.endsWith("/tasks/t1")) return { status: 200, body: taskBody("t1", "COMPLETE", [JSON.stringify(hookPrepare)]) };
			if (method === "DELETE") return { status: 200, body: {} };
			return undefined;
		});
		const classic = classicClient();
		const run = await cloudGate(classic, new GameServers(cloud, noSleep), place, input, { classicOnly: false, from, signer });
		expect(run.mode).toBe("rehearsal");
		expect(run.ok).toBe(false);
		expect(run.verdict.problems[0].phase).toBe("task");
		expect(classic.ran).toBe(0);
		expect(cloud.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
	});
});

describe("Ctrl+C", () => {
	test("exitAfterCleanup runs the registered cleanups (the server stop) before it exits", async () => {
		const { exitAfterCleanup, onInterrupt } = await import("../src/progress");
		const order: string[] = [];
		const exit = process.exit;
		process.exit = ((code: number) => void order.push(`exit ${code}`)) as never;
		try {
			const off = onInterrupt(async () => {
				await new Promise((resolve) => setTimeout(resolve, 5));
				order.push("stop server");
			});
			await exitAfterCleanup(130).catch(() => {});
			off();
		} finally {
			process.exit = exit;
		}
		expect(order).toEqual(["stop server", "exit 130"]);
	});
});

describe("rehearsal verdict and scripts", () => {
	test("errors of the live build before the swap and after the stop are warnings; slow stops fail", () => {
		const raw = parseRehearsal([passingRehearsal({ events: [{ p: "baseline", m: "old build noise" }, { p: "after-stop", m: "late thread" }], errorCount: 2, stop: { ok: true, seconds: 7 } })]);
		const verdict = judgeRehearsal(raw, 5);
		expect(verdict.ok).toBe(false);
		expect(verdict.problems.map((p) => p.phase)).toEqual(["stop"]);
		expect(verdict.warnings.map((w) => w.phase).sort()).toEqual(["after-stop", "baseline"]);
	});

	test("the scripts embed their input as JSON only, and refuse a closing long bracket", () => {
		expect(prepareScript()).toContain('"hook":"TypeTorchRehearsal"');
		const ticket = signTicket(signer, "job-1", 111, 222, "nonce-0001", 1_766_600_000_000);
		const script = rehearseScript(input, from, "nonce-0001", ticket);
		expect(script).toContain('"nonce":"nonce-0001"');
		// Asset ids travel as strings (Roblox's JSONEncode may round 15-digit numbers); requests are prebuilt JSON text.
		expect(script).toContain('"to":{"assetId":"222","artifactId":"bbb-222"}');
		expect(script).toContain(JSON.stringify(JSON.stringify({ action: "swap", args: { assetId: "222", artifactId: "bbb-222" } })));
		expect(() => rehearseScript({ ...input, artifactId: "x]==]y" }, from, "nonce-0001", ticket)).toThrow();
	});

	test("the ticket binds the JobId, both builds, an expiry 14 min ahead and the nonce, signed with both keys", () => {
		const ticket = signTicket(signer, "job-1", 111, 222, "nonce-0001", 1_766_600_000_000);
		expect(ticket).toMatchObject({ j: "job-1", f: 111, t: 222, x: 1_766_600_000 + TICKET_SECONDS, n: "nonce-0001" });
		expect(TICKET_SECONDS).toBeLessThanOrEqual(15 * 60);
		const text = canonicalRehearsalString(ticket);
		expect(text).toBe(`tt1rehearsal\njob-1\n111\n222\n${1_766_600_000 + TICKET_SECONDS}\nnonce-0001`);
		expect(verifyCanonical(TEST_VECTOR_PUBLIC_KEYS[0]!, text, ticket.sig)).toBe(true);
		expect(verifyCanonical(TEST_VECTOR_PUBLIC_KEYS[1]!, text, ticket.sigF)).toBe(true);
		expect(verifyCanonical(TEST_VECTOR_PUBLIC_KEYS[0]!, canonicalRehearsalString({ ...ticket, t: 223 }), ticket.sig)).toBe(false);
		expect(() => signTicket(signer, "job\n1", 111, 222, "nonce-0001")).toThrow();
		expect(() => signTicket(signer, "job-1", 111, 222, "short")).toThrow();
	});

	test("the kernel rolling the candidate back during the run is a failure", () => {
		const raw = parseRehearsal([passingRehearsal({ ranAtEnd: "111" })]);
		expect(judgeRehearsal(raw, 5, 222).ok).toBe(false);
		expect(judgeRehearsal(raw, 5, 222).problems[0]!.message).toContain("rolled the candidate back");
		expect(judgeRehearsal(parseRehearsal([passingRehearsal({ ranAtEnd: "222" })]), 5, 222).ok).toBe(true);
	});
});

// The flag ---------------------------------------------------------------------------------------------------------

function project(): Project {
	const root = mkdtempSync(join(tmpdir(), "tt-rehearse-"));
	const raw = { project: "game", universeId: 42, placeId: 7, creator: { groupId: 3 }, channels: { prod: "prod" }, approval: "none" };
	writeFileSync(join(root, "typetorch.json"), JSON.stringify(raw, null, "\t") + "\n");
	const { config, warnings } = validateConfig(raw);
	useSettings(new Settings({ startDir: root, env: {} }));
	return { root, configPath: join(root, "typetorch.json"), config: config!, warnings };
}

const fakeRun = (gate: GateInput): GateRun => ({ ok: true, verdict: { ok: true, problems: [], warnings: [] }, input: gate, base: "latest published", seconds: 1, mode: "classic", classicWhy: "--classic-test" });

describe("--classic-test", () => {
	test("is a flag of test and of every releasing command (deploy, promote, rollback, approve share GATE_FLAGS)", () => {
		expect(testFlags["classic-test"]).toBe("boolean");
		expect(GATE_FLAGS["classic-test"]).toBe("boolean");
	});

	test("typetorch test --classic-test passes classicOnly; without it the rehearsal is the default", async () => {
		const proj = project();
		const seen: GateRunOptions[] = [];
		const runner = async (gate: GateInput, options: GateRunOptions) => (seen.push(options), fakeRun(gate));
		setOutputMode({ json: true, verbose: false });
		const origLog = console.log;
		console.log = () => {};
		const cwd = process.cwd();
		process.chdir(proj.root);
		try {
			await testCommand(parseArgs(["123456789", "--branch", "prod", "--classic-test"], testFlags), { runner });
			await testCommand(parseArgs(["123456789", "--branch", "prod"], testFlags), { runner });
		} finally {
			console.log = origLog;
			process.chdir(cwd);
		}
		expect(seen.map((s) => s.classicOnly)).toEqual([true, false]);
		expect(seen[1].noFrom).toContain("no live build");
	});

	test("gateRelease (deploy, promote, approve) honours classicTest", async () => {
		const proj = project();
		const seen: GateRunOptions[] = [];
		const runner = async (gate: GateInput, options: GateRunOptions) => (seen.push(options), fakeRun(gate));
		const origLog = console.log;
		console.log = () => {};
		try {
			await gateRelease({ proj, kind: "deploy", branch: "prod", branchChannel: "prod", artifact: { artifactId: "bbb-222", assetId: 222 }, test: true, classicTest: true, via: "deploy", deps: { runner } });
			await gateRelease({ proj, kind: "deploy", branch: "prod", branchChannel: "prod", artifact: { artifactId: "bbb-222", assetId: 222 }, test: true, via: "deploy", deps: { runner } });
		} finally {
			console.log = origLog;
		}
		expect(seen.map((s) => s.classicOnly)).toEqual([true, false]);
	});
});
