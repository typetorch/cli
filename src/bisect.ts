/**
 * `typetorch bisect`: find the first bad build between a known-good and a known-bad one, testing several builds at once.
 *
 * Every build TypeTorch ever uploaded is an immutable asset that any server can LoadAsset by id, so a bisect needs no
 * rebuilds: the candidates are the uploads (uploads.jsonl) and deployments of a branch between the two, oldest first,
 * one per artifact id (re-uploads of the same bytes count once). Each round tests up to `parallel` candidates at once,
 * spread evenly over what is left, which cuts the range `parallel + 1` ways: 40 builds take 3 rounds at 5 a round.
 *
 * Where a candidate runs (decided 2026-12-24, live on the TypeTorch test place): a Luau Execution task, the cloud test's
 * harness (cloudtest.ts: LoadAsset, the kernel's mount checks, boot with a stub kernel, then the repro or N seconds of
 * running). Team Test servers (Game Server API) can't be used for this: their tasks run sandboxed and can't require the
 * loaded payload ("The current thread cannot require 'boot' since 'boot' has the Sandboxed property set to false but
 * the calling thread is sandboxed"), and the place's own kernel boots its live head there, so the server isn't a clean
 * room either. Luau Execution allows 5 task creations a minute per key owner and 10 open tasks per place, which is
 * the same "5 at once" a round needs.
 *
 * Verdicts: a build that can't be loaded (LoadAsset failed) is skipped, as `git bisect skip` does. Otherwise, without a
 * repro, a candidate is bad when the cloud test fails (any error while it mounts, boots, requires Shared or runs). With
 * a repro (Luau, see GateInput.repro), only the repro decides; a build it couldn't run on (mount or boot failed) is
 * skipped. A task that fails to run at all (Roblox error, rate limit, timeout) is retried once, then skipped. Skipped
 * builds can leave the answer as a short list instead of one build; when every build of the first round is skipped
 * (a broken repro, a refused place) the bisect stops. A good result above a bad one (a flaky bug, or one fixed again
 * later) is reported; the search follows the earliest bad.
 */
import { judgeGate, type GateRaw } from "./cloudtest.ts";
import type { LocalDeployment, UploadRecord } from "./deployments.ts";
import { parseArtifactId } from "./naming.ts";

export const MAX_PARALLEL = 5;
export const DEFAULT_BISECT_SECONDS = 5;

export type Verdict = "good" | "bad" | "skip";

/** Thrown by a tester when no test can work (a refused key): ends the bisect instead of skipping the build. */
export class BisectAbort extends Error {
	override name = "BisectAbort";
}

export interface Candidate {
	assetId: number;
	artifactId: string;
	branch: string;
	/** When it was first uploaded (or deployed, when no upload record has it). */
	at: string;
	commit?: string;
	dirty?: boolean;
	/** Deploy seqs this artifact had on the branch. */
	seqs: number[];
}

export interface Probe {
	verdict: Verdict;
	reason: string;
	seconds?: number;
	task?: string;
}

export interface Tested extends Probe {
	index: number;
	candidate: Candidate;
	tries: number;
}

export interface Round {
	round: number;
	tested: Tested[];
	/** The open range after the round: last good, first bad (-1 / n: the endpoints). */
	lo: number;
	hi: number;
	left: number;
}

export interface BisectResult {
	candidates: Candidate[];
	rounds: Round[];
	/** Index of the last good build (-1: the --good build). */
	lastGood: number;
	/** Index of the first bad build (candidates.length: the --bad build itself). */
	firstBad: number;
	/** Skipped builds between lastGood and firstBad: the first bad may be any of them or firstBad. */
	ambiguous: number[];
	/** Good results found above a bad one (the bug didn't show every time). */
	flaky: string[];
	tests: number;
}

