/** `typetorch join-url`: print the deep link that drops a dev straight onto a new server of a branch (src/joinurl.ts). */
import { flagBool, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { joinLinks } from "../joinurl.ts";
import { emitJson, info, isJson } from "../log.ts";
import { project } from "./common.ts";

export const joinUrlFlags = { branch: "string", asset: "string", web: "boolean" } as const;

export const JOIN_URL_USAGE = `typetorch join-url --branch <b> [--asset <id>] [--web] [--json]

  Prints a roblox:// link that puts a dev on a NEW reserved server running <b>: open it with Win+R (or
  \`start "" "<link>"\`), Roblox joins any server, and the framework (0.7.8+, devtools on) teleports a dev to a new server
  on that branch, like the dev menu's Server > Branches > Join. Anyone else is left where they are. No teleport in
  Studio, or when already on a reserved server of that branch.
  --branch  the TypeTorch branch (e.g. dev)
  --asset   boot the new server pinned to this known deployment (its asset id, from typetorch deployments)
  --web     print the https://www.roblox.com/games/start link instead (for a browser)
  The place is typetorch.json "placeId". The link needs the new framework in the build the place's public servers run
  (the prod build), since that server does the move.`;

export async function joinUrlCommand(args: ParsedArgs) {
	const branch = flagString(args, "branch");
	if (!branch) throw new UsageError("--branch is required");
	const assetText = flagString(args, "asset");
	let asset: number | undefined;
	if (assetText !== undefined) {
		asset = Number(assetText);
		if (!/^\d+$/.test(assetText) || !Number.isSafeInteger(asset) || asset <= 0) throw new UsageError("--asset must be a positive integer");
	}
	const proj = project(args);
	let links;
	try {
		links = joinLinks({ placeId: proj.config.placeId, branch, asset });
	} catch (error) {
		throw new UsageError((error as Error).message);
	}
	if (isJson()) return emitJson({ placeId: proj.config.placeId, branch, asset, ...links });
	info(flagBool(args, "web") ? links.webLink : links.deepLink);
}
