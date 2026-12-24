/** `typetorch preview` (preview.ts, commands/preview.ts, the MCP preview tools) against a fake Game Server API. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Readable } from "node:stream";
import { parseArgs } from "../src/args";
import { previewCommand, previewFlags } from "../src/commands/preview";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfig, type Project } from "../src/config";
import { Settings, useSettings } from "../src/env";
import { GameServers, type Requester } from "../src/gameservers";
import type { ApiResponse } from "../src/opencloud";
import {
	execScript,
	idleExpired,
	INSPECT_SCRIPT,
	isCompileError,
	looksLikeExpression,
	needsMoreInput,
	parseExec,
	pickPreview,
	PreviewService,
	previewRefusal,
	readPreviews,
	renumber,
	type PreviewRecord,
} from "../src/preview";
import { generateSigningKey, parseSigningKey } from "../src/signing";
import { PREVIEW_TOOLS, stopMcpPreviews, usePreviewService } from "../src/commands/preview-mcp";

const SERVERS = "/game-runtime/v1/universes/42/places/7/game-servers";

function project(patch: Record<string, unknown> = { preview: { enabled: true } }): Project {
	const dir = mkdtempSync(join(tmpdir(), "tt-preview-"));
	const raw = { project: "game", universeId: 42, placeId: 7, creator: { groupId: 3 }, channels: { prod: "prod" }, approval: "none", ...patch };
	writeFileSync(join(dir, "typetorch.json"), JSON.stringify(raw));
	const { config, errors, warnings } = validateConfig(raw);
	if (!config) throw new Error(errors.join("; "));
	useSettings(new Settings({ startDir: dir, env: {} }));
	return { root: dir, configPath: join(dir, "typetorch.json"), config, warnings };
}

const VIEW = {
	active: { artifactId: "abc-1", branch: "prod", serverType: "reserved", rules: "prod" },
	placeVersion: 48,
	kernel: true,
	kernelCommit: "119adef",
	generations: [{ name: "g1", artifactId: "abc-1", branch: "prod", channel: "prod", assetId: 555 }],
	seq: 3,
};

type Call = { method: string; path: string; script?: string };
interface FakeOptions {
	view?: unknown;
	/** The exec task's answer for a script (the user code is in it). */
	exec?: (script: string) => { state?: string; result?: unknown; error?: { code: string; message: string }; logs?: { severity: number; message: string }[] };
	listed?: string[];
	/** Holds the inspect task until it resolves (a server still booting). */
	inspectGate?: Promise<void>;
	/** JobIds shaped like Roblox's (UUIDs: a rehearsal ticket needs one). */
	uuidJobs?: boolean;
	/** The swap task's answer; `viewAfter` is what inspect reports once it said "done". */
	swap?: (script: string) => unknown;
	viewAfter?: unknown;
}

