/**
 * Pointing a branch at an (already approved) payload asset: shared by `deploy`, `rollback` and `promote`.
 *   [rollback / promote: the data floor, floor.ts] -> lock the state dir -> seq -> message (signed for prod-channel
 *   branches) -> [one-way: the data floor written, fail closed] -> durable head (DataStore `heads` + `deployments`,
 *   durablehead.ts; compare-and-set on the branch head the command read) -> local log -> deploy message -> unlock ->
 *   chart mark on the backend (marks.ts)
 *
 * Save before send (plans/40 item 1): the durable head is written BEFORE the message, so a CLI that dies (a sleeping
 * laptop, a killed agent) or a MessagingService outage after it still leaves the deploy live: servers poll the durable
 * copy about every 60 s. A failed message is then a warning. When the head couldn't be stored, the message goes first
 * as before (it is the only way out) and a failed one fails the release.
 *   - Compare-and-set: with `expected` (the branch head the command read when it started; deploy, promote, rollback,
 *     approve, the automatic rollback, re-signs), the head is written only while the stored one is still that head. A
 *     deploy that landed meanwhile stops this one with one line naming it (HeadMovedError); nothing is published.
 *   - Missing DataStore scopes (the key can't store the head): on a prod-channel branch the release is refused unless
 *     --force (a message-only prod deploy reaches only running servers, and two deployers can't see each other); on a
 *     dev-channel branch one warning, and the message goes out. A DataStore outage (5xx) is a warning on both: the
 *     message still goes out, so an incident hotfix or rollback isn't blocked by it.
 *
 * Signing (plans/03 "Signed prod messages and heads"): a release to a prod-channel branch must come with a signer (both
 * keys, keyfiles.ts `loadSigner`); the message and the durable head get `sig` and `sigF`. Dev-channel releases are
 * never signed. Signatures are made only here, right before publishing: dry runs and proposals never hold one.
 *
 * One seq source (P-C1/S-L8): the shared seq (seqstore.ts: the DataStore counter, else the kernel's DataStore heads,
 * else this machine's log, re-read under the lock). CLI 0.8: the ConfigService registry is gone (it was never readable
 * with an API key; plans/20); the local log keeps `registry: "skipped"`.
 */
import type { Project } from "../config.ts";
import { appendLocalLog, liveHeads, mergeDeployments, nextSeqFrom, readLocalLog, type LocalDeployment } from "../deployments.ts";
import { debug, dim, formatSeconds, info, warn, type Stopwatch } from "../log.ts";
import { nextSharedSeq, SEQ_DATASTORE, type SharedSeq } from "../seqstore.ts";
import { DURABLE_SCOPES, reportDurableHead, storeDurableHead, type DurableHeadResult } from "../durablehead.ts";
import { checkFloor, DataFloorError, describeFloor, readFloors, restoreFloor, writeFloor, type DataFloor } from "../floor.ts";
import { genuineHead } from "../headtrust.ts";
import { describeHead, HeadMovedError, headMoved, readLiveHead, type ExpectedHead } from "../livehead.ts";
import type { BuildSources, Channel } from "../naming.ts";
import { DEPLOY_TOPIC, deployMessage, encodeDeployMessage, type DeployMessage, type OpenCloud } from "../opencloud.ts";
import type { DualSigner } from "../signing.ts";
import type { RegistryDeployment } from "../registry.ts";
import { withStateLock } from "../state.ts";
import { announce, markPosterFor, type MarkPoster } from "../marks.ts";
import type { History } from "./common.ts";

export interface ReleaseArtifact {
	artifactId: string;
	assetId: number;
	channel: Channel;
	commit: string;
	commitHash: string;
	dirty: boolean;
	sources?: BuildSources;
}

