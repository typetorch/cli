/**
 * `typetorch exec` (plans/37 remote exec, contract v1): the canonical bytes, argument parsing, the prod gate and the
 * grant (TTY only, expiry, job-bound), prod detection, the request, output rendering, exit codes, the local exec log,
 * and `exec enable|disable` in the signed settings record. Fetch, Lune and keys are fakes (one test runs real Lune when
 * it is installed). Every token is made up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args";
import {
	BYTECODE_MAX,
	buildExecArgs,
	checkBytecode,
	classify,
	compileWithLune,
	execFlags,
	execRun,
	grantAllows,
	grantPath,
	isProdRules,
	logPath,
	parseExecArgs,
	readExecLog,
	readGrant,
	renderResult,
	type ExecDeps,
} from "../src/commands/exec";
import { validateConfig, type Project } from "../src/config";
import { Settings, useSettings } from "../src/env";
import { scriptedInteraction } from "../src/interact";
import { setOutputMode } from "../src/log";
import { execProblems, signSettings, withBackend, type SettingsBody, type SettingsRecord } from "../src/settings";
import {
	canonicalExecString,
	generateSigningKey,
	parseSigningKey,
	signExec,
	SigningError,
	TEST_VECTOR_FALLBACK_SEED,
	TEST_VECTOR_MAIN_SEED,
	verifyCanonical,
	type DualSigner,
	type ExecFields,
} from "../src/signing";
import { fakeDataStoreCloud } from "./fixtures/fake-datastore";

const JOB = "8c5d3a1e-0000-4000-8000-000000000001";
const ID = "0123456789abcdef0123456789abcdef";
const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const NOW = 1_796_378_400_000;
const BYTECODE = new Uint8Array([6, 3, 0, 1, 1, 0, 0, 1, 2, 0, 3, 65, 0, 0, 0]);

const args = (argv: string[]) => parseArgs(argv, execFlags);

afterEach(() => setOutputMode({ json: false, verbose: false }));

describe("the signed text (contract v1)", () => {
	const fields: ExecFields = { id: ID, j: JOB, h: EMPTY_SHA, exp: 1_796_378_520, engine: "vm", timeout: 10 };

	test("exact bytes: tt1exec, id, JobId, hash, exp, engine, timeout; \\n-joined, no trailing newline", () => {
		const text = canonicalExecString(fields);
		expect(text).toBe(`tt1exec\n${ID}\n${JOB}\n${EMPTY_SHA}\n1796378520\nvm\n10`);
		expect(Buffer.from(text, "utf8").toString("hex")).toBe(
			Buffer.from("tt1exec\n0123456789abcdef0123456789abcdef\n8c5d3a1e-0000-4000-8000-000000000001\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n1796378520\nvm\n10", "utf8").toString("hex"),
		);
		expect(createHash("sha256").update(text, "utf8").digest("hex")).toBe(createHash("sha256").update(`tt1exec\n${ID}\n${JOB}\n${EMPTY_SHA}\n1796378520\nvm\n10`).digest("hex"));
	});

	test("the test-vector keys sign it deterministically (Ed25519); kernels verify the same bytes", () => {
		const main = parseSigningKey(TEST_VECTOR_MAIN_SEED);
		const fallback = parseSigningKey(TEST_VECTOR_FALLBACK_SEED);
		const both = signExec({ main, fallback }, fields);
		expect(both.sig).toBe(signExec({ main }, fields).sig);
		expect(signExec({ main }, fields).sigF).toBeUndefined();
		expect(both.sig).toBe(PINNED_SIG);
		expect(verifyCanonical(main.publicKey, canonicalExecString(fields), both.sig)).toBe(true);
		expect(verifyCanonical(fallback.publicKey, canonicalExecString(fields), both.sigF!)).toBe(true);
		expect(verifyCanonical(main.publicKey, canonicalExecString({ ...fields, timeout: 11 }), both.sig)).toBe(false);
	});

	test("fields the kernel would refuse throw", () => {
		expect(() => canonicalExecString({ ...fields, id: ID.toUpperCase() })).toThrow(SigningError);
		expect(() => canonicalExecString({ ...fields, id: "abc" })).toThrow(SigningError);
		expect(() => canonicalExecString({ ...fields, j: "studio" })).toThrow(SigningError);
		expect(() => canonicalExecString({ ...fields, j: "a\nb" })).toThrow(SigningError);
		expect(() => canonicalExecString({ ...fields, h: EMPTY_SHA.toUpperCase() })).toThrow(SigningError);
		expect(() => canonicalExecString({ ...fields, timeout: 0 })).toThrow(SigningError);
		expect(() => canonicalExecString({ ...fields, timeout: 31 })).toThrow(SigningError);
		expect(() => canonicalExecString({ ...fields, timeout: 1.5 })).toThrow(SigningError);
		expect(() => canonicalExecString({ ...fields, exp: -1 })).toThrow(SigningError);
		expect(() => canonicalExecString({ ...fields, engine: "loadstring" as "vm" })).toThrow(SigningError);
	});

	test("buildExecArgs: the command args carry the signed fields, base64 bytecode and the unsigned label", () => {
		const main = parseSigningKey(TEST_VECTOR_MAIN_SEED);
		const { args: a, fields: f } = buildExecArgs({ id: ID, job: JOB, bytecode: BYTECODE, timeout: 5, label: "probe.luau", nowMs: NOW, signer: { main } });
		expect(f.exp).toBe(NOW / 1000 + 120);
		expect(f.h).toBe(createHash("sha256").update(BYTECODE).digest("hex"));
		expect(a).toEqual({ v: 1, id: ID, h: f.h, exp: f.exp, engine: "vm", timeout: 5, bytecode: Buffer.from(BYTECODE).toString("base64"), sig: a.sig, label: "probe.luau" });
		expect(verifyCanonical(main.publicKey, canonicalExecString(f), a.sig)).toBe(true);
	});
});

// The value is pinned below (computed once from the public test-vector seed; Ed25519 is deterministic).
const PINNED_SIG = "/GVPu8ChsUebqu0j292kbtY+X+iMcOWRK7hEFWaSfWQNSvASqcHFfF02clGx0hdLLDPJLHYmCIu3f28Q9/QOAQ==";

describe("arguments", () => {
	test("-e, --file and - (stdin): exactly one", () => {
		expect(parseExecArgs(args([JOB, "-e", "return 1"]))).toEqual({ job: JOB, source: { kind: "eval", code: "return 1" }, timeout: 10 });
		expect(parseExecArgs(args([JOB, "--file", "probes/round.luau", "--timeout", "30"]))).toEqual({ job: JOB, source: { kind: "file", path: "probes/round.luau" }, timeout: 30, label: "round.luau" });
		expect(parseExecArgs(args([JOB, "-", "--label", "my\nprobe"]))).toEqual({ job: JOB, source: { kind: "stdin" }, timeout: 10, label: "my probe" });
		expect(parseExecArgs(args([JOB, "-e", "return 1", "--label", "x".repeat(100)])).label).toHaveLength(80);
		expect(() => parseExecArgs(args([JOB]))).toThrow("exactly one way");
		expect(() => parseExecArgs(args([JOB, "-e", "1", "--file", "a.luau"]))).toThrow("exactly one way");
		expect(() => parseExecArgs(args([JOB, "-", "-e", "1"]))).toThrow("exactly one way");
	});

	test("JobId, timeout and stray arguments", () => {
		expect(() => parseExecArgs(args(["not a job", "-e", "1"]))).toThrow("isn't a JobId");
		expect(() => parseExecArgs(args(["studio", "-e", "1"]))).toThrow("Studio has no remote debug");
		expect(() => parseExecArgs(args([JOB, "-e", "1", "--timeout", "0"]))).toThrow("1-30");
		expect(() => parseExecArgs(args([JOB, "-e", "1", "--timeout", "31"]))).toThrow("1-30");
		expect(() => parseExecArgs(args([JOB, "extra", "-e", "1"]))).toThrow('unexpected argument "extra"');
		expect(() => args([JOB, "-x", "1"])).toThrow("unknown option -x");
	});
});

describe("prod rules and the grant", () => {
	test("prod rules: public servers and prod branches; no row counts as prod", () => {
		expect(isProdRules({ serverType: "public", channel: "dev" })).toBe(true);
		expect(isProdRules({ serverType: "private", channel: "prod" })).toBe(true);
		expect(isProdRules({ serverType: "reserved", channel: "dev", rules: "prod" })).toBe(true);
		expect(isProdRules({ serverType: "private", channel: "dev" })).toBe(false);
		expect(isProdRules(null)).toBe(true);
		expect(isProdRules(undefined)).toBe(true);
	});

	test("a grant allows until it expires, and only its job when bound", () => {
		expect(grantAllows(undefined, JOB, NOW)).toEqual({ ok: false, why: "there is no exec grant" });
		expect(grantAllows({ until: NOW + 1 }, JOB, NOW)).toEqual({ ok: true });
		expect(grantAllows({ until: NOW }, JOB, NOW).ok).toBe(false);
		expect(grantAllows({ until: NOW + 60_000, job: JOB }, JOB, NOW)).toEqual({ ok: true });
		const other = grantAllows({ until: NOW + 60_000, job: "other-job" }, JOB, NOW);
		expect(other.ok ? "" : other.why).toContain("for server other-job only");
	});
});

describe("the answer", () => {
	const done = (result: unknown) => ({ id: ID, state: "done", result });

	test("exit codes: ok 0, snippet error 1, kernel refusal 2, backend failure, expiry", () => {
		expect(classify(done({ ok: true, returns: [1] })).code).toBe(0);
		expect(classify(done({ ok: false, error: "attempt to index nil", traceback: "snippet:1" }))).toMatchObject({ code: 1, outcome: "error" });
		expect(classify(done({ ok: false, error: "signature" }))).toMatchObject({ code: 2, outcome: "refused:signature" });
		expect(classify(done({ ok: false, error: "disabled" })).code).toBe(2);
		expect(classify({ state: "failed", error: "rate_limited" })).toMatchObject({ code: 2, outcome: "refused:rate_limited" });
		expect(classify({ state: "failed", error: "unknown op exec" })).toMatchObject({ code: 2, outcome: "refused:op" });
		expect(classify({ state: "failed", error: "the answer is not JSON" })).toMatchObject({ code: 1, outcome: "failed" });
		expect(classify({ state: "expired" })).toMatchObject({ code: 1, outcome: "expired" });
		expect(classify({ state: "sent" })).toMatchObject({ code: 1, outcome: "no answer" });
	});

	test("rendering: output by kind, returns as JSON, error with traceback, notes, cut, timing", () => {
		const lines = renderResult(
			done({
				ok: false,
				output: [
					{ t: 1, kind: "output", text: "hello" },
					{ t: 2, kind: "warning", text: "careful" },
					{ t: 3, kind: "error", text: "bad\n" },
				],
				returns: [{ state: "Intermission" }, 3],
				error: "snippet:2: boom",
				traceback: "snippet:2\nsnippet:5",
				notes: ["modules: no framework env hook"],
				truncated: true,
				ms: 12,
				interrupts: 3456,
			}),
		);
		expect(lines).toEqual([
			"hello",
			"careful",
			"bad",
			'[1] {\n  "state": "Intermission"\n}',
			"[2] 3",
			"error: snippet:2: boom",
			"  snippet:2",
			"  snippet:5",
			"note: modules: no framework env hook",
			"(cut: over the output or returns limit)",
			"failed in 12 ms, 3456 interrupts",
		]);
		expect(renderResult(done({ ok: true, returns: ["x"], ms: 4 }))).toEqual(['"x"', "ok in 4 ms"]);
	});

	test("bytecode: version 0 is a compile error; versions outside 3-14 and over 64 KB are refused", () => {
		expect(() => checkBytecode(BYTECODE)).not.toThrow();
		expect(() => checkBytecode(new Uint8Array([0, ...Buffer.from(':1: Expected identifier')]))).toThrow("snippet:1: Expected identifier");
		expect(() => checkBytecode(new Uint8Array([2, 0]))).toThrow("bytecode version 2");
		expect(() => checkBytecode(new Uint8Array([15, 0]))).toThrow("bytecode version 15");
		const big = new Uint8Array(BYTECODE_MAX + 1);
		big[0] = 6;
		expect(() => checkBytecode(big)).toThrow("64 KB");
		expect(() => checkBytecode(new Uint8Array())).toThrow("no bytecode");
	});
});

// End to end with a fake backend ----------------------------------------------------------------------------------------

function project(patch: Record<string, unknown> = {}): Project {
	const root = mkdtempSync(join(tmpdir(), "tt-exec-"));
	const raw = { project: "game", universeId: 42, placeId: 7, creator: { groupId: 3 }, channels: { prod: "prod", dev: "dev" }, approval: "none", backend: { url: "https://tt.example/" }, ...patch };
	writeFileSync(join(root, "typetorch.json"), JSON.stringify(raw, null, "\t"));
	const { config, errors, warnings } = validateConfig(raw);
	if (!config) throw new Error(errors.join("; "));
	useSettings(new Settings({ startDir: root, env: { TYPETORCH_ADMIN_TOKEN: "admin-token-0000", TYPETORCH_STATE_DIR: join(root, ".typetorch") } }));
	return { root, configPath: join(root, "typetorch.json"), config, warnings };
}

interface Call {
	method: string;
	path: string;
	body?: any;
	auth?: string;
}

/** A backend: the server row, the exec POST (answered at once, or 202 then answered on the 2nd poll). */
function fakeBackend(options: { server?: unknown; state?: string; result?: unknown; failed?: string; pending?: boolean; postStatus?: number; postBody?: unknown }) {
	const calls: Call[] = [];
	let polls = 0;
	const answer = () => (options.failed ? { id: "cmd-1", state: "failed", error: options.failed } : { id: "cmd-1", state: "done", ms: 30, result: options.result ?? { ok: true, returns: [1], output: [], ms: 3 } });
	const fakeFetch = (async (url: string, init?: RequestInit) => {
		const u = new URL(url);
		const call: Call = { method: init?.method ?? "GET", path: u.pathname, auth: (init?.headers as Record<string, string>)?.authorization };
		if (init?.body) call.body = JSON.parse(String(init.body));
		calls.push(call);
		const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
		if (call.method === "GET" && u.pathname === `/v1/fleet/servers/${JOB}`) return json(200, { server: options.server === undefined ? { job: JOB, serverType: "private", channel: "dev" } : options.server, state: options.state ?? "live", history: {} });
		if (call.method === "POST" && u.pathname === `/v1/fleet/servers/${JOB}/exec`) {
			if (options.postStatus) return json(options.postStatus, options.postBody ?? { error: "nope" });
			return json(200, options.pending ? { id: "cmd-1", state: "sent" } : answer());
		}
		if (call.method === "GET" && u.pathname === `/v1/fleet/servers/${JOB}/commands/cmd-1`) {
			polls++;
			return json(200, polls >= 2 ? answer() : { id: "cmd-1", state: "sent" });
		}
		return json(404, { error: "not found" });
	}) as unknown as typeof fetch;
	return { fetch: fakeFetch, calls, polls: () => polls };
}