/** A fake Game Server API: one server per POST, tasks answered at once by what the script is. */
function fakeGameServers(options: FakeOptions = {}) {
	const calls: Call[] = [];
	const running = new Set<string>(options.listed ?? []);
	const deleted = new Set<string>();
	const tasks = new Map<string, { logs: { severity: number; message: string }[] }>();
	let servers = 0;
	let taskCount = 0;
	let swapped = false;
	const reply = (status: number, body?: unknown): ApiResponse => ({ status, ok: status >= 200 && status < 300, body, text: body === undefined ? "" : JSON.stringify(body), headers: new Headers() });
	const requester: Requester = {
		async request(method, path, opts = {}) {
			const json = (opts as { json?: { script?: string } }).json;
			calls.push({ method, path, ...(json?.script ? { script: json.script } : {}) });
			if (method === "POST" && path === SERVERS) {
				const jobId = options.uuidJobs ? `0b0f6b8e-0000-4000-8000-${String(++servers).padStart(12, "0")}` : `job-${++servers}`;
				running.add(jobId);
				return reply(200, { path: `universes/42/places/7/versions/48/game-servers/${jobId}`, serverType: "TEAM_TEST", status: "ACTIVE", placeVersion: 48 });
			}
			if (method === "GET" && path.split("?")[0] === SERVERS) return reply(200, { gameServers: [...running].map((id) => ({ path: `x/game-servers/${id}`, serverType: "TEAM_TEST", status: "ACTIVE" })) });
			const task = /game-servers\/([^/]+)\/tasks$/.exec(path);
			if (method === "POST" && task) {
				const script = json!.script!;
				if (script === INSPECT_SCRIPT) await options.inspectGate;
				if (!running.has(task[1])) return reply(200, { path: `${path}/t${++taskCount}`, state: "FAILED", error: { code: "SERVER_GONE", message: "stopped" } });
				const taskId = `t${++taskCount}`;
				const done = (result: unknown, extra: Record<string, unknown> = {}) => ({ path: `${path}/${taskId}`, state: "COMPLETE", output: { results: [JSON.stringify(result)] }, ...extra });
				if (script === INSPECT_SCRIPT) return reply(200, done(swapped && options.viewAfter ? options.viewAfter : (options.view ?? VIEW)));
				if (script.includes("TypeTorchRehearsal")) {
					const answer = options.swap?.(script) ?? { stage: "done", seconds: 0.7 };
					if ((answer as { stage?: string }).stage === "done") swapped = true;
					return reply(200, done(answer));
				}
				if (script.includes("installed = false")) return reply(200, done({ installed: true, last: 2, entries: [{ s: 1, k: 0, t: 5, m: "booted" }, { s: 2, k: 2, t: 6, m: "careful" }] }));
				if (script === "return 1") return reply(200, done(1));
				const answer = options.exec?.(script) ?? { result: { tt: 1, ok: true, n: 1, v: ["1"] } };
				tasks.set(taskId, { logs: answer.logs ?? [] });
				if (answer.error) return reply(200, { path: `${path}/${taskId}`, state: answer.state ?? "FAILED", error: answer.error });
				return reply(200, done(answer.result));
			}
			const logs = /tasks\/([^/]+)\/logs/.exec(path);
			if (method === "GET" && logs) return reply(200, { gameServerLogs: (tasks.get(logs[1])?.logs ?? []).map((l) => ({ ...l, messageTimestampMs: "1" })) });
			const one = /game-servers\/([^/]+)$/.exec(path);
			if (method === "DELETE" && one) {
				const had = running.delete(one[1]);
				deleted.add(one[1]);
				// A second DELETE of one we stopped answers 200 here (Roblox: a 404 the client retries for a few seconds).
				return reply(had || deleted.has(one[1]) ? 200 : 404, {});
			}
			throw new Error(`unexpected ${method} ${path}`);
		},
	};
	const gs = new GameServers(requester, { sleep: async () => {}, createSpacingMs: 0, callSpacingMs: 0 });
	return { gs, calls, running };
}

function service(proj = project(), fake = fakeGameServers()) {
	const stateDir = mkdtempSync(join(tmpdir(), "tt-preview-state-"));
	const svc = new PreviewService({ proj, gs: fake.gs, stateDir, sleep: async () => {} });
	return { svc, fake, stateDir, proj };
}

describe("the REPL's reading of snippets", () => {
	test("expressions vs statements", () => {
		for (const expr of ["1 + 2", "#workspace:GetChildren()", 'game:GetService("Players")', "a == b", "x ~= nil", "vars.n + 1", 'print("a = b")']) expect(looksLikeExpression(expr)).toBe(true);
		for (const stmt of ["local x = 1", "x = 1", "if a then end", "return 1", "print(1);", "a\nb", "-- note", "for i = 1, 3 do end", "f() do end"]) expect(looksLikeExpression(stmt)).toBe(false);
	});

	test("unfinished input asks for another line", () => {
		for (const more of ["function f()", "if x then", "for i = 1, 2 do", "local t = {", "print(", "repeat", "local s = [[", "x = 1 +", "a and"]) expect(needsMoreInput(more)).toBe(true);
		for (const done of ["function f() end", "if x then y() end", "local t = {}", 'print("(")', "-- if then", "repeat x() until y", "local s = [[a]]", "x = 1"]) expect(needsMoreInput(done)).toBe(false);
	});

	test("the prelude is one line: the user's line N is the task's line N + 1", () => {
		const script = execScript("print(1)\nerror('x')", { expression: false });
		expect(script.split("\n")[1]).toBe("print(1)");
		expect(script.split("\n")[2]).toBe("error('x')");
		expect(execScript("1 + 1").split("\n")[1]).toBe("return 1 + 1");
		expect(() => execScript("x".repeat(70 * 1024))).toThrow("over 64 KB");
		expect(renumber("t9:3: attempt to index nil", "t9")).toBe("exec:2: attempt to index nil");
		expect(renumber('[string "t9"]:2: boom', "t9")).toBe("exec:1: boom");
	});
});