/** One candidate per artifact id, oldest first, of one branch (Approved uploads and deployments). */
export function branchCandidates(uploads: UploadRecord[], deployments: LocalDeployment[], branch: string): Candidate[] {
	const byArtifact = new Map<string, Candidate>();
	const add = (c: Omit<Candidate, "seqs">, seq?: number) => {
		const existing = byArtifact.get(c.artifactId);
		if (existing) {
			if (seq !== undefined && !existing.seqs.includes(seq)) existing.seqs.push(seq);
			if (Date.parse(c.at) < Date.parse(existing.at)) existing.at = c.at;
			return;
		}
		byArtifact.set(c.artifactId, { ...c, seqs: seq !== undefined ? [seq] : [] });
	};
	for (const u of uploads) {
		if (u.branch !== branch || u.moderation !== "Approved") continue;
		add({ assetId: u.assetId, artifactId: u.artifactId, branch, at: u.at, commit: u.commitHash || u.commit || undefined, dirty: u.dirty });
	}
	for (const d of deployments) {
		if (d.branch !== branch) continue;
		const parsed = parseArtifactId(d.artifactId);
		add({ assetId: d.assetId, artifactId: d.artifactId, branch, at: d.at ?? "", commit: d.commitHash || d.commit || parsed.commit || undefined, dirty: parsed.dirty }, d.seq);
	}
	return [...byArtifact.values()].sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
}

/** Up to `parallel` indices from `pool` (sorted), spread evenly so each round cuts the range `parallel + 1` ways. */
export function pickProbes(pool: number[], parallel: number): number[] {
	const count = Math.min(parallel, pool.length);
	const picks = new Set<number>();
	for (let i = 1; i <= count; i++) picks.add(pool[Math.min(pool.length - 1, Math.max(0, Math.round((i * (pool.length + 1)) / (count + 1)) - 1))]);
	// Rounding can collide on small pools: fill from the untaken ones.
	for (const index of pool) {
		if (picks.size >= count) break;
		picks.add(index);
	}
	return [...picks].sort((a, b) => a - b);
}

/** Rounds needed for `n` candidates at `parallel` a round (no skips). */
export function roundsFor(n: number, parallel: number): number {
	let rounds = 0;
	for (let left = n; left > 0; rounds++) {
		const picks = Math.min(parallel, left);
		// The worst gap between two picks (or a pick and an end).
		left = Math.ceil((left - picks) / (picks + 1));
	}
	return rounds;
}

export interface BisectOptions {
	parallel: number;
	/** Tries for a task that fails to run (default 2: one retry). */
	tries?: number;
	onRound?: (round: Round, result: Pick<BisectResult, "candidates">) => void;
	onStart?: (round: number, indices: number[]) => void;
}

/**
 * The search. `candidates` lie strictly between the good and the bad build (oldest first); `test` runs one (it may
 * throw for "couldn't run"; that is retried, then skipped).
 */
