/** `typetorch build` and `typetorch upload`. */
import { flagBool, flagInt, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { buildPayload, payloadBytes, PAYLOAD_FILE, readBuiltPayload, type PayloadMeta } from "../build.ts";
import { appendUpload } from "../deployments.ts";
import { gitInfo } from "../git.ts";
import { dim, emitJson, formatBytes, formatSeconds, formatTimings, info, isJson, Stopwatch, warn, yellow } from "../log.ts";
import { branchChannel, branchNameError, formatSources } from "../naming.ts";
import { describeProtocol } from "../protocol.ts";
import { describeHealth } from "../health.ts";
import { keepPayload } from "../payloads.ts";
import { oneWayPlan, readFloors } from "../floor.ts";
import { liveHistory } from "../livehead.ts";
import { fixCensoredName, uploadPayload } from "../upload.ts";
import { channelFlag, openCloud, project, projectStateDir } from "./common.ts";

export const buildFlags = { branch: "string", channel: "string", clean: "boolean", "no-minify": "boolean" } as const;

export function describeBuild(meta: PayloadMeta): string {
	const state = meta.dirty ? "dirty" : "clean";
	return `${meta.artifactId}  (branch ${meta.branch}, channel ${meta.channel}, ${meta.gitBranch || "no git branch"}@${meta.commit || "uncommitted"}, ${state})`;
}

export async function buildCommand(args: ParsedArgs) {
	const proj = project(args);
	const { compiler, meta, timings } = await buildPayload(proj, {
		branch: flagString(args, "branch"),
		channel: channelFlag(args),
		clean: flagBool(args, "clean"),
		minify: !flagBool(args, "no-minify"),
	});
	if (isJson()) return emitJson({ ...meta, timings });
	info(`built ${describeBuild(meta)}`);
	info(`  compiler    ${compiler.name} ${compiler.version}`);
	info(`  ${PAYLOAD_FILE}  ${formatBytes(meta.bytes)}  ${meta.modules ?? "?"} modules  sha256 ${meta.sha256.slice(0, 16)}…`);
	if (meta.sources) info(`  sources  ${formatSources(meta.sources)}`);
	info(`  protocol ${describeProtocol({ hash: meta.protocolHash, status: meta.protocol?.status, since: meta.protocol?.since })}`);
	if (meta.health) info(`  health   ${describeHealth(meta.health)}`);
	for (const line of meta.notes?.changes ?? []) info(`  change   ${line}`);
	if (meta.debugMacros === false) info(dim("  prod channel: $print/$warn removed, $assert/$error without source paths"));
	info(dim(`  ${formatTimings(timings)}`));
}

export const uploadFlags = {
	"no-minify": "boolean",
	branch: "string",
	channel: "string",
	"no-build": "boolean",
	"moderation-timeout": "string",
	/** The build migrates player data: HealthRollback = false, so it can be promoted one-way (floor.ts). */
	"one-way": "boolean",
} as const;

/** Build (clean, unless --no-build) and upload the payload; no registry change, no deploy message. */
export async function uploadCommand(args: ParsedArgs) {
	const proj = project(args);
	const oc = openCloud("assets")!;
	const watch = new Stopwatch();
	let meta: PayloadMeta;
	let bytes: Uint8Array;
	const oneWayFlag = flagBool(args, "one-way");
	if (flagBool(args, "no-build")) {
		({ meta, bytes } = readBuiltPayload(proj.root));
		if (oneWayFlag && meta.health?.rollback !== false) throw new UsageError("--one-way: the payload was built with HealthRollback on; rebuild (drop --no-build)");
	} else {
		// Like deploy: the notes compare with what the branch runs (the DataStore), and a build whose dataVersion is above
		// the branch's floor gets HealthRollback = false now (an uploaded payload can't change it when it is promoted).
		const deployer = openCloud("deploy", true);
		const liveRead = liveHistory(proj, deployer);
		const notes = async (branch: string) => {
			const read = await liveRead;
			if (!read.live) warn(`the live history couldn't be read (${read.error ?? "unknown"}): the build notes use this machine's log`);
			return { previous: read.history.heads.get(branch) };
		};
		const floors = deployer && proj.config.dataVersion !== undefined ? readFloors(deployer, proj.config.universeId) : Promise.resolve(undefined);
		const oneWay = async (branch: string) => {
			if (oneWayFlag) return true;
			const read = await floors;
			// Nothing goes live here, so a low dataVersion isn't refused; promote decides again.
			const plan = oneWayPlan({ flag: false, dataVersion: proj.config.dataVersion, read, branch, prod: branchChannel(proj.config, branch) === "prod", forceData: read?.readable === true });
			if (plan.oneWay) info(yellow(`  one-way     ${plan.oneWay.why}: built with HealthRollback off`));
			return plan.oneWay !== undefined;
		};
		const built = await watch.stage("build", () => buildPayload(proj, { branch: flagString(args, "branch"), channel: channelFlag(args), clean: true, notes, oneWay, minify: !flagBool(args, "no-minify") }));
		meta = built.meta;
		bytes = payloadBytes(proj.root);
		info(`  build       ${formatSeconds(watch.timings.build)}  ${describeBuild(meta)}`);
		info(`  compiler    ${built.compiler.name} ${built.compiler.version}`);
	}
	const branch = flagString(args, "branch") ?? meta.branch;
	if (branchNameError(branch)) throw new UsageError(branchNameError(branch)!);
	const stateDir = projectStateDir(proj);
	const by = gitInfo(proj.root).userName;
	const result = await uploadPayload(oc, proj.config, meta, bytes, branch, {
		moderationTimeout: flagInt(args, "moderation-timeout", 600),
		onStage: (stage, s, detail) => info(`  ${stage.padEnd(10)}  ${formatSeconds(s)}  ${detail}`),
		onUploaded: ({ assetId, displayName, moderation }) => {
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
				...(meta.notes?.message ? { message: meta.notes.message } : {}),
				changes: meta.notes?.changes,
				bytes: meta.bytes,
				builtAt: meta.builtAt,
				assetName: displayName,
				...(meta.dataVersion !== undefined ? { dataVersion: meta.dataVersion } : {}),
				...(meta.health ? { healthRollback: meta.health.rollback } : {}),
				universeId: proj.config.universeId,
				project: proj.config.project,
				by,
			});
		},
	});
	watch.set("upload", result.uploadSeconds);
	watch.set("moderation", result.moderationSeconds);
	const timings = watch.total();
	const name = await fixCensoredName(oc, result);
	if (name.renamed) info(dim(`  asset name was censored by Roblox's text filter; renamed to "${name.name}"`));
	if (isJson()) return emitJson({ ...meta, branch, asset: { ...result, storedName: name.name }, timings });
	info(`uploaded ${meta.artifactId} as asset ${result.assetId} (${name.name ?? result.displayName}), ${result.moderationState}, ${formatSeconds(timings.total)}`);
	info(dim(`  publish it with: typetorch promote ${branch} ${result.assetId}${oneWayFlag ? " --one-way" : ""}`));
}