describe("parseExec", () => {
	const task = (results: unknown[], extra: Record<string, unknown> = {}) => ({ taskId: "t1", path: "p/t1", state: "COMPLETE", done: true, results, ...extra });

	test("returns decoded, logs as kinds", () => {
		const result = parseExec(task([JSON.stringify({ tt: 1, ok: true, n: 3, v: ["8", '"Workspace"', "null"] })]), [{ at: "1", severity: 0, message: "hi" }, { at: "2", severity: 2, message: "w" }], "job", 5);
		expect(result).toMatchObject({ ok: true, returns: [8, "Workspace", null], output: [{ kind: "print", text: "hi" }, { kind: "warn", text: "w" }] });
	});

	test("a runtime error keeps its renumbered message and traceback", () => {
		const result = parseExec(task([JSON.stringify({ tt: 1, ok: false, err: "t1:3: boom", tb: "t1:3\nt1:1" })]), [], "job", 5);
		expect(result).toMatchObject({ ok: false, error: "exec:2: boom", traceback: "exec:2\nexec:1" });
	});

	test("a failed task (syntax error, timeout) gives Roblox's message, not its duplicate error log", () => {
		const failed = task([], { state: "FAILED", error: { code: "SCRIPT_ERROR", message: "t1:2: Expected identifier" } });
		const result = parseExec(failed, [{ at: "1", severity: 3, message: "t1:2: Expected identifier" }], "job", 5);
		expect(result).toMatchObject({ ok: false, error: "exec:1: Expected identifier", code: "SCRIPT_ERROR", output: [] });
		expect(isCompileError(failed)).toBe(true);
		expect(isCompileError(task([], { state: "FAILED", error: { code: "SCRIPT_ERROR", message: "t1:2: attempt to call nil" } }))).toBe(false);
	});
});

describe("records", () => {
	const rec = (jobId: string, startedAt: string, placeId = 7): PreviewRecord => ({ jobId, universeId: 42, placeId, branch: "prod", mode: "kernel", startedAt, lastUsedAt: startedAt, keepMinutes: 10, owner: "cli" });

	test("pick: by JobId prefix, else the newest of this place", () => {
		const records = [rec("aaa1", "2026-12-24T00:00:00Z"), rec("aab2", "2026-12-24T01:00:00Z"), rec("zzz", "2026-12-24T02:00:00Z", 8)];
		const place = { universeId: 42, placeId: 7 };
		expect(pickPreview(records, place).jobId).toBe("aab2");
		expect(pickPreview(records, place, "aaa").jobId).toBe("aaa1");
		expect(() => pickPreview(records, place, "aa")).toThrow("matches 2");
		expect(() => pickPreview(records, place, "zzz")).toThrow("no preview zzz");
		expect(() => pickPreview([], place)).toThrow("no preview server");
	});

	test("idle", () => {
		const r = rec("a", "2026-12-24T00:00:00Z");
		expect(idleExpired(r, Date.parse("2026-12-24T00:09:59Z"))).toBe(false);
		expect(idleExpired(r, Date.parse("2026-12-24T00:10:00Z"))).toBe(true);
	});

	test("the place must opt in", () => {
		expect(previewRefusal(project({}))).toContain('"preview": { "enabled": true }');
		expect(previewRefusal(project({ preview: { enabled: false } }))).toBeDefined();
		expect(previewRefusal(project())).toBeUndefined();
		expect(validateConfig({ project: "g", universeId: 1, placeId: 2, creator: { groupId: 3 }, preview: true }).errors.join()).toContain('"preview" must be');
	});
});

