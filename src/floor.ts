/**
 * One-way deploys (plans/40 item 5): the DATA FLOOR. A deploy that migrates player data (`deploy --one-way`, or a raise
 * of typetorch.json "dataVersion") must not be followed by older code, which could read or overwrite migrated records.
 *
 *   - Before the deploy goes live, the CLI writes the branch's floor into the game's DataStore "TypeTorch", key `floors`
 *     ({ [branch]: { seq, assetId, artifactId, commit, dataVersion?, at, by, why } }), through the same read-merge-write
 *     as the durable head. A failed write stops the deploy before anything is published (it fails closed). Its own key:
 *     the kernel rewrites `deployments` through a field whitelist, and the head is rebuilt from the message's fields.
 *   - The build carries HealthRollback = false (no server rolls it back by itself) and `--wait` doesn't auto-roll back.
 *   - `rollback`, `promote`, `pin` and the automatic rollback refuse a target older than the floor (first deployed before
 *     the floor's seq, or an upload made before it; unknown counts as older) unless `--force-data` (never the automatic
 *     rollback). On a prod-channel branch an unreadable floor counts as a refusal too.
 *
 *   - A branch with no floor yet and a typetorch.json "dataVersion": its first deploy writes a BASELINE floor (`baseline:
 *     true`) that only records the data version. It blocks nothing and the deploy stays two-way (HealthRollback and the
 *     automatic rollback on); a later raise above it is one-way. `promote` and `deploy --reupload` take the build's own
 *     dataVersion (the payload's DataVersion attribute, or what uploads.jsonl / deployments.jsonl recorded).
 *
 * A GUARD AGAINST OPERATOR MISTAKES ONLY. The kernel never reads the floor: its own fallbacks (the BootstrapHeads build,
 * the baked backup build, a server's last-known-good build, `/tt rollback` from the head's `prev` list) can still run
 * older code. The game's own record versioning (refuse to load a record newer than the code) is the real protection.
 * CLIs before this one ignore the floor.
 */
import { warn } from "./log.ts";
import type { OpenCloud } from "./opencloud.ts";
import { SEQ_DATASTORE } from "./seqstore.ts";
import { updateEntry, type KeyWrite } from "./durablehead.ts";
import { readKeptPayload } from "./payloads.ts";
import { readRbxm } from "./rbxm.ts";

export const FLOORS_KEY = "floors";

export interface DataFloor {
	/** The one-way deploy's seq: anything first deployed before it is older. */
	seq: number;
	assetId: number;
	artifactId: string;
	commit: string;
	/** typetorch.json "dataVersion" of that deploy, when set. */
	dataVersion?: number;
	at: string;
	by: string;
	why: string;
	/** Only records the branch's data version (the first deploy with one): blocks nothing. */
	baseline?: true;
}

export class DataFloorError extends Error {
	override name = "DataFloorError";
}

type Requester = Pick<OpenCloud, "request">;

function isFloor(value: unknown): value is DataFloor {
	const floor = value as Partial<DataFloor> | null;
	return typeof floor === "object" && floor !== null && Number.isSafeInteger(floor.seq) && typeof floor.assetId === "number" && typeof floor.artifactId === "string";
}

export interface FloorsRead {
	readable: boolean;
	floors: Record<string, DataFloor>;
	error?: string;
	scopeMissing?: boolean;
	/** The response's `Date` header (ms), for pin.ts's clock check. */
	serverDate?: number;
	/** Local time (ms) halfway through the request. */
	localDate?: number;
}

/** Reads `floors` (Open Cloud DataStores v2, like seqstore.ts). Never throws. */
export async function readFloors(oc: Requester, universeId: number): Promise<FloorsRead> {
	const started = Date.now();
	try {
		const response = await oc.request("GET", `/cloud/v2/universes/${universeId}/data-stores/${encodeURIComponent(SEQ_DATASTORE)}/entries/${FLOORS_KEY}`, { label: `DataStore ${SEQ_DATASTORE}/${FLOORS_KEY}` });
		const date = Date.parse(response.headers?.get?.("date") ?? "");
		const clock = Number.isFinite(date) ? { serverDate: date, localDate: Math.round((started + Date.now()) / 2) } : {};
		if (response.status === 404) return { readable: true, floors: {}, ...clock };
		if (!response.ok) {
			const scopeMissing = response.status === 401 || response.status === 403;
			return { readable: false, floors: {}, scopeMissing, error: `${response.status} ${response.text.slice(0, 160)}`, ...clock };
		}
		let value: unknown = response.body?.value;
		if (typeof value === "string") {
			try {
				value = JSON.parse(value);
			} catch {}
		}
		const floors: Record<string, DataFloor> = {};
		if (typeof value === "object" && value !== null && !Array.isArray(value)) {
			for (const [branch, floor] of Object.entries(value)) if (isFloor(floor)) floors[branch] = floor;
		}
		return { readable: true, floors, ...clock };
	} catch (error) {
		return { readable: false, floors: {}, error: (error as Error).message };
	}
}

