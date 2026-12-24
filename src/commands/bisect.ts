/**
 * `typetorch bisect --good <ref> --bad <ref>`: the first bad build between two, several builds tested at once
 * (bisect.ts). No rebuilds: every candidate is an uploaded asset, loaded by id in a Luau Execution task.
 */
import { readFileSync } from "node:fs";
import { flagBool, flagInt, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { latestPublishedVersion } from "../assets.ts";
import { BisectAbort, bisect, CreationWindow, branchCandidates, DEFAULT_BISECT_SECONDS, MAX_PARALLEL, roundsFor, verdictFrom, type BisectResult, type Candidate, type Probe, type Round } from "../bisect.ts";
import { gateScript, LUAU_SCOPES, MAX_TEST_SECONDS, parseGate, type GateInput } from "../cloudtest.ts";
import type { Project } from "../config.ts";
import { matchDeployment } from "../deployments.ts";
import { bold, dim, emitJson, green, info, isJson, red, warn, yellow } from "../log.ts";
import { branchNameError } from "../naming.ts";
import { ApiError, type OpenCloud } from "../opencloud.ts";
import { query } from "../proc.ts";
import { sleep } from "../runtime.ts";
import { openCloud, project, withLocal } from "./common.ts";
import { gateInput } from "./test.ts";

export const bisectFlags = {
	good: "string",
	bad: "string",
	branch: "string",
	repro: "string",
	seconds: "string",
	parallel: "string",
	"dry-run": "boolean",
} as const;

export const BISECT_USAGE = `typetorch bisect --good <ref> --bad <ref> [--branch <b>] [--repro <file.luau>] [--seconds <n>] [--parallel <n>]
                 [--dry-run] [--json]

  Finds the first bad build between a good and a bad one. No rebuilds: every build TypeTorch uploaded is an asset
  that loads by id, so the candidates are the branch's uploads and deployments between the two (uploads.jsonl,
  deployments.jsonl; one per artifact id, oldest first). Each round tests --parallel builds at once (default and most
  ${MAX_PARALLEL}: Luau Execution allows 5 task creations a minute), spread over what is left, so 40 builds take 3 rounds.
  A <ref> is a #seq, asset id, artifact id (or a 7+ character prefix) or commit, as in typetorch test.

  Each build runs the cloud test's harness in a Luau Execution task on the place's latest published version: LoadAsset,
  the kernel's mount checks, boot with a stub kernel, require Shared, then:
    without --repro  run --seconds (default ${DEFAULT_BISECT_SECONDS}); any error after the load makes the build bad
    --repro <file>   your Luau instead of the plain run, as a function body; \`local ctx = ...\` gives
                     { tree, kernel, artifact, seconds }. Returning false or a string (why), throwing, or running past
                     --seconds means bad; anything else good. Builds it couldn't run on (mount or boot failed) are skipped.
  A build that can't be loaded is skipped; a task that couldn't run is tried once more, then skipped. Skipped builds
  can leave a short list as the answer; if all of round 1 is skipped (a broken repro?) the bisect stops. A good build
  above a bad one is reported (flaky, or fixed again later); the search follows the earliest bad.
  Prints each round, then the first bad build, the last good one and the git log between their commits.
  --branch    whose builds (default: the --bad build's branch)
  --dry-run   list the candidates and the round count; run nothing
  Uses the assets key (${LUAU_SCOPES}; asset:read on the place for its version list). No servers are started; a task
  can't be cancelled, so after Ctrl+C the open ones end at their own timeout (--seconds + 90 s).`;

export interface BisectDeps {
	/** The assets client (Luau Execution, the place's versions). */
	oc?: Pick<OpenCloud, "runLuau" | "placeVersions">;
	/** Replaces the Luau Execution tester (tests). */
	tester?: (candidate: Candidate) => Promise<Probe>;
	/** The creation window's clock and timer (tests). */
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

/** How long a test waits out 429s (another tool on the same key owner) before it counts as a failed try. */
const RATE_LIMIT_PATIENCE_MS = 5 * 60_000;

interface Resolved {
	branch: string;
	candidates: Candidate[];
	good: number;
	bad: number;
}

/** The branch's candidates and where the two refs sit in them. */
export function resolveRange(proj: Project, goodRef: string, badRef: string, branchFlag?: string): Resolved {
	const history = withLocal(proj);
	const rows = [...history.local, ...history.uploads.map((u) => ({ ...u, seq: -1 }))];
	const find = (ref: string, flag: string, branch?: string) => {
		const match = matchDeployment(rows, ref, branch);
		if (!match) throw new UsageError(`${flag} ${ref}: nothing matches it in the deployments or uploads (${history.stateDir}); pass a #seq, asset id, artifact id or commit`);
		return match;
	};
	const badMatch = find(badRef, "--bad", branchFlag);
	const branch = branchFlag ?? badMatch.branch;
	const goodMatch = find(goodRef, "--good", branch);
	const candidates = branchCandidates(history.uploads, history.local, branch);
	const at = (match: { artifactId: string; branch: string }, flag: string, ref: string) => {
		const index = candidates.findIndex((c) => c.artifactId === match.artifactId);
		if (index === -1) throw new UsageError(`${flag} ${ref} is ${match.artifactId} on ${match.branch}, not a build of ${branch}; pass --branch or a build of ${branch}`);
		return index;
	};
	const good = at(goodMatch, "--good", goodRef);
	const bad = at(badMatch, "--bad", badRef);
	if (good === bad) throw new UsageError(`--good and --bad are the same build (${candidates[good].artifactId})`);
	if (good > bad) throw new UsageError(`--good ${candidates[good].artifactId} (${candidates[good].at}) is newer than --bad ${candidates[bad].artifactId} (${candidates[bad].at}); swap them`);
	return { branch, candidates, good, bad };
}

function label(c: Candidate): string {
	const seqs = c.seqs.length ? ` #${c.seqs.join(",#")}` : "";
	return `${c.artifactId}${seqs} (asset ${c.assetId}, ${c.at.replace("T", " ").slice(0, 16)})`;
}

const MARK: Record<Probe["verdict"], (text: string) => string> = { good: green, bad: red, skip: yellow };

function shortCommit(c: Candidate | undefined): string | undefined {
	if (!c?.commit || c.dirty) return undefined;
	return c.commit;
}

/** `git log --oneline good..bad` in the project, when both commits are known and clean. */
export function commitLog(root: string, good: Candidate | undefined, bad: Candidate | undefined): { range?: string; log?: string[]; note?: string } {
	// A dirty last-good build still says where its code started; a dirty first-bad one can't be pinned to a commit.
	const from = good?.commit;
	const to = shortCommit(bad);
	if (bad?.dirty) return { note: `the first bad build was built from uncommitted changes on ${bad.commit ?? "?"}` };
	if (!from || !to) return { note: "no commit range (a build without a known commit)" };
	if (from === to || from.startsWith(to) || to.startsWith(from)) return { range: `${from}..${to}`, note: "both builds come from the same commit (the difference is in the build, not the code)" };
	const range = `${from}..${to}`;
	const out = query(["git", "log", "--oneline", "--no-decorate", "-n", "50", range], root);
	if (out === undefined) return { range, note: "git log failed here (commits not in this checkout?)" };
	return { range, log: out ? out.split("\n") : [], ...(good?.dirty ? { note: `the last good build had uncommitted changes on top of ${from}` } : {}) };
}

export async function bisectCommand(args: ParsedArgs, deps: BisectDeps = {}) {
	if (args.positionals.length) throw new UsageError(`unexpected argument "${args.positionals[0]}"`);
	const goodRef = flagString(args, "good");
	const badRef = flagString(args, "bad");
	if (!goodRef || !badRef) throw new UsageError("typetorch bisect needs --good <ref> and --bad <ref>");
	const branchFlag = flagString(args, "branch");
	if (branchFlag && branchNameError(branchFlag)) throw new UsageError(branchNameError(branchFlag)!);
	const seconds = flagInt(args, "seconds", DEFAULT_BISECT_SECONDS);
	if (seconds < 1 || seconds > MAX_TEST_SECONDS) throw new UsageError(`--seconds must be from 1 to ${MAX_TEST_SECONDS}`);
	const parallel = flagInt(args, "parallel", MAX_PARALLEL);
	if (parallel < 1 || parallel > MAX_PARALLEL) throw new UsageError(`--parallel must be from 1 to ${MAX_PARALLEL} (Luau Execution allows 5 task creations a minute)`);
	const reproFile = flagString(args, "repro");
	let repro: string | undefined;
	if (reproFile) {
		try {
			repro = readFileSync(reproFile, "utf8");
		} catch (error) {
			throw new UsageError(`--repro ${reproFile}: ${(error as Error).message}`);
		}
	}
	const proj = project(args);
	const range = resolveRange(proj, goodRef, badRef, branchFlag);
	const between = range.candidates.slice(range.good + 1, range.bad);
	const goodBuild = range.candidates[range.good];
	const badBuild = range.candidates[range.bad];
	const json = isJson();
	if (!json) {
		info(bold(`bisect ${range.branch}: ${between.length} build(s) between`));
		info(`  good  ${label(goodBuild)}`);
		info(`  bad   ${label(badBuild)}`);
		info(dim(`  ${parallel} at a time: at most ${roundsFor(between.length, parallel)} round(s); ${repro ? `repro ${reproFile}` : `any error within ${seconds} s`} decides`));
	}
	if (flagBool(args, "dry-run")) {
		if (json) return emitJson({ dryRun: true, branch: range.branch, good: goodBuild, bad: badBuild, candidates: between, rounds: roundsFor(between.length, parallel) });
		for (const c of between) info(dim(`        ${label(c)}`));
		return;
	}

	const tester = deps.tester ?? (await luauTester(proj, range.branch, seconds, repro, deps));
	const result = await bisect(between, tester, {
		parallel,
		onStart: (round, picks) => {
			if (!json) info(`round ${round}: testing ${picks.length} build(s)...`);
		},
		onRound: (round) => {
			if (!json) printRound(round, between.length);
		},
	});
	const report = summarize(result, goodBuild, badBuild);
	const commits = commitLog(proj.root, report.lastGood, report.firstBad);
	if (json) return emitJson({ branch: range.branch, good: goodBuild, bad: badBuild, ...report, commits, rounds: result.rounds.map(roundJson), tests: result.tests });
	info("");
	if (report.ambiguous.length) {
		info(bold(yellow(`the first bad build is one of ${report.ambiguous.length + 1} (skipped builds in the way):`)));
		for (const c of [...report.ambiguous, report.firstBad]) info(`  ${label(c)}`);
	} else {
		info(bold(red(`first bad build: ${label(report.firstBad)}`)) + (report.firstBadUntested ? dim("  (the --bad build: every build after the last good one passed)") : ""));
		if (report.firstBadReason) info(dim(`  ${report.firstBadReason}`));
	}
	info(green(`last good build: ${label(report.lastGood)}`));
	for (const note of result.flaky) warn(`flaky: ${note}`);
	if (commits.log?.length) {
		info(bold(`commits ${commits.range} (${commits.log.length}${commits.log.length === 50 ? "+" : ""}):`));
		for (const line of commits.log) info(`  ${line}`);
	}
	if (commits.note) info(dim(`commits: ${commits.note}${commits.range && !commits.log?.length ? ` (${commits.range})` : ""}`));
	info(dim(`${result.rounds.length} round(s), ${result.tests} task(s)`));
}

function printRound(round: Round, total: number) {
	for (const t of round.tested) {
		info(`  ${MARK[t.verdict](t.verdict.padEnd(4))}  ${label(t.candidate)}${t.tries > 1 ? dim(` (${t.tries} tries)`) : ""}`);
		info(dim(`        ${t.reason}`));
	}
	info(dim(`  ${round.left} of ${total} build(s) left`));
}

function roundJson(round: Round) {
	return { round: round.round, left: round.left, tested: round.tested.map((t) => ({ artifactId: t.candidate.artifactId, assetId: t.candidate.assetId, verdict: t.verdict, reason: t.reason, tries: t.tries, ...(t.seconds !== undefined ? { seconds: t.seconds } : {}), ...(t.task ? { task: t.task } : {}) })) };
}

export function summarize(result: BisectResult, good: Candidate, bad: Candidate) {
	const at = (i: number) => (i < 0 ? good : i >= result.candidates.length ? bad : result.candidates[i]);
	const firstBadTest = result.rounds.flatMap((r) => r.tested).find((t) => t.index === result.firstBad);
	return {
		firstBad: at(result.firstBad),
		firstBadUntested: result.firstBad >= result.candidates.length,
		...(firstBadTest ? { firstBadReason: firstBadTest.reason } : {}),
		lastGood: at(result.lastGood),
		ambiguous: result.ambiguous.map(at),
		flaky: result.flaky,
	};
}

/** Runs each candidate in a Luau Execution task on the place's latest published version. */
async function luauTester(proj: Project, branch: string, seconds: number, repro: string | undefined, deps: BisectDeps): Promise<(candidate: Candidate) => Promise<Probe>> {
	const oc = deps.oc ?? openCloud("assets")!;
	const now = deps.now ?? Date.now;
	const pause = deps.sleep ?? sleep;
	const window = new CreationWindow(5, 61_000, now, pause);
	const place = proj.config;
	let version: number | undefined;
	try {
		version = latestPublishedVersion(await oc.placeVersions(place.placeId, 1)).version;
	} catch (error) {
		warn(`can't list the place's versions (${(error as Error).message.slice(0, 200)}); testing on its latest version (the assets key needs asset:read on the place)`);
	}
	return async (candidate) => {
		const input: GateInput = { ...gateInput(proj, { assetId: candidate.assetId, artifactId: candidate.artifactId, branch, seconds, swap: false }), ...(repro !== undefined ? { repro } : {}) };
		const started = performance.now();
		let run: Awaited<ReturnType<OpenCloud["runLuau"]>>;
		const since = now();
		for (;;) {
			await window.take();
			try {
				run = await oc.runLuau(place.universeId, place.placeId, gateScript(input), Math.min(300, 90 + seconds), version !== undefined ? { version } : {});
				break;
			} catch (error) {
				if (error instanceof ApiError && error.isScopeError) throw new BisectAbort(`Luau Execution was refused (${error.status}): the assets key (OPENCLOUD_ASSETS_KEY or the shared key) needs ${LUAU_SCOPES}`);
				if (!(error instanceof ApiError && error.status === 429) || now() - since > RATE_LIMIT_PATIENCE_MS) throw error;
				// Someone else on the same key owner used the minute's creations: wait a full window.
				window.saturate();
			}
		}
		if (run.state !== "COMPLETE") throw new Error(`the task ended ${run.state}${run.error ? `: ${JSON.stringify(run.error).slice(0, 300)}` : ""}`);
		const probe = verdictFrom(parseGate(run.results), repro !== undefined);
		return { ...probe, seconds: Math.round(performance.now() - started) / 1000, ...(run.path ? { task: run.path } : {}) };
	};
}