describe("PreviewService", () => {
	test("start: one TEAM_TEST server, the kernel's generation, a record", async () => {
		const { svc, fake, stateDir } = service();
		const { record, boot } = await svc.start("prod", { keepMinutes: 5, owner: "cli" });
		expect(fake.calls[0]).toMatchObject({ method: "POST", path: SERVERS });
		expect(boot).toMatchObject({ mode: "kernel", artifactId: "abc-1", assetId: 555 });
		expect(boot.label).toContain("runs prod (abc-1)");
		expect(readPreviews(stateDir)).toEqual([record]);
		expect(record).toMatchObject({ jobId: "job-1", branch: "prod", keepMinutes: 5, owner: "cli", artifactId: "abc-1" });
	});

	test("refuses before starting anything: not opted in, or a branch the kernel can't boot yet", async () => {
		const off = service(project({}));
		await expect(off.svc.start("prod", { keepMinutes: 5, owner: "cli" })).rejects.toThrow("preview is off");
		const dev = service();
		await expect(dev.svc.start("dev", { keepMinutes: 5, owner: "cli" })).rejects.toThrow("needs a branch ticket signed with the place's prod keys");
		expect(off.fake.calls).toEqual([]);
		expect(dev.fake.calls).toEqual([]);
	});

	test("a boot that fails stops the server it started", async () => {
		const { svc, fake, stateDir } = service(project(), fakeGameServers({ view: { kernel: false, generations: [], seq: 0 } }));
		await expect(svc.start("prod", { keepMinutes: 5, owner: "cli" })).rejects.toThrow("no TypeTorch kernel");
		expect(fake.calls.some((c) => c.method === "DELETE" && c.path === `${SERVERS}/job-1`)).toBe(true);
		expect(fake.running.size).toBe(0);
		expect(readPreviews(stateDir)).toEqual([]);
	});

	test("the kernel runs another branch: refused, server stopped", async () => {
		const view = { ...VIEW, active: { ...VIEW.active, branch: "other" } };
		const { svc, fake } = service(project(), fakeGameServers({ view }));
		await expect(svc.start("prod", { keepMinutes: 5, owner: "cli" })).rejects.toThrow("runs other");
		expect(fake.running.size).toBe(0);
	});

	test("exec: returns, prints, lastUsedAt; a wrong expression guess runs again as statements", async () => {
		let n = 0;
		const fake = fakeGameServers({
			exec: (script) => {
				n++;
				if (script.includes("\nreturn print")) return { error: { code: "SCRIPT_ERROR", message: `t${n}:2: Expected <eof>, got 'return'` } };
				return { result: { tt: 1, ok: true, n: 1, v: ['"job-1"'] }, logs: [{ severity: 0, message: "from exec" }] };
			},
		});
		let clock = Date.parse("2026-12-24T00:00:00Z");
		const proj = project();
		const stateDir = mkdtempSync(join(tmpdir(), "tt-preview-state-"));
		const svc = new PreviewService({ proj, gs: fake.gs, stateDir, sleep: async () => {}, now: () => new Date(clock) });
		await svc.start("prod", { keepMinutes: 5, owner: "cli" });
		clock += 60_000;
		const result = await svc.exec('print("from exec") return game.JobId');
		expect(result).toMatchObject({ ok: true, returns: ["job-1"], output: [{ kind: "print", text: "from exec" }] });
		const execs = fake.calls.filter((c) => c.script?.includes("__ttR"));
		expect(execs.length).toBe(2);
		expect(execs[1].script!.split("\n")[1]).toBe('print("from exec") return game.JobId');
		expect(readPreviews(stateDir)[0].lastUsedAt).toBe("2026-12-24T00:01:00.000Z");
		await expect(svc.exec("1", { timeoutSeconds: 999 })).rejects.toThrow("timeout");
	});

	test("logs, stop, prune", async () => {
		const { svc, fake, stateDir } = service();
		await svc.start("prod", { keepMinutes: 5, owner: "cli" });
		const logs = await svc.logs();
		expect(logs).toMatchObject({ jobId: "job-1", installed: true, last: 2, entries: [{ seq: 1, kind: "print", text: "booted" }, { seq: 2, kind: "warn", text: "careful" }] });
		const stopped = await svc.stop();
		expect(stopped.jobId).toBe("job-1");
		expect(fake.running.size).toBe(0);
		expect(readPreviews(stateDir)).toEqual([]);

		await svc.start("prod", { keepMinutes: 5, owner: "detached" });
		fake.running.clear(); // Roblox stopped it (idle)
		const pruned = await svc.prune();
		expect(pruned.dropped.map((r) => r.jobId)).toEqual(["job-2"]);
		expect(readPreviews(stateDir)).toEqual([]);
	});
});