/**
 * Raises `branch`'s floor to `floor` (never lowers it; a baseline only where the branch has none). `previous`: the floor
 * this write replaced, for restoreFloor. Never throws.
 */
export async function writeFloor(oc: Requester, universeId: number, branch: string, floor: DataFloor): Promise<KeyWrite & { previous?: DataFloor }> {
	let previous: DataFloor | undefined;
	const write = await updateEntry(oc, universeId, FLOORS_KEY, (value) => {
		const floors = typeof value === "object" && value !== null && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
		const current = floors[branch];
		if (isFloor(current) && (current.seq >= floor.seq || floor.baseline)) return undefined;
		previous = isFloor(current) ? current : undefined;
		floors[branch] = floor;
		return floors;
	});
	return { ...write, ...(write.outcome === "written" && previous ? { previous } : {}) };
}

/**
 * Undoes `writeFloor` after the deploy it was written for didn't go live: `branch` gets `previous` back (or no floor),
 * only while its floor is still the one written (a later one-way deploy's floor stays). Never throws.
 */
export async function restoreFloor(oc: Requester, universeId: number, branch: string, written: DataFloor, previous: DataFloor | undefined): Promise<KeyWrite> {
	return updateEntry(oc, universeId, FLOORS_KEY, (value) => {
		const floors = typeof value === "object" && value !== null && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
		const current = floors[branch];
		if (!isFloor(current) || current.seq !== written.seq || current.assetId !== written.assetId) return undefined;
		if (previous) floors[branch] = previous;
		else delete floors[branch];
		return floors;
	});
}

export function describeFloor(floor: DataFloor): string {
	return `#${floor.seq} ${floor.artifactId}${floor.dataVersion !== undefined ? ` (dataVersion ${floor.dataVersion})` : ""}${floor.baseline ? " baseline" : ""}: "${floor.why}"`;
}

/**
 * Why `target` is below `branch`'s floor, or undefined. A target is at or above it when it IS the floor's build, was
 * first deployed (on any branch) at or after the floor's seq, or was uploaded after the floor was written. Anything
 * else, unknown builds included, is older.
 */
export function floorProblem(input: {
	floor: DataFloor | undefined;
	branch: string;
	target: { assetId: number; artifactId: string; dataVersion?: number };
	rows: readonly { seq: number; assetId: number }[];
	uploads?: readonly { assetId: number; at?: string; reuploadOf?: number }[];
}): string | undefined {
	const { floor, target } = input;
	if (!floor || floor.baseline) return undefined;
	// `deploy --reupload`: the same bytes under another asset id are as old as the first upload of them.
	const ids = new Set([target.assetId]);
	let original = target.assetId;
	for (;;) {
		const before = input.uploads?.find((upload) => upload.assetId === original)?.reuploadOf;
		if (before === undefined || ids.has(before)) break;
		original = before;
		ids.add(before);
	}
	if (ids.has(floor.assetId)) return undefined;
	// A build known to be made for newer data than the floor's is not older code (it is about to raise the floor).
	if (target.dataVersion !== undefined && floor.dataVersion !== undefined && target.dataVersion > floor.dataVersion) return undefined;
	const seqs = input.rows.filter((row) => ids.has(row.assetId)).map((row) => row.seq);
	const first = seqs.length ? Math.min(...seqs) : undefined;
	if (first !== undefined && first >= floor.seq) return undefined;
	if (first === undefined) {
		const uploaded = input.uploads?.find((upload) => upload.assetId === original)?.at;
		if (uploaded && Date.parse(uploaded) >= Date.parse(floor.at)) return undefined;
	}
	const when = first !== undefined ? `first deployed as #${first}` : "never deployed after it (unknown counts as older)";
	return `${input.branch} had a one-way deploy, ${describeFloor(floor)}; ${target.artifactId} (asset ${target.assetId}) is older (${when}), and running it could let old code read or overwrite migrated player data. Pass --force-data only if you are sure that build handles the current data`;
}

