/**
 * `typetorch exec` (plans/37 remote exec, contract v2): the canonical bytes (tt1exec2, main key only, the kernel's
 * cross-check vector), argument parsing, the prod gate (y/N per snippet at a terminal; else a job-bound grant of at most
 * 30 min), rules from the fleet row, the request, output rendering (control characters stripped, --json untrusted),
 * exit codes, the local exec log, and `exec enable|disable` in the signed settings record. Fetch, Lune and keys are fakes (one test runs real Lune when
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
	execRulesFor,
	grantPath,
	loadExecSigner,
	logPath,
	parseExecArgs,
	plain,
	promptLines,
	readExecLog,
	readGrant,
	renderResult,
	type ExecDeps,
} from "../src/commands/exec";
import { validateConfig, type Project } from "../src/config";
import { newKeyFile, writeKeyFile } from "../src/keyfiles";
import { Settings, useSettings } from "../src/env";
import { scriptedInteraction } from "../src/interact";
import { setOutputMode } from "../src/log";
import { execProblems, signSettings, withBackend, type SettingsBody, type SettingsRecord } from "../src/settings";
import {
	canonicalExecString,
	generateSigningKey,
	keyFingerprint,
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

describe("the signed text (contract v2)", () => {
	const fields: ExecFields = { id: ID, j: JOB, h: EMPTY_SHA, exp: 1_796_378_520, engine: "vm", timeout: 10, rules: "prod" };

	test("exact bytes: tt1exec2, id, JobId, hash, exp, engine, timeout, rules; \\n-joined, no trailing newline", () => {
		expect(canonicalExecString(fields)).toBe(`tt1exec2\n${ID}\n${JOB}\n${EMPTY_SHA}\n1796378520\nvm\n10\nprod`);
		expect(canonicalExecString({ ...fields, rules: "dev" })).toBe(`tt1exec2\n${ID}\n${JOB}\n${EMPTY_SHA}\n1796378520\nvm\n10\ndev`);
	});

	test("the kernel's cross-check vector (the public throwaway MAIN test key of kernel/scripts/test-signing.luau)", () => {
		const main = parseSigningKey(TEST_VECTOR_MAIN_SEED);
		expect(main.publicKey).toBe("ErlwbCHDCN4WvDHY6l3plaeihIONuatx2jjqoqXZiq4=");
		const vector = { id: ID, j: "job-0123456789abcdef", h: createHash("sha256").update("return 1").digest("hex"), exp: 1_800_000_120, engine: "vm" as const, timeout: 10 };
		expect(vector.h).toBe("486d9affb60dbb0063b03d8e23a6ccf6364ce203dc3a9f56f20e750eb41ecade");
		expect(canonicalExecString({ ...vector, rules: "dev" })).toBe(`tt1exec2\n${ID}\njob-0123456789abcdef\n${vector.h}\n1800000120\nvm\n10\ndev`);
		expect(signExec(main, { ...vector, rules: "dev" }).sig).toBe(VECTOR_SIG_DEV);
		expect(signExec(main, { ...vector, rules: "prod" }).sig).toBe(VECTOR_SIG_PROD);
		expect(verifyCanonical(main.publicKey, canonicalExecString({ ...vector, rules: "prod" }), VECTOR_SIG_DEV)).toBe(false);
	});

	test("main key only: no sigF, and the fallback key's signature is a different one", () => {
		const main = parseSigningKey(TEST_VECTOR_MAIN_SEED);
		const fallback = parseSigningKey(TEST_VECTOR_FALLBACK_SEED);
		const signed = signExec(main, fields);
		expect(Object.keys(signed)).toEqual(["sig"]);
		expect(verifyCanonical(main.publicKey, canonicalExecString(fields), signed.sig)).toBe(true);
		expect(verifyCanonical(fallback.publicKey, canonicalExecString(fields), signed.sig)).toBe(false);
		expect(verifyCanonical(main.publicKey, canonicalExecString({ ...fields, timeout: 11 }), signed.sig)).toBe(false);
		expect(verifyCanonical(main.publicKey, canonicalExecString({ ...fields, rules: "dev" }), signed.sig)).toBe(false);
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
		expect(() => canonicalExecString({ ...fields, rules: "staging" as "dev" })).toThrow(SigningError);
		expect(() => canonicalExecString({ ...fields, rules: undefined as unknown as "dev" })).toThrow(SigningError);
	});

	test("buildExecArgs: v 2, the signed fields with rules, base64 bytecode, the unsigned label, no sigF", () => {
		const main = parseSigningKey(TEST_VECTOR_MAIN_SEED);
		const { args: a, fields: f } = buildExecArgs({ id: ID, job: JOB, bytecode: BYTECODE, timeout: 5, rules: "dev", label: "probe.luau", nowMs: NOW, signer: { main } });
		expect(f.exp).toBe(NOW / 1000 + 120);
		expect(f.h).toBe(createHash("sha256").update(BYTECODE).digest("hex"));
		expect(a).toEqual({ v: 2, id: ID, h: f.h, exp: f.exp, engine: "vm", timeout: 5, rules: "dev", bytecode: Buffer.from(BYTECODE).toString("base64"), sig: a.sig, label: "probe.luau" });
		expect(verifyCanonical(main.publicKey, canonicalExecString(f), a.sig)).toBe(true);
	});
});

// Computed from the public test-vector seed (Ed25519 is deterministic); the kernel's test checks the same values.
const VECTOR_SIG_DEV = "Vwu9IqhrFr2Ed15UIrWG+z8Fc5DxoCgNGPkboSZaA05QYyXUXn85qotUmQ/lSOlo+UuLO8UHTuGHIaelkn33Ag==";
const VECTOR_SIG_PROD = "Z5h05aNp0HL7zAiS7y8ahONIfNWfEGi+wVd6D/Fq8Hl5BNpuqe8PtPArVGQESWNZAea+Yk9qh7OREetBSAilCw==";

describe("arguments", () => {
	test("-e, --file and - (stdin): exactly one", () => {
		expect(parseExecArgs(args([JOB, "-e", "return 1"]))).toEqual({ job: JOB, source: { kind: "eval", code: "return 1" }, timeout: 10 });
		expect(parseExecArgs(args([JOB, "--file", "probes/round.luau", "--timeout", "30"]))).toEqual({ job: JOB, source: { kind: "file", path: "probes/round.luau" }, timeout: 30, label: "round.luau" });
		expect(parseExecArgs(args([JOB, "-", "--label", "my\nprobe"]))).toEqual({ job: JOB, source: { kind: "stdin" }, timeout: 10, label: "my probe" });
		expect(parseExecArgs(args([JOB, "-e", "return 1", "--label", "x".repeat(100)])).label).toHaveLength(80);
		// C1 characters become spaces; the cut counts code points like the kernel (an emoji is 1, not 2 UTF-16 units).
		expect(parseExecArgs(args([JOB, "-e", "1", "--label", "a\u009bb\u0085c"])).label).toBe("a b c");
		const emoji = parseExecArgs(args([JOB, "-e", "1", "--label", "😀".repeat(100)])).label!;
		expect(Array.from(emoji)).toHaveLength(80);
		expect(emoji).toBe("😀".repeat(80));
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

describe("rules and the grant", () => {
	test("rules come from the fleet row: dev only when it says exactly dev; no row, no rules or anything else is prod", () => {
		expect(execRulesFor({ rules: "dev" })).toBe("dev");
		expect(execRulesFor({ rules: "prod" })).toBe("prod");
		// v1 guessed from serverType / channel; v2 signs what the kernel reports, and a wrong guess fails closed.
		expect(execRulesFor({ serverType: "private", channel: "dev" })).toBe("prod");
		expect(execRulesFor({ serverType: "public", channel: "prod", rules: "dev" })).toBe("dev");
		expect(execRulesFor({ rules: "DEV" })).toBe("prod");
		expect(execRulesFor(null)).toBe("prod");
		expect(execRulesFor(undefined)).toBe("prod");
	});

	test("a grant: one job, live, at most 30 minutes long (checked on read, so a hand-edited file can't widen it)", () => {
		const grant = { until: NOW + 60_000, job: JOB, at: NOW };
		expect(grantAllows(undefined, JOB, NOW)).toEqual({ ok: false, why: "there is no exec grant for it" });
		expect(grantAllows(grant, JOB, NOW)).toEqual({ ok: true });
		expect(grantAllows({ ...grant, until: NOW }, JOB, NOW).ok).toBe(false);
		const other = grantAllows({ ...grant, job: "other-job" }, JOB, NOW);
		expect(other.ok ? "" : other.why).toContain("for server other-job only");
		expect(grantAllows({ until: NOW + 31 * 60_000, job: JOB, at: NOW }, JOB, NOW).ok).toBe(false);
		expect(grantAllows({ until: NOW + 30 * 60_000, job: JOB, at: NOW }, JOB, NOW)).toEqual({ ok: true });
		expect(grantAllows({ until: NOW + 40 * 60_000, job: JOB, at: NOW + 20 * 60_000 }, JOB, NOW).ok).toBe(false);
	});

	test("v1 grant files (no job: a blanket grant; no time) never count", () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-exec-grant-"));
		writeFileSync(grantPath(dir), JSON.stringify({ until: NOW + 60_000, at: NOW }));
		expect(readGrant(dir)).toBeUndefined();
		writeFileSync(grantPath(dir), JSON.stringify({ until: NOW + 60_000, job: JOB }));
		expect(readGrant(dir)).toBeUndefined();
		writeFileSync(grantPath(dir), JSON.stringify({ until: NOW + 60_000, job: "bad job", at: NOW }));
		expect(readGrant(dir)).toBeUndefined();
		writeFileSync(grantPath(dir), JSON.stringify({ until: NOW + 60_000, job: JOB, at: NOW }));
		expect(readGrant(dir)).toEqual({ until: NOW + 60_000, job: JOB, at: NOW });
	});

	test("the prompt: JobId, branch, rules, timeout, label, hash, signer, the first 40 lines and the count; control characters gone", () => {
		const source = ["-- \u001b[2Khidden", "local x = 1\u202e", ...Array.from({ length: 48 }, (_, i) => `print(${i})`)].join("\n");
		const lines = promptLines({ job: JOB, branch: "main\u001b[31m", rules: "prod", timeout: 10, label: "probe\u0007", h: EMPTY_SHA, signer: "abcd1234", execRuns: 2, source }).join("\n");
		for (const part of [JOB, "branch    main[31m", "rules     prod", "timeout   10 s", "label     probe", EMPTY_SHA, "main key abcd1234", "2 exec(s) already ran", "50 lines (the first 40 below)", "-- [2Khidden", "local x = 1", "print(37)", "10 more line(s) not shown", "as powerful as a prod deploy"]) {
			expect(lines).toContain(part);
		}
		expect(lines).not.toContain("print(38)");
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the point
		expect(/[\u0007\u202e]|\u001b\[2K|\u001b\[31m/.test(lines.replace(/\u001b\[[0-9;]*m/g, (m) => (m === "\u001b[31m" ? m : "")))).toBe(false);
	});

	test("plain(): C0 (not tab/newline), DEL, C1, zero-width and bidi characters dropped", () => {
		expect(plain("a\u001b[31mb\u0000c\u007f\u009bd\u200be\u202ef\u2066g\r\th\ni")).toBe("a[31mbcdefg\th\ni");
		expect(plain(undefined)).toBe("");
		expect(plain(12)).toBe("12");
	});
});

describe("the answer", () => {
	const done = (result: unknown) => ({ id: ID, state: "done", result });

	test("exit codes: ok 0, snippet error 1, kernel refusal 2, backend failure, expiry", () => {
		expect(classify(done({ ok: true, returns: [1] })).code).toBe(0);
		expect(classify(done({ ok: false, error: "attempt to index nil", traceback: "snippet:1" }))).toMatchObject({ code: 1, outcome: "error" });
		// A done item RAN: its error is the snippet's own, even when it reads like a refusal code (error("signature")).
		expect(classify(done({ ok: false, error: "signature" }))).toMatchObject({ code: 1, outcome: "error", message: "signature" });
		expect(classify(done({ ok: false, error: "disabled" })).code).toBe(1);
		expect(classify({ state: "failed", error: "signature" })).toMatchObject({ code: 2, outcome: "refused:signature" });
		expect(classify({ state: "failed", error: "rules_mismatch" })).toMatchObject({ code: 2, outcome: "refused:rules_mismatch" });
		expect(classify({ state: "failed", error: "keys_pending" })).toMatchObject({ code: 2, outcome: "refused:keys_pending" });
		expect(classify({ state: "failed", error: "signature" }).message).toContain("never the fallback key");
		expect(classify({ state: "failed", error: "rate_limited" })).toMatchObject({ code: 2, outcome: "refused:rate_limited" });
		expect(classify({ state: "failed", error: "unknown op exec" })).toMatchObject({ code: 2, outcome: "refused:op" });
		// The kernel's real codes for an op it doesn't have.
		for (const error of ["op_not_allowed: exec (read-only ops only)", "not_supported: exec is missing from this kernel"]) {
			const c = classify({ state: "failed", error });
			expect(c).toMatchObject({ code: 2, outcome: "refused:op" });
			expect(c.message).toContain("this server's kernel has no remote exec: typetorch kernel deploy, then new servers");
		}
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
		expect(renderResult(done({ ok: true, returns: [], ms: 4, signer: "ABCD1234" }))).toEqual(["ok in 4 ms, signer abcd1234"]);
	});

	test("rendering strips control characters from everything the server sent", () => {
		const lines = renderResult(
			done({
				ok: false,
				output: [{ t: 1, kind: "output", text: "a\u001b[2Jb\rc\nd\u202e" }],
				returns: ["\u009b31m\u200b"],
				error: "boom\u0007\u001b]0;title\u0007",
				traceback: "x:1\u001b[8m",
				notes: ["n\u0000"],
				ms: 1,
			}),
		).join("\n");
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the point
		expect(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u202e]/.test(lines)).toBe(false);
		expect(lines).toContain("a[2Jbc");
		expect(lines).toContain("d");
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
function fakeBackend(options: { server?: unknown; state?: string; result?: unknown; failed?: string; pending?: boolean; postStatus?: number; postBody?: unknown; pollLimited?: number; pollStatus?: number }) {
	const calls: Call[] = [];
	let polls = 0;
	const answer = () => (options.failed ? { id: "cmd-1", state: "failed", error: options.failed } : { id: "cmd-1", state: "done", ms: 30, result: options.result ?? { ok: true, returns: [1], output: [], ms: 3 } });
	const fakeFetch = (async (url: string, init?: RequestInit) => {
		const u = new URL(url);
		const call: Call = { method: init?.method ?? "GET", path: u.pathname, auth: (init?.headers as Record<string, string>)?.authorization };
		if (init?.body) call.body = JSON.parse(String(init.body));
		calls.push(call);
		const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
		if (call.method === "GET" && u.pathname === `/v1/fleet/servers/${JOB}`) return json(200, { server: options.server === undefined ? { job: JOB, branch: "dev-branch", serverType: "private", channel: "dev", rules: "dev" } : options.server, state: options.state ?? "live", history: {} });
		if (call.method === "POST" && u.pathname === `/v1/fleet/servers/${JOB}/exec`) {
			if (options.postStatus) return json(options.postStatus, options.postBody ?? { error: "nope" });
			return json(200, options.pending ? { id: "cmd-1", state: "sent" } : answer());
		}
		if (call.method === "GET" && u.pathname === `/v1/fleet/servers/${JOB}/commands/cmd-1`) {
			polls++;
			if (options.pollLimited && polls <= options.pollLimited) return json(options.pollStatus ?? 429, { error: options.pollStatus ? "internal error" : "too many requests" });
			return json(200, polls >= 2 + (options.pollLimited ?? 0) ? answer() : { id: "cmd-1", state: "sent" });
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
		expect(post.body.args).toMatchObject({ v: 2, id: ID, engine: "vm", timeout: 10, rules: "dev", exp: NOW / 1000 + 120, bytecode: Buffer.from(BYTECODE).toString("base64") });
		const fields: ExecFields = { id: ID, j: JOB, h: post.body.args.h, exp: post.body.args.exp, engine: "vm", timeout: 10, rules: "dev" };
		expect(verifyCanonical(signer.main.publicKey, canonicalExecString(fields), post.body.args.sig)).toBe(true);
		expect(post.body.args.sigF).toBeUndefined();
		const log = readExecLog(join(proj.root, ".typetorch"));
		expect(log).toHaveLength(1);
		expect(log[0]).toMatchObject({ job: JOB, id: ID, rules: "dev", signer: keyFingerprint(signer.main.publicKey), source: "print('hi') return modules.RoundService.state", outcome: "ok", ms: 7 });
	});

	test("a 202-style answer is polled until done; --json prints the command view marked untrusted", async () => {
		const proj = project();
		const backend = fakeBackend({ pending: true });
		const done = await run(proj, () => execRun(args([JOB, "-e", "return 1", "--json"]), deps(backend)), true);
		expect(done.code).toBe(0);
		expect(backend.polls()).toBe(2);
		expect(JSON.parse(done.out)).toEqual({ id: "cmd-1", state: "done", ms: 30, result: { ok: true, returns: [1], output: [], ms: 3 }, untrusted: true });
	});

	test("snippet error exits 1; kernel refusal exits 2; both are logged", async () => {
		const proj = project();
		const bad = await run(proj, () => execRun(args([JOB, "-e", "error('x')"]), deps(fakeBackend({ result: { ok: false, error: "snippet:1: x", traceback: "snippet:1", ms: 1 } }))));
		expect(bad.code).toBe(1);
		expect(bad.out).toContain("error: snippet:1: x");
		const refused = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(fakeBackend({ failed: "disabled" }))));
		expect(refused.code).toBe(2);
		expect(refused.err).toContain("exec enable");
		const backendRefused = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(fakeBackend({ postStatus: 403, postBody: { error: "the fleet:exec permission is needed\u001b[2J" } }))));
		expect(backendRefused.code).toBe(2);
		expect(backendRefused.err).toContain("fleet:exec");
		expect(backendRefused.err).not.toContain("\u001b");
		const refusedJson = await run(proj, () => execRun(args([JOB, "-e", "return 1", "--json"]), deps(fakeBackend({ postStatus: 429, postBody: { error: "slow down" } }))), true);
		expect(refusedJson.code).toBe(2);
		expect(JSON.parse(refusedJson.out)).toMatchObject({ ok: false, refused: true, untrusted: true });
		const mismatch = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(fakeBackend({ failed: "rules_mismatch" }))));
		expect(mismatch.code).toBe(2);
		expect(mismatch.err).toContain("heartbeat");
		const pending = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(fakeBackend({ failed: "keys_pending" }))));
		expect(pending.code).toBe(2);
		expect(pending.err).toContain("key asset");
		expect(readExecLog(join(proj.root, ".typetorch")).map((e) => e.outcome)).toEqual(["error", "refused:disabled", "not_queued", "not_queued", "refused:rules_mismatch", "refused:keys_pending"]);
	});

	test("the backend refusing before queueing (503 exec_audit_unavailable, 429 exec_quota) logs not_queued, exit 2", async () => {
		const proj = project();
		const audit = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(fakeBackend({ postStatus: 503, postBody: { error: "exec_audit_unavailable: this server can't record execs, so it queues none" } }))));
		expect(audit.error).toBeUndefined();
		expect(audit.code).toBe(2);
		expect(audit.err).toContain("exec_audit_unavailable");
		const quota = await run(proj, () => execRun(args([JOB, "-e", "return 1", "--json"]), deps(fakeBackend({ postStatus: 429, postBody: { error: "exec_quota: 200 execs today" } }))), true);
		expect(quota.code).toBe(2);
		expect(JSON.parse(quota.out)).toMatchObject({ refused: true, code: "exec_quota", untrusted: true });
		expect(JSON.parse(quota.out).message).toContain("daily exec quota");
		const log = readExecLog(join(proj.root, ".typetorch"));
		expect(log.map((e) => e.outcome)).toEqual(["not_queued", "not_queued"]);
		expect(log[0].error).toContain("503: exec_audit_unavailable");
		// A 5xx without the backend's JSON (a proxy) may have been queued: still thrown and logged unknown.
		const proxy = fakeBackend({ postStatus: 502, postBody: "bad gateway" });
		const thrown = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(proxy)));
		expect(thrown.error).toBeDefined();
		expect(readExecLog(join(proj.root, ".typetorch")).map((e) => e.outcome)).toEqual(["not_queued", "not_queued", "unknown"]);
		// The backend's generic 500 can come after queueing (a throw while waiting): unknown, never not_queued.
		const generic = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(fakeBackend({ postStatus: 500, postBody: { error: "internal error" } }))));
		expect(generic.error).toBeDefined();
		expect(readExecLog(join(proj.root, ".typetorch")).map((e) => e.outcome)).toEqual(["not_queued", "not_queued", "unknown", "unknown"]);
	});

	test("polling: a transient 5xx is retried until the answer comes", async () => {
		const proj = project();
		const backend = fakeBackend({ pending: true, pollLimited: 2, pollStatus: 500 });
		const done = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(backend)));
		expect(done.code).toBe(0);
		expect(done.out).toContain("ok in 3 ms");
	});

	test("polling: a 429 from the backend's limiter is retried until the answer comes", async () => {
		const proj = project();
		const backend = fakeBackend({ pending: true, pollLimited: 2 });
		const done = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(backend)));
		expect(done.code).toBe(0);
		expect(done.out).toContain("ok in 3 ms");
	});

	const prodRow = { job: JOB, branch: "main", serverType: "public", channel: "prod", rules: "prod", execRuns: 0 };
	const noTty = () => scriptedInteraction({ interactive: false });

	test("prod rules, no terminal, no grant: exit 2 with the grant command; nothing compiled, signed or posted", async () => {
		const proj = project();
		for (const server of [prodRow, { job: JOB, serverType: "private", channel: "dev" }]) {
			const backend = fakeBackend({ server });
			let compiled = false;
			const done = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(backend, { io: noTty(), compile: async () => ((compiled = true), BYTECODE) })));
			expect(done.code).toBe(2);
			expect(done.err).toContain(`typetorch exec grant --job ${JOB} --minutes 15`);
			expect(done.err).toContain("never make a grant yourself");
			expect(compiled).toBe(false);
			expect(backend.calls.some((c) => c.method === "POST")).toBe(false);
		}
		expect(readExecLog(join(proj.root, ".typetorch"))).toEqual([]);
	});

	test("prod rules at a terminal: y/N for this snippet after the details; y signs prod rules, N sends nothing", async () => {
		const proj = project();
		const no = scriptedInteraction({ answers: ["n"] });
		const declined = fakeBackend({ server: prodRow });
		const refused = await run(proj, () => execRun(args([JOB, "-e", "return game.JobId", "--label", "probe"]), deps(declined, { io: no })));
		expect(refused.code).toBe(2);
		expect(refused.err).toContain("nothing was signed or sent");
		expect(no.asked).toEqual(["Run this snippet on that prod-rules server?"]);
		expect(refused.out).toContain("exec on a PROD-RULES server");
		expect(refused.out).toContain("branch    main");
		expect(refused.out).toContain("label     probe");
		expect(refused.out).toContain(createHash("sha256").update(BYTECODE).digest("hex"));
		expect(refused.out).toContain("return game.JobId");
		expect(declined.calls.some((c) => c.method === "POST")).toBe(false);
		const yes = scriptedInteraction({ answers: ["y"] });
		const accepted = fakeBackend({ server: prodRow });
		const ran = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(accepted, { io: yes })));
		expect(ran.code).toBe(0);
		const post = accepted.calls.find((c) => c.method === "POST")!;
		expect(post.body.args.rules).toBe("prod");
		expect(verifyCanonical(signer.main.publicKey, canonicalExecString({ id: ID, j: JOB, h: post.body.args.h, exp: post.body.args.exp, engine: "vm", timeout: 10, rules: "prod" }), post.body.args.sig)).toBe(true);
		// A terminal always asks, even with a live grant: the grant is only for runs that can't ask.
		const dir = join(proj.root, ".typetorch");
		writeFileSync(grantPath(dir), JSON.stringify({ until: NOW + 60_000, job: JOB, at: NOW }));
		const again = scriptedInteraction({ answers: ["n"] });
		expect((await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(fakeBackend({ server: prodRow }), { io: again })))).code).toBe(2);
		expect(again.asked).toHaveLength(1);
	});

	test("dev rules never ask", async () => {
		const proj = project();
		const io = scriptedInteraction({ answers: [] });
		expect((await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(fakeBackend({}), { io })))).code).toBe(0);
		expect(io.asked).toEqual([]);
	});

	test("code on stdin can't be asked about: prod needs a grant even at a terminal", async () => {
		const proj = project();
		const io = scriptedInteraction({ answers: ["y"] });
		const done = await run(proj, () => execRun(args([JOB, "-"]), deps(fakeBackend({ server: prodRow }), { io, stdin: async () => "return 1" })));
		expect(done.code).toBe(2);
		expect(done.err).toContain("the code came on stdin");
		expect(io.asked).toEqual([]);
	});

	test("prod rules without a terminal: a live grant for this job runs it; expired, other-job, blanket or too long don't", async () => {
		const proj = project();
		const dir = join(proj.root, ".typetorch");
		const prod = () => fakeBackend({ server: prodRow });
		const { mkdirSync } = await import("node:fs");
		mkdirSync(dir, { recursive: true });
		writeFileSync(grantPath(dir), JSON.stringify({ until: NOW + 60_000, job: JOB, at: NOW }));
		expect((await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(prod(), { io: noTty() })))).code).toBe(0);
		for (const [grant, why] of [
			[{ until: NOW - 1, job: JOB, at: NOW - 60_000 }, "expired"],
			[{ until: NOW + 60_000, job: "another-job", at: NOW }, "another-job only"],
			[{ until: NOW + 60_000, at: NOW }, "no exec grant"],
			[{ until: NOW + 240 * 60_000, job: JOB, at: NOW }, "invalid"],
		] as [unknown, string][]) {
			writeFileSync(grantPath(dir), JSON.stringify(grant));
			const refused = await run(proj, () => execRun(args([JOB, "-e", "return 1"]), deps(prod(), { io: noTty() })));
			expect(refused.code).toBe(2);
			expect(refused.err).toContain(why);
		}
	});

	test("the signer: the main key only, the fallback key file is never read", () => {
		const root = mkdtempSync(join(tmpdir(), "tt-exec-keys-"));
		const file = newKeyFile("main", 42);
		const main = { publicKey: file.publicKey };
		const fallback = generateSigningKey();
		const mainPath = join(root, "main.key");
		writeKeyFile(mainPath, file);
		const proj = project({ signingPublicKeys: [main.publicKey], fallbackPublicKey: fallback.publicKey });
		const loaded = loadExecSigner(proj, args(["x", "-e", "1", "--key-file", mainPath, "--fallback-key-file", join(root, "missing-fallback.key")]));
		expect(Object.keys(loaded)).toEqual(["main"]);
		expect(loaded.main.publicKey).toBe(main.publicKey);
		const revoked = project({ signingPublicKeys: [main.publicKey], revokedKeys: [main.publicKey] });
		expect(() => loadExecSigner(revoked, args(["x", "-e", "1", "--key-file", mainPath]))).toThrow("revoked");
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
		const done = await run(proj, () => execRun(args(["grant", "--job", JOB]), { io: scriptedInteraction({ interactive: false }), now: () => NOW }));
		expect(done.code).toBe(2);
		expect(done.err).toContain("interactive terminal");
		expect(existsSync(grantPath(join(proj.root, ".typetorch")))).toBe(false);
	});

	test("grant at a terminal: --job required; y writes { until, job, at }; N writes nothing; minutes 1-30, default 15", async () => {
		const proj = project();
		const dir = join(proj.root, ".typetorch");
		expect((await run(proj, () => execRun(args(["grant"]), { io: scriptedInteraction({ answers: ["y"] }), now: () => NOW }))).error?.message).toContain("needs --job");
		const no = await run(proj, () => execRun(args(["grant", "--job", JOB]), { io: scriptedInteraction({ answers: ["n"] }), now: () => NOW }));
		expect(no.code).toBe(2);
		expect(readGrant(dir)).toBeUndefined();
		const io = scriptedInteraction({ answers: ["y"] });
		const yes = await run(proj, () => execRun(args(["grant", "--job", JOB]), { io, now: () => NOW }));
		expect(yes.code).toBe(0);
		expect(io.asked[0]).toContain(`prod-rules server ${JOB} for 15 minutes`);
		expect(readGrant(dir)).toEqual({ until: NOW + 15 * 60_000, job: JOB, at: NOW });
		expect((await run(proj, () => execRun(args(["grant", "--job", JOB, "--minutes", "30"]), { io: scriptedInteraction({ answers: ["y"] }), now: () => NOW }))).code).toBe(0);
		expect(readGrant(dir)?.until).toBe(NOW + 30 * 60_000);
		expect((await run(proj, () => execRun(args(["grant", "--job", JOB, "--minutes", "31"]), { io: scriptedInteraction({ answers: ["y"] }) }))).error?.message).toContain("1-30");
		expect((await run(proj, () => execRun(args(["grant", "--job", "studio"]), { io: scriptedInteraction({ answers: ["y"] }) }))).error?.message).toContain("isn't a JobId");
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

	test("disable: no write when already off (or never set); keeps the rules it finds", async () => {
		const proj = project();
		const s = dual();
		for (const exec of [undefined, { enabled: false, rules: ["dev", "prod"] as ("dev" | "prod")[] }]) {
			const body = base();
			if (exec && body.backend) body.backend.exec = exec;
			const cloud = seeded(s, body);
			const before = JSON.stringify(cloud.values.settings);
			const done = await run(proj, () => execRun(args(["disable", "--json"]), { oc: cloud.oc, settingsSigner: s, fetch: okFetch }), true);
			expect(done.error).toBeUndefined();
			expect(JSON.stringify(cloud.values.settings)).toBe(before);
			expect(JSON.parse(done.out)).toMatchObject({ outcome: "unchanged", pinged: false });
			expect(cloud.calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
			expect(cloud.published).toEqual([]);
		}
		const body = base();
		if (body.backend) body.backend.exec = { enabled: true, rules: ["dev", "prod"] };
		const cloud = seeded(s, body);
		await run(proj, () => execRun(args(["disable"]), { oc: cloud.oc, settingsSigner: s, fetch: okFetch }));
		expect(bodyOf(cloud).backend?.exec).toEqual({ enabled: false, rules: ["dev", "prod"] });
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