describe("the MCP preview tools", () => {
	const tool = (name: string) => PREVIEW_TOOLS.find((t) => t.name === name)!;
	afterEach(async () => {
		await stopMcpPreviews();
	});

	test("start, exec, logs, stop; the servers it kept are stopped on exit", async () => {
		const { svc, fake, proj } = service();
		usePreviewService(proj.root, svc);
		try {
			const started = (await tool("preview_start").run(proj.root, { branch: "prod", keepMinutes: 3 })) as { jobId: string; owner: string };
			expect(started).toMatchObject({ ok: true, jobId: "job-1", owner: "mcp" });
			expect(await tool("preview_exec").run(proj.root, { code: "1" })).toMatchObject({ ok: true, returns: [1] });
			expect(await tool("preview_logs").run(proj.root, {})).toMatchObject({ last: 2 });
			expect(await tool("preview_stop").run(proj.root, {})).toEqual({ ok: true, stopped: "job-1" });
			expect(fake.running.size).toBe(0);

			await tool("preview_start").run(proj.root, { branch: "prod" });
			expect(fake.running.size).toBe(1);
			expect(await stopMcpPreviews()).toEqual(["job-2"]);
			expect(fake.running.size).toBe(0);
		} finally {
			usePreviewService(proj.root, undefined);
		}
	});

	test("a signal while the server still boots stops it too", async () => {
		let release!: () => void;
		const fake = fakeGameServers({ inspectGate: new Promise<void>((resolve) => (release = resolve)) });
		const { svc, proj } = service(project(), fake);
		usePreviewService(proj.root, svc);
		try {
			const starting = tool("preview_start").run(proj.root, { branch: "prod" });
			while (!fake.running.size) await new Promise((r) => setTimeout(r, 1));
			expect(await stopMcpPreviews()).toEqual(["job-1"]);
			expect(fake.running.size).toBe(0);
			release();
			await starting.catch(() => undefined);
			expect(fake.running.size).toBe(0);
		} finally {
			usePreviewService(proj.root, undefined);
		}
	});

	test("bad input is refused", async () => {
		await expect(tool("preview_start").run("/nowhere", {})).rejects.toThrow("branch is required");
		await expect(tool("preview_start").run("/nowhere", { branch: "prod", keepMinutes: 500 })).rejects.toThrow("keepMinutes");
		await expect(tool("preview_exec").run("/nowhere", {})).rejects.toThrow("code is required");
	});
});

describe("typetorch preview <branch> (foreground)", () => {
	test("its record gone from previews.json: the server is still stopped", async () => {
		const fake = fakeGameServers();
		const { svc, proj, stateDir } = service(project(), fake);
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			const sleep = async () => writeFileSync(join(stateDir, "previews.json"), "[]");
			await previewCommand(parseArgs(["prod", "--config", proj.configPath], previewFlags), { service: svc, gs: fake.gs, sleep });
			expect(fake.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([`${SERVERS}/job-1`]);
			expect(fake.running.size).toBe(0);
		} finally {
			log.mockRestore();
		}
	});

	test("not opted in: refused before a key is needed or a server starts", async () => {
		const proj = project({});
		await expect(previewCommand(parseArgs(["prod", "--config", proj.configPath], previewFlags))).rejects.toThrow("preview is off");
	});
});