/** The floor check for a release target; throws DataFloorError. `prod`: an unreadable floor refuses too. */
export function checkFloor(input: {
	read: FloorsRead | undefined;
	branch: string;
	prod: boolean;
	target: { assetId: number; artifactId: string; dataVersion?: number };
	rows: readonly { seq: number; assetId: number }[];
	uploads?: readonly { assetId: number; at?: string; reuploadOf?: number }[];
	forceData: boolean;
	what: string;
}): void {
	const { read } = input;
	if (!read) return;
	if (!read.readable) {
		if (!input.prod) return;
		const problem = `the data floor (DataStore ${SEQ_DATASTORE}/${FLOORS_KEY}) couldn't be read (${read.error ?? "unknown"}), so this ${input.what} can't be checked against a one-way deploy`;
		if (input.forceData) return void warn(`not checked (--force-data): ${problem}`);
		throw new DataFloorError(`refusing the ${input.what}: ${problem}. Pass --force-data if no one-way deploy happened on ${input.branch}`);
	}
	const problem = floorProblem({ floor: read.floors[input.branch], branch: input.branch, target: input.target, rows: input.rows, uploads: input.uploads });
	if (!problem) return;
	if (input.forceData) return void warn(`below the data floor (--force-data): ${problem.split(";")[0]}`);
	throw new DataFloorError(`refusing the ${input.what}: ${problem}`);
}

export interface OneWayPlan {
	/** Set: this deploy is one-way (writes the floor first). */
	oneWay?: { why: string; dataVersion?: number };
	/** Set: the branch has no floor yet; the deploy writes a baseline floor at this dataVersion (still two-way). */
	baseline?: { dataVersion: number };
	/** Lines to warn with. */
	notes: string[];
}

/**
 * Whether a deploy is one-way: `--one-way`, or the build's dataVersion above the branch floor's (a floor without
 * one counts as 0). No floor at all: not one-way; the deploy writes a baseline floor at its dataVersion. A dataVersion
 * BELOW the floor's is code older than the data: refused without --force-data. Floors unreadable with a dataVersion set: on a prod-channel branch the deploy counts as
 * one-way (its floor write then fails closed if the DataStore really is out); on dev, a warning.
 */
export function oneWayPlan(input: {
	flag: boolean;
	why?: string;
	dataVersion?: number;
	read: FloorsRead | undefined;
	branch: string;
	prod: boolean;
	forceData: boolean;
}): OneWayPlan {
	const { dataVersion, branch } = input;
	const notes: string[] = [];
	const versioned = dataVersion !== undefined ? { dataVersion } : {};
	const flagged = input.flag ? { oneWay: { why: input.why || "deploy --one-way", ...versioned } } : {};
	if (dataVersion === undefined) return { ...flagged, notes };
	if (!input.read?.readable) {
		// An outage and --force-data: the caller takes responsibility, so a hotfix isn't held up by the floor write.
		if (input.forceData && !input.flag) return { notes: [`the data floor couldn't be read (${input.read?.error ?? "no Open Cloud deploy key"}); dataVersion ${dataVersion} isn't checked (--force-data)`] };
		const problem = `the data floor couldn't be read (${input.read?.error ?? "no Open Cloud deploy key"}), so dataVersion ${dataVersion} can't be compared with ${branch}'s`;
		if (input.flag) return { ...flagged, notes };
		if (input.prod) return { oneWay: { why: `dataVersion ${dataVersion} (floor unreadable)${input.why ? `: ${input.why}` : ""}`, ...versioned }, notes: [`${problem}; counted as a one-way deploy`] };
		return { notes: [problem] };
	}
	const floor = input.read.floors[branch];
	if (!floor) return { ...flagged, ...(input.flag ? {} : { baseline: { dataVersion } }), notes };
	const current = floor.dataVersion ?? 0;
	if (dataVersion < current) {
		const problem = `the build's dataVersion ${dataVersion} is below ${branch}'s data floor ${describeFloor(floor)}: this code is older than the data the live build migrated`;
		if (!input.forceData) throw new DataFloorError(`refusing to deploy: ${problem}. Pass --force-data only if this build handles the current data`);
		notes.push(`${problem} (--force-data)`);
		return { ...flagged, notes };
	}
	if (dataVersion > current) return { oneWay: { why: `dataVersion ${current} -> ${dataVersion}${input.why ? `: ${input.why}` : ""}`, ...versioned }, notes };
	return { ...flagged, notes };
}

