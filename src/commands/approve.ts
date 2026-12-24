/**
 * Approving deploys (user decision: "approve each deploy myself"; signing was removed later the same day, the simple
 * approval step stays). Agents, the dev-server and scripts may PREPARE a deploy; only a person at an interactive
 * terminal publishes it.
 *
 *   typetorch approve [id]          pending proposals (newest first) -> details -> y/N -> publish -> log
 *   typetorch reject <id>           drops a proposal
 *   typetorch proposals [--all]     lists them (non-interactive)
 *
 * How a deploy/rollback/promote ends (`releaseMode`):
 *   - approval required by typetorch.json "approval" ("all" by default, or "prod" for prod-channel branches):
 *     - a person at a terminal (proposer "cli", no --propose): the proposal is written and the y/N follows at once
 *       (one command);
 *     - anyone else (an agent, the dev-server, --propose): the proposal is written and nothing is published;
 *   - approval not required ("none", or "prod" for a dev-channel branch): published at once.
 *
 * Signing is separate from approval (plans/03 "Signed prod messages and heads"): whatever ends up publishing a release
 * to a prod-channel branch (the y/N here, or "approval": "none") signs it with both key files (`sig` + `sigF`); the
 * keys are loaded before the y/N so a missing key fails early. Dev-channel releases are never signed. The approval
 * itself is enforced by the CLI only; for dev-channel branches (unsigned) anything holding the Open Cloud deploy key can
 * still publish a message (S-C2 stays open for dev servers by design).
 */