async function run(proj: Project, fn: () => Promise<number>, json = false): Promise<{ code?: number; out: string; err: string; error?: Error }> {
	const out: string[] = [];
	const err: string[] = [];
	const log = console.log;
	const error = console.error;
	console.log = (...parts: unknown[]) => void out.push(parts.join(" "));
	console.error = (...parts: unknown[]) => void err.push(parts.join(" "));
	const cwd = process.cwd();
	process.chdir(proj.root);
	setOutputMode({ json, verbose: false });
	try {
		return { code: await fn(), out: out.join("\n"), err: err.join("\n") };
	} catch (e) {
		return { error: e as Error, out: out.join("\n"), err: err.join("\n") };
	} finally {
		process.chdir(cwd);
		console.log = log;
		console.error = error;
	}
}

const signer = { main: parseSigningKey(generateSigningKey().seed) };
const deps = (backend: ReturnType<typeof fakeBackend>, extra: Partial<ExecDeps> = {}): ExecDeps => ({
	fetch: backend.fetch,
	now: () => NOW,
	sleep: async () => {},
	compile: async () => BYTECODE,
	signer,
	newId: () => ID,
	...extra,
});

describe("typetorch exec <JobId>", () => {
	test("dev rules: posts the signed args with the admin token, prints the answer, logs the source", async () => {
		const proj = project();
		const backend = fakeBackend({ result: { ok: true, output: [{ t: 1, kind: "output", text: "hi" }], returns: [{ state: "Round" }], ms: 7, interrupts: 10 } });
		const done = await run(proj, () => execRun(args([JOB, "-e", "print('hi') return modules.RoundService.state"]), deps(backend)));
		expect(done.error).toBeUndefined();
		expect(done.code).toBe(0);
		expect(done.out).toContain("hi");
		expect(done.out).toContain('"state": "Round"');
		expect(done.out).toContain("ok in 7 ms, 10 interrupts");
		const post = backend.calls.find((c) => c.method === "POST")!;
		expect(post.auth).toBe("Bearer admin-token-0000");
		expect(post.body.wait).toBe(40);
		expect(post.body.args).toMatchObject({ v: 1, id: ID, engine: "vm", timeout: 10, exp: NOW / 1000 + 120, bytecode: Buffer.from(BYTECODE).toString("base64") });
		const fields: ExecFields = { id: ID, j: JOB, h: post.body.args.h, exp: post.body.args.exp, engine: "vm", timeout: 10 };
		expect(verifyCanonical(signer.main.publicKey, canonicalExecString(fields), post.body.args.sig)).toBe(true);
		expect(post.body.args.sigF).toBeUndefined();
		const log = readExecLog(join(proj.root, ".typetorch"));
		expect(log).toHaveLength(1);
		expect(log[0]).toMatchObject({ job: JOB, id: ID, source: "print('hi') return modules.RoundService.state", outcome: "ok", ms: 7 });
	});

	test("a 202-style answer is polled until done; --json prints the raw command view", async () => {
		const proj = project();
		const backend = fakeBackend({ pending: true });
		const done = await run(proj, () => execRun(args([JOB, "-e", "return 1", "--json"]), deps(backend)), true);
		expect(done.code).toBe(0);
		expect(backend.polls()).toBe(2);
		expect(JSON.parse(done.out)).toEqual({ id: "cmd-1", state: "done", ms: 30, result: { ok: true, returns: [1], output: [], ms: 3 } });
	});

	test("snippet error exits 1; kernel refusal exits 2; both are logged", async () => {
		const proj = project();
		const bad = await run(proj, () => execRun(args([JOB, "-e", "error('x')"]), deps(fakeBackend({ result: { ok: false, error: "snippet:1: x", traceback: "snippet:1", ms: 1 } }))));
		expect(bad.code).toBe(1);
		expect(bad.out).toContain("error: snippet:1: x");
		const refused = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(fakeBackend({ failed: "disabled" }))));
		expect(refused.code).toBe(2);
		expect(refused.err).toContain("exec enable");
		const backendRefused = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(fakeBackend({ postStatus: 403, postBody: { error: "the fleet:exec scope is needed" } }))));
		expect(backendRefused.code).toBe(2);
		expect(backendRefused.err).toContain("fleet:exec");
		expect(readExecLog(join(proj.root, ".typetorch")).map((e) => e.outcome)).toEqual(["error", "refused:disabled", "refused:http-403"]);
	});

	test("prod rules without a grant: exit 2 with the grant command, nothing compiled, signed or posted", async () => {
		const proj = project();
		const backend = fakeBackend({ server: { job: JOB, serverType: "public", channel: "prod" } });
		let compiled = false;
		const done = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(backend, { compile: async () => ((compiled = true), BYTECODE) })));
		expect(done.code).toBe(2);
		expect(done.err).toContain(`typetorch exec grant --minutes 30 --job ${JOB}`);
		expect(done.err).toContain("never make a grant yourself");
		expect(compiled).toBe(false);
		expect(backend.calls.some((c) => c.method === "POST")).toBe(false);
	});

	test("prod rules with a live grant run; an expired or other-job grant doesn't", async () => {
		const proj = project();
		const dir = join(proj.root, ".typetorch");
		const prod = () => fakeBackend({ server: { job: JOB, serverType: "public", channel: "prod" } });
		const { mkdirSync } = await import("node:fs");
		mkdirSync(dir, { recursive: true });
		writeFileSync(grantPath(dir), JSON.stringify({ until: NOW + 60_000, job: JOB }));
		expect((await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(prod())))).code).toBe(0);
		writeFileSync(grantPath(dir), JSON.stringify({ until: NOW - 1 }));
		const expired = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(prod())));
		expect(expired.code).toBe(2);
		expect(expired.err).toContain("expired");
		writeFileSync(grantPath(dir), JSON.stringify({ until: NOW + 60_000, job: "another-job" }));
		const other = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(prod())));
		expect(other.code).toBe(2);
		expect(other.err).toContain("another-job only");
	});

	test("a POST that throws (network, abort, 5xx) still logs the exec as unknown: it may have run", async () => {
		const proj = project();
		const backend = fakeBackend({});
		const throwing = (async (url: string, init?: RequestInit) => {
			if (init?.method === "POST") throw new Error("socket hang up");
			return backend.fetch(url, init);
		}) as unknown as typeof fetch;
		const done = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(backend, { fetch: throwing })));
		expect(done.error?.message).toContain("dropped the connection");
		const log = readExecLog(join(proj.root, ".typetorch"));
		expect(log).toHaveLength(1);
		expect(log[0]).toMatchObject({ job: JOB, id: ID, source: "return 1", outcome: "unknown" });
		expect(log[0].error).toContain("dropped the connection");
	});

	test("closed or unknown servers are refused before anything is signed", async () => {
		const proj = project();
		const closed = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(fakeBackend({ state: "closed" }))));
		expect(closed.code).toBe(2);
		expect(closed.err).toContain("closed");
	});

	test("stdin and --file sources; a compile error exits non-zero before posting", async () => {
		const proj = project();
		writeFileSync(join(proj.root, "probe.luau"), "return workspace:GetChildren()");
		const backend = fakeBackend({});
		expect((await run(proj, () => execRun(args([JOB, "--file", "probe.luau"]), deps(backend)))).code).toBe(0);
		expect(backend.calls.find((c) => c.method === "POST")!.body.args.label).toBe("probe.luau");
		expect((await run(proj, () => execRun(args([JOB, "-"]), deps(fakeBackend({}), { stdin: async () => "return 2" })))).code).toBe(0);
		expect(readExecLog(join(proj.root, ".typetorch")).map((e) => e.source)).toEqual(["return workspace:GetChildren()", "return 2"]);
		const broken = fakeBackend({});
		const failed = await run(proj, () => execRun(args([JOB, "-e", "return 1 +"]), deps(broken, { compile: async () => new Uint8Array([0, ...Buffer.from(":1: Expected identifier when parsing expression")]) })));
		expect(failed.error?.message).toContain("snippet:1: Expected identifier");
		expect(broken.calls.some((c) => c.method === "POST")).toBe(false);
	});
});