export interface ReleaseInput {
	proj: Project;
	/** A client with the deploy key (messaging + DataStores). */
	oc: OpenCloud;
	history: History;
	action: RegistryDeployment["action"];
	branch: string;
	artifact: ReleaseArtifact;
	by: string;
	force: boolean;
	note?: string;
	assetName?: string;
	watch: Stopwatch;
	/** The target branch's channel: prod-channel releases are signed and need `signer`. */
	branchChannel: Channel;
	/** Both signing keys; required for a prod-channel branch, never used for a dev-channel one. */
	signer?: DualSigner;
	/** Dev-channel only: the message's `ro` (1-99). Not written to the durable head (see rollout.ts). */
	rollout?: number;
	/** The shared seq sources, already read (deploy reads them while it builds); else read under the lock. */
	sharedSeq?: SharedSeq;
	/** Extra fields for the local log line. */
	extra?: Partial<LocalDeployment>;
	/** Where the chart mark goes (tests); default: the project's backend with the game key, if configured. null: none. */
	marks?: MarkPoster | null;
	/**
	 * The branch head this release replaces, read when the command started (compare-and-set; null: the branch had
	 * none). Undefined: not read, no check.
	 */
	expected?: ExpectedHead | null;
	/** A one-way deploy (floor.ts): the data floor is written before anything goes live. */
	oneWay?: { why: string; dataVersion?: number };
	/**
	 * The branch has no data floor yet: once this release is live, a baseline floor at this dataVersion (floor.ts). It
	 * blocks nothing; the release stays two-way. A failed write is a warning.
	 */
	baselineFloor?: { dataVersion: number };
	/** --force-data: a rollback / promote below the data floor. */
	forceData?: boolean;
	/** The automatic rollback: allowed without a durable head (the deploy it undoes already was). */
	allowNotDurable?: boolean;
}

export interface ReleaseResult {
	entry: LocalDeployment;
	message: DeployMessage;
	/** Always "skipped" since CLI 0.8 (no ConfigService registry). */
	registry: NonNullable<LocalDeployment["registry"]>;
	/** The head written into the game's DataStore (kernel 0.3.5 boots and follows it with no server running). */
	durable?: DurableHeadResult;
	/** The live head this release replaced (its compare-and-set); null: none; undefined: it couldn't be read. */
	replaced?: ExpectedHead | null;
}

/** The deployment entry for `branch`, with seq and "from" taken from what is known (registry value + local log). */
export function makeEntry(
	input: Pick<ReleaseInput, "action" | "branch" | "artifact" | "by">,
	registryValue: Parameters<typeof nextSeqFrom>[0],
	local: LocalDeployment[],
	/** The shared seq (seqstore.ts) when known: the entry takes at least this. */
	floor?: number,
): RegistryDeployment {
	const heads = liveHeads(registryValue, mergeDeployments(registryValue?.deployments ?? [], local));
	const previous = heads.get(input.branch);
	const entry: RegistryDeployment = {
		seq: Math.max(nextSeqFrom(registryValue, local), floor ?? 0),
		at: new Date().toISOString(),
		action: input.action,
		branch: input.branch,
		channel: input.artifact.channel,
		artifactId: input.artifact.artifactId,
		assetId: input.artifact.assetId,
		commit: input.artifact.commit,
		commitHash: input.artifact.commitHash,
		dirty: input.artifact.dirty,
		by: input.by,
	};
	if (input.artifact.sources) entry.sources = input.artifact.sources;
	if (previous) {
		entry.fromAssetId = previous.assetId;
		entry.fromArtifactId = previous.artifactId;
	}
	return entry;
}

/** A signature-sized stand-in for dry runs (they never sign: a printed real signature could be published by anyone). */
export const SIGNATURE_PLACEHOLDER = "<signature: 88 base64 characters, made when published>".padEnd(88, ".");

/**
 * The deploy message for an entry, signed with both keys when `signer` is given; its t/r/sig/sigF are copied onto the
 * entry so the registry head carries them. `placeholders` (dry runs) puts signature-sized stand-ins in instead.
 */