export async function bisect(candidates: Candidate[], test: (candidate: Candidate) => Promise<Probe>, options: BisectOptions): Promise<BisectResult> {
	const parallel = Math.max(1, Math.min(MAX_PARALLEL, Math.floor(options.parallel)));
	const tries = Math.max(1, options.tries ?? 2);
	const verdicts = new Map<number, Tested>();
	const rounds: Round[] = [];
	const flaky: string[] = [];
	let lo = -1;
	let hi = candidates.length;
	let tests = 0;
	for (let round = 1; ; round++) {
		const pool: number[] = [];
		for (let i = lo + 1; i < hi; i++) if (!verdicts.has(i)) pool.push(i);
		if (pool.length === 0) break;
		const picks = pickProbes(pool, parallel);
		options.onStart?.(round, picks);
		const tested: Tested[] = await Promise.all(
			picks.map(async (index): Promise<Tested> => {
				const candidate = candidates[index];
				let lastError = "";
				for (let attempt = 1; attempt <= tries; attempt++) {
					tests++;
					try {
						return { ...(await test(candidate)), index, candidate, tries: attempt };
					} catch (error) {
						if (error instanceof BisectAbort) throw error;
						lastError = (error as Error).message;
					}
				}
				return { verdict: "skip", reason: `the test couldn't run (${tries} tries): ${lastError.slice(0, 500)}`, index, candidate, tries };
			}),
		);
		if (round === 1 && tested.length > 1 && tested.every((t) => t.verdict === "skip")) {
			throw new BisectAbort(`every build of round 1 was skipped, so no build can be tested (a broken --repro?): ${tested[0].reason}`);
		}
		for (const t of tested) verdicts.set(t.index, t);
		// The earliest bad in the range is the new top; the newest good below it the new bottom.
		const bads = tested.filter((t) => t.verdict === "bad").map((t) => t.index);
		const newHi = bads.length ? Math.min(...bads) : hi;
		for (const t of tested) {
			if (t.verdict === "good" && t.index > newHi) flaky.push(`${t.candidate.artifactId} passed although the older ${candidates[newHi].artifactId} failed (round ${round}: flaky, or fixed again later)`);
		}
		const goods = tested.filter((t) => t.verdict === "good" && t.index < newHi).map((t) => t.index);
		lo = Math.max(lo, ...goods);
		hi = newHi;
		let left = 0;
		for (let i = lo + 1; i < hi; i++) if (!verdicts.has(i)) left++;
		const done: Round = { round, tested, lo, hi, left };
		rounds.push(done);
		options.onRound?.(done, { candidates });
	}
	const ambiguous: number[] = [];
	for (let i = lo + 1; i < hi; i++) if (verdicts.get(i)?.verdict === "skip") ambiguous.push(i);
	return { candidates, rounds, lastGood: lo, firstBad: hi, ambiguous, flaky, tests };
}

/** A candidate's verdict from its cloud-test result (see the module comment). */
export function verdictFrom(raw: GateRaw, withRepro: boolean): Probe {
	const verdict = judgeGate(raw);
	const first = verdict.problems[0];
	const firstLine = first ? `${first.phase}: ${first.message.split("\n")[0].slice(0, 300)}` : "";
	if (raw.fatal && (raw.phase ?? "load") === "load") return { verdict: "skip", reason: `couldn't load the build: ${raw.fatal.slice(0, 300)}` };
	if (!withRepro) return verdict.ok ? { verdict: "good", reason: "the cloud test passed" } : { verdict: "bad", reason: `${verdict.problems.length} problem(s), first ${firstLine}` };
	const repro = raw.repro;
	if (!repro) return { verdict: "skip", reason: `the repro didn't run${firstLine ? ` (${firstLine})` : ""}` };
	if (!repro.done) return { verdict: "bad", reason: `the repro didn't finish within ${Math.round(repro.seconds)} s` };
	if (!repro.ok) return { verdict: "bad", reason: `the repro threw: ${repro.value.slice(0, 300)}` };
	if (repro.kind === "boolean" && repro.value === "false") return { verdict: "bad", reason: "the repro returned false" };
	if (repro.kind === "string") return { verdict: "bad", reason: `the repro returned: ${repro.value.slice(0, 300)}` };
	return { verdict: "good", reason: `the repro passed${repro.kind !== "nil" ? ` (returned ${repro.value.slice(0, 80)})` : ""}` };
}

/**
 * At most `limit` task creations in any `windowMs` (Luau Execution: 5 a minute per key owner). Shared by a round's
 * parallel tests; found live 2026-12-24: without it a second round's creations all came back 429.
 */
export class CreationWindow {
	private stamps: number[] = [];

	constructor(
		private readonly limit = 5,
		private readonly windowMs = 61_000,
		private readonly now: () => number = Date.now,
		private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
	) {}

	/** Waits for a free slot, then takes it. */
	async take(): Promise<void> {
		for (;;) {
			const now = this.now();
			this.stamps = this.stamps.filter((at) => now - at < this.windowMs);
			if (this.stamps.length < this.limit) {
				this.stamps.push(now);
				return;
			}
			await this.sleep(this.stamps[0] + this.windowMs - now);
		}
	}

	/** After a 429 anyway (another tool on the same key owner): treat the window as full from now. */
	saturate(): void {
		const now = this.now();
		this.stamps = Array.from({ length: this.limit }, () => now);
	}
}
