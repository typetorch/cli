/**
 * The automatic rollback `--wait` runs when a deploy's failures cross the threshold (fleet.ts `rollbackDecision`;
 * user decision 2026-10-05, replacing "never roll back by itself"):
 *   1. pick the previous artifact: the deploy's `from` (the head it replaced), else the newest earlier different one,
 *      from the live history (livehead.ts: the DataStore heads and deployments, this machine's log as the fallback);
 *   2. post a critical `auto_rollback` alert to the fleet API (ingest token), or print it without one;
 *   3. at a terminal, a 10 s notice ("Ctrl+C keeps the new build"); without one, no wait;
 *   4. after the notice, the branch head is read again: a deploy that landed meanwhile (someone else's fix) stops the
 *      rollback ("superseded"), and the release itself is a compare-and-set on the failed deploy's head;
 *   5. the same release path as `typetorch rollback` (release.ts, action "rollback"): signed with both keys on a
 *      prod-channel branch (the deployer's PC holds them); the reason goes on the deployment line (`autoRollback`)
 *      and, when the deploy came from a proposal, as an `auto_rollback` proposal event;
 *   6. then waits for the rollback's own reports (no second automatic rollback).
 * Below a one-way deploy's data floor it never goes (no --force-data here); a one-way deploy itself never gets here.
 * The approval policy isn't asked again: the person who approved the deploy chose --wait with auto-rollback.
 */
import { appendProposalEvent } from "../proposals.ts";
import type { Project } from "../config.ts";
import { matchDeployment, previousDifferent, type LocalDeployment } from "../deployments.ts";
import type { FleetClient } from "../fleet.ts";
import { gitInfo } from "../git.ts";
import { interaction, type Interaction } from "../interact.ts";
import type { KeyRole } from "../keyfiles.ts";
import { bold, info, red, Stopwatch, warn } from "../log.ts";
import type { Channel } from "../naming.ts";
import type { OpenCloud } from "../opencloud.ts";
import { progress } from "../progress.ts";
import type { DualSigner } from "../signing.ts";
import { projectStateDir, signerFor } from "./common.ts";
import { DataFloorError } from "../floor.ts";
import { describeHead, HeadMovedError, liveHistory, readLiveHead } from "../livehead.ts";
import type { AutoRollbackHook } from "./fleet.ts";
import { MissingScopesError, release, type ReleaseResult } from "./release.ts";

export const ROLLBACK_NOTICE_SECONDS = 10;

/** The 10 s window: resolves "kept" on Ctrl+C, "go" when the time is up. Without a terminal: "go" at once. */
export async function countdown(io: Interaction, seconds: number, text: string): Promise<"go" | "kept"> {
	if (!io.interactive) return "go";
	info(red(bold(text)));
	return progress().suspend(
		() =>
			new Promise<"go" | "kept">((resolve) => {
				const onSigint = () => {
					clearTimeout(timer);
					resolve("kept");
				};
				const timer = setTimeout(() => {
					process.removeListener("SIGINT", onSigint);
					resolve("go");
				}, seconds * 1000);
				process.once("SIGINT", onSigint);
			}),
	);
}

export interface AutoRollbackInput {
	proj: Project;
	/** A client with the deploy key (messages). */
	oc: OpenCloud;
	fleet: FleetClient;
	/** The deploy that failed. */
	deployed: LocalDeployment;
	branchChannel: Channel;
	keyPaths: Record<KeyRole, string>;
	/** Tests: both keys already loaded. */
	signer?: DualSigner;
	io?: Interaction;
	/** Tests: replaces the 10 s window. */
	countdown?: (seconds: number, text: string) => Promise<"go" | "kept">;
	/** Waits for the rollback's own reports (fleet.ts waitForFleet without auto-rollback). */
	waitAfter?: (result: ReleaseResult) => Promise<unknown>;
}