export function messageFor(entry: RegistryDeployment, signer?: DualSigner, options: { placeholders?: boolean; rollout?: number } = {}): DeployMessage {
	const message = deployMessage(
		{
			b: entry.branch,
			a: entry.assetId,
			i: entry.artifactId,
			s: entry.seq,
			c: entry.commit,
			ch: entry.channel,
			rollback: entry.action === "rollback",
			resign: entry.action === "resign",
			...(options.rollout !== undefined ? { rollout: options.rollout } : {}),
		},
		signer,
	);
	if (!signer && options.placeholders) Object.assign(message, { sig: SIGNATURE_PLACEHOLDER, sigF: SIGNATURE_PLACEHOLDER });
	entry.t = message.t;
	if (message.r !== undefined) entry.r = message.r;
	if (signer && message.sig && message.sigF) {
		entry.sig = message.sig;
		entry.sigF = message.sigF;
	}
	encodeDeployMessage(message); // fail before anything is written when it is over 1 KiB
	return message;
}

export class SigningRequiredError extends Error {
	override name = "SigningRequiredError";
}

export function registryMessage(action: string, branch: string, artifactId: string, note?: string): string {
	return `typetorch ${action} ${branch} ${artifactId}${note ? `: ${note}` : ""}`;
}

export class MissingScopesError extends Error {
	override name = "MissingScopesError";
}

/** Why a prod-channel release without the DataStore scopes is refused, and how to add them. */
export function scopeRefusal(branch: string, outcome: string): string {
	return `refusing to deploy to prod-channel branch ${branch}: the deploy key can't store the durable head (it needs ${DURABLE_SCOPES}), so the deploy would reach only running servers, new servers would boot the old build, and a concurrent deploy couldn't be seen; ${outcome}. Add the scopes: Creator Hub > Open Cloud > API Keys > the deploy key > Access Permissions > universe-datastores.objects: read, create, update for this experience (typetorch doctor checks them). Or pass --force to send the message alone`;
}

