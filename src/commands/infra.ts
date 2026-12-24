/**
 * `typetorch infra plan | apply`: typetorch.json "infra" against Roblox's live state (see ../infra.ts).
 *
 *   plan   read-only: what apply would create, update, adopt or prune
 *   apply  sends it after a y/N (a TTY) or --yes; never deletes: --prune takes removed products and passes off sale,
 *          disables removed badges, archives removed notification strings and deletes removed localization entries,
 *          only for what the lockfile says infra made
 *
 * The key: OPENCLOUD_INFRA_KEY, else OPENCLOUD_API_KEY (scopes per kind in infra.ts). Badge reads need no key.
 */
import { flagBool, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { registerSecret, settings } from "../env.ts";
import { InfraApi, INFRA_LOCK_FILE, applyInfra, formatPlan, hasWork, planInfra, readInfraLock, readLive, writeInfraLock, type InfraConfig } from "../infra.ts";
import { interaction, NotInteractiveError } from "../interact.ts";
import { bold, emitJson, info, isJson, warn } from "../log.ts";
import { branchNameError } from "../naming.ts";
import { OpenCloud } from "../opencloud.ts";
import { project } from "./common.ts";

export const infraFlags = { branch: "string", prune: "boolean", yes: "boolean" } as const;

export const INFRA_KEY_VAR = "OPENCLOUD_INFRA_KEY";

export const INFRA_USAGE = `typetorch infra plan [--branch <name>] [--prune] [--json]
typetorch infra apply [--branch <name>] [--prune] [--yes]

  Infrastructure as code: typetorch.json "infra" declares developer products, game passes, badges, localization
  entries and notification strings; the ids live in ${INFRA_LOCK_FILE} (commit it).
    plan    read-only: what apply would create (+), update (~), adopt (=, an existing item with the same name),
            prune (-), and what it can't do (!) or couldn't read (?)
    apply   the plan, after a y/N at a terminal (--yes elsewhere). Each new id is written to the lockfile at once.
  --branch <name>  resolve per-branch overrides ("branches": { "dev": { "price": 5 } }): an override is its own
                   product or pass ("<key>@dev" in the lockfile), so a dev price never changes what prod players pay
                   (default: typetorch.json's defaultBranch)
  --prune          also retire what the lockfile manages but typetorch.json no longer has. No API deletes products,
                   passes or badges: products and passes go off sale, badges are disabled, notification strings
                   archived, localization entries deleted.
  --yes            apply without the question

  Never spends Robux: a badge past the universe's free daily quota is refused (create it in Creator Hub).
  Matchmaking config has no API for keys or third-party apps (first-party OAuth only), so it isn't managed here.
  Key: ${INFRA_KEY_VAR}, else OPENCLOUD_API_KEY. Scopes: developer-product:read/write, game-pass:read/write,
  legacy-universe.badge:write + :manage-and-spend-robux (free creates only), legacy-universe:manage (localization),
  universe.notification-string:read/write (Experimental).`;

export interface InfraDeps {
	/** The Open Cloud client (tests pass one with a fake key). */
	openCloud?: OpenCloud;
	confirm?: (question: string) => Promise<boolean>;
}

export async function infraCommand(args: ParsedArgs, deps: InfraDeps = {}): Promise<void> {
	const sub = args.positionals[0];
	if (sub !== "plan" && sub !== "apply") throw new UsageError(`unknown infra subcommand "${sub ?? ""}" (plan, apply)`);
	const proj = project(args);
	const infra: InfraConfig = proj.config.infra ?? {};
	const branch = flagString(args, "branch") ?? proj.config.defaultBranch;
	const branchProblem = branchNameError(branch);
	if (branchProblem) throw new UsageError(`--branch: ${branchProblem}`);
	const prune = flagBool(args, "prune");
	const lock = readInfraLock(proj.root, proj.config.universeId);
	if (!proj.config.infra) info(`typetorch.json has no "infra" section: only what ${INFRA_LOCK_FILE} records is checked (see typetorch help infra)`);
	const oc = deps.openCloud ?? keyedCloud();
	const api = new InfraApi(oc, proj.config.universeId);
	const live = await readLive(api, infra, lock);
	const changes = planInfra({ infra, lock, live, branch, prune });

	if (isJson()) {
		const rows = changes.map(({ desired: _desired, ...rest }) => rest);
		if (sub === "plan") {
			emitJson({ universeId: proj.config.universeId, branch, prune, changes: rows });
			return;
		}
	} else {
		info(bold(`infra ${sub}: universe ${proj.config.universeId}, branch ${branch}${prune ? ", with --prune" : ""}`));
		for (const line of formatPlan(changes, branch)) info(line);
	}
	if (sub === "plan") return;

	if (!hasWork(changes)) {
		if (!isJson()) info("nothing to apply");
		else emitJson({ universeId: proj.config.universeId, branch, applied: [], failed: [] });
		return;
	}
	if (!flagBool(args, "yes")) {
		const confirm = deps.confirm ?? ((q: string) => interaction().confirm(q));
		let yes: boolean;
		try {
			yes = await confirm(`Apply these changes to universe ${proj.config.universeId}?`);
		} catch (error) {
			if (error instanceof NotInteractiveError) throw new UsageError("infra apply asks before it changes anything; at no terminal, pass --yes");
			throw error;
		}
		if (!yes) {
			info("cancelled; nothing changed");
			return;
		}
	}
	const paymentSourceType = "groupId" in proj.config.creator ? 2 : 1;
	const result = await applyInfra({ api, changes, lock, paymentSourceType, save: (next) => writeInfraLock(proj.root, next) });
	writeInfraLock(proj.root, lock);
	if (isJson()) {
		emitJson({
			universeId: proj.config.universeId,
			branch,
			applied: result.done.map((c) => ({ kind: c.kind, key: c.key, action: c.action, id: c.id })),
			failed: result.failed.map((f) => ({ kind: f.change.kind, key: f.change.key, action: f.change.action, error: f.error })),
		});
	} else {
		for (const change of result.done) info(`  done   ${change.kind}.${change.key}: ${change.action}${change.id !== undefined ? ` (${change.id})` : ""}`);
		for (const failure of result.failed) warn(`${failure.change.kind}.${failure.change.key}: ${failure.change.action} failed: ${failure.error}`);
		info(`${result.done.length} applied, ${result.failed.length} failed; ids in ${INFRA_LOCK_FILE} (commit it)`);
	}
	if (result.failed.length) process.exitCode = 1;
}

function keyedCloud(): OpenCloud {
	const s = settings();
	const own = s.first([INFRA_KEY_VAR]);
	if (own) {
		registerSecret(own.value);
		return new OpenCloud(own.value);
	}
	const shared = s.apiKey();
	if (shared) return new OpenCloud(shared.key);
	throw new Error(`no Open Cloud key for infra: set ${INFRA_KEY_VAR} or OPENCLOUD_API_KEY in ${s.describeSources()} (scopes: typetorch help infra)`);
}
