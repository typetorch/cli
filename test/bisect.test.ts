import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args";
import { BisectAbort, bisect, branchCandidates, CreationWindow, pickProbes, roundsFor, verdictFrom, type Candidate, type Probe } from "../src/bisect";
import { gateScript, parseGate, type GateInput } from "../src/cloudtest";
import { bisectCommand, bisectFlags, resolveRange } from "../src/commands/bisect";
import { validateConfig, type Project } from "../src/config";
import { appendLocalLog, appendUpload, type UploadRecord } from "../src/deployments";
import { Settings, useSettings } from "../src/env";
import { setOutputMode } from "../src/log";
import { ApiError, type OpenCloud } from "../src/opencloud";

afterEach(() => {
	useSettings(undefined);
	setOutputMode({ json: false, verbose: false });
	process.exitCode = 0;
});

function candidates(n: number): Candidate[] {
	return Array.from({ length: n }, (_, i) => ({ assetId: 1000 + i, artifactId: `c${i}`, branch: "dev", at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), commit: `abc${i}`, seqs: [] }));
}

/** A tester where builds from `firstBad` on are bad; records every call. */
function oracle(firstBad: number, calls: number[] = []) {
	return async (c: Candidate): Promise<Probe> => {
		const i = c.assetId - 1000;
		calls.push(i);
		return i >= firstBad ? { verdict: "bad", reason: "broken" } : { verdict: "good", reason: "fine" };
	};
}

