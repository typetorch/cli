/**
 * The stale-checkout guard (plans/40 item 2), for `deploy` to a prod-channel branch ONLY (never rollback, promote or
 * approve, which pick an existing build on purpose). It compares the live head's commit (the DataStore head the deploy
 * read; 7 hex digits, the same as `$git("Commit")`) with the commit being built:
 *
 *   - the live commit is an ancestor of the build (or the same commit): the normal case, it passes;
 *   - the live commit isn't in this clone: refused with a `git fetch` hint (never passes silently: a teammate's deploy
 *     from a commit this clone has never seen is exactly what the guard is for);
 *   - the build is strictly behind the live commit: refused (deploying it would undo what is live);
 *   - diverged (a hotfix branch, a cherry-pick): a warning when the live deploy is in this machine's log (it was made
 *     here, so whoever deploys knows about it), else refused.
 *
 * `--replace-live` overrides every refusal. A backtest over four real single-machine deploy logs (142 prod deploy
 * pairs, short commits only) refused none and warned on 3 diverged pairs (e.g. a 2-commit hotfix); it couldn't
 * exercise the other-machine cases.
 */
import { query } from "./proc.ts";

export type StaleVerdict =
	| { kind: "pass"; why: string }
	| { kind: "warn"; why: string }
	| { kind: "refuse"; why: string };

export class StaleCheckoutError extends Error {
	override name = "StaleCheckoutError";
}

export interface GitAncestry {
	/** The full hash of `commit` in this clone, or undefined when the clone doesn't have it. */
	resolve(commit: string): string | undefined;
	/** `git merge-base --is-ancestor a b`. */
	isAncestor(a: string, b: string): boolean;
}

export function gitAncestry(cwd: string): GitAncestry {
	return {
		resolve: (commit) => (/^[0-9a-f]{4,40}$/i.test(commit) ? query(["git", "rev-parse", "--verify", "--quiet", `${commit}^{commit}`], cwd) || undefined : undefined),
		isAncestor: (a, b) => query(["git", "merge-base", "--is-ancestor", a, b], cwd) !== undefined,
	};
}

export function staleVerdict(input: {
	/** The live head's commit (short), its seq and asset. */
	live: { commit: string; seq: number; assetId: number; artifactId: string } | undefined;
	/** The build's full commit hash ("" outside git). */
	build: string;
	git: GitAncestry;
	/** This machine's deploy log rows (the diverged case: was the live deploy made here?). */
	localRows: readonly { seq: number; assetId: number }[];
}): StaleVerdict {
	const { live, build, git } = input;
	if (!live) return { kind: "pass", why: "no live head" };
	if (!live.commit) return { kind: "pass", why: `the live head #${live.seq} records no commit` };
	if (!build) return { kind: "warn", why: `this build has no git commit, so it can't be compared with the live commit ${live.commit} (#${live.seq})` };
	const liveHash = git.resolve(live.commit);
	if (!liveHash) {
		return {
			kind: "refuse",
			why: `the live commit ${live.commit} (#${live.seq} ${live.artifactId}) is not in this clone, so this deploy can't be checked against it: someone deployed a commit you don't have. Run \`git fetch\` (then merge or rebase onto it) and deploy again`,
		};
	}
	if (git.isAncestor(liveHash, build)) return { kind: "pass", why: `the build contains the live commit ${live.commit}` };
	if (git.isAncestor(build, liveHash)) {
		return {
			kind: "refuse",
			why: `this checkout (${build.slice(0, 7)}) is behind the live commit ${live.commit} (#${live.seq} ${live.artifactId}): deploying it would undo what is live. Pull first (git pull), or use typetorch rollback to go back on purpose`,
		};
	}
	const madeHere = input.localRows.some((row) => row.seq === live.seq && row.assetId === live.assetId);
	const diverged = `this checkout (${build.slice(0, 7)}) and the live commit ${live.commit} (#${live.seq} ${live.artifactId}) have diverged: the live commit's changes are not in this build`;
	if (madeHere) return { kind: "warn", why: `${diverged} (the live deploy was made from this machine; make sure its changes are meant to go)` };
	return { kind: "refuse", why: `${diverged}, and the live deploy wasn't made from this machine. Merge it first (git fetch, then merge or rebase)` };
}

/** Applies the verdict: a refusal throws unless `replaceLive`; returns the line to warn with, if any. */
export function applyStaleVerdict(verdict: StaleVerdict, replaceLive: boolean): string | undefined {
	if (verdict.kind === "pass") return undefined;
	if (verdict.kind === "warn") return verdict.why;
	if (replaceLive) return `replacing the live build anyway (--replace-live): ${verdict.why.split(". ")[0]}`;
	throw new StaleCheckoutError(`refusing to deploy: ${verdict.why}; or pass --replace-live to replace it anyway`);
}