/** A build's data facts: the payload's DataVersion / HealthRollback attributes, else what the logs recorded. */
export interface BuildDataFacts {
	dataVersion?: number;
	/** false: stamped HealthRollback = false (no server rolls it back by itself). Undefined: unknown. */
	healthRollback?: boolean;
}

export const DATA_VERSION_ATTRIBUTE = "DataVersion";

/**
 * `promote` / `deploy --reupload` of a one-way build: the payload's HealthRollback is fixed at build time (the kernel
 * reads only the payload's attribute), so a build stamped with it on can't become one-way without a rebuild.
 */
export function checkOneWayBuild(plan: OneWayPlan, facts: BuildDataFacts, what: string, artifactId: string, forceData = false): void {
	if (!plan.oneWay || facts.healthRollback === false) return;
	if (forceData) return void warn(`${artifactId} goes out one-way, but servers may still roll it back by themselves (HealthRollback ${facts.healthRollback === undefined ? "unknown" : "on"}; --force-data)`);
	throw new DataFloorError(
		`refusing the ${what}: it would be one-way (${plan.oneWay.why}), but ${artifactId} was built with HealthRollback ${facts.healthRollback === undefined ? "unknown (no kept payload or record)" : "on"}, and an uploaded build can't change it: servers could roll it back to older code on their own. Rebuild it as one-way (typetorch upload --one-way --branch <b>, or typetorch deploy --one-way), or pass --force-data to send it as it is`,
	);
}

/** A build's facts: from its kept payload (<state dir>/payloads) when this machine has it, else `recorded`. */
export function buildDataFacts(stateDir: string, artifactId: string, recorded: BuildDataFacts = {}): BuildDataFacts {
	const known: BuildDataFacts = { ...(recorded.dataVersion !== undefined ? { dataVersion: recorded.dataVersion } : {}), ...(recorded.healthRollback !== undefined ? { healthRollback: recorded.healthRollback } : {}) };
	try {
		const bytes = readKeptPayload(stateDir, artifactId);
		const root = bytes ? readRbxm(bytes)[0] : undefined;
		if (root?.attributes) {
			const version = root.attributes[DATA_VERSION_ATTRIBUTE];
			const rollback = root.attributes.HealthRollback;
			return {
				...known,
				...(typeof version === "number" ? { dataVersion: version } : {}),
				...(typeof rollback === "boolean" ? { healthRollback: rollback } : {}),
			};
		}
	} catch {}
	return known;
}

/** `buildDataFacts` with what this machine's logs recorded for the artifact. */
export function dataFactsFor(history: { stateDir: string; local: readonly (BuildDataFacts & { artifactId: string })[]; uploads: readonly (BuildDataFacts & { artifactId: string })[] }, artifactId: string): BuildDataFacts {
	const recorded: BuildDataFacts = {};
	for (const row of [...history.uploads, ...history.local]) {
		if (row.artifactId !== artifactId) continue;
		if (row.dataVersion !== undefined) recorded.dataVersion = row.dataVersion;
		if (row.healthRollback !== undefined) recorded.healthRollback = row.healthRollback;
	}
	return buildDataFacts(history.stateDir, artifactId, recorded);
}

/** The fields of a release that follow from a plan (ReleaseRequest). */
export function planRequest(plan: OneWayPlan, facts: BuildDataFacts): { oneWay?: OneWayPlan["oneWay"]; baselineFloor?: OneWayPlan["baseline"]; data?: BuildDataFacts } {
	return {
		...(plan.oneWay ? { oneWay: plan.oneWay } : {}),
		...(plan.baseline ? { baselineFloor: plan.baseline } : {}),
		...(facts.dataVersion !== undefined || facts.healthRollback !== undefined ? { data: facts } : {}),
	};
}
