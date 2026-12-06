/**
 * Live-head truth (plans/40 items 1 and 2). What a branch runs is the kernel's DataStore `heads.<branch>` (written by the
 * CLI before every deploy message since this release, and by servers), not this machine's deployments.jsonl, which
 * misses every deploy made elsewhere (CI, the dev-server, a teammate, another worktree's state dir).
 *
 *   - `ExpectedHead`: the branch head a command read when it started. release.ts writes the new head only while the
 *     stored one is still that head (compare-and-set inside the read-merge-write): a deploy that landed meanwhile stops
 *     this one with one line naming it.
 *   - `liveHistory`: the history `rollback` / `promote` / the automatic rollback choose from: this machine's log plus
 *     the DataStore `heads` (with their `prev`) and `deployments` (the kernel keeps 100). Prod-channel entries count only
 *     when the project's keys signed them (headtrust.ts): forged data can block a command, never pick its target.
 *     Unreadable: this machine's log alone, with a warning.
 */
import type { Project } from "./config.ts";
import { compareDeployments, type DeploymentRow, type LiveHead } from "./deployments.ts";
import { genuineHead, type SignedHead } from "./headtrust.ts";
import { ago } from "./deployments.ts";
import { branchChannel, type Channel } from "./naming.ts";
import type { OpenCloud } from "./opencloud.ts";
import { DEPLOYMENTS_KEY, HEADS_KEY, SEQ_DATASTORE } from "./seqstore.ts";
import { withLocal, type History } from "./commands/common.ts";

type Requester = Pick<OpenCloud, "request">;

/** The branch head a command read when it started (null: the branch had none). */
export interface ExpectedHead {
	seq: number;
	assetId: number;
	artifactId: string;
	commit: string;
	deployedAt?: string;
}

export class HeadMovedError extends Error {
	override name = "HeadMovedError";
}

/** `value` (a stored head) as an ExpectedHead, when it is the project's own (genuineHead); else undefined. */
export function expectedHead(config: Project["config"], branch: string, value: unknown): ExpectedHead | undefined {
	const head = genuineHead(config, branch, branchChannel(config, branch) === "prod", value);
	if (!head) return undefined;
	return { seq: head.seq, assetId: head.assetId, artifactId: head.artifactId, commit: typeof head.commit === "string" ? head.commit : "", ...(head.deployedAt ? { deployedAt: head.deployedAt } : {}) };
}

/** "#52 abc1234-ff00ee (commit abc1234, deployed 3m ago)". */
export function describeHead(head: { seq: number; artifactId: string; commit?: string; deployedAt?: string }): string {
	const when = head.deployedAt ? ago(head.deployedAt) : "";
	return `#${head.seq} ${head.artifactId}${head.commit ? ` (commit ${head.commit}${when ? `, deployed ${when}` : ""})` : ""}`;
}

/**
 * Whether the stored `current` head means the branch moved since `expected` was read: a newer seq, or the same seq on
 * another asset. Not the project's own (`genuine` false: junk or forged), or the head being written: not moved.
 */
export function headMoved(current: unknown, expected: { seq: number; assetId: number } | null, writing: { seq: number; assetId: number }, genuine: (value: unknown) => boolean): boolean {
	if (!genuine(current)) return false;
	const head = current as { seq: number; assetId: number };
	if (head.seq === writing.seq && head.assetId === writing.assetId) return false; // our own write, seen on a retry
	if (expected === null) return true;
	if (head.seq > expected.seq) return true;
	return head.seq === expected.seq && head.assetId !== expected.assetId;
}

async function readValue(oc: Requester, universeId: number, key: string): Promise<{ ok: boolean; value?: unknown; error?: string; scopeMissing?: boolean }> {
	try {
		const response = await oc.request("GET", `/cloud/v2/universes/${universeId}/data-stores/${encodeURIComponent(SEQ_DATASTORE)}/entries/${encodeURIComponent(key)}`, { label: `DataStore ${SEQ_DATASTORE}/${key}` });
		if (response.status === 404) return { ok: true };
		if (!response.ok) return { ok: false, scopeMissing: response.status === 401 || response.status === 403, error: `${response.status} ${response.text.slice(0, 160)}` };
		let value: unknown = response.body?.value;
		if (typeof value === "string") {
			try {
				value = JSON.parse(value);
			} catch {}
		}
		return { ok: true, value };
	} catch (error) {
		return { ok: false, error: (error as Error).message };
	}
}

export interface LiveHeadRead {
	readable: boolean;
	/** The branch's head when it is the project's own; undefined: none (or only junk). */
	head?: ExpectedHead;
	error?: string;
	scopeMissing?: boolean;
}

/** One branch's live head (the automatic rollback's "superseded" check). Never throws. */
export async function readLiveHead(oc: Requester | undefined, proj: Pick<Project, "config">, branch: string): Promise<LiveHeadRead> {
	if (!oc || typeof oc.request !== "function") return { readable: false, error: "no Open Cloud client that reads the DataStore" };
	const read = await readValue(oc, proj.config.universeId, HEADS_KEY);
	if (!read.ok) return { readable: false, error: read.error, scopeMissing: read.scopeMissing };
	const stored = typeof read.value === "object" && read.value !== null ? (read.value as Record<string, unknown>)[branch] : undefined;
	const head = expectedHead(proj.config as Project["config"], branch, stored);
	return { readable: true, ...(head ? { head } : {}) };
}

