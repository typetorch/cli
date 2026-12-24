/**
 * Deploy proposals (decision: "approve each deploy myself"). When a deploy, rollback or promote needs approval and the
 * caller can't approve it (an agent, the dev-server, a script, or the user chose `--propose`), the CLI builds, uploads
 * and waits for moderation, then appends a proposal to `<state dir>/proposals.jsonl` and publishes nothing.
 * `typetorch approve <id>` (a person at an interactive terminal: details, y/N) publishes it.
 *
 * proposals.jsonl is append-only, one JSON object per line:
 *   {"event":"proposed", "id", "at", "expiresAt", "kind", "branch", "branchChannel", "artifact": {...}, ...}
 *   {"event":"approved", "id", "at", "by", "seq", "artifactId"}
 *   {"event":"rejected", "id", "at", "by", "reason"?}
 *   {"event":"failed",   "id", "at", "error"}        an approval whose publish failed; the proposal stays pending
 * A proposal's status: approved or rejected after such an event, else expired once `expiresAt` (24 h) has passed,
 * else pending. The dev-server watches this file (and deployments.jsonl) to update its deploy card.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TestSummary } from "./cloudtest.ts";
import type { RegistryDeployment } from "./registry.ts";
import type { BuildSources, Channel } from "./naming.ts";

export const PROPOSALS_LOG = "proposals.jsonl";
export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
export const PROPOSER_PATTERN = /^[a-z0-9][a-z0-9/._-]{0,47}$/;

export type ProposalKind = "deploy" | "rollback" | "promote" | "resign";
export type ProposalStatus = "pending" | "approved" | "rejected" | "expired";

export interface ProposalArtifact {
	artifactId: string;
	assetId: number;
	channel: Channel;
	commit: string;
	commitHash: string;
	dirty: boolean;
	sources?: BuildSources;
	sha256?: string;
	bytes?: number;
	builtAt?: string;
	assetName?: string;
	/** The payload's ProtocolHash (protocol.ts). */
	protocolHash?: string;
}

export interface Proposal {
	event: "proposed";
	id: string;
	at: string;
	expiresAt: string;
	kind: ProposalKind;
	branch: string;
	/** The branch's channel when proposed (prod-channel branches show a warning on approval). */
	branchChannel: Channel;
	artifact: ProposalArtifact;
	/** The --message (or Claude's summary). */
	message?: string;
	/** What changed (the payload's Notes changes). */
	changes?: string[];
	/** Who proposed it: "cli", "dev-server/claude", "agent", ... */
	proposedBy: string;
	/** The git/OS user that ran the proposing command. */
	by: string;
	/** The channel guard was overridden with --force when proposing. */
	force: boolean;
	/** The branch head when proposed. */
	from?: { artifactId: string; assetId: number; seq: number };
	/** The pre-publish gate when proposed (passed, or skipped with a reason); approve runs it when this is missing. */
	test?: TestSummary;
	/** Dev-channel rollout % for the message (`--rollout`); `typetorch approve --rollout` overrides it. */
	rollout?: number;
	/** The backend hotfix draft it came from (`typetorch hotfix draft`, plans/42): approve shows it. */
	hotfixDraft?: number;
	/**
	 * The live branch head when proposed (DataStore heads; null: none). `approve` publishes only while it is still the
	 * head (compare-and-set): a deploy that landed meanwhile stops the approval. Absent on older proposals (no check).
	 */
	expected?: { seq: number; assetId: number; artifactId: string; commit: string; deployedAt?: string } | null;
	/** A one-way deploy (floor.ts): approving it writes the data floor first. */
	oneWay?: { why: string; dataVersion?: number };
	/** --force-data was passed when proposing (a rollback / promote below the data floor). */
	forceData?: boolean;
	/** A baseline data floor for a branch without one (floor.ts). */
	baselineFloor?: { dataVersion: number };
	/** The build's DataVersion / HealthRollback (floor.ts). */
	data?: { dataVersion?: number; healthRollback?: boolean };
	universeId?: number;
	project?: string;
}

export interface ProposalEvent {
	/** auto_rollback: --wait rolled the approved deploy back (seq = the rollback's). */
	event: "approved" | "rejected" | "failed" | "auto_rollback";
	id: string;
	at: string;
	by?: string;
	seq?: number;
	artifactId?: string;
	reason?: string;
	error?: string;
}

export interface ProposalState {
	proposal: Proposal;
	status: ProposalStatus;
	/** The approved/rejected event. */
	decision?: ProposalEvent;
	/** The newest failed approval attempt, if any. */
	lastError?: string;
}

export function newProposalId(): string {
	return randomBytes(4).toString("hex");
}

export function proposalFile(dir: string): string {
	return join(dir, PROPOSALS_LOG);
}

function append(dir: string, entry: unknown) {
	mkdirSync(dir, { recursive: true });
	appendFileSync(proposalFile(dir), JSON.stringify(entry) + "\n");
}