export async function release(input: ReleaseInput): Promise<ReleaseResult> {
	const { proj, oc, history, watch } = input;
	// Prod-channel branches are signed (both keys); dev-channel ones never are.
	if (input.branchChannel === "prod" && !input.signer) {
		throw new SigningRequiredError(`${input.branch} is a prod-channel branch: its deploy message must be signed, and no signing keys were loaded`);
	}
	const signer = input.branchChannel === "prod" ? input.signer : undefined;
	const canRead = typeof oc?.request === "function";
	// Going back (rollback, promote): never below a one-way deploy's data floor without --force-data (floor.ts).
	if ((input.action === "rollback" || input.action === "promote") && canRead) {
		checkFloor({
			read: await readFloors(oc, proj.config.universeId),
			branch: input.branch,
			// An unreadable floor refuses on prod, except for the automatic rollback (to the build the failed deploy
			// replaced, live a minute ago): there it warns, like the missing durable head.
			prod: input.branchChannel === "prod" && !input.allowNotDurable,
			target: { ...input.artifact, ...(input.oneWay?.dataVersion !== undefined ? { dataVersion: input.oneWay.dataVersion } : {}) },
			rows: history.rows,
			uploads: history.uploads,
			forceData: input.forceData ?? false,
			what: input.action,
		});
	}
	const result = await withStateLock(history.stateDir, `${input.action} ${input.branch} ${input.artifact.artifactId}`, async () => {
		// Re-read the log under the lock: another deploy from this machine may have appended since history was read.
		const local = readLocalLog(history.stateDir, proj.config.universeId);
		// The shared seq (seqstore.ts): claimed from the DataStore counter when the deploy key may, else the highest of the
		// kernel's DataStore heads/deployments + 1, else this machine's log (with a warning).
		const decided = await nextSharedSeq(oc, proj.config.universeId, nextSeqFrom(undefined, local), input.sharedSeq);
		if (decided.how === "local" && decided.note) warn(`the shared seq isn't readable (${decided.note}); #${decided.seq} comes from this machine's log only`);
		else if (decided.how === "read" && decided.note) debug(`seq #${decided.seq} from the DataStore sources; the counter wasn't claimed: ${decided.note}`);
		const floor = decided.seq;
		const entry = makeEntry(input, undefined, local, floor);
		// "from" is what the branch ran when the command read it (this machine's log may be behind).
		if (input.expected) {
			entry.fromAssetId = input.expected.assetId;
			entry.fromArtifactId = input.expected.artifactId;
		}
		const message = messageFor(entry, signer, { rollout: input.rollout });
		const registry: ReleaseResult["registry"] = "skipped";

		const localEntry: LocalDeployment = {
			...entry,
			universeId: proj.config.universeId,
			project: proj.config.project,
			assetName: input.assetName,
			message: input.note,
			registry,
			...(input.rollout !== undefined ? { rollout: input.rollout } : {}),
			seqSource: decided.how,
			...input.extra,
			...(input.oneWay ? { oneWay: input.oneWay } : {}),
		};
		const text = encodeDeployMessage(message);
		const prod = input.branchChannel === "prod";
		// 1. One-way (floor.ts): the data floor before anything goes live; a failed write stops here (fail closed). First
		// the checks the head write would fail on, so a deploy that can't go live leaves no floor behind.
		let floorWritten: { floor: DataFloor; previous: DataFloor | undefined } | undefined;
		/** The head is stored or the message went out: from here the floor stays. */
		let live = false;
		if (input.oneWay) {
			const now = await readLiveHead(oc, proj, input.branch);
			if (now.readable && input.expected !== undefined) {
				const was = input.expected;
				const moved = was === null ? now.head !== undefined : !now.head || now.head.seq !== was.seq || now.head.assetId !== was.assetId;
				if (moved && now.head) throw new HeadMovedError(`${input.branch} moved to ${describeHead(now.head)} since this ${input.action} read it (${was ? describeHead(was) : "no head"}); nothing was published. Check that deploy, then run this again`);
			}
			if (!now.readable && now.scopeMissing && prod && !input.force && !input.allowNotDurable) throw new MissingScopesError(scopeRefusal(input.branch, "nothing was published"));
			const previous = canRead ? (await readFloors(oc, proj.config.universeId)).floors[input.branch] : undefined;
			const floorEntry: DataFloor = {
				seq: entry.seq,
				assetId: entry.assetId,
				artifactId: entry.artifactId,
				commit: entry.commit,
				...(input.oneWay.dataVersion !== undefined ? { dataVersion: input.oneWay.dataVersion } : {}),
				at: new Date().toISOString(),
				by: input.by,
				why: input.oneWay.why,
			};
			const wrote = canRead ? await writeFloor(oc, proj.config.universeId, input.branch, floorEntry) : { error: "no Open Cloud client that reads the DataStore" };
			if (!wrote.outcome) throw new DataFloorError(`the data floor couldn't be written (${wrote.error ?? "unknown"}); nothing was published: a one-way deploy writes its floor first (the deploy key needs ${DURABLE_SCOPES})`);
			info(`  floor       DataStore floors.${input.branch} = ${describeFloor(floorEntry)} (one-way)`);
			floorWritten = { floor: floorEntry, previous };
		}
		try {
		// 2. The durable head, compare-and-set on the branch head the command read: servers that start later (or run but
		// miss the message) find it, and a deploy that landed meanwhile stops this one.
		const durable = await storeDurableHead(oc, proj.config.universeId, message, new Date(), {
			expected: input.expected,
			genuine: (value) => genuineHead(proj.config, input.branch, prod, value) !== undefined,
			moved: headMoved,
		});
		if (durable.heads.moved) {
			const was = input.expected ? describeHead(input.expected) : "no head";
			throw new HeadMovedError(`${input.branch} moved to ${describeHead(durable.heads.moved)} since this ${input.action} read it (${was}); nothing was published. Check that deploy, then run this again`);
		}
		if (durable.heads.outcome === undefined && durable.heads.scopeMissing && prod && !input.force && !input.allowNotDurable) {
			throw new MissingScopesError(scopeRefusal(input.branch, "nothing was published"));
		}
		reportDurableHead(durable, message);
		const stored = durable.heads.outcome !== undefined;
		live = stored;
		const publish = () => watch.stage("publish", () => oc.publishMessage(proj.config.universeId, DEPLOY_TOPIC, text));
		let logged: LocalDeployment;
		if (stored) {
			// 3. The local log, then 4. the message; it is live already, so a failed message is a warning.
			logged = { ...localEntry, timings: watch.total() };
			appendLocalLog(history.stateDir, logged);
			try {
				await publish();
				info(`  publish     ${formatSeconds(watch.timings.publish)}  ${DEPLOY_TOPIC} ${describeMessage(message)}`);
			} catch (error) {
				warn(`the deploy message failed (${(error as Error).message}); #${entry.seq} is stored in the DataStore, so servers pick it up from there within about 60 s`);
			}
		} else {
			// Not stored (no scopes, an outage, a client that can't read): the message is the only way out.
			await publish();
			live = true;
			info(`  publish     ${formatSeconds(watch.timings.publish)}  ${DEPLOY_TOPIC} ${describeMessage(message)}`);
			logged = { ...localEntry, timings: watch.total() };
			appendLocalLog(history.stateDir, logged);
		}
		if (input.baselineFloor && live && canRead) {
			const baseline: DataFloor = {
				seq: entry.seq,
				assetId: entry.assetId,
				artifactId: entry.artifactId,
				commit: entry.commit,
				dataVersion: input.baselineFloor.dataVersion,
				at: new Date().toISOString(),
				by: input.by,
				why: `baseline: dataVersion ${input.baselineFloor.dataVersion}`,
				baseline: true,
			};
			const wrote = await writeFloor(oc, proj.config.universeId, input.branch, baseline);
			if (wrote.outcome === "written") info(dim(`  floor       DataStore floors.${input.branch} = ${describeFloor(baseline)} (blocks nothing; a later dataVersion raise is one-way)`));
			else if (wrote.error) warn(`the baseline data floor (dataVersion ${input.baselineFloor.dataVersion}) couldn't be written (${wrote.error}); the next deploy writes it`);
		}
		return { entry: logged, message, registry, durable, ...(input.expected !== undefined ? { replaced: input.expected } : {}) };
		} catch (error) {
			// Not live (the head moved, no scopes, the only message failed): the floor goes back to what it was.
			if (floorWritten && !live) {
				const undone = await restoreFloor(oc, proj.config.universeId, input.branch, floorWritten.floor, floorWritten.previous);
				if (undone.error) warn(`the data floor written for #${entry.seq} couldn't be restored (${undone.error}); check DataStore ${SEQ_DATASTORE}/floors.${input.branch}`);
				else info(dim(`  floor       restored (#${entry.seq} didn't go live)`));
			}
			throw error;
		}
	});
	// The explorer's chart mark (and the backend's deploy start for stuck servers). Best effort, after the lock.
	const e = result.entry;
	await announce(input.marks === undefined ? markPosterFor(proj) : input.marks, `${e.action} #${e.seq}`, (p) =>
		p.release({ seq: e.seq, branch: e.branch, artifactId: e.artifactId, channel: input.branchChannel, action: e.action, ...(e.fromArtifactId ? { fromArtifactId: e.fromArtifactId } : {}), ...(input.note ? { note: input.note } : {}) }),
	);
	return result;
}

/** The message for a log line: signatures shortened (they are public, but long). */
export function describeMessage(message: DeployMessage): string {
	const { sig, sigF, ...rest } = message;
	if (!sig && !sigF) return JSON.stringify(rest);
	return `${JSON.stringify(rest)} signed (sig ${sig?.slice(0, 8)}..., sigF ${sigF?.slice(0, 8)}...)`;
}
