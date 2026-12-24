import { describe, expect, test } from "bun:test";
import { GameServers, parseTask, probeReason, taskSucceeded, type Requester } from "../src/gameservers";
import type { ApiResponse } from "../src/opencloud";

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