export function appendProposal(dir: string, proposal: Omit<Proposal, "event" | "id" | "at" | "expiresAt">, now = Date.now()): Proposal {
	const full: Proposal = {
		event: "proposed",
		id: newProposalId(),
		at: new Date(now).toISOString(),
		expiresAt: new Date(now + PROPOSAL_TTL_MS).toISOString(),
		...proposal,
	};
	append(dir, full);
	return full;
}

export function appendProposalEvent(dir: string, event: Omit<ProposalEvent, "at">): ProposalEvent {
	const full: ProposalEvent = { ...event, at: new Date().toISOString() } as ProposalEvent;
	append(dir, full);
	return full;
}

/** Every proposal with its status, oldest first. */
export function readProposals(dir: string, options: { universeId?: number; now?: number } = {}): ProposalState[] {
	const file = proposalFile(dir);
	if (!existsSync(file)) return [];
	const now = options.now ?? Date.now();
	const states = new Map<string, ProposalState>();
	for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
		if (line.trim() === "") continue;
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue; // a torn line
		}
		if (typeof entry?.id !== "string") continue;
		if (entry.event === "proposed") {
			if (options.universeId !== undefined && entry.universeId !== undefined && entry.universeId !== options.universeId) continue;
			if (!states.has(entry.id)) states.set(entry.id, { proposal: entry as Proposal, status: "pending" });
			continue;
		}
		const state = states.get(entry.id);
		if (!state || state.status !== "pending") continue; // the first decision wins
		if (entry.event === "approved" || entry.event === "rejected") {
			state.status = entry.event;
			state.decision = entry as ProposalEvent;
		} else if (entry.event === "failed") state.lastError = typeof entry.error === "string" ? entry.error : "failed";
	}
	for (const state of states.values()) {
		if (state.status === "pending" && Date.parse(state.proposal.expiresAt) <= now) state.status = "expired";
	}
	return [...states.values()];
}

/** Pending proposals, newest first. */
export function pendingProposals(dir: string, options: { universeId?: number; now?: number } = {}): ProposalState[] {
	// readProposals keeps file order; reversing first makes equal timestamps newest-first too (sort is stable).
	return readProposals(dir, options)
		.filter((s) => s.status === "pending")
		.reverse()
		.sort((a, b) => b.proposal.at.localeCompare(a.proposal.at));
}

/** A proposal by id or unique id prefix (4+ characters). */
export function findProposal(states: ProposalState[], wanted: string): ProposalState | undefined {
	const text = wanted.trim().toLowerCase();
	const exact = states.find((s) => s.proposal.id === text);
	if (exact || text.length < 4) return exact;
	const matches = states.filter((s) => s.proposal.id.startsWith(text));
	return matches.length === 1 ? matches[0] : undefined;
}

/** "3 min", "2 h 5 min", "1 d". */
export function age(fromIso: string, now = Date.now()): string {
	const minutes = Math.max(0, Math.round((now - Date.parse(fromIso)) / 60_000));
	if (minutes < 60) return `${minutes} min`;
	if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
	return `${Math.floor(minutes / (24 * 60))} d`;
}

/** The deployment action a proposal kind publishes as. */
export function proposalAction(kind: ProposalKind): RegistryDeployment["action"] {
	return kind;
}

/**
 * `typetorch approve --import <dir>`: copies the pending proposals of another state dir (CI's, downloaded from the
 * workflow artifact) into this one, with their upload and cloud-test records, so `approve` can publish them here
 * (prod is signed only on the owner's PC). Proposals already known here are skipped. Returns the imported ids.
 */
export function importProposals(dir: string, from: string, options: { universeId: number; now?: number }): string[] {
	if (!existsSync(proposalFile(from))) throw new Error(`no ${PROPOSALS_LOG} in ${from} (download the CI run's typetorch-state artifact there)`);
	const known = new Set(readProposals(dir).map((s) => s.proposal.id));
	const incoming = readProposals(from, options).filter((s) => s.status === "pending" && !known.has(s.proposal.id));
	const imported: string[] = [];
	const assets = new Set<number>();
	for (const state of incoming) {
		append(dir, state.proposal);
		imported.push(state.proposal.id);
		assets.add(state.proposal.artifact.assetId);
	}
	// The matching upload and test lines (promote and the 24 h test reuse look there), once each.
	for (const name of ["uploads.jsonl", "tests.jsonl"]) {
		const source = join(from, name);
		if (!existsSync(source) || assets.size === 0) continue;
		const target = join(dir, name);
		const present = new Set(existsSync(target) ? readFileSync(target, "utf8").split(/\r?\n/).filter(Boolean) : []);
		const lines = readFileSync(source, "utf8")
			.split(/\r?\n/)
			.filter((line) => {
				if (!line.trim() || present.has(line)) return false;
				try {
					const entry = JSON.parse(line);
					return assets.has(entry?.assetId) && (entry.universeId === undefined || entry.universeId === options.universeId);
				} catch {
					return false;
				}
			});
		if (lines.length) {
			mkdirSync(dir, { recursive: true });
			appendFileSync(target, lines.join("\n") + "\n");
		}
	}
	return imported;
}