/** The hook `waitForFleet` calls when the threshold is met. */
export function autoRollbackHook(input: AutoRollbackInput, threshold: number): AutoRollbackHook {
	return {
		threshold,
		run: async ({ reason }) => {
			const { proj, deployed } = input;
			const live = await liveHistory(proj, input.oc);
			if (!live.live) warn(`auto-rollback: the live history couldn't be read (${live.error ?? "unknown"}); choosing from this machine's log only`);
			const history = live.history;
			const target =
				(deployed.fromAssetId !== undefined ? matchDeployment(history.rows.filter((d) => d.assetId === deployed.fromAssetId), String(deployed.fromAssetId), deployed.branch) : undefined) ??
				previousDifferent(history.rows, deployed.branch, deployed);
			if (!target) {
				warn(`auto-rollback: ${deployed.branch} has no earlier artifact to roll back to; nothing changed`);
				return { rolledBack: false };
			}
			const alertText = `auto-rollback of ${deployed.branch}: #${deployed.seq} ${deployed.artifactId} -> ${target.artifactId} (#${target.seq}): ${reason}`;
			try {
				const sent = await input.fleet.postAlert({ level: "critical", code: "auto_rollback", message: alertText, branch: deployed.branch, seq: deployed.seq, artifact: deployed.artifactId });
				if (!sent) info(red(`ALERT auto_rollback (not posted: no TYPETORCH_API_KEY): ${alertText}`));
			} catch (error) {
				warn(`posting the auto_rollback alert failed (${(error as Error).message}): ${alertText}`);
			}
			const wait = input.countdown ?? ((seconds: number, text: string) => countdown(input.io ?? interaction(), seconds, text));
			const decision = await wait(ROLLBACK_NOTICE_SECONDS, `rolling back ${deployed.branch} to ${target.artifactId} in ${ROLLBACK_NOTICE_SECONDS} s: Ctrl+C keeps the new build`);
			if (decision === "kept") {
				info(bold(`kept #${deployed.seq} ${deployed.artifactId} on ${deployed.branch} (Ctrl+C); roll back later with: typetorch rollback --branch ${deployed.branch} --to ${target.artifactId}`));
				return { rolledBack: false, kept: true };
			}
			// Superseded: someone deployed (a fix, a rollback of their own) while the deploy was failing or during the notice.
			const now = await readLiveHead(input.oc, proj, deployed.branch);
			if (now.readable && now.head && (now.head.seq !== deployed.seq || now.head.assetId !== deployed.assetId) && now.head.seq > deployed.seq) {
				const stopped = `${deployed.branch} moved to ${describeHead(now.head)} after #${deployed.seq}`;
				warn(`auto-rollback stopped: ${stopped}; nothing changed (the newer deploy is left alone)`);
				return { rolledBack: false, stopped };
			}
			if (!now.readable) warn(`auto-rollback: the live head couldn't be read again (${now.error ?? "unknown"}); rolling back without the superseded check`);
			const signer = input.branchChannel === "prod" ? (input.signer ?? signerFor(proj, "prod", input.keyPaths)) : undefined;
			let result: ReleaseResult;
			try {
				result = await release({
				proj,
				oc: input.oc,
				history,
				action: "rollback",
				// Compare-and-set on the failed deploy: a deploy landing between the re-read and the write stops it too.
				expected: { seq: deployed.seq, assetId: deployed.assetId, artifactId: deployed.artifactId, commit: deployed.commit },
				// The rollback is the safety action: it goes out by message even when the head can't be stored.
				allowNotDurable: true,
				branch: deployed.branch,
				artifact: {
					artifactId: target.artifactId,
					assetId: target.assetId,
					channel: target.channel,
					commit: target.commit,
					commitHash: target.commitHash,
					dirty: target.dirty,
					sources: target.sources,
				},
				by: gitInfo(proj.root).userName,
				force: false,
				note: `auto-rollback: ${reason}`,
				assetName: target.assetName,
				watch: new Stopwatch(),
				branchChannel: input.branchChannel,
				signer,
				extra: {
					changes: [`auto-rollback from #${deployed.seq} (${deployed.artifactId}) to #${target.seq} (${target.artifactId})`],
					proposedBy: "auto-rollback",
					autoRollback: { reason, fromSeq: deployed.seq, fromArtifactId: deployed.artifactId },
					...(target.sha256 ? { sha256: target.sha256 } : {}),
					...(target.protocolHash ? { protocolHash: target.protocolHash } : {}),
				},
				});
			} catch (error) {
				if (!(error instanceof HeadMovedError || error instanceof DataFloorError || error instanceof MissingScopesError)) throw error;
				warn(`auto-rollback stopped: ${error.message}`);
				return { rolledBack: false, stopped: error.message };
			}
			if (deployed.proposalId) appendProposalEvent(projectStateDir(proj), { event: "auto_rollback", id: deployed.proposalId, seq: result.entry.seq, reason: reason.slice(0, 300) });
			info(red(bold(`rolled back #${deployed.seq} ${deployed.branch}: #${result.entry.seq} -> ${target.artifactId} (asset ${target.assetId})`)));
			await input.waitAfter?.(result);
			return { rolledBack: true, seq: result.entry.seq };
		},
	};
}