import { flagBool, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { approvalRequired, type ApprovalPolicy, type Project } from "../config.ts";
import type { LiveHead } from "../deployments.ts";
import { settings } from "../env.ts";
import { gitInfo } from "../git.ts";
import { interaction, NotInteractiveError, type Interaction } from "../interact.ts";
import { mergeKeys } from "../keyasset.ts";
import { bold, dim, emitJson, formatTimings, info, isJson, red, Stopwatch, table, warn, yellow } from "../log.ts";
import { branchChannel, formatSources, strictest, type Channel } from "../naming.ts";
import { DEPLOY_TOPIC, type OpenCloud } from "../opencloud.ts";
import { newestSigned } from "./keys.ts";
import {
	age,
	appendProposal,
	appendProposalEvent,
	findProposal,
	importProposals,
	pendingProposals,
	PROPOSER_PATTERN,
	readProposals,
	type Proposal,
	type ProposalArtifact,
	type ProposalKind,
	type ProposalState,
} from "../proposals.ts";
import type { KeyRole } from "../keyfiles.ts";
import type { DualSigner } from "../signing.ts";
import {
	describeSigning,
	openCloud,
	project,
	projectStateDir,
	readHistory,
	signerFor,
	signingKeyPaths,
	signingStatus,
	type History,
} from "./common.ts";
import { checkChannelGuard, checkPromoteChannel } from "./deploy.ts";
import { describeRollbackSetting, fleetFor, rollbackSetting, waitSeconds, waitForFleet, WAIT_FLAGS, type FleetDeps, type RollbackSetting, type WaitResult } from "./fleet.ts";
import { autoRollbackHook } from "./autorollback.ts";
import { encodeDeployMessage } from "../opencloud.ts";
import { makeEntry, messageFor, release, type ReleaseResult } from "./release.ts";
import { autoRefreshBackup } from "./backup.ts";
import { describeTest, GATE_FLAGS, gateRelease, type TestDeps } from "./test.ts";
import { gatePolicy, skipReason, type TestSummary } from "../cloudtest.ts";
import { checkRollout, parseRollout } from "../rollout.ts";
import { readSharedSeq } from "../seqstore.ts";
import { describeHead, historyForRelease, readLiveHead, type ExpectedHead } from "../livehead.ts";
import { checkFloor, checkOneWayBuild, DataFloorError, dataFactsFor, describeFloor, oneWayPlan, planRequest, readFloors, type OneWayPlan } from "../floor.ts";

export const PROPOSED_BY_VAR = "TYPETORCH_PROPOSED_BY";

export interface Proposer {
	name: string;
	/** Given with --proposed-by or TYPETORCH_PROPOSED_BY (not inferred). */
	explicit: boolean;
}

/** --proposed-by, else TYPETORCH_PROPOSED_BY, else "cli" for a person at a terminal and "agent" for anything else. */
export function resolveProposer(flag: string | undefined, interactive: boolean): Proposer {
	const given = flag ?? settings().get(PROPOSED_BY_VAR)?.value;
	if (given !== undefined) {
		const name = given.trim().toLowerCase();
		if (!PROPOSER_PATTERN.test(name)) throw new UsageError(`--proposed-by must match ${PROPOSER_PATTERN} (e.g. cli, agent, dev-server/claude)`);
		return { name, explicit: true };
	}
	return { name: interactive ? "cli" : "agent", explicit: false };
}

export type ReleaseMode = { kind: "approve-now" } | { kind: "propose" } | { kind: "publish" };

/** How a release ends (see the module comment). */
export function releaseMode(input: { policy: ApprovalPolicy; branchChannel: Channel; proposer: Proposer; interactive: boolean; propose: boolean }): ReleaseMode {
	if (input.propose) return { kind: "propose" };
	if (!approvalRequired(input.policy, input.branchChannel)) return { kind: "publish" };
	const person = input.interactive && input.proposer.name === "cli";
	return person ? { kind: "approve-now" } : { kind: "propose" };
}

/** The mode for a command. */
export function modeFor(proj: Project, args: ParsedArgs, branchChannel: Channel, io: Interaction = interaction()): { mode: ReleaseMode; proposer: Proposer } {
	const proposer = resolveProposer(flagString(args, "proposed-by"), io.interactive);
	const mode = releaseMode({ policy: proj.config.approval, branchChannel, proposer, interactive: io.interactive, propose: flagBool(args, "propose") });
	return { mode, proposer };
}

/** The human description of a proposal (approve shows it before asking). */
export function describeProposal(state: ProposalState, head: LiveHead | undefined, now = Date.now()): string[] {
	const p = state.proposal;
	const a = p.artifact;
	const lines = [
		bold(`${p.kind} ${a.artifactId} -> ${p.branch}`) + `  (proposal ${p.id}, ${p.branchChannel}-channel branch)`,
		`  artifact   ${a.artifactId}  asset ${a.assetId}  ${a.channel} channel${a.dirty ? yellow("  DIRTY build") : ""}`,
		`  commit     ${a.commit || "uncommitted"}${a.sources ? `   sources ${formatSources(a.sources)}` : ""}`,
	];
	if (a.bytes !== undefined || a.builtAt) lines.push(`  payload    ${a.bytes !== undefined ? `${(a.bytes / 1024).toFixed(1)} KB` : "?"}${a.builtAt ? `  built ${a.builtAt.replace("T", " ").slice(0, 19)} UTC` : ""}`);
	lines.push(`  proposed   by ${p.proposedBy} (${p.by}), ${age(p.at, now)} ago; expires in ${age(new Date(now).toISOString(), Date.parse(p.expiresAt))}`);
	if (p.message) lines.push(`  message    ${p.message}`);
	if (p.hotfixDraft !== undefined) lines.push(yellow(`  hotfix     drafted by a coding agent from hotfix draft ${p.hotfixDraft} (typetorch hotfix show ${p.hotfixDraft}): read the diff before you approve`));
	for (const change of p.changes ?? []) lines.push(`  change     ${change}`);
	const live = head ? `${head.artifactId} (asset ${head.assetId}, #${head.seq})` : "nothing yet";
	lines.push(`  replaces   ${live}`);
	if (p.from && head && (p.from.assetId !== head.assetId || p.from.seq !== head.seq)) {
		lines.push(yellow(`  note       the branch moved since the proposal (it ran ${p.from.artifactId}, #${p.from.seq})`));
	}
	if (p.kind === "resign") lines.push("  resign     re-signs the live head with the current keys (same artifact, new seq, no swap)");
	else if (head && head.assetId === a.assetId) lines.push(yellow("  note       this artifact is already live on the branch"));
	if (p.force) lines.push(yellow("  FORCED     proposed with --force (channel guard overridden)"));
	if (p.kind !== "resign") lines.push(`  test       ${describeTest(p.test)}`);
	if (p.rollout !== undefined) lines.push(`  rollout    ${p.rollout}% of the branch's servers (typetorch deploy --widen <pct> later)`);
	if (p.branchChannel === "prod") {
		lines.push(yellow("  PROD       this goes to a prod-channel branch: public servers"));
		lines.push("  signing    sig (main key) + sigF (fallback key), made when published");
	}
	if (state.lastError) lines.push(red(`  last try   failed: ${state.lastError}`));
	return lines;
}

/**
 * The channel a proposal is approved and signed for: the stricter of what it was proposed as and what typetorch.json
 * says now (a branch moved from dev to prod meanwhile is signed, waited on and rolled back as prod).
 */
export function approvalChannel(proj: Pick<Project, "config">, proposal: Pick<Proposal, "branch" | "branchChannel">): Channel {
	return strictest(branchChannel(proj.config, proposal.branch), undefined, proposal.branchChannel);
}

/**
 * Approves one pending proposal: details -> y/N -> publish -> "approved" event. Returns undefined when the person says
 * no (the proposal stays pending).
 */
export async function approveProposal(
	proj: Project,
	state: ProposalState,
	options: {
		io?: Interaction;
		approver?: string;
		oc?: OpenCloud;
		keyPaths?: Record<KeyRole, string>;
		signer?: DualSigner;
		/** --test: run the gate again even when the proposal passed it. */
		test?: boolean;
		/** --skip-test "<reason>" (checked). */
		skipTest?: string;
		/** --classic-test: the classic cloud test only (no swap rehearsal). */
		classicTest?: boolean;
		/** --rollout: overrides the proposal's. */
		rollout?: number;
		gate?: TestDeps;
	} = {},
): Promise<ReleaseResult | undefined> {
	const io = options.io ?? interaction();
	if (!io.interactive) throw new NotInteractiveError("approving needs a person at an interactive terminal (stdin is not a TTY)");
	const p = state.proposal;
	if (state.status !== "pending") throw new Error(`proposal ${p.id} is ${state.status}`);
	const dir = projectStateDir(proj);
	const deployer = options.oc ?? openCloud("deploy")!;
	const watch = new Stopwatch();
	// The live history (livehead.ts) for releases, so the floor check sees builds deployed elsewhere; a re-sign keeps
	// this machine's log (its own check below reads the DataStore head).
	const history =
		p.kind === "resign" ? await watch.stage("read", () => readHistory(proj)) : (await watch.stage("read", () => historyForRelease(proj, deployer, p.branch, warn))).history;
	const head = history.heads.get(p.branch);
	for (const line of describeProposal(state, head)) info(line);
	if (p.forceData) warn(`--force-data: this ${p.kind} may go below ${p.branch}'s data floor (a one-way deploy); old code could read or overwrite migrated player data`);
	if (p.oneWay) warn(`ONE-WAY deploy ("${p.oneWay.why}"${p.oneWay.dataVersion !== undefined ? `, dataVersion ${p.oneWay.dataVersion}` : ""}): approving writes ${p.branch}'s data floor first; rollback / promote / pin below it need --force-data afterwards`);

	const targetChannel = approvalChannel(proj, p);
	if (p.kind === "resign") {
		// Re-signing republishes exactly what is live (keys rotate); it never moves a branch. What is live: the kernel's
		// DataStore heads when the deploy key reads them (keys resign takes its heads from there), else this machine's log.
		let live: { artifactId: string; assetId: number } | undefined = head;
		if (typeof deployer.request === "function") {
			const shared = await readSharedSeq(deployer, proj.config.universeId);
			// Only a head the project's keys signed counts (game code can write the DataStore): what keys resign picks. A key
			// --revoke-now just revoked still counts, next to the fallback's sigF.
			const c = proj.config;
			const local = history.rows.filter((row) => row.branch === p.branch).at(-1);
			if (shared.readable) live = newestSigned(p.branch, shared.branches?.[p.branch], local, mergeKeys(c.signingPublicKeys, c.revokedKeys), c.fallbackPublicKey).head ?? head;
		}
		if (!live || live.assetId !== p.artifact.assetId) {
			throw new Error(`${p.branch} moved since this re-sign was proposed (it runs ${live ? `${live.artifactId}, asset ${live.assetId}` : "nothing"}); reject it (typetorch reject ${p.id}) and run \`typetorch keys resign\` to re-sign the current heads`);
		}
	} else {
		if (p.kind === "promote") checkPromoteChannel({ branch: p.branch, branchChannel: targetChannel, artifactId: p.artifact.artifactId, artifactChannel: p.artifact.channel });
		checkChannelGuard({ branch: p.branch, branchChannel: targetChannel, artifactChannel: p.artifact.channel, dirty: p.artifact.dirty, force: p.force });
		if (head && head.assetId === p.artifact.assetId) throw new Error(`${p.artifact.artifactId} is already live on ${p.branch}; reject the proposal (typetorch reject ${p.id})`);
	}
	// The compare-and-set uses the head as it is NOW (a proposal may wait hours, and approving one moves the branch for
	// the next); when it moved since the proposal was written, say so loudly before the y/N.
	let expected = p.expected;
	if (p.kind !== "resign") {
		const now = await readLiveHead(deployer, proj, p.branch);
		if (now.readable) {
			expected = now.head ?? null;
			if (now.head?.assetId === p.artifact.assetId) throw new Error(`${p.artifact.artifactId} is already live on ${p.branch}; reject the proposal (typetorch reject ${p.id})`);
			const moved = p.expected !== undefined && (p.expected === null ? now.head !== undefined : !now.head || now.head.seq !== p.expected.seq || now.head.assetId !== p.expected.assetId);
			if (moved) {
				warn(`${p.branch} MOVED since this was proposed: proposed against ${p.expected ? describeHead(p.expected) : "no head"}, it now runs ${now.head ? describeHead(now.head) : "nothing"}. Approving replaces what runs now`);
			}
		} else if (p.expected !== undefined) {
			warn(`the live head couldn't be read (${now.error ?? "unknown"}); the publish is checked against the head read when this was proposed`);
		}
	}
	// The floor as it is NOW: another proposal may have raised it since this one was written.
	let oneWay = p.oneWay;
	if ((p.kind === "deploy" || p.kind === "promote") && typeof deployer.request === "function") {
		const floors = await readFloors(deployer, proj.config.universeId);
		const dataVersion = p.data?.dataVersion;
		if (floors.readable && dataVersion !== undefined) {
			const plan = oneWayPlan({ flag: oneWay !== undefined, why: oneWay?.why, dataVersion, read: floors, branch: p.branch, prod: targetChannel === "prod", forceData: p.forceData ?? false });
			if (plan.oneWay && !oneWay) {
				checkOneWayBuild(plan, p.data!, p.kind, p.artifact.artifactId, p.forceData);
				warn(`ONE-WAY since it was proposed (${plan.oneWay.why}): approving writes ${p.branch}'s data floor first`);
			}
			oneWay ??= plan.oneWay;
		}
		// A deploy proposed before the branch's one-way deploy is code from before it (release() checks promotes itself).
		const floor = floors.floors[p.branch];
		const raises = dataVersion !== undefined && floor?.dataVersion !== undefined && dataVersion > floor.dataVersion;
		if (p.kind === "deploy" && floor && !floor.baseline && !raises && !p.forceData && Date.parse(floor.at) > Date.parse(p.at)) {
			throw new DataFloorError(`${p.branch} had a one-way deploy since this was proposed, ${describeFloor(floor)}: ${p.artifact.artifactId} is older code. Reject it (typetorch reject ${p.id}) and deploy again`);
		}
	}
	const rollout = options.rollout ?? p.rollout;
	checkRollout(p.branch, targetChannel, rollout);
	// Prod-channel: both keys, loaded before the y/N so a missing or mismatched key fails before anyone says yes.
	const signer = targetChannel === "prod" ? (options.signer ?? signerFor(proj, targetChannel, options.keyPaths ?? signingKeyPaths(proj))) : undefined;
	// The pre-publish gate, before the y/N: a proposal that passed it (or whose proposer skipped it with a reason, shown
	// above) is approved as it is; one without (older proposals, promotes) runs it now when the policy says so.
	let test: TestSummary | undefined = p.test;
	const passed = p.test !== undefined && "ok" in p.test && p.test.ok;
	const skipped = p.test !== undefined && "skipped" in p.test;
	if (p.kind !== "resign" && (options.test || options.skipTest !== undefined || (!passed && !skipped))) {
		try {
			test =
				(await gateRelease({
					proj,
					kind: p.kind,
					branch: p.branch,
					branchChannel: targetChannel,
					artifact: p.artifact,
					test: options.test ?? false,
					skipTest: options.skipTest,
					classicTest: options.classicTest,
					via: "approve",
					by: options.approver ?? gitInfo(proj.root).userName,
					deps: options.gate,
					retryHint: `The proposal stays pending (typetorch approve ${p.id} after a fix, or typetorch reject ${p.id})`,
				})) ?? p.test;
		} catch (error) {
			appendProposalEvent(dir, { event: "failed", id: p.id, error: (error as Error).message.split("\n")[0].slice(0, 300) });
			throw error;
		}
	}

	if (!(await io.confirm(`Publish this ${p.kind} to ${p.branch}?`))) {
		info(`not published; proposal ${p.id} stays pending (typetorch approve ${p.id} / typetorch reject ${p.id})`);
		return undefined;
	}
	const approver = options.approver ?? gitInfo(proj.root).userName;
	let result: ReleaseResult;
	try {
		result = await release({
			proj,
			oc: deployer,
			history,
			action: p.kind,
			branch: p.branch,
			artifact: p.artifact,
			by: approver,
			force: p.force,
			note: p.message,
			assetName: p.artifact.assetName,
			watch,
			branchChannel: targetChannel,
			signer,
			extra: {
				...(p.artifact.sha256 ? { sha256: p.artifact.sha256 } : {}),
				...(p.artifact.protocolHash ? { protocolHash: p.artifact.protocolHash } : {}),
				...(p.changes ? { changes: p.changes } : {}),
				proposalId: p.id,
				proposedBy: p.proposedBy,
				...(p.data ?? {}),
				...(test ? { test } : {}),
			},
			rollout,
			expected,
			oneWay,
			forceData: p.forceData,
			baselineFloor: p.baselineFloor,
		});
	} catch (error) {
		appendProposalEvent(dir, { event: "failed", id: p.id, by: approver, error: (error as Error).message.slice(0, 300) });
		throw error;
	}
	appendProposalEvent(dir, { event: "approved", id: p.id, by: approver, seq: result.entry.seq, artifactId: p.artifact.artifactId });
	return result;
}

export interface ReleaseRequest {
	kind: ProposalKind;
	branch: string;
	branchChannel: Channel;
	artifact: ProposalArtifact;
	message?: string;
	changes?: string[];
	force: boolean;
	by: string;
	from?: LiveHead;
	/** The pre-publish gate's result (or skip), recorded on the proposal and the deploy log. */
	test?: TestSummary;
	/** Dev-channel rollout % (`--rollout`). */
	rollout?: number;
	/** The backend hotfix draft this deploy came from (`typetorch hotfix draft`: --hotfix-draft <id>). */
	hotfixDraft?: number;
	/** The live branch head the command read (compare-and-set, release.ts); undefined: not read. */
	expected?: ExpectedHead | null;
	/** A one-way deploy (floor.ts). */
	oneWay?: { why: string; dataVersion?: number };
	/** --force-data (rollback / promote below the data floor). */
	forceData?: boolean;
	/** A baseline data floor for a branch without one (floor.ts). */
	baselineFloor?: { dataVersion: number };
	/** The build's DataVersion / HealthRollback, recorded on the deployment line. */
	data?: { dataVersion?: number; healthRollback?: boolean };
}

/** Writes a proposal for a request (nothing is published). */
export function propose(proj: Project, request: ReleaseRequest, proposer: Proposer): Proposal {
	return appendProposal(projectStateDir(proj), {
		kind: request.kind,
		branch: request.branch,
		branchChannel: request.branchChannel,
		artifact: request.artifact,
		...(request.message ? { message: request.message } : {}),
		...(request.changes ? { changes: request.changes } : {}),
		proposedBy: proposer.name,
		by: request.by,
		force: request.force,
		...(request.from ? { from: { artifactId: request.from.artifactId, assetId: request.from.assetId, seq: request.from.seq } } : {}),
		...(request.test ? { test: request.test } : {}),
		...(request.rollout !== undefined ? { rollout: request.rollout } : {}),
		...(request.hotfixDraft !== undefined ? { hotfixDraft: request.hotfixDraft } : {}),
		...(request.expected !== undefined ? { expected: request.expected } : {}),
		...(request.oneWay ? { oneWay: request.oneWay } : {}),
		...(request.forceData ? { forceData: true } : {}),
		...(request.baselineFloor ? { baselineFloor: request.baselineFloor } : {}),
		...(request.data ? { data: request.data } : {}),
		universeId: proj.config.universeId,
		project: proj.config.project,
	});
}

/** The output of a proposal that waits for approval. */
export function reportProposal(proposal: Proposal, extra: Record<string, unknown> = {}) {
	const approve = `typetorch approve ${proposal.id}`;
	if (isJson()) return emitJson({ proposal, approve, ...extra });
	info(bold(`proposed ${proposal.kind} ${proposal.artifact.artifactId} -> ${proposal.branch} (proposal ${proposal.id}, by ${proposal.proposedBy}); nothing published`));
	info(`approve with: ${approve}`);
	info(dim(`  reject with: typetorch reject ${proposal.id}; expires ${proposal.expiresAt.replace("T", " ").slice(0, 16)} UTC`));
}

export type ReleaseOutcome =
	| { kind: "published"; result: ReleaseResult }
	| { kind: "proposed"; proposal: Proposal }
	| { kind: "declined"; proposal: Proposal };

/** Ends a deploy, rollback or promote according to its mode: publish, propose, or propose + approve here. */
export async function finishRelease(input: {
	proj: Project;
	mode: ReleaseMode;
	proposer: Proposer;
	request: ReleaseRequest;
	/** A client with the deploy key (not needed to propose). */
	oc?: OpenCloud;
	history: History;
	watch: Stopwatch;
	assetName?: string;
	extra?: Record<string, unknown>;
	io?: Interaction;
	/** Key files for a prod-channel branch (default: signingKeyPaths). */
	keyPaths?: Record<KeyRole, string>;
	/** Both keys, already loaded (tests); else loaded from keyPaths for a prod-channel branch. */
	signer?: DualSigner;
}): Promise<ReleaseOutcome> {
	const { proj, mode, request } = input;
	const io = input.io ?? interaction();
	if (mode.kind === "propose" || mode.kind === "approve-now") {
		const proposal = propose(proj, request, input.proposer);
		if (mode.kind === "propose") return { kind: "proposed", proposal };
		info(`proposal ${proposal.id} written; approve it now (or later: typetorch approve ${proposal.id})`);
		const result = await approveProposal(proj, { proposal, status: "pending" }, { io, oc: input.oc, keyPaths: input.keyPaths, signer: input.signer });
		return result ? { kind: "published", result } : { kind: "declined", proposal };
	}
	if (!input.oc) settings().requireApiKey("deploy"); // throws the "no key" message
	let signer: DualSigner | undefined;
	if (request.branchChannel === "prod") {
		// remote-claude only deploys dev-channel branches; it never gets near a signing key.
		if (input.proposer.name.startsWith("dev-server")) throw new Error(`the dev-server never publishes to prod-channel branch ${request.branch}`);
		signer = input.signer ?? signerFor(proj, "prod", input.keyPaths ?? signingKeyPaths(proj));
	}
	const result = await release({
		proj,
		oc: input.oc!,
		history: input.history,
		action: request.kind,
		branch: request.branch,
		artifact: request.artifact,
		by: request.by,
		force: request.force,
		note: request.message,
		assetName: input.assetName,
		watch: input.watch,
		branchChannel: request.branchChannel,
		signer,
		rollout: request.rollout,
		expected: request.expected,
		oneWay: request.oneWay,
		forceData: request.forceData,
		baselineFloor: request.baselineFloor,
		extra: { ...(request.changes ? { changes: request.changes } : {}), proposedBy: input.proposer.name, ...(request.test ? { test: request.test } : {}), ...(request.oneWay ? { oneWay: request.oneWay } : {}), ...(request.data ?? {}), ...input.extra },
	});
	return { kind: "published", result };
}

/**
 * Rollback and promote: re-publish an already uploaded artifact. Dry run, the approval decision, and the output; the
 * caller finds the target.
 */
export async function releaseExisting(input: {
	proj: Project;
	args: ParsedArgs;
	kind: "rollback" | "promote";
	branch: string;
	branchChannel: Channel;
	artifact: ProposalArtifact;
	changes?: string[];
	history: History;
	oc: OpenCloud | undefined;
	watch: Stopwatch;
	force: boolean;
	by: string;
	summary: string;
	dryRun: boolean;
	/** The live branch head the command read (compare-and-set, release.ts). */
	expected?: ExpectedHead | null;
}) {
	const { proj, args, kind, branch, history } = input;
	const forceData = flagBool(args, "force-data");
	const facts = dataFactsFor(history, input.artifact.artifactId);
	let plan: OneWayPlan = { notes: [] };
	// The data floor (floor.ts), checked now so a refused target never becomes a proposal; release() checks it again.
	if (typeof input.oc?.request === "function") {
		const read = await readFloors(input.oc, proj.config.universeId);
		const prod = input.branchChannel === "prod";
		// A promote can be one-way, like a deploy: --one-way, or a build whose dataVersion is above the branch's floor.
		if (kind === "promote") {
			const oneWayFlag = flagBool(args, "one-way");
			if (facts.dataVersion === undefined && proj.config.dataVersion !== undefined && !oneWayFlag) {
				warn(`the dataVersion of ${input.artifact.artifactId} isn't known on this machine, so it isn't compared with ${branch}'s data floor; pass --one-way if it migrates player data`);
			}
			plan = oneWayPlan({ flag: oneWayFlag, why: flagString(args, "message"), dataVersion: facts.dataVersion, read, branch, prod, forceData });
			for (const line of plan.notes) warn(line);
			checkOneWayBuild(plan, facts, kind, input.artifact.artifactId, forceData);
			if (plan.oneWay) info(yellow(`  one-way     ${plan.oneWay.why}: the data floor is written before it goes live`));
		}
		checkFloor({
			read,
			branch,
			prod,
			target: { ...input.artifact, ...(facts.dataVersion !== undefined ? { dataVersion: facts.dataVersion } : {}) },
			rows: history.rows,
			uploads: history.uploads,
			forceData,
			what: kind,
		});
	}
	const note = flagString(args, "message");
	const head = history.heads.get(branch);
	const keyPaths = signingKeyPaths(proj, args);
	const rollout = parseRollout(flagString(args, "rollout"));
	checkRollout(branch, input.branchChannel, rollout);
	const skipTest = skipReason(flagString(args, "skip-test"));
	const testFlag = flagBool(args, "test");
	const wait = waitSeconds(args, input.branchChannel);
	const rollback = rollbackSetting(args, proj.config);
	if (input.dryRun) {
		const ending = modeFor(proj, args, input.branchChannel).mode.kind;
		const entry = makeEntry({ action: kind, branch, artifact: input.artifact, by: input.by }, undefined, history.local);
		const data = messageFor(entry, undefined, { placeholders: input.branchChannel === "prod", rollout });
		const signing = signingStatus(proj, input.branchChannel, keyPaths);
		const test = gatePolicy({ kind, branchChannel: input.branchChannel, test: testFlag, skipTest });
		const dry = {
			dryRun: true,
			branch,
			from: head ?? null,
			to: input.artifact,
			seq: entry.seq,
			approval: { policy: proj.config.approval, ending },
			test,
			wait: wait ?? null,
			autoRollback: wait !== undefined && kind !== "rollback" && !plan.oneWay ? { failedPct: rollback.threshold ?? null, source: rollback.source } : null,
			signing,
			oneWay: plan.oneWay ?? null,
			message: { topic: DEPLOY_TOPIC, data },
		};
		if (isJson()) return emitJson(dry);
		info(bold(`dry run: would ${kind === "rollback" ? "roll back" : "promote"} ${input.summary} as #${entry.seq}`));
		info(`  approval  policy "${proj.config.approval}": ${ending}`);
		info(`  test      ${describeTest(undefined, test)}`);
		info(`  wait      ${wait !== undefined ? `up to ${wait} s for the servers' reports` : "no (--wait)"}`);
		if (dry.autoRollback) info(`  rollback  ${describeRollbackSetting(rollback)}`);
		info(`  signing   ${describeSigning(signing)}`);
		info(`  message   ${DEPLOY_TOPIC} ${JSON.stringify(data)}`);
		return;
	}
	const { mode, proposer } = modeFor(proj, args, input.branchChannel);
	if (mode.kind !== "propose") info(`${kind === "rollback" ? "rolling back" : "promoting"} ${input.summary}`);
	// The pre-publish gate, before anything is proposed or published (prod promotes: always; rollbacks: --test).
	const test = await gateRelease({ proj, kind, branch, branchChannel: input.branchChannel, artifact: input.artifact, test: testFlag, skipTest, classicTest: flagBool(args, "classic-test"), via: kind, by: input.by });
	const outcome = await finishRelease({
		proj,
		mode,
		proposer,
		request: {
			kind,
			branch,
			branchChannel: input.branchChannel,
			artifact: input.artifact,
			message: note,
			changes: input.changes,
			force: input.force,
			by: input.by,
			from: head,
			test,
			rollout,
			...(input.expected !== undefined ? { expected: input.expected } : {}),
			...(forceData ? { forceData } : {}),
			...planRequest(plan, facts),
		},
		oc: input.oc,
		history,
		watch: input.watch,
		assetName: input.artifact.assetName,
		extra: { ...(input.artifact.sha256 ? { sha256: input.artifact.sha256 } : {}), ...(input.artifact.protocolHash ? { protocolHash: input.artifact.protocolHash } : {}) },
		keyPaths,
	});
	if (outcome.kind === "proposed") return reportProposal(outcome.proposal);
	if (outcome.kind === "declined") {
		if (isJson()) emitJson({ proposal: outcome.proposal, approve: `typetorch approve ${outcome.proposal.id}`, declined: true });
		return;
	}
	const { result } = outcome;
	const timings = input.watch.total();
	if (!isJson()) {
		info(bold(`${kind === "rollback" ? "rolled back" : "promoted"} #${result.entry.seq} ${input.summary} in ${timings.total.toFixed(2)} s`));
		info(dim(`  ${formatTimings(timings)}`));
	}
	const fleet = await waitAfterRelease(proj, result, { seconds: wait, oc: input.oc, branchChannel: input.branchChannel, threshold: rollback.threshold, thresholdSource: rollback.source, keyPaths });
	// Fresh backups (promotes; rollbacks never move the backup): the replaced build, once proven healthy.
	const backup = fleet?.autoRollback?.rolledBack ? undefined : await autoRefreshBackup({ proj, action: kind, branch, branchChannel: input.branchChannel, previous: replacedHead(result, head) });
	if (isJson()) return emitJson({ deployment: result.entry, message: result.message, registry: result.registry, timings, ...(fleet ? { fleet } : {}), ...(backup ? { backup } : {}) });
}

/** The build a release replaced, for the backup refresh: the live head when it was read, else `fallback` (already warned). */
export function replacedHead<T>(result: Pick<ReleaseResult, "replaced">, fallback: T | undefined): ExpectedHead | T | undefined {
	return result.replaced === undefined ? fallback : (result.replaced ?? undefined);
}

/** `--wait` after a published release: the servers' reports for its seq (see fleet.ts). */
export async function waitAfterRelease(
	proj: Project,
	result: ReleaseResult,
	options: {
		seconds: number | undefined;
		oc?: OpenCloud;
		branchChannel: Channel;
		/** Auto-rollback threshold (percent); undefined = off (--no-auto-rollback, or a rollback itself). */
		threshold?: number;
		/** Where the threshold comes from (rollbackSetting), for the output line. */
		thresholdSource?: RollbackSetting["source"];
		keyPaths: Record<KeyRole, string>;
		deps?: FleetDeps & { countdown?: (seconds: number, text: string) => Promise<"go" | "kept">; signer?: DualSigner };
	},
): Promise<WaitResult | undefined> {
	if (options.seconds === undefined) return undefined;
	let threshold = options.threshold;
	if (result.entry.oneWay && threshold !== undefined) {
		// A one-way deploy is never rolled back by itself (floor.ts): the wait reports, a failure alerts.
		info(dim("  auto-rollback off: a one-way deploy is never rolled back automatically (typetorch rollback --force-data, by a person)"));
		threshold = undefined;
	}
	const setup = fleetFor(proj, options.deps);
	if (!setup.client) {
		info(dim(`  not waiting for the servers' reports: ${setup.missing}`));
		return undefined;
	}
	// The threshold in use and where it comes from (--rollback-at, typetorch.json autoRollback.failedPct, the default).
	if (result.entry.action !== "rollback") {
		info(dim(`  ${describeRollbackSetting({ threshold, source: options.thresholdSource ?? (threshold === undefined ? "--no-auto-rollback" : "default") })}`));
	}
	const fleet = setup.client;
	const oc = options.oc ?? openCloud("deploy")!;
	const text = encodeDeployMessage(result.message);
	const seconds = options.seconds;
	return waitForFleet({
		fleet,
		branch: result.entry.branch,
		seq: result.entry.seq,
		artifactId: result.entry.artifactId,
		fromArtifactId: result.entry.fromArtifactId,
		seconds,
		// The same message (same seq and signature): kernels that applied it ignore it.
		resend: () => oc.publishMessage(proj.config.universeId, DEPLOY_TOPIC, text),
		autoRollback:
			threshold === undefined || result.entry.action === "rollback"
				? undefined
				: autoRollbackHook(
						{
							proj,
							oc,
							fleet,
							deployed: result.entry,
							branchChannel: options.branchChannel,
							keyPaths: options.keyPaths,
							signer: options.deps?.signer,
							countdown: options.deps?.countdown,
							waitAfter: (rollback) =>
								waitForFleet({ fleet, branch: rollback.entry.branch, seq: rollback.entry.seq, artifactId: rollback.entry.artifactId, seconds, deps: options.deps }),
						},
						threshold,
					),
		deps: options.deps,
	});
}

// Commands ---------------------------------------------------------------------------------------------------------

export const approveFlags = { "no-registry": "boolean", "key-file": "string", "fallback-key-file": "string", rollout: "string", import: "string", ...GATE_FLAGS, ...WAIT_FLAGS } as const;

export async function approveCommand(args: ParsedArgs) {
	const io = interaction();
	if (!io.interactive) {
		throw new NotInteractiveError(
			"typetorch approve needs a person at an interactive terminal (stdin is not a TTY); run it yourself in PowerShell or a terminal",
		);
	}
	const proj = project(args);
	const dir = projectStateDir(proj);
	const from = flagString(args, "import");
	if (from !== undefined) {
		const imported = importProposals(dir, from, { universeId: proj.config.universeId });
		info(imported.length ? `imported ${imported.length} pending proposal(s) from ${from}: ${imported.join(", ")}` : `nothing new to import from ${from}`);
	}
	const all = readProposals(dir, { universeId: proj.config.universeId });
	let state: ProposalState | undefined;
	const wanted = args.positionals[0];
	if (wanted) {
		state = findProposal(all, wanted);
		if (!state) throw new Error(`no proposal "${wanted}" in ${dir} (typetorch proposals lists them)`);
		if (state.status !== "pending") throw new Error(`proposal ${state.proposal.id} is ${state.status}`);
	} else {
		const pending = pendingProposals(dir, { universeId: proj.config.universeId });
		if (pending.length === 0) {
			info("no pending proposals");
			return;
		}
		info(proposalTable(pending));
		if (pending.length === 1) state = pending[0];
		else {
			const answer = await io.ask(`which one? (1-${pending.length} or an id) `);
			state = /^\d+$/.test(answer) ? pending[Number(answer) - 1] : findProposal(pending, answer);
			if (!state) throw new UsageError(`no pending proposal "${answer}"`);
		}
	}
	const rollout = parseRollout(flagString(args, "rollout"));
	const skipTest = skipReason(flagString(args, "skip-test"));
	// The channel approveProposal signs for: typetorch.json may have moved the branch to prod since the proposal was made,
	// and --wait, auto-rollback and the backup refresh must follow it (audit 2026-12-05, C3).
	const channel = approvalChannel(proj, state.proposal);
	const wait = waitSeconds(args, channel);
	const rollback = rollbackSetting(args, proj.config);
	const result = await approveProposal(proj, state, {
		io,
		keyPaths: signingKeyPaths(proj, args),
		test: flagBool(args, "test"),
		skipTest,
		classicTest: flagBool(args, "classic-test"),
		rollout,
	});
	if (!result) return;
	if (!isJson()) {
		info(bold(`approved ${state.proposal.id}: #${result.entry.seq} ${state.proposal.branch} -> ${result.entry.artifactId} (asset ${result.entry.assetId})${result.entry.rollout ? ` to ${result.entry.rollout}% of servers` : ""}`));
		if (result.entry.timings) info(dim(`  ${formatTimings(result.entry.timings)}`));
	}
	const fleet = await waitAfterRelease(proj, result, { seconds: wait, branchChannel: channel, threshold: rollback.threshold, thresholdSource: rollback.source, keyPaths: signingKeyPaths(proj, args) });
	// Fresh backups: the replaced build becomes the place's backup when proven healthy (never fails the approval).
	const backup = fleet?.autoRollback?.rolledBack
		? undefined
		: await autoRefreshBackup({ proj, action: state.proposal.kind, branch: state.proposal.branch, branchChannel: channel, previous: replacedHead(result, state.proposal.from), interactive: true });
	if (isJson()) return emitJson({ proposal: state.proposal.id, deployment: result.entry, message: result.message, registry: result.registry, ...(fleet ? { fleet } : {}), ...(backup ? { backup } : {}) });
}

export const rejectFlags = { reason: "string" } as const;

export async function rejectCommand(args: ParsedArgs) {
	const wanted = args.positionals[0];
	if (!wanted) throw new UsageError("usage: typetorch reject <proposal id> [--reason <text>]");
	const proj = project(args);
	const dir = projectStateDir(proj);
	const state = findProposal(readProposals(dir, { universeId: proj.config.universeId }), wanted);
	if (!state) throw new Error(`no proposal "${wanted}" in ${dir}`);
	if (state.status !== "pending") throw new Error(`proposal ${state.proposal.id} is already ${state.status}`);
	const by = `${gitInfo(proj.root).userName}${interaction().interactive ? "" : " (non-interactive)"}`;
	const reason = flagString(args, "reason");
	appendProposalEvent(dir, { event: "rejected", id: state.proposal.id, by, ...(reason ? { reason: reason.slice(0, 200) } : {}) });
	if (isJson()) return emitJson({ rejected: state.proposal.id });
	info(`rejected ${state.proposal.id} (${state.proposal.kind} ${state.proposal.artifact.artifactId} -> ${state.proposal.branch})`);
}

export const proposalsFlags = { all: "boolean" } as const;

function proposalTable(states: ProposalState[], now = Date.now()): string {
	return table(
		["#", "id", "status", "kind", "branch", "artifact", "by", "age"],
		states.map((s, i) => [
			String(i + 1),
			s.proposal.id,
			s.status,
			s.proposal.kind,
			s.proposal.branch,
			s.proposal.artifact.artifactId,
			s.proposal.proposedBy,
			age(s.proposal.at, now),
		]),
	);
}

export async function proposalsCommand(args: ParsedArgs) {
	const proj = project(args);
	const dir = projectStateDir(proj);
	const states = flagBool(args, "all")
		? readProposals(dir, { universeId: proj.config.universeId }).reverse().sort((a, b) => b.proposal.at.localeCompare(a.proposal.at))
		: pendingProposals(dir, { universeId: proj.config.universeId });
	if (isJson()) return emitJson({ stateDir: dir, proposals: states });
	if (states.length === 0) {
		info(flagBool(args, "all") ? "no proposals" : "no pending proposals");
		return;
	}
	info(proposalTable(states));
	if (states.some((s) => s.status === "pending")) info(dim("approve with: typetorch approve <id>   reject with: typetorch reject <id>"));
}
