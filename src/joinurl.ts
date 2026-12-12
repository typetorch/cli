/**
 * Join links (framework 0.7.8): a `roblox://` deep link whose launch data names a branch. A dev who opens it lands on
 * any server, and the framework moves them straight into a new reserved server on that branch (the dev menu's
 * Server > Branches > Join, without the menu). Anyone else's launch data is ignored by the game.
 * The launch data: `{"tt":{"v":1,"branch":"<b>"}}`, optionally with `"asset":<id>` (boot pinned to that deployment).
 */
import { branchNameError } from "./naming.ts";

export const JOIN_LINK_VERSION = 1;
/** Roblox's limit for launch data. */
export const LAUNCH_DATA_MAX = 200;

export interface JoinLinkInput {
	placeId: number;
	branch: string;
	asset?: number;
}

export interface JoinLinks {
	launchData: string;
	/** For Win+R or a shell `start`: opens the Roblox player directly. */
	deepLink: string;
	/** For a browser: roblox.com's own start page, which opens the player. */
	webLink: string;
}

export function joinLinks(input: JoinLinkInput): JoinLinks {
	const problem = branchNameError(input.branch);
	if (problem) throw new Error(`--branch: ${problem}`);
	if (!Number.isSafeInteger(input.placeId) || input.placeId <= 0) throw new Error("placeId must be a positive integer");
	if (input.asset !== undefined && (!Number.isSafeInteger(input.asset) || input.asset <= 0)) throw new Error("--asset must be a positive integer");
	const tt: Record<string, unknown> = { v: JOIN_LINK_VERSION, branch: input.branch };
	if (input.asset !== undefined) tt.asset = input.asset;
	const launchData = JSON.stringify({ tt });
	if (launchData.length > LAUNCH_DATA_MAX) throw new Error(`the launch data is ${launchData.length} bytes, Roblox allows ${LAUNCH_DATA_MAX}`);
	const query = `placeId=${input.placeId}&launchData=${encodeURIComponent(launchData)}`;
	return {
		launchData,
		deepLink: `roblox://experiences/start?${query}`,
		webLink: `https://www.roblox.com/games/start?${query}`,
	};
}