describe("typetorch preview exec (the REPL)", () => {
	test("piped stdin: multiline entries, .commands, one task per entry, exit code 1 on an error", async () => {
		const scripts: string[] = [];
		const fake = fakeGameServers({
			exec: (script) => {
				scripts.push(script);
				if (script.split("\n")[1].includes("error(")) return { result: { tt: 1, ok: false, err: "boom" } };
				return { result: { tt: 1, ok: true, n: 1, v: ["42"] } };
			},
		});
		const { svc, proj } = service(project(), fake);
		await svc.start("prod", { keepMinutes: 5, owner: "detached" });
		const printed: string[] = [];
		const log = spyOn(console, "log").mockImplementation((line: unknown) => void printed.push(String(line)));
		const before = process.exitCode;
		try {
			const stdin = Readable.from(["vars.n = 41\n", "local function f()\n", "  return vars.n + 1\n", "end\n", ".help\n", "error('x')\n", ".exit\n", "never()\n"]);
			await previewCommand(parseArgs(["exec", "--config", proj.configPath], previewFlags), { service: svc, gs: fake.gs, stdin });
			expect(scripts.length).toBe(3);
			expect(scripts[1].split("\n").slice(1, 4)).toEqual(["local function f()", "  return vars.n + 1", "end"]);
			expect(printed.join("\n")).toContain("error: boom");
			expect(printed.some((l) => l.includes("never()"))).toBe(false);
			expect(process.exitCode).toBe(1);
		} finally {
			log.mockRestore();
			process.exitCode = before;
		}
	});
});