describe("exec grant / revoke / log", () => {
	test("grant refuses without an interactive terminal (agents can't self-grant)", async () => {
		const proj = project();
		const done = await run(proj, () => execRun(args(["grant", "--minutes", "30"]), { io: scriptedInteraction({ interactive: false }), now: () => NOW }));
		expect(done.code).toBe(2);
		expect(done.err).toContain("interactive terminal");
		expect(existsSync(grantPath(join(proj.root, ".typetorch")))).toBe(false);
	});

	test("grant at a terminal: y writes { until, job, at }; N writes nothing; minutes are 1-240", async () => {
		const proj = project();
		const dir = join(proj.root, ".typetorch");
		const no = await run(proj, () => execRun(args(["grant"]), { io: scriptedInteraction({ answers: ["n"] }), now: () => NOW }));
		expect(no.code).toBe(2);
		expect(readGrant(dir)).toBeUndefined();
		const io = scriptedInteraction({ answers: ["y"] });
		const yes = await run(proj, () => execRun(args(["grant", "--minutes", "45", "--job", JOB]), { io, now: () => NOW }));
		expect(yes.code).toBe(0);
		expect(io.asked[0]).toContain(`prod-rules server ${JOB} for 45 minutes`);
		expect(readGrant(dir)).toEqual({ until: NOW + 45 * 60_000, job: JOB, at: NOW });
		expect((await run(proj, () => execRun(args(["grant", "--minutes", "241"]), { io: scriptedInteraction({ answers: ["y"] }) }))).error?.message).toContain("1-240");
		expect((await run(proj, () => execRun(args(["revoke"]), {}))).code).toBe(0);
		expect(readGrant(dir)).toBeUndefined();
	});

	test("log prints the newest entries; --json gives them whole", async () => {
		const proj = project();
		await run(proj, () => execRun(args([JOB, "-e", "-- read the round\nreturn 1", "--label", "round"]), deps(fakeBackend({}))));
		const text = await run(proj, () => execRun(args(["log"]), {}));
		expect(text.out).toContain(JOB);
		expect(text.out).toContain("round");
		expect(text.out).toContain("-- read the round");
		const json = await run(proj, () => execRun(args(["log", "--limit", "5"]), {}), true);
		expect(JSON.parse(json.out).entries[0]).toMatchObject({ job: JOB, label: "round", source: "-- read the round\nreturn 1", outcome: "ok" });
		expect(readFileSync(logPath(join(proj.root, ".typetorch")), "utf8").trim().split("\n")).toHaveLength(1);
	});

	test("subcommand flags stay apart", async () => {
		const proj = project();
		expect((await run(proj, () => execRun(args(["grant", "-e", "1"]), {}))).error?.message).toContain("takes no --e");
		expect((await run(proj, () => execRun(args([JOB, "-e", "1", "--minutes", "5"]), {}))).error?.message).toContain("--minutes belongs to");
	});
});

