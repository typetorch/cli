/**
 * Which DataStore heads to believe (plans/40). Game code can write the DataStore `heads` / `deployments` unsigned, so a
 * head counts as the project's only when the project's keys made it: `sigF` by the fallback key AND `sig` by a trusted
 * main key (a leaked main key alone can't make `sigF`). Used by `keys rotate` / `resign` (what to re-sign), the live-head
 * compare-and-set in release.ts, the stale-checkout guard and the automatic rollback's "superseded" check.
 */
import type { BuildSources } from "./naming.ts";
import { RESIGN, verifyFields, type SignedFields } from "./signing.ts";
import type { ProjectConfig } from "./config.ts";

/** Seqs above this are junk a game server wrote (seqstore.ts SEQ_SANE_MAX). */
export const SANE_SEQ_MAX = 2 ** 40;

/** A branch head as signed: the DataStore's `heads.<branch>` (or a `prev` entry), or a line of the local log. */
export interface SignedHead {
	seq: number;
	assetId: number;
	artifactId: string;
	commit: string;
	channel: string;
	t: number;
	r?: unknown;
	rollback?: unknown;
	sig?: unknown;
	sigF?: unknown;
	deployedAt?: string;
	at?: string;
	commitHash?: string;
	dirty?: boolean;
	sources?: BuildSources;
	by?: string;
}

const wholeNumber = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;

/** `value` as a head with every signed field in a sane shape, or undefined (junk a game server could have written). */
export function asSignedHead(value: unknown): SignedHead | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const head = value as Record<string, unknown>;
	if (!wholeNumber(head.seq, SANE_SEQ_MAX) || !wholeNumber(head.assetId) || head.assetId === 0 || !wholeNumber(head.t)) return undefined;
	for (const field of ["artifactId", "commit", "channel"]) if (typeof head[field] !== "string") return undefined;
	return head as unknown as SignedHead;
}

function signedFields(branch: string, head: SignedHead): SignedFields {
	const r = head.r === RESIGN ? RESIGN : head.r === 1 || head.rollback === true ? 1 : undefined;
	return { b: branch, a: head.assetId, i: head.artifactId, s: head.seq, c: head.commit, ch: head.channel, t: head.t, ...(r !== undefined ? { r } : {}) };
}

/** `sig` verifies with `key` (whatever `sigF` says). */
export function signedByKey(branch: string, head: SignedHead, key: string): boolean {
	return typeof head.sig === "string" && verifyFields(key, signedFields(branch, head), head.sig);
}

/**
 * A head the project's keys made: `sigF` by the fallback key AND `sig` by one of `mainKeys`. Game code can write the
 * DataStore but can make neither, and a leaked main key alone can't make `sigF`; so a head that passes is safe to sign
 * again with a new key, and one that doesn't is never re-signed.
 */
export function signedByProject(branch: string, head: SignedHead, mainKeys: readonly string[], fallbackKey: string | undefined): boolean {
	if (!fallbackKey || typeof head.sigF !== "string" || typeof head.sig !== "string") return false;
	const fields = signedFields(branch, head);
	return verifyFields(fallbackKey, fields, head.sigF) && mainKeys.some((key) => verifyFields(key, fields, head.sig as string));
}


/** The project's own head: for a prod-channel branch signed by its keys (signedByProject); any sane head on a dev one. */
export function genuineHead(config: Pick<ProjectConfig, "signingPublicKeys" | "fallbackPublicKey">, branch: string, prod: boolean, value: unknown): SignedHead | undefined {
	const head = asSignedHead(value) ?? asUnsignedHead(value);
	if (!head) return undefined;
	if (!prod) return head;
	return signedByProject(branch, head, config.signingPublicKeys ?? [], config.fallbackPublicKey) ? head : undefined;
}

/** A dev-channel head (no `t` needed: dev heads from old CLIs may lack it). */
function asUnsignedHead(value: unknown): SignedHead | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const head = value as Record<string, unknown>;
	if (!wholeNumber(head.seq, SANE_SEQ_MAX) || !wholeNumber(head.assetId) || head.assetId === 0 || typeof head.artifactId !== "string") return undefined;
	return head as unknown as SignedHead;
}
