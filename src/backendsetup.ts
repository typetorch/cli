/**
 * What `typetorch backend setup` does on the backend itself (users, roles and API keys only; plans/38, the 2026-12-06
 * keys-only decision):
 *
 *   the fleet API key   game servers send data with it (role fleet, write-only). setup uses, in this order: the
 *                       settings record's backend.key while it still answers role "game" at the same address (or the
 *                       server can't say); else the game repo's TYPETORCH_API_KEY; else a new key it creates with the
 *                       admin API key (POST /v1/admin/keys, roles [fleet], named for the game). The key is saved as
 *                       TYPETORCH_API_KEY in .env when .env has none. `--new-key` always creates one (rotation): the
 *                       record is re-signed with it, .env updated, then the old key is revoked.
 *   the owners          typetorch.json's owners become backend users with the admin role, once: existing users are
 *                       left as they are (never edited or removed). A backend before users and roles gets them the
 *                       old way (PUT /v1/access with the record's owners), with one line saying so.
 *
 * Nothing here prints or returns a key's value except to the caller that writes it into the record and .env.
 */
import { BackendError, createApiKey, predatesRoles, putAccessList, revokeApiKey, type BackendRequestOptions, type CreatedApiKey, type OwnerSync } from "./backend.ts";
import { registerSecret } from "./env.ts";
import { safeText } from "./httphints.ts";
import { addUser, listUsers } from "./roles.ts";

/** The note setup gives the owners it adds (the explorer and `typetorch users list` show it). */
export const OWNER_NOTE = "owner in typetorch.json (backend setup)";

/**
 * The fleet key's name: `fleet.u<universeId>.<UTC yyyymmddhhmmss>` (the backend takes 1-48 of a-z 0-9 . _ -; names of
 * active keys are unique, so a rotation's new key needs its own).
 */
export function fleetKeyName(universeId: number, now: Date = new Date()): string {
	const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
	return `fleet.u${universeId}.${stamp}`;
}

/** The id inside a named key (`ttk_<id>_<secret>`), or undefined for a key the server got from its environment. */
export function keyIdOf(key: string): string | undefined {
	return /^ttk_([0-9a-z]{10})_/.exec(key)?.[1];
}

/**
 * Whether a key still answers as a fleet key at this backend: GET /v1/auth/check, no side effects. "yes" = role game
 * (or the older "ingest"); "no" = refused (401 / 403) or another role; "unknown" = no answer, an error or a server
 * without /v1/auth/check. The full endpoint check (endpoints.ts) runs on the chosen key afterwards either way.
 */
export async function fleetKeyWorks(input: { url: string; key: string; fetch?: typeof fetch; timeoutMs?: number }): Promise<"yes" | "no" | "unknown"> {
	registerSecret(input.key);
	try {
		const response = await (input.fetch ?? fetch)(`${input.url.replace(/\/+$/, "")}/v1/auth/check`, {
			headers: { accept: "application/json", authorization: `Bearer ${input.key}` },
			redirect: "manual",
			signal: AbortSignal.timeout(input.timeoutMs ?? 10_000),
		});
		if (response.status === 401 || response.status === 403) return "no";
		if (response.status !== 200) return "unknown";
		const json = (await response.json()) as { role?: unknown };
		return json.role === "game" || json.role === "ingest" ? "yes" : "no";
	} catch {
		return "unknown";
	}
}

/**
 * A new fleet API key (role fleet; an older backend's key role `game`). A backend without the keys API answers 404:
 * that is the one case setup falls back to a TYPETORCH_API_KEY set by hand, as before.
 */
export async function createFleetKey(options: BackendRequestOptions, name: string): Promise<CreatedApiKey> {
	return createApiKey(options, { name, roles: ["fleet"] });
}

/** Revokes a key setup made (a failed check or write) or replaced (rotation). Never throws: the outcome is returned. */
export async function revokeQuietly(options: BackendRequestOptions, id: string): Promise<{ ok: true } | { ok: false; message: string }> {
	try {
		await revokeApiKey(options, id);
		return { ok: true };
	} catch (error) {
		return { ok: false, message: (error as Error).message };
	}
}