describe("exec enable / disable (backend.exec in the signed settings record)", () => {
	const dual = (): DualSigner => ({ main: parseSigningKey(generateSigningKey().seed), fallback: parseSigningKey(generateSigningKey().seed) });
	const okFetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
	const bodyOf = (cloud: ReturnType<typeof fakeDataStoreCloud>): SettingsBody => JSON.parse((cloud.values.settings as SettingsRecord).body);
	const seeded = (s: DualSigner, body: SettingsBody) => fakeDataStoreCloud({ settings: signSettings(s, 1, "2026-12-05T00:00:00.000Z", body) });
	const base = () => withBackend({}, { url: "https://tt.example", key: "k".repeat(40) });

	test("enable writes { enabled, rules: [dev] }; disable keeps the rules; backend setup keeps it", async () => {
		const proj = project();
		const s = dual();
		const cloud = seeded(s, base());
		const on = await run(proj, () => execRun(args(["enable"]), { oc: cloud.oc, settingsSigner: s, fetch: okFetch }));
		expect(on.error).toBeUndefined();
		expect(bodyOf(cloud).backend?.exec).toEqual({ enabled: true, rules: ["dev"] });
		await run(proj, () => execRun(args(["disable"]), { oc: cloud.oc, settingsSigner: s, fetch: okFetch }));
		expect(bodyOf(cloud).backend?.exec).toEqual({ enabled: false, rules: ["dev"] });
		expect(withBackend(bodyOf(cloud), { url: "https://tt.example", key: "k".repeat(40) }).backend?.exec).toEqual({ enabled: false, rules: ["dev"] });
	});

	test("--prod needs a person at a terminal (y/N)", async () => {
		const proj = project();
		const s = dual();
		const cloud = seeded(s, base());
		const agent = await run(proj, () => execRun(args(["enable", "--prod"]), { oc: cloud.oc, settingsSigner: s, fetch: okFetch, io: scriptedInteraction({ interactive: false }) }));
		expect(agent.code).toBe(2);
		expect(bodyOf(cloud).backend?.exec).toBeUndefined();
		const owner = await run(proj, () => execRun(args(["enable", "--prod"]), { oc: cloud.oc, settingsSigner: s, fetch: okFetch, io: scriptedInteraction({ answers: ["y"] }) }));
		expect(owner.code).toBe(0);
		expect(bodyOf(cloud).backend?.exec).toEqual({ enabled: true, rules: ["dev", "prod"] });
	});

	test("no backend section: refused, nothing written; shape problems", async () => {
		const proj = project();
		const s = dual();
		const cloud = seeded(s, {});
		const done = await run(proj, () => execRun(args(["enable"]), { oc: cloud.oc, settingsSigner: s, fetch: okFetch }));
		expect(done.error?.message).toContain("backend setup");
		expect(execProblems({ enabled: true, rules: ["dev"] })).toEqual([]);
		expect(execProblems({ enabled: "yes", rules: ["dev"] })).toHaveLength(1);
		expect(execProblems({ enabled: true, rules: ["dev", "dev"] })).toHaveLength(1);
		expect(execProblems({ enabled: true, rules: ["staging"] })).toHaveLength(1);
		expect(execProblems(null)).toHaveLength(1);
	});
});

describe("real Lune (skipped when it isn't installed)", () => {
	const lune = (() => {
		try {
			const { readdirSync } = require("node:fs") as typeof import("node:fs");
			const home = process.env.HOME ?? "";
			const store = join(home, ".rokit", "tool-storage", "lune-org", "lune");
			const version = readdirSync(store).sort().pop();
			const path = version ? join(store, version, "lune") : undefined;
			return path && existsSync(path) ? path : undefined;
		} catch {
			return undefined;
		}
	})();
	test.skipIf(!lune)("compiles to bytecode Fiu takes, and reports syntax errors cleanly", async () => {
		useSettings(new Settings({ startDir: tmpdir(), env: {} }));
		const bytecode = await compileWithLune("local t = {1, 2}\nprint(#t)\nreturn t", tmpdir(), lune);
		expect(() => checkBytecode(bytecode)).not.toThrow();
		expect(bytecode[0]).toBeGreaterThanOrEqual(3);
		await expect(compileWithLune("return 1 +", tmpdir(), lune)).rejects.toThrow("snippet:1: Expected identifier when parsing expression, got <eof>");
	}, 30_000);
});
