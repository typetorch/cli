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
 * A GUARD AGAINST OPERATOR MISTAKES ONLY. The kernel never reads the floor: its own fallbacks (the BootstrapHeads build,
 * the baked backup build, a server's last-known-good build, `/tt rollback` from the head's `prev` list) can still run
 * older code. The game's own record versioning (refuse to load a record newer than the code) is the real protection.
 * CLIs before this one ignore the floor.
 */
import { warn } from "./log.ts";
import type { OpenCloud } from "./opencloud.ts";
import { SEQ_DATASTORE } from "./seqstore.ts";
import { updateEntry, type KeyWrite } from "./durablehead.ts";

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

/** Raises `branch`'s floor to `floor` (never lowers it). Never throws. */
export async function writeFloor(oc: Requester, universeId: number, branch: string, floor: DataFloor): Promise<KeyWrite> {
	return updateEntry(oc, universeId, FLOORS_KEY, (value) => {
		const floors = typeof value === "object" && value !== null && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
		const current = floors[branch];
		if (isFloor(current) && current.seq >= floor.seq) return undefined;
		floors[branch] = floor;
		return floors;
	});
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
	return `#${floor.seq} ${floor.artifactId}${floor.dataVersion !== undefined ? ` (dataVersion ${floor.dataVersion})` : ""}: "${floor.why}"`;
}

/**
 * Why `target` is below `branch`'s floor, or undefined. A target is at or above it when it IS the floor's build, was
 * first deployed (on any branch) at or after the floor's seq, or was uploaded after the floor was written. Anything
 * else, unknown builds included, is older.
 */
export function floorProblem(input: {
	floor: DataFloor | undefined;
	branch: string;
	target: { assetId: number; artifactId: string };
	rows: readonly { seq: number; assetId: number }[];
	uploads?: readonly { assetId: number; at?: string }[];
}): string | undefined {
	const { floor, target } = input;
	if (!floor || target.assetId === floor.assetId) return undefined;
	const seqs = input.rows.filter((row) => row.assetId === target.assetId).map((row) => row.seq);
	const first = seqs.length ? Math.min(...seqs) : undefined;
	if (first !== undefined && first >= floor.seq) return undefined;
	if (first === undefined) {
		const uploaded = input.uploads?.find((upload) => upload.assetId === target.assetId)?.at;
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
	target: { assetId: number; artifactId: string };
	rows: readonly { seq: number; assetId: number }[];
	uploads?: readonly { assetId: number; at?: string }[];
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
	/** Lines to warn with. */
	notes: string[];
}

/**
 * Whether a deploy is one-way: `--one-way`, or typetorch.json "dataVersion" above the branch floor's (a floor
 * without one, or no floor, counts as 0). A dataVersion BELOW the floor's is code older than the data: refused
 * without --force-data. Floors unreadable with a dataVersion set: on a prod-channel branch the deploy counts as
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
		const problem = `the data floor couldn't be read (${input.read?.error ?? "no Open Cloud deploy key"}), so dataVersion ${dataVersion} can't be compared with ${branch}'s`;
		if (input.flag) return { ...flagged, notes };
		if (input.prod) return { oneWay: { why: `dataVersion ${dataVersion} (floor unreadable)${input.why ? `: ${input.why}` : ""}`, ...versioned }, notes: [`${problem}; counted as a one-way deploy`] };
		return { notes: [problem] };
	}
	const floor = input.read.floors[branch];
	const current = floor?.dataVersion ?? 0;
	if (dataVersion < current) {
		const problem = `typetorch.json dataVersion ${dataVersion} is below ${branch}'s data floor ${describeFloor(floor!)}: this code is older than the data the live build migrated`;
		if (!input.forceData) throw new DataFloorError(`refusing to deploy: ${problem}. Pass --force-data only if this build handles the current data`);
		notes.push(`${problem} (--force-data)`);
		return { ...flagged, notes };
	}
	if (dataVersion > current) return { oneWay: { why: `dataVersion ${current} -> ${dataVersion}${input.why ? `: ${input.why}` : ""}`, ...versioned }, notes };
	return { ...flagged, notes };
}
