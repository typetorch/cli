/**
 * A new experience without Studio (`typetorch init`, answer `new` at the experience prompt, or `--new-experience`):
 * Open Cloud makes the universe from a template place, renames its root place, and reads the result back.
 *
 * Endpoints (Roblox's openapi.json, December 2026; the first is Experimental):
 *   POST  /universes/v1/universes/create[?groupId=]       universe:write          { templatePlaceId, isPublish } -> { universeId, rootPlaceId }
 *   PATCH /cloud/v2/universes/{u}/places/{p}?updateMask=displayName  universe.place:write  (a universe's name is its root place's name)
 *   GET   /cloud/v2/universes/{u}                         the owner (user or group) and visibility
 * The template list is public: develop.roblox.com/v1/gametemplates (Baseplate is place 95206881).
 *
 * The create is never retried (a retry after a lost answer would make a second universe), and its ids go into the
 * resumable init state at once, so a run that stops afterwards continues with that universe instead of a new one.
 */
import { ApiError, type OpenCloud } from "../opencloud.ts";
import type { UniverseInfo } from "./roblox.ts";

/** `--dry-run`: the plan was shown and nothing was created; `typetorch init` stops without an error. */
export class InitDryRun extends Error {
	override name = "InitDryRun";
	constructor() {
		super("dry run: nothing created");
	}
}

/** Roblox's "Baseplate" template (develop.roblox.com/v1/gametemplates). */
export const BASEPLATE_TEMPLATE = 95206881;

export interface NewExperiencePlan {
	name: string;
	templatePlaceId: number;
	/** Unset: the key's owner (the user who made it) owns the experience. */
	groupId?: number;
}

/** What `--dry-run` and the confirm question show. */
export function describePlan(plan: NewExperiencePlan): string[] {
	return [
		`create a private experience from template place ${plan.templatePlaceId}${plan.templatePlaceId === BASEPLATE_TEMPLATE ? " (Baseplate)" : ""}`,
		`  owner: ${plan.groupId ? `group ${plan.groupId}` : "the user who owns the Open Cloud key"}`,
		`  name:  "${plan.name}" (its root place's name)`,
		`  calls: POST /universes/v1/universes/create${plan.groupId ? `?groupId=${plan.groupId}` : ""}, PATCH /cloud/v2/universes/<new>/places/<root>, GET /cloud/v2/universes/<new>`,
	];
}

/** Why the create failed, in words a person can act on. */
export function createErrorWords(error: unknown, plan: NewExperiencePlan): string {
	if (!(error instanceof ApiError)) return (error as Error).message;
	const owner = plan.groupId ? `group ${plan.groupId}` : "the key's owner";
	if (error.status === 401) return `Roblox refused the key (401): it is invalid or expired, or it has no universe:write. Add "universe:write" to the key in Creator Hub (Open Cloud > API Keys)`;
	if (error.status === 403)
		return `Roblox refused to create an experience for ${owner} (403): the key needs universe:write${plan.groupId ? `, and a group key needs a role that may create experiences in group ${plan.groupId}` : ""}. The endpoint is Experimental; if a group key keeps failing, make the experience with a key you own and move it later, or create it in Studio and paste its URL`;
	if (error.status === 400) return `Roblox refused the request (400): ${error.text.slice(0, 300)} (is template place ${plan.templatePlaceId} one of Roblox's templates? develop.roblox.com/v1/gametemplates lists them)`;
	if (error.status === 429) return "Roblox is rate limiting experience creation (429): wait a minute and run `typetorch init` again";
	return error.message;
}

export interface CreatedUniverse {
	universeId: number;
	rootPlaceId: number;
}

/** POST /universes/v1/universes/create, exactly once. */
export async function createUniverse(oc: Pick<OpenCloud, "call">, plan: NewExperiencePlan): Promise<CreatedUniverse> {
	const query = plan.groupId ? `?groupId=${plan.groupId}` : "";
	const body = await oc.call("POST", `/universes/v1/universes/create${query}`, {
		json: { templatePlaceId: plan.templatePlaceId, isPublish: false },
		retry: false,
		label: "create experience",
	});
	const universeId = Number(body?.universeId);
	const rootPlaceId = Number(body?.rootPlaceId);
	if (!Number.isSafeInteger(universeId) || universeId <= 0 || !Number.isSafeInteger(rootPlaceId) || rootPlaceId <= 0) {
		throw new Error(`Roblox created something but answered without its ids: ${(JSON.stringify(body) ?? "an empty body").slice(0, 200)}`);
	}
	return { universeId, rootPlaceId };
}

/** Renames the root place, which renames the experience (the universe's displayName is read-only). */
export async function renameRootPlace(oc: Pick<OpenCloud, "call">, created: CreatedUniverse, name: string): Promise<void> {
	await oc.call("PATCH", `/cloud/v2/universes/${created.universeId}/places/${created.rootPlaceId}?updateMask=displayName`, {
		json: { displayName: name },
		label: "name experience",
	});
}

/** The universe as Open Cloud sees it: owner and visibility (the public games API may not list a private one). */
export async function readUniverse(oc: Pick<OpenCloud, "call">, created: CreatedUniverse): Promise<UniverseInfo & { visibility: string }> {
	const body = await oc.call("GET", `/cloud/v2/universes/${created.universeId}`, { label: "read experience" });
	const owner = parseOwner(body?.user, body?.group);
	if (!owner) throw new Error(`universe ${created.universeId}: Open Cloud answered without an owner (user or group)`);
	return {
		universeId: created.universeId,
		rootPlaceId: created.rootPlaceId,
		name: String(body?.displayName ?? ""),
		creator: owner,
		creatorName: "",
		visibility: String(body?.visibility ?? "VISIBILITY_UNSPECIFIED"),
	};
}

/** "users/123" / "groups/456" -> the creator. */
export function parseOwner(user: unknown, group: unknown): UniverseInfo["creator"] | undefined {
	const id = (value: unknown, prefix: string) => {
		const match = typeof value === "string" ? new RegExp(`^${prefix}/(\\d+)$`).exec(value) : null;
		return match ? Number(match[1]) : undefined;
	};
	const groupId = id(group, "groups");
	if (groupId) return { groupId };
	const userId = id(user, "users");
	if (userId) return { userId };
	return undefined;
}

/** A group id from what a person types: empty = the key's owner. */
export function parseGroupAnswer(text: string): { groupId?: number } | { error: string } {
	const trimmed = text.trim();
	if (!trimmed || /^(me|user|mine)$/i.test(trimmed)) return {};
	const match = /^(?:group[:= ]*)?(\d{1,20})$/i.exec(trimmed) ?? /roblox\.com\/(?:groups|communities)\/(\d+)/i.exec(trimmed);
	if (!match) return { error: "press Enter for you (the key's owner), or type a group id or paste the group's URL" };
	const groupId = Number(match[1]);
	if (!Number.isSafeInteger(groupId) || groupId <= 0) return { error: "a group id is a positive number" };
	return { groupId };
}