describe("round logic", () => {
	test("picks spread evenly and never repeat", () => {
		expect(pickProbes([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5)).toEqual([1, 3, 5, 7, 9]);
		expect(pickProbes([4, 5], 5)).toEqual([4, 5]);
		expect(pickProbes([0, 1, 2], 1)).toEqual([1]);
		const picks = pickProbes([...Array(7).keys()], 5);
		expect(new Set(picks).size).toBe(5);
	});

	test("40 builds take 3 rounds at 5 a round (the pitch), 1 round when there are 5 or fewer", () => {
		expect(roundsFor(38, 5)).toBe(3);
		expect(roundsFor(5, 5)).toBe(1);
		expect(roundsFor(0, 5)).toBe(0);
		expect(roundsFor(38, 1)).toBe(6);
	});

	test("finds the first bad build at every position, within roundsFor rounds", async () => {
		const list = candidates(38);
		for (let firstBad = 0; firstBad <= list.length; firstBad++) {
			const calls: number[] = [];
			const result = await bisect(list, oracle(firstBad, calls), { parallel: 5 });
			expect(result.firstBad).toBe(firstBad);
			expect(result.lastGood).toBe(firstBad - 1);
			expect(result.rounds.length).toBeLessThanOrEqual(roundsFor(38, 5));
			expect(new Set(calls).size).toBe(calls.length);
			expect(result.ambiguous).toEqual([]);
		}
	});

	test("all good: the --bad build itself is the first bad one", async () => {
		const result = await bisect(candidates(12), oracle(99), { parallel: 5 });
		expect(result.firstBad).toBe(12);
		expect(result.lastGood).toBe(11);
	});

	test("all bad: the first candidate", async () => {
		const result = await bisect(candidates(12), oracle(0), { parallel: 5 });
		expect(result.firstBad).toBe(0);
		expect(result.lastGood).toBe(-1);
	});

	test("no candidates between: no rounds", async () => {
		const result = await bisect([], oracle(0), { parallel: 5 });
		expect(result).toMatchObject({ rounds: [], firstBad: 0, lastGood: -1, tests: 0 });
	});

	test("flaky: a good build above a bad one is reported and the earliest bad wins", async () => {
		const list = candidates(11);
		// Build 3 fails once (flaky); the real regression starts at 8.
		const test = async (c: Candidate): Promise<Probe> => {
			const i = c.assetId - 1000;
			return i === 3 || i >= 8 ? { verdict: "bad", reason: "x" } : { verdict: "good", reason: "y" };
		};
		const result = await bisect(list, test, { parallel: 5 });
		expect(result.firstBad).toBe(3);
		expect(result.flaky.length).toBeGreaterThan(0);
		expect(result.flaky[0]).toContain("passed although the older c3 failed");
	});

	test("a test that can't run is retried once, then skipped; skips around the answer leave a list", async () => {
		const list = candidates(6);
		const tries = new Map<number, number>();
		const test = async (c: Candidate): Promise<Probe> => {
			const i = c.assetId - 1000;
			tries.set(i, (tries.get(i) ?? 0) + 1);
			if (i === 2) throw new Error("the task ended FAILED");
			if (i === 1 && tries.get(i) === 1) throw new Error("429");
			return i >= 3 ? { verdict: "bad", reason: "x" } : { verdict: "good", reason: "y" };
		};
		const result = await bisect(list, test, { parallel: 5 });
		expect(tries.get(2)).toBe(2);
		expect(tries.get(1)).toBe(2);
		expect(result.firstBad).toBe(3);
		expect(result.lastGood).toBe(1);
		expect(result.ambiguous).toEqual([2]);
		const skipped = result.rounds.flatMap((r) => r.tested).find((t) => t.index === 2)!;
		expect(skipped).toMatchObject({ verdict: "skip", tries: 2 });
		expect(skipped.reason).toContain("FAILED");
	});

	test("a round 1 of only skips (a repro that doesn't compile) stops instead of spending the range", async () => {
		let calls = 0;
		const failing = async (): Promise<Probe> => {
			calls++;
			throw new Error("the task ended FAILED: Expected <eof>, got 'return'");
		};
		await expect(bisect(candidates(40), failing, { parallel: 5 })).rejects.toThrow("every build of round 1 was skipped");
		expect(calls).toBe(10);
	});

	test("a refused key ends the bisect instead of skipping every build", async () => {
		await expect(bisect(candidates(4), async () => { throw new BisectAbort("refused"); }, { parallel: 2 })).rejects.toThrow("refused");
	});

	test("never more than --parallel tests at once", async () => {
		let open = 0;
		let most = 0;
		const test = async (c: Candidate): Promise<Probe> => {
			open++;
			most = Math.max(most, open);
			await new Promise((r) => setTimeout(r, 2));
			open--;
			return c.assetId - 1000 >= 20 ? { verdict: "bad", reason: "" } : { verdict: "good", reason: "" };
		};
		await bisect(candidates(30), test, { parallel: 3 });
		expect(most).toBe(3);
	});
});

describe("creation window", () => {
	test("five a minute, then waits for the oldest to age out; saturate fills it", async () => {
		let clock = 0;
		const window = new CreationWindow(5, 61_000, () => clock, async (ms) => void (clock += ms));
		const at: number[] = [];
		for (let i = 0; i < 7; i++) {
			await window.take();
			at.push(clock);
		}
		expect(at).toEqual([0, 0, 0, 0, 0, 61_000, 61_000]);
		window.saturate();
		await window.take();
		expect(clock).toBe(122_000);
	});
});

describe("candidates", () => {
	const upload = (patch: Partial<UploadRecord>): UploadRecord => ({ event: "uploaded", at: "2026-01-01T00:00:00Z", artifactId: "a", assetId: 1, moderation: "Approved", branch: "dev", channel: "dev", commit: "aaaaaaa", commitHash: "", dirty: false, sha256: "", ...patch });

	test("one per artifact id, oldest first, only the branch and only Approved; deploy seqs attached", () => {
		const list = branchCandidates(
			[
				upload({ artifactId: "b", assetId: 2, at: "2026-01-02T00:00:00Z" }),
				upload({ artifactId: "a", assetId: 1, at: "2026-01-01T00:00:00Z" }),
				upload({ artifactId: "a", assetId: 9, at: "2026-01-03T00:00:00Z" }),
				upload({ artifactId: "p", assetId: 3, branch: "prod" }),
				upload({ artifactId: "m", assetId: 4, moderation: "Rejected" }),
			],
			[{ seq: 7, branch: "dev", artifactId: "b", assetId: 2, at: "2026-01-04T00:00:00Z", channel: "dev" } as any, { seq: 8, branch: "dev", artifactId: "c-only-deployed", assetId: 5, at: "2026-01-05T00:00:00Z", channel: "dev" } as any],
			"dev",
		);
		expect(list.map((c) => [c.artifactId, c.assetId, c.seqs])).toEqual([
			["a", 1, []],
			["b", 2, [7]],
			["c-only-deployed", 5, [8]],
		]);
	});
});

describe("verdicts", () => {
	const raw = (patch: Record<string, unknown> = {}) => parseGate([{ events: [], warnings: [], output: [], errorCount: 0, warningCount: 0, generations: [{ n: 1, boot: 0.1, run: 5, stop: 0, leaks: [], leakCount: 0 }], ...patch }]);

	test("without a repro the cloud test decides", () => {
		expect(verdictFrom(raw(), false).verdict).toBe("good");
		const bad = verdictFrom(raw({ events: [{ p: "run", m: "attempt to index nil" }], errorCount: 1 }), false);
		expect(bad.verdict).toBe("bad");
		expect(bad.reason).toContain("attempt to index nil");
	});

	test("a build that can't load is skipped", () => {
		expect(verdictFrom(raw({ fatal: "LoadAsset(1) failed: not authorized", phase: "load", generations: [] }), false).verdict).toBe("skip");
	});

	test("with a repro only the repro decides", () => {
		const errors = { events: [{ p: "run", m: "unrelated noise" }], errorCount: 1 };
		expect(verdictFrom(raw({ ...errors, repro: { done: true, ok: true, kind: "boolean", value: "true", seconds: 1 } }), true).verdict).toBe("good");
		expect(verdictFrom(raw({ repro: { done: true, ok: true, kind: "nil", value: "nil", seconds: 1 } }), true).verdict).toBe("good");
		expect(verdictFrom(raw({ repro: { done: true, ok: true, kind: "boolean", value: "false", seconds: 1 } }), true)).toMatchObject({ verdict: "bad", reason: "the repro returned false" });
		expect(verdictFrom(raw({ repro: { done: true, ok: true, kind: "string", value: "8 steps", seconds: 1 } }), true)).toMatchObject({ verdict: "bad", reason: "the repro returned: 8 steps" });
		expect(verdictFrom(raw({ repro: { done: true, ok: false, kind: "string", value: "boom", seconds: 1 } }), true).reason).toContain("threw: boom");
		expect(verdictFrom(raw({ repro: { done: false, ok: true, kind: "nil", value: "nil", seconds: 5 } }), true).reason).toContain("didn't finish within 5 s");
		expect(verdictFrom(raw({ generations: [{ n: 1, bootError: "boom", leaks: [], leakCount: 0 }] }), true)).toMatchObject({ verdict: "skip" });
	});

	test("the repro goes into the task script as a function body; without one REPRO is nil", () => {
		const input: GateInput = { assetId: 1, branch: "dev", channel: "dev", seconds: 3, swap: false };
		expect(gateScript(input)).toContain("local REPRO = nil");
		const script = gateScript({ ...input, repro: "local ctx = ...\nreturn ctx.seconds > 1" });
		expect(script).toContain("local REPRO = function(...)\nlocal ctx = ...\nreturn ctx.seconds > 1\nend");
		expect(script).not.toContain("--__REPRO__");
	});
});

describe("typetorch bisect", () => {
	function project(): Project {
		const root = mkdtempSync(join(tmpdir(), "tt-bisect-"));
		const raw = { project: "game", universeId: 42, placeId: 7, creator: { groupId: 3 }, channels: { prod: "prod" }, branches: { dev: "dev" }, approval: "none" };
		writeFileSync(join(root, "typetorch.json"), JSON.stringify(raw, null, "\t") + "\n");
		const { config, errors, warnings } = validateConfig(raw);
		if (!config) throw new Error(errors.join("; "));
		useSettings(new Settings({ startDir: root, env: {} }));
		const dir = join(root, ".typetorch");
		for (let i = 0; i < 12; i++) {
			appendUpload(dir, { artifactId: `abc${i}000-00000${i}`, assetId: 10_000_000 + i, moderation: "Approved", branch: "dev", channel: "dev", commit: `abc${i}000`, commitHash: "", dirty: false, sha256: "x", universeId: 42 });
		}
		appendLocalLog(dir, { seq: 5, branch: "dev", artifactId: "abc0000-000000", assetId: 10_000_000, channel: "dev", at: new Date().toISOString() } as any);
		return { root, configPath: join(root, "typetorch.json"), config, warnings };
	}

	async function run(argv: string[], deps: Parameters<typeof bisectCommand>[1]) {
		const out: string[] = [];
		const log = console.log;
		console.log = (line: string) => void out.push(line);
		const cwd = process.cwd();
		try {
			await bisectCommand(parseArgs(argv, bisectFlags), deps);
		} finally {
			console.log = log;
			process.chdir(cwd);
		}
		return out;
	}

	test("resolves #seq / asset id / artifact prefix refs, and refuses a reversed range", () => {
		const proj = project();
		const range = resolveRange(proj, "#5", "10000011");
		expect(range).toMatchObject({ branch: "dev", good: 0, bad: 11 });
		expect(() => resolveRange(proj, "abc9000-00000", "#5")).toThrow("newer than --bad");
		expect(() => resolveRange(proj, "nope-nope", "#5")).toThrow("nothing matches");
	});

	test("--json: rounds and the first bad build, from a mocked tester", async () => {
		const proj = project();
		process.chdir(proj.root);
		setOutputMode({ json: true, verbose: false });
		const seen: number[] = [];
		const out = await run(["--good", "#5", "--bad", "10000011", "--json"], {
			tester: async (c) => (seen.push(c.assetId), c.assetId >= 10_000_007 ? { verdict: "bad", reason: "repro returned false" } : { verdict: "good", reason: "ok" }),
		});
		const report = JSON.parse(out[0]);
		expect(report.firstBad.artifactId).toBe("abc7000-000007");
		expect(report.lastGood.artifactId).toBe("abc6000-000006");
		expect(report.rounds.length).toBeLessThanOrEqual(2);
		expect(report.rounds[0].tested.length).toBe(5);
		expect(report.commits.note ?? report.commits.range).toBeDefined();
		expect(seen.length).toBeLessThanOrEqual(10);
	});

	test("the Luau Execution tester: one task per build on the latest published version, repro included", async () => {
		const proj = project();
		process.chdir(proj.root);
		setOutputMode({ json: true, verbose: false });
		const reproFile = join(proj.root, "repro.luau");
		writeFileSync(reproFile, "local ctx = ...\nreturn true");
		const scripts: string[] = [];
		const versions: (number | undefined)[] = [];
		const oc = {
			placeVersions: async () => [{ version: 31, published: false }, { version: 30, published: true }],
			runLuau: async (_u: number, _p: number, script: string, _t: number, options: { version?: number }) => {
				scripts.push(script);
				versions.push(options.version);
				const assetId = Number(/"assetId":(\d+)/.exec(script)![1]);
				const bad = assetId >= 10_000_003;
				return { state: "COMPLETE", path: `task/${assetId}`, results: [{ events: [], warnings: [], output: [], generations: [{ n: 1, leaks: [], leakCount: 0 }], repro: { done: true, ok: true, kind: bad ? "string" : "boolean", value: bad ? "broken" : "true", seconds: 1 } }] };
			},
		} as unknown as Pick<OpenCloud, "runLuau" | "placeVersions">;
		let clock = 0;
		const out = await run(["--good", "#5", "--bad", "10000011", "--repro", reproFile, "--parallel", "3", "--json"], { oc, now: () => clock, sleep: async (ms) => void (clock += ms) });
		const report = JSON.parse(out[0]);
		expect(report.firstBad.assetId).toBe(10_000_003);
		expect(versions.every((v) => v === 30)).toBe(true);
		expect(scripts[0]).toContain("local REPRO = function(...)\nlocal ctx = ...\nreturn true\nend");
		expect(scripts[0]).toContain('"swap":false');
		expect(report.rounds[0].tested[0].task).toMatch(/^task\//);
	});

	test("rate limits: at most 5 task creations a minute, and a 429 from someone else waits a window instead of skipping", async () => {
		const proj = project();
		process.chdir(proj.root);
		setOutputMode({ json: true, verbose: false });
		let clock = 0;
		const created: number[] = [];
		let refusals = 2;
		const oc = {
			placeVersions: async () => [{ version: 30, published: true }],
			runLuau: async (_u: number, _p: number, script: string) => {
				if (refusals-- > 0) throw new ApiError("POST", "/tasks", 429, {}, "");
				created.push(clock);
				const assetId = Number(/"assetId":(\d+)/.exec(script)![1]);
				return { state: "COMPLETE", path: "t", results: [{ events: assetId >= 10_000_008 ? [{ p: "run", m: "boom" }] : [], errorCount: assetId >= 10_000_008 ? 1 : 0, warnings: [], output: [], generations: [{ n: 1, leaks: [], leakCount: 0 }] }] };
			},
		} as unknown as Pick<OpenCloud, "runLuau" | "placeVersions">;
		const out = await run(["--good", "#5", "--bad", "10000011", "--json"], { oc, now: () => clock, sleep: async (ms) => void (clock += ms) });
		const report = JSON.parse(out[0]);
		expect(report.firstBad.assetId).toBe(10_000_008);
		expect(report.rounds.flatMap((r: any) => r.tested).every((t: any) => t.verdict !== "skip")).toBe(true);
		for (let i = 5; i < created.length; i++) expect(created[i] - created[i - 5]).toBeGreaterThanOrEqual(61_000);
	});

	test("--dry-run lists the candidates and runs nothing", async () => {
		const proj = project();
		process.chdir(proj.root);
		setOutputMode({ json: true, verbose: false });
		const out = await run(["--good", "#5", "--bad", "10000011", "--dry-run", "--json"], { tester: async () => { throw new Error("must not run"); } });
		const report = JSON.parse(out[0]);
		expect(report.candidates.length).toBe(10);
		expect(report.rounds).toBe(2);
	});

	test("refuses --parallel over 5", async () => {
		project();
		await expect(run(["--good", "#5", "--bad", "#6", "--parallel", "6"], {})).rejects.toThrow("--parallel must be from 1 to 5");
	});
});