export interface LiveHistory {
	history: History;
	/** The DataStore was read: heads and rows include what other machines deployed. */
	live: boolean;
	error?: string;
	scopeMissing?: boolean;
	/** The raw `heads` value (for the CAS's expected head). */
	branches?: Record<string, unknown>;
}

function rowFrom(branch: string, entry: SignedHead, local: DeploymentRow[]): DeploymentRow {
	const known = local.find((row) => row.assetId === entry.assetId);
	const r = entry.r === "resign" ? "resign" : entry.r === 1 || entry.rollback === true ? 1 : undefined;
	return {
		seq: entry.seq,
		at: entry.at ?? entry.deployedAt ?? "",
		action: r === "resign" ? "resign" : r === 1 ? "rollback" : "deploy",
		branch,
		channel: entry.channel as Channel,
		artifactId: entry.artifactId,
		assetId: entry.assetId,
		commit: typeof entry.commit === "string" ? entry.commit : "",
		commitHash: known?.commitHash ?? "",
		dirty: known?.dirty ?? false,
		by: "",
		...(known?.sources ? { sources: known.sources } : {}),
		...(known?.sha256 ? { sha256: known.sha256 } : {}),
		...(known?.assetName ? { assetName: known.assetName } : {}),
		...(known?.protocolHash ? { protocolHash: known.protocolHash } : {}),
		...(typeof entry.t === "number" ? { t: entry.t } : {}),
		...(r !== undefined ? { r } : {}),
		...(typeof entry.sig === "string" ? { sig: entry.sig } : {}),
		...(typeof entry.sigF === "string" ? { sigF: entry.sigF } : {}),
		source: "registry",
	};
}

/**
 * This machine's history merged with the DataStore's `heads` (+ `prev`) and `deployments`. Rows the log already has
 * (same branch and seq) stay as logged; heads move to the live one when it is newer. Never throws.
 */
/**
 * liveHistory for a command, with the warning when only this machine's log is left, and the branch's expected head
 * (null: none; undefined: the heads weren't read, so no compare-and-set).
 */
export async function historyForRelease(proj: Project, oc: Requester | undefined, branch: string, warnLine: (line: string) => void): Promise<LiveHistory & { expected: ExpectedHead | null | undefined }> {
	const read = await liveHistory(proj, oc);
	if (!read.live) warnLine(`the live history (DataStore ${SEQ_DATASTORE} heads/deployments) couldn't be read (${read.error ?? "unknown"}); choosing from this machine's log only, which misses deploys made elsewhere`);
	const expected = read.branches ? (expectedHead(proj.config, branch, read.branches[branch]) ?? null) : undefined;
	return { ...read, expected };
}

export async function liveHistory(proj: Project, oc: Requester | undefined): Promise<LiveHistory> {
	const history = withLocal(proj);
	if (!oc || typeof oc.request !== "function") return { history, live: false, error: "no Open Cloud deploy key" };
	const universeId = proj.config.universeId;
	const [heads, deployments] = await Promise.all([readValue(oc, universeId, HEADS_KEY), readValue(oc, universeId, DEPLOYMENTS_KEY)]);
	if (!heads.ok) return { history, live: false, error: heads.error, scopeMissing: heads.scopeMissing };
	const branches = typeof heads.value === "object" && heads.value !== null && !Array.isArray(heads.value) ? (heads.value as Record<string, unknown>) : {};
	const rows = [...history.rows];
	const have = new Set(rows.map((row) => `${row.branch}#${row.seq}`));
	const add = (branch: string, value: unknown) => {
		const prod = branchChannel(proj.config, branch) === "prod";
		const entry = genuineHead(proj.config, branch, prod, value);
		if (!entry || have.has(`${branch}#${entry.seq}`)) return;
		have.add(`${branch}#${entry.seq}`);
		rows.push(rowFrom(branch, entry, history.rows));
	};
	for (const [branch, value] of Object.entries(branches)) {
		add(branch, value);
		const prev = (value as { prev?: unknown } | null)?.prev;
		if (Array.isArray(prev)) for (const entry of prev) add(branch, entry);
	}
	const list = deployments.ok ? (deployments.value as { list?: unknown } | undefined)?.list : undefined;
	if (Array.isArray(list)) for (const entry of list) if (typeof (entry as { branch?: unknown })?.branch === "string") add((entry as { branch: string }).branch, entry);
	rows.sort(compareDeployments);
	const merged = new Map(history.heads);
	for (const [branch, value] of Object.entries(branches)) {
		const head = genuineHead(proj.config, branch, branchChannel(proj.config, branch) === "prod", value);
		if (!head) continue;
		const local = merged.get(branch);
		if (local && local.seq >= head.seq) continue;
		const known = history.rows.find((row) => row.assetId === head.assetId);
		const live: LiveHead = {
			branch,
			seq: head.seq,
			assetId: head.assetId,
			artifactId: head.artifactId,
			channel: head.channel as Channel,
			commit: typeof head.commit === "string" ? head.commit : "",
			commitHash: known?.commitHash ?? "",
			deployedAt: head.deployedAt ?? "",
			by: known?.by ?? "",
			...(known ? { dirty: known.dirty, ...(known.sources ? { sources: known.sources } : {}) } : {}),
			...(known?.protocolHash ? { protocolHash: known.protocolHash } : {}),
		};
		merged.set(branch, live);
	}
	return { history: { ...history, rows, heads: merged }, live: true, branches };
}