describe("swap mode: another branch through the kernel's rehearsal box", () => {
	const DEV = { assetId: 91119714743479, artifactId: "c6680eb-cdf2b2", seq: 99, channel: "prod" };
	const keys = () => {
		const a = generateSigningKey();
		const b = generateSigningKey();
		return { main: parseSigningKey(a.seed), fallback: parseSigningKey(b.seed) };
	};
	const swapService = (fake: ReturnType<typeof fakeGameServers>, heads: Record<string, { assetId: number; artifactId?: string; seq?: number; channel?: string }> = { dev: DEV }, signer: () => ReturnType<typeof keys> = keys) => {
		const proj = project();
		const stateDir = mkdtempSync(join(tmpdir(), "tt-preview-state-"));
		return { svc: new PreviewService({ proj, gs: fake.gs, stateDir, sleep: async () => {}, swap: { head: (b) => heads[b], signer, nonce: () => "nonce-12345678", now: () => Date.parse("2026-12-24T20:00:00Z") } }), stateDir };
	};

	test("a ticket signed for this server, the running build, the branch's head and the branch; then the swap under it", async () => {
		const viewAfter = { ...VIEW, active: { ...VIEW.active, artifactId: DEV.artifactId, branch: "dev", rules: "dev" }, generations: [{ name: "g2", artifactId: DEV.artifactId, branch: "dev", channel: "dev", assetId: DEV.assetId }] };
		const fake = fakeGameServers({ uuidJobs: true, viewAfter });
		const { svc, stateDir } = swapService(fake);
		const { record, boot } = await svc.start("dev", { keepMinutes: 5, owner: "cli" });
		expect(boot).toMatchObject({ mode: "swap", artifactId: DEV.artifactId, assetId: DEV.assetId });
		expect(boot.label).toContain("swapped this server to dev's live build c6680eb-cdf2b2 (#99)");
		expect(boot.label).toContain("now runs under dev's name and rules (dev rules)");
		expect(readPreviews(stateDir)[0]).toMatchObject({ jobId: record.jobId, branch: "dev", mode: "swap", artifactId: DEV.artifactId });
		const script = fake.calls.find((c) => c.script?.includes("TypeTorchRehearsal"))!.script!;
		const config = JSON.parse(/\[==\[(.*)\]==\]/s.exec(script)![1]);
		const ticket = JSON.parse(config.begin).args.ticket;
		expect(ticket).toMatchObject({ j: record.jobId, f: 555, t: DEV.assetId, n: "nonce-12345678", b: "dev", x: Date.parse("2026-12-24T20:00:00Z") / 1000 + 14 * 60 });
		expect(JSON.parse(config.swap)).toEqual({ action: "swap", args: { assetId: String(DEV.assetId), artifactId: DEV.artifactId, seq: 99 } });
		expect(script).toContain('GetAttribute("BranchTickets") ~= true');
	});

	for (const [what, answer, message] of [
		["an older kernel (no branch tickets)", { stage: "box", error: "the place's kernel (0.5.11) doesn't take branch tickets (needs kernel 0.5.15+)" }, "refused to take the preview ticket (kernel 119adef, place version 48): the place's kernel (0.5.11) doesn't take branch tickets"],
		["the kernel's channel rule (a prod-channel branch)", { stage: "swap", error: "Kernel:1039: artifact c6680eb-cdf2b2 is dev-channel; this server only takes prod" }, "refused to swap to dev's build c6680eb-cdf2b2 (kernel 119adef, place version 48): Kernel:1039"],
	] as const) {
		test(`refused by ${what}: said plainly, server stopped, no record`, async () => {
			const fake = fakeGameServers({ uuidJobs: true, swap: () => answer });
			const { svc, stateDir } = swapService(fake);
			await expect(svc.start("dev", { keepMinutes: 5, owner: "cli" })).rejects.toThrow(message);
			expect(fake.running.size).toBe(0);
			expect(readPreviews(stateDir)).toEqual([]);
		});
	}

	test("refused before a server starts: no live build, or no keys to sign with", async () => {
		const fake = fakeGameServers({ uuidJobs: true });
		const noHead = swapService(fake, {});
		await expect(noHead.svc.start("dev", { keepMinutes: 5, owner: "cli" })).rejects.toThrow("dev has no live build");
		const noKeys = swapService(fake, { dev: DEV }, () => {
			throw new Error("no key file at ~/.config/typetorch/keys/42.key");
		});
		await expect(noKeys.svc.start("dev", { keepMinutes: 5, owner: "cli" })).rejects.toThrow("can't sign one: no key file");
		expect(fake.calls).toEqual([]);
		// A dev-channel head isn't refused up front: kernel 0.5.15 takes it under its dev branch.
		expect(swapService(fake, { dev: { ...DEV, channel: "dev" } }).svc.branchRefusal("dev")).toBeUndefined();
	});

	test("exec warns when the server no longer runs the previewed build", async () => {
		const viewAfter = { ...VIEW, active: { ...VIEW.active, artifactId: DEV.artifactId, branch: "dev", rules: "dev" } };
		let runs = DEV.artifactId;
		const fake = fakeGameServers({ uuidJobs: true, viewAfter, exec: () => ({ result: { tt: 1, ok: true, n: 1, v: ["1"], a: runs } }) });
		const { svc } = swapService(fake);
		await svc.start("dev", { keepMinutes: 5, owner: "cli" });
		const same = await svc.exec("1");
		expect(same.runs).toBe(DEV.artifactId);
		expect(same.warning).toBeUndefined();
		runs = "abc-1";
		const moved = await svc.exec("1");
		expect(moved.warning).toBe(`this server now runs abc-1, not the previewed build ${DEV.artifactId} (dev): a deploy, rollback or reload swapped it since`);
	});

	test("the kernel says it swapped but runs another build or branch: refused, server stopped, no record", async () => {
		const fake = fakeGameServers({ uuidJobs: true, viewAfter: VIEW });
		const { svc, stateDir } = swapService(fake);
		await expect(svc.start("dev", { keepMinutes: 5, owner: "cli" })).rejects.toThrow(`not ${DEV.artifactId}`);
		expect(fake.running.size).toBe(0);
		expect(readPreviews(stateDir)).toEqual([]);
	});
});