export type OwnersAdded =
	/** Nothing to add: typetorch.json lists no owners. */
	| { state: "none" }
	/** The users API: `added` are new admin users, `existing` were users already (left as they are). */
	| { state: "done"; added: number[]; existing: number[]; failed: { userId: number; message: string }[] }
	/** A backend before users and roles: the record's owners went the old way (PUT /v1/access). */
	| { state: "fallback"; sync: OwnerSync }
	| { state: "failed"; message: string };

/**
 * typetorch.json's owners as backend users with the admin role, once: GET /v1/admin/users, then POST only the missing
 * ones (a 409 "exists" counts as existing). Existing users are never changed. On a backend before users and roles
 * (GET /v1/admin/roles answers 404) it falls back to PUT /v1/access with the signed record's owners and seq. Never
 * throws.
 */
export async function addOwnersOnce(options: BackendRequestOptions, owners: number[], fallback?: { seq: number | undefined; recordOwners: number[] }): Promise<OwnersAdded> {
	if (!owners.length && !fallback?.recordOwners.length) return { state: "none" };
	let users: number[];
	try {
		users = (await listUsers(options)).map((u) => u.userId);
	} catch (error) {
		if (error instanceof BackendError && error.status === 404 && (await predatesRoles(options))) {
			if (!fallback || fallback.seq === undefined) return { state: "failed", message: "the backend predates users and roles, and there is no settings record to send its owners from" };
			return { state: "fallback", sync: await putAccessList({ ...options, seq: fallback.seq, owners: fallback.recordOwners }) };
		}
		return { state: "failed", message: (error as Error).message };
	}
	if (!owners.length) return { state: "none" };
	const have = new Set(users);
	const result = { state: "done" as const, added: [] as number[], existing: owners.filter((id) => have.has(id)), failed: [] as { userId: number; message: string }[] };
	for (const userId of owners) {
		if (have.has(userId)) continue;
		try {
			await addUser(options, { userId, roles: ["admin"], note: OWNER_NOTE });
			result.added.push(userId);
		} catch (error) {
			if (error instanceof BackendError && error.status === 409 && /exist/i.test(error.message)) result.existing.push(userId);
			else result.failed.push({ userId, message: safeText((error as Error).message).slice(0, 300) });
		}
	}
	return result;
}

/** One line about the owners step, or undefined when there is nothing to say. */
export function describeOwnersAdded(outcome: OwnersAdded): { level: "info" | "warn"; text: string } | undefined {
	switch (outcome.state) {
		case "none":
			return undefined;
		case "done": {
			const parts = [
				outcome.added.length ? `added ${outcome.added.length} owner(s) from typetorch.json as admin users (${outcome.added.join(", ")})` : undefined,
				outcome.existing.length ? `${outcome.existing.length} already user(s), left as they are` : undefined,
			].filter(Boolean);
			if (outcome.failed.length) {
				return { level: "warn", text: `backend users: ${[...parts, `${outcome.failed.length} not added (${outcome.failed.map((f) => `${f.userId}: ${f.message}`).join("; ")})`].join("; ")}. Run backend setup again, or typetorch users add` };
			}
			return { level: "info", text: `backend users: ${parts.join("; ")}` };
		}
		case "fallback": {
			const sync = outcome.sync;
			const lead = "the backend predates users and roles: the record's owners were sent the old way (PUT /v1/access)";
			if (sync.state === "failed") return { level: "warn", text: `${lead}, and that failed: ${sync.message}` };
			if (sync.state === "conflict") return { level: "warn", text: `${lead}, but it holds newer owners (${sync.message}${sync.backendSeq !== null ? `; settings #${sync.backendSeq}` : ""})` };
			return { level: "info", text: `${lead}, ${sync.owners} owner(s) with settings #${sync.seq}` };
		}
		case "failed":
			return { level: "warn", text: `the owners in typetorch.json weren't added as backend users (${outcome.message}); the settings record is written. Run backend setup again, or typetorch users add` };
	}
}

/** A 404 from POST /v1/admin/keys: the backend has no keys API (or this PC is outside its admin allow list). */
export function noKeysApi(error: unknown): boolean {
	return error instanceof BackendError && error.status === 404;
}
