/**
 * `typetorch deploy`: clean build (with the Notes attribute) -> upload (new Model asset) -> moderation = Approved ->
 * "uploaded" record -> then, by the approval policy (approve.ts): a proposal for `typetorch approve` (agents, the
 * dev-server), the y/N right here (a person at a terminal), or deploy message -> "published" record. The shared seq
 * sources are read in parallel with the build. A prod-channel deploy that will be published here loads both signing keys before the upload, so a
 * missing key fails before anything leaves the machine.
 */
import { flagBool, flagInt, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { accessStatus, accessWarning } from "../access.ts";
import { assertNoIdCollision, buildPayload, payloadBytes, readBuiltPayload, type PayloadMeta } from "../build.ts";
import { appendUpload } from "../deployments.ts";
import { gitInfo } from "../git.ts";
import { bold, dim, emitJson, formatBytes, formatSeconds, formatTimings, info, isJson, Stopwatch, warn, yellow } from "../log.ts";
import { branchChannel, branchNameError, formatSources, type Channel } from "../naming.ts";
import { DEPLOY_TOPIC } from "../opencloud.ts";
import { keepPayload } from "../payloads.ts";
import { assetNaming, fixCensoredName, uploadPayload } from "../upload.ts";
import { finishRelease, modeFor, replacedHead, reportProposal, waitAfterRelease } from "./approve.ts";
import { gatePolicy, skipReason } from "../cloudtest.ts";
import { describeProtocol } from "../protocol.ts";
import { checkRollout, parseRollout } from "../rollout.ts";
import { describeShared, readSharedSeq, type SharedSeq } from "../seqstore.ts";
import { describeRollbackSetting, rollbackSetting, waitSeconds, WAIT_FLAGS } from "./fleet.ts";
import { describeHealth } from "../health.ts";
import { describeTest, GATE_FLAGS, gateRelease } from "./test.ts";
import { widenCommand } from "./widen.ts";
import { reuploadCommand } from "./reupload.ts";
import { describeBuild } from "./build.ts";
import {
	channelFlag,
	describeSigning,
	KEY_FILE_FLAGS,
	noteRegistryFlags,
	openCloud,
	project,
	projectStateDir,
	signerFor,
	signingKeyPaths,
	signingStatus,
	withLocal,
} from "./common.ts";
import { makeEntry, messageFor, MissingScopesError, scopeRefusal } from "./release.ts";
import { oneWayPlan, planRequest, readFloors, type FloorsRead, type OneWayPlan } from "../floor.ts";
import { describeHead, expectedHead, liveHistory, type ExpectedHead } from "../livehead.ts";
import { applyStaleVerdict, gitAncestry, staleVerdict } from "../staleguard.ts";
import { autoRefreshBackup } from "./backup.ts";
import { defaultBranchHead, defaultBranchWarning, deployDefaultHint, readPlaceGame, SERVER_SLOT } from "../livecheck.ts";
import { branchCapWarning } from "../branches.ts";
import { lastKernelDeploy } from "../keycheck.ts";
import type { Project } from "../config.ts";
import type { OpenCloud } from "../opencloud.ts";
import type { LiveHead } from "../deployments.ts";

export const deployFlags = {
	"no-minify": "boolean",
	branch: "string",
	channel: "string",
	"no-build": "boolean",
	"dry-run": "boolean",
	message: "string",
	force: "boolean",
	"no-registry": "boolean",
	"moderation-timeout": "string",
	propose: "boolean",
	"proposed-by": "string",
	/** `typetorch hotfix draft`: the backend draft this proposal came from (shown at approve). Only with --propose. */
	"hotfix-draft": "string",
	rollout: "string",
	widen: "string",
	/** Re-upload an earlier build's kept payload as a NEW asset and deploy it (moderation took the old asset down). */
	reupload: "string",
	/** Prod: deploy even when the checkout is behind or diverged from the live commit (staleguard.ts). */
	"replace-live": "boolean",
	/** A deploy that migrates player data: writes the branch's data floor first, HealthRollback off (floor.ts). */
	"one-way": "boolean",
	/** Deploy a typetorch.json dataVersion below the branch's data floor anyway. */
	"force-data": "boolean",
	...GATE_FLAGS,
	...WAIT_FLAGS,
	...KEY_FILE_FLAGS,
} as const;

export class ChannelGuardError extends Error {
	override name = "ChannelGuardError";
}

/**
 * `typetorch promote` to a prod-channel branch takes only prod-channel artifacts, even with --force: a dev build has
 * debug macros and Channel "dev", which prod servers refuse. Rebuild for prod instead.
 */
export function checkPromoteChannel(input: { branch: string; branchChannel: Channel; artifactId: string; artifactChannel: Channel }) {
	if (input.branchChannel !== "prod" || input.artifactChannel === "prod") return;
	throw new ChannelGuardError(
		`refusing to promote ${input.artifactId} to prod-channel branch "${input.branch}": it is a ${input.artifactChannel}-channel artifact, and prod branches only take prod-channel builds (--force doesn't change that); rebuild for prod: typetorch deploy --branch ${input.branch} (or typetorch upload --branch ${input.branch}, then promote that upload)`,
	);
}

/** Refuses dev-channel or dirty artifacts on a prod-channel branch unless forced (plans/10 "Promotion"). */
export function checkChannelGuard(input: {
	branch: string;
	branchChannel: Channel;
	artifactChannel: Channel;
	dirty: boolean;
	force: boolean;
}) {
	if (input.branchChannel !== "prod") return;
	const problems: string[] = [];
	if (input.artifactChannel !== "prod") problems.push(`a ${input.artifactChannel}-channel artifact`);
	if (input.dirty) problems.push("a dirty build");
	if (problems.length === 0) return;
	if (input.force) {
		warn(`deploying ${problems.join(" and ")} to prod-channel branch ${input.branch} (--force)`);
		return;
	}
	throw new ChannelGuardError(
		`refusing to deploy ${problems.join(" and ")} to prod-channel branch "${input.branch}" (pass --force to override)`,
	);
}

/**
 * Before the upload, for a deploy that creates a NEW branch (not in the DataStore heads nor this machine's log): the
 * branch came from a git branch typetorch.json doesn't map (cecot: `typetorch-migration` became a dev branch while the
 * owner meant prod), and the kernel's 32-branch cap.
 */
export function newBranchNotes(input: {
	config: Pick<Project["config"], "defaultBranch" | "branches">;
	branch: string;
	branchFlag?: string;
	gitBranch?: string;
	shared?: SharedSeq;
	local: Map<string, unknown>;
}): string[] {
	const { config, branch } = input;
	if (branch === config.defaultBranch || input.local.has(branch) || (input.shared?.branches && branch in input.shared.branches)) return [];
	const notes: string[] = [];
	if (!input.branchFlag && input.gitBranch && config.branches?.[input.gitBranch] === undefined) {
		notes.push(`new branch "${branch}": git branch ${input.gitBranch} isn't in typetorch.json "branches", so it deploys to a dev branch of its name; public servers run ${config.defaultBranch}. For ${config.defaultBranch}: ${deployDefaultHint(config)}`);
	}
	const count = input.shared?.branches ? Object.keys(input.shared.branches).length + 1 : undefined;
	const cap = count !== undefined ? branchCapWarning(count) : undefined;
	if (cap) notes.push(cap);
	return notes;
}

/**
 * The warning for a deploy that went to a non-default branch while the default branch has no verified head (cecot,
 * 2026-10: `deploy` from an unmapped git branch went to a dev branch; prod stayed empty and the kernel kept kicking
 * players). The place is read (a small Luau Execution task, assets key) only in that case; without it, this
 * machine's kernel log says whether the kernel was installed. Never throws.
 */
export async function defaultBranchNotice(input: {
	proj: Pick<Project, "root" | "config">;
	branch: string;
	shared: SharedSeq | undefined;
	local: Map<string, LiveHead>;
	assets: Pick<OpenCloud, "runLuau"> | undefined;
	stateDir?: string;
}): Promise<string | undefined> {
	const { proj, branch } = input;
	if (branch === proj.config.defaultBranch) return undefined;
	const head = defaultBranchHead({ config: proj.config, shared: input.shared, local: input.local });
	if (head.state !== "none" && head.state !== "unsigned") return undefined;
	let kernel: boolean | undefined;
	let backup: { present: boolean; channel?: string } | undefined;
	let kernelSource: string | undefined;
	try {
		if (!input.assets) throw new Error("no assets key");
		const place = await readPlaceGame(input.assets, proj.config.universeId, proj.config.placeId);
		kernel = place.game.slots.includes(SERVER_SLOT);
		backup = place.backup;
		// The place's BootstrapHeads may still cover the default branch.
		if (kernel && defaultBranchHead({ config: proj.config, shared: input.shared, local: input.local, bootstrap: place.game.bootstrapHeads }).state === "verified") return undefined;
	} catch {
		const recorded = lastKernelDeploy(input.stateDir ?? projectStateDir(proj as Project));
		if (recorded) {
			kernel = true;
			kernelSource = `installed by \`kernel deploy\` from this machine${recorded.at ? ` at ${recorded.at}` : ""}`;
		}
	}
	return defaultBranchWarning({ config: proj.config, branch, head, kernel, backup, kernelSource });
}

/**
 * The branch head from the shared read: the project's own head (headtrust.ts), null when the branch has none, undefined
 * when the heads couldn't be read (then no compare-and-set).
 */
export function liveHeadFor(proj: Pick<Project, "config">, branch: string, shared: SharedSeq | undefined): ExpectedHead | null | undefined {
	if (!shared?.branches) return undefined;
	return expectedHead(proj.config as Project["config"], branch, shared.branches[branch]) ?? null;
}

export async function deployCommand(args: ParsedArgs) {
	if (flagString(args, "widen") !== undefined) return widenCommand(args);
	if (flagString(args, "reupload") !== undefined) return reuploadCommand(args);
	const proj = project(args);
	// Dev access lists reach servers only through `typetorch access push` (ConfigService TypeTorchAccess): say so when
	// typetorch.json has members/revoked/devBadgeId that were never pushed, or changed since (a revoked dev stays a dev).
	const accessProblem = accessWarning(accessStatus(proj.config, projectStateDir(proj)));
	if (accessProblem) warn(accessProblem);
	const rollout = parseRollout(flagString(args, "rollout"));
	const skipTest = skipReason(flagString(args, "skip-test"));
	const testFlag = flagBool(args, "test");
	const hotfixDraftFlag = flagString(args, "hotfix-draft");
	const hotfixDraft = hotfixDraftFlag === undefined ? undefined : Number(hotfixDraftFlag);
	if (hotfixDraft !== undefined && (!Number.isInteger(hotfixDraft) || hotfixDraft < 1)) throw new UsageError("--hotfix-draft: a hotfix draft id (a whole number)");
	if (hotfixDraft !== undefined && !flagBool(args, "propose")) throw new UsageError("--hotfix-draft goes with --propose: a drafted hotfix is always a proposal a person approves");
	const dryRun = flagBool(args, "dry-run");
	const force = flagBool(args, "force");
	noteRegistryFlags(args); // CLI 0.8: --no-registry does nothing (no ConfigService registry)
	const note = flagString(args, "message");
	const branchFlag = flagString(args, "branch");
	const channelOverride = channelFlag(args);
	if (branchFlag && branchNameError(branchFlag)) throw new UsageError(branchNameError(branchFlag)!);
	const noBuild = flagBool(args, "no-build");
	const replaceLive = flagBool(args, "replace-live");
	const oneWayFlag = flagBool(args, "one-way");
	const forceData = flagBool(args, "force-data");

	const builtBefore = noBuild ? readBuiltPayload(proj.root) : undefined;

	// One client per job (each with its own key when configured): uploads, and messaging + DataStores.
	const assets = openCloud("assets", dryRun);
	const deployer = openCloud("deploy", dryRun);
	const watch = new Stopwatch();

	// The shared seq sources (seqstore.ts: the kernel's DataStore heads and the CLI's counter), read while we build too.
	const sharedRead: Promise<SharedSeq | undefined> = deployer ? readSharedSeq(deployer, proj.config.universeId) : Promise.resolve(undefined);
	// The data floors (floor.ts), only when this deploy can be one-way: --one-way or a typetorch.json dataVersion.
	const floorsRead: Promise<FloorsRead | undefined> =
		deployer && typeof deployer.request === "function" && (oneWayFlag || proj.config.dataVersion !== undefined || builtBefore?.meta.dataVersion !== undefined) ? readFloors(deployer, proj.config.universeId) : Promise.resolve(undefined);
	const plans = new Map<string, Promise<OneWayPlan>>();
	const planFor = (branch: string, dataVersion = proj.config.dataVersion) => {
		const key = `${branch}@${dataVersion ?? ""}`;
		if (!plans.has(key)) {
			plans.set(
				key,
				floorsRead.then((read) => oneWayPlan({ flag: oneWayFlag, why: note, dataVersion, read, branch, prod: branchChannel(proj.config, branch) === "prod", forceData })),
			);
		}
		return plans.get(key)!;
	};
	// The live history (livehead.ts): the build notes' previous head and the backup refresh's build are what the branch
	// runs per the DataStore, else this machine's log (with a warning).
	const liveRead = liveHistory(proj, deployer);
	let liveWarned = false;
	const liveHeads = async () => {
		const read = await liveRead;
		if (!read.live && !liveWarned) {
			liveWarned = true;
			warn(`the live history couldn't be read (${read.error ?? "unknown"}): the build notes and the backup use this machine's log`);
		}
		return read.history.heads;
	};

	let meta: PayloadMeta;
	let bytes: Uint8Array;
	let by: string;
	if (builtBefore) {
		({ meta, bytes } = builtBefore);
		if (channelOverride && channelOverride !== meta.channel) {
			throw new UsageError(`the built payload is channel ${meta.channel}; rebuild for --channel ${channelOverride}`);
		}
		by = gitInfo(proj.root).userName;
		info(`using ${describeBuild(meta)}`);
	} else {
		const notes = async (branch: string) => ({ message: note, previous: (await liveHeads()).get(branch) });
		const oneWay = async (branch: string) => (await planFor(branch)).oneWay !== undefined;
		const built = await watch.stage("build", () => buildPayload(proj, { branch: branchFlag, channel: channelOverride, clean: true, notes, oneWay, minify: !flagBool(args, "no-minify") }));
		meta = built.meta;
		by = built.target.git.userName;
		bytes = payloadBytes(proj.root);
		info(`  build       ${formatSeconds(watch.timings.build)}  ${describeBuild(meta)}  ${formatBytes(meta.bytes)}`);
		info(dim(`  compiler    ${built.compiler.name} ${built.compiler.version}`));
	}
	if (meta.sources) info(dim(`  sources     ${formatSources(meta.sources)}`));
	if (meta.protocol) info(dim(`  protocol    ${describeProtocol({ hash: meta.protocolHash, status: meta.protocol.status, since: meta.protocol.since })}`));
	// The health window this build carries (typetorch.json "health"; kernel 0.3.7+ reads it on each server).
	if (meta.health) info(dim(`  health      ${describeHealth(meta.health)}`));
	const branch = branchFlag ?? meta.branch;
	// A --no-build payload without a dataVersion, in a project that has one now, is from before any.
	const decision = await planFor(branch, builtBefore ? (meta.dataVersion ?? (proj.config.dataVersion !== undefined ? 0 : undefined)) : proj.config.dataVersion);
	for (const line of decision.notes) warn(line);
	if (decision.oneWay) {
		if (meta.health?.rollback !== false) {
			throw new UsageError(`this deploy is one-way (${decision.oneWay.why}), but the payload was built with HealthRollback on; rebuild (drop --no-build) so no server rolls it back by itself`);
		}
		info(yellow(`  one-way     ${decision.oneWay.why}: the data floor is written before it goes live; HealthRollback off; rollback / promote / pin below it need --force-data`));
		info(dim("              (a guard against operator mistakes only: the kernel's own fallbacks can still run older builds)"));
	}

	const shared = await sharedRead;
	const history = withLocal(proj);
	// Two payloads with the same id but other bytes (a hash6 collision) must not both go out.
	assertNoIdCollision(meta, [...history.rows, ...history.uploads]);

	const targetChannel = branchChannel(proj.config, branch);
	checkChannelGuard({ branch, branchChannel: targetChannel, artifactChannel: meta.channel, dirty: meta.dirty, force });
	// Live-head truth (livehead.ts): the branch head as the DataStore has it, for the compare-and-set and the stale guard.
	const live = liveHeadFor(proj, branch, shared);
	if (targetChannel === "prod") {
		// Save before send (release.ts): without the DataStore scopes a prod deploy is refused before the upload.
		if (shared?.scopeMissing && !force) throw new MissingScopesError(scopeRefusal(branch, "nothing was uploaded"));
		if (shared && !shared.readable && !shared.scopeMissing) warn(`the live branch heads couldn't be read (${shared.error ?? "unknown"}): this deploy isn't checked against what ${branch} runs`);
		if (live === null && shared?.branches?.[branch] !== undefined) {
			warn(`${branch}'s live head isn't signed by the keys in typetorch.json (signingPublicKeys + fallbackPublicKey), so it was ignored: this deploy isn't checked against it (stale checkout, compare-and-set). Pull typetorch.json if the keys were rotated elsewhere`);
		}
		const stale = applyStaleVerdict(staleVerdict({ live: live ?? undefined, build: meta.commitHash, git: gitAncestry(proj.root), localRows: history.local }), replaceLive);
		if (stale) warn(stale);
	}
	checkRollout(branch, targetChannel, rollout);
	for (const line of newBranchNotes({ config: proj.config, branch, branchFlag, gitBranch: gitInfo(proj.root).gitBranch, shared, local: history.heads })) warn(line);
	const wait = waitSeconds(args, targetChannel);
	const rollback = rollbackSetting(args, proj.config);

	const { displayName, description } = assetNaming(proj.config, meta, branch);
	const changes = meta.notes?.changes ?? [];
	const message = note ?? meta.notes?.message;
	const artifact = {
		artifactId: meta.artifactId,
		channel: meta.channel,
		commit: meta.commit,
		commitHash: meta.commitHash,
		dirty: meta.dirty,
		sources: meta.sources,
		sha256: meta.sha256,
		bytes: meta.bytes,
		builtAt: meta.builtAt,
		assetName: displayName,
		...(meta.protocolHash ? { protocolHash: meta.protocolHash } : {}),
	};

	const keyPaths = signingKeyPaths(proj, args);
	if (dryRun) {
		const ending = modeFor(proj, args, targetChannel).mode.kind;
		const entry = makeEntry({ action: "deploy", branch, artifact: { ...artifact, assetId: 0 }, by }, undefined, history.local, (shared?.highest ?? 0) + 1);
		const data = messageFor(entry, undefined, { placeholders: targetChannel === "prod", rollout });
		const signing = signingStatus(proj, targetChannel, keyPaths);
		const test = gatePolicy({ kind: "deploy", branchChannel: targetChannel, test: testFlag, skipTest });
		const plan = {
			dryRun: true,
			artifactId: meta.artifactId,
			branch,
			branchChannel: targetChannel,
			channel: meta.channel,
			sources: meta.sources,
			payload: { file: meta.file, bytes: meta.bytes, sha256: meta.sha256, modules: meta.modules, debugMacros: meta.debugMacros },
			asset: { displayName, description, creator: proj.config.creator },
			notes: { message: message ?? "", changes },
			assets: meta.assets ?? null,
			approval: { policy: proj.config.approval, ending },
			test,
			wait: wait ?? null,
			autoRollback: wait !== undefined ? { failedPct: rollback.threshold ?? null, source: rollback.source } : null,
			health: meta.health ?? null,
			signing,
			seq: entry.seq,
			sharedSeq: shared ?? null,
			liveHead: live ?? null,
			oneWay: decision.oneWay ?? null,
			from: entry.fromArtifactId ? { artifactId: entry.fromArtifactId, assetId: entry.fromAssetId } : undefined,
			message: { topic: DEPLOY_TOPIC, data },
			stateDir: history.stateDir,
			timings: watch.total(),
		};
		if (isJson()) return emitJson(plan);
		info(bold(`dry run: would deploy ${meta.artifactId} to ${branch} (branch channel ${targetChannel}) as #${entry.seq}`));
		info(`  approval     policy "${proj.config.approval}": ${ending}`);
		info(`  test         ${describeTest(undefined, test)}`);
		info(`  wait         ${wait !== undefined ? `up to ${wait} s for the servers' reports` : "no (--wait)"}`);
		if (wait !== undefined) info(`  rollback     ${describeRollbackSetting(rollback)}`);
		if (rollout !== undefined) info(`  rollout      ${rollout}% of the servers (typetorch deploy --widen <pct> later)`);
		info(`  signing      ${describeSigning(signing)}`);
		info(`  asset name   ${displayName}`);
		info(`  description  ${description.split("\n").join(dim(" | "))}`);
		if (message) info(`  message      ${message}`);
		for (const line of changes) info(`  change       ${line}`);
		info(`  assets       ${meta.assets?.placeVersion !== undefined ? `${meta.assets.count} hot asset(s) from place v${meta.assets.placeVersion}` : "none (no typetorch.assets.lock.json)"}`);
		info(`  creator      ${JSON.stringify(proj.config.creator)}`);
		info(`  seq          #${entry.seq} (at least; claimed when published). Shared: ${describeShared(shared)}`);
		if (live) info(`  live head    ${describeHead(live)}`);
		else if (entry.fromArtifactId) info(`  replaces     ${entry.fromArtifactId} (asset ${entry.fromAssetId})`);
		info(`  message      ${DEPLOY_TOPIC} ${JSON.stringify({ ...data, a: "<assetId>" })}`);
		const unreached = await defaultBranchNotice({ proj, branch, shared, local: history.heads, assets });
		if (unreached) warn(unreached);
		info(dim(`  ${formatTimings(watch.total())}`));
		return;
	}

	// The final mode, with the registry's channel for the branch.
	const decided = modeFor(proj, args, targetChannel);
	// Published here (a person's y/N, or approval "none") to a prod-channel branch: both keys now, before the upload.
	const signer = decided.mode.kind !== "propose" ? signerFor(proj, targetChannel, keyPaths) : undefined;

	const stateDir = projectStateDir(proj);
	const upload = await uploadPayload(assets!, proj.config, meta, bytes, branch, {
		moderationTimeout: flagInt(args, "moderation-timeout", 600),
		onStage: (stage, s, detail) => info(`  ${stage.padEnd(10)}  ${formatSeconds(s)}  ${detail}`),
		// The "uploaded" record, before anything is published: a failed publish can be finished with `promote`.
		onUploaded: ({ assetId, moderation }) => {
			// Kernel 0.3.6: the exact bytes stay in <state dir>/payloads (API keys can't download assets), so `kernel deploy`
			// can bake the prod head's payload into the place as the backup build.
			keepPayload(stateDir, meta.artifactId, bytes);
			appendUpload(stateDir, {
				artifactId: meta.artifactId,
				assetId,
				moderation,
				branch,
				channel: meta.channel,
				commit: meta.commit,
				commitHash: meta.commitHash,
				dirty: meta.dirty,
				sha256: meta.sha256,
				sources: meta.sources,
				...(message ? { message } : {}),
				changes,
				bytes: meta.bytes,
				builtAt: meta.builtAt,
				assetName: displayName,
				...(meta.protocolHash ? { protocolHash: meta.protocolHash } : {}),
				...(meta.dataVersion !== undefined ? { dataVersion: meta.dataVersion } : {}),
				...(meta.health ? { healthRollback: meta.health.rollback } : {}),
				universeId: proj.config.universeId,
				project: proj.config.project,
				by,
			});
		},
	});
	watch.set("upload", upload.uploadSeconds);
	watch.set("moderation", upload.moderationSeconds);

	// The pre-publish gate: on the approved upload, before the proposal or the message (always for prod-channel).
	const test = await watch.stage("test", () =>
		gateRelease({
			proj,
			kind: "deploy",
			branch,
			branchChannel: targetChannel,
			artifact: { artifactId: meta.artifactId, assetId: upload.assetId },
			test: testFlag,
			skipTest,
			classicTest: flagBool(args, "classic-test"),
			keyPaths,
			via: "deploy",
			by,
			retryHint: `The upload is approved and recorded: after a fix, deploy again (or once it passes: typetorch test --cloud ${upload.assetId}, then typetorch promote ${branch} ${upload.assetId})`,
		}),
	);
	if (!test) delete watch.timings.test;

	// The build this deploy replaces: once proven healthy it becomes the place's backup (commands/backup.ts).
	const previousHead = (await liveHeads()).get(branch);
	const outcome = await finishRelease({
		proj,
		mode: decided.mode,
		proposer: decided.proposer,
		request: {
			kind: "deploy",
			branch,
			branchChannel: targetChannel,
			artifact: { ...artifact, assetId: upload.assetId },
			message,
			changes,
			force,
			by,
			from: previousHead,
			...(test ? { test } : {}),
			...(rollout !== undefined ? { rollout } : {}),
			...(hotfixDraft !== undefined ? { hotfixDraft } : {}),
			...(live !== undefined ? { expected: live } : {}),
			...planRequest(decision, { ...(meta.dataVersion !== undefined ? { dataVersion: meta.dataVersion } : {}), ...(meta.health ? { healthRollback: meta.health.rollback } : {}) }),
			...(forceData ? { forceData } : {}),
		},
		oc: deployer!,
		history,
		watch,
		assetName: displayName,
		extra: { sha256: meta.sha256, ...(meta.protocolHash ? { protocolHash: meta.protocolHash } : {}) },
		keyPaths,
		signer,
	});
	// Off the critical path, after the message (or the proposal): rename a censored name, warn about a censored
	// description. Bounded (fixCensoredName), so a slow Assets API can't hold the command.
	const name = await fixCensoredName(assets!, upload);
	if (name.renamed) info(dim(`  asset name was censored by Roblox's text filter; renamed to "${name.name}"`));
	if (outcome.kind === "proposed") return reportProposal(outcome.proposal, { assetId: upload.assetId, assetName: name.name });
	if (outcome.kind === "declined") {
		if (isJson()) emitJson({ proposal: outcome.proposal, approve: `typetorch approve ${outcome.proposal.id}`, declined: true });
		return;
	}
	const { result } = outcome;
	const timings = watch.total();
	if (!isJson()) {
		info(
			bold(`deployed #${result.entry.seq} ${branch}@${meta.commit || "uncommitted"}${meta.dirty ? "*" : ""} -> ${meta.artifactId} (asset ${upload.assetId})${rollout ? ` to ${rollout}% of servers` : ""} in ${formatSeconds(timings.total)}`),
		);
		info(dim(`  ${formatTimings(timings)}`));
	}
	const fleet = await waitAfterRelease(proj, result, { seconds: wait, oc: deployer, branchChannel: targetChannel, threshold: rollback.threshold, thresholdSource: rollback.source, keyPaths });
	// Fresh backups: the replaced build becomes the place's backup when proven healthy (never fails the deploy).
	const backup = fleet?.autoRollback?.rolledBack ? undefined : await autoRefreshBackup({ proj, action: "deploy", branch, branchChannel: targetChannel, previous: replacedHead(result, previousHead) });
	// A deploy to another branch while the default branch (what public servers run) has nothing (livecheck.ts).
	const unreached = await defaultBranchNotice({ proj, branch, shared, local: history.heads, assets });
	if (unreached) warn(unreached);
	if (isJson()) {
		return emitJson({ deployment: result.entry, message: result.message, registry: result.registry, assetName: name.name, timings, ...(fleet ? { fleet } : {}), ...(backup ? { backup } : {}) });
	}
}
