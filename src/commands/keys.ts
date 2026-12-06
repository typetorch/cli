/**
 * `typetorch keys`: the two Ed25519 keys that sign prod-channel deploys (decision D1 reopened; format in plans/03
 * "Signed prod messages and heads"). Seeds are written to key files outside every repo and are never printed, logged,
 * put in an env file or passed to a child process. Public keys are not secret and are printed.
 *
 *   keys init               the MAIN pair: key file (default ~/.config/typetorch/keys/<universeId>.key), its public
 *                           key in typetorch.json "signingPublicKeys", and the KEY ASSET (a group-owned Model with
 *                           PublicKeys/RevokedKeys attributes) created through Open Cloud, its id in "keyAssetId".
 *                           Resumes a run that stopped half way.
 *   keys init --fallback    the FALLBACK pair: its own key file (default <universeId>.fallback.key), public key in
 *                           "fallbackPublicKey". `kernel deploy` bakes it into the place.
 *     --force               replaces the fallback pair: the old public key is first added to the key asset's
 *                           RevokedKeys (PATCH + rekey hint); then run `typetorch kernel deploy`.
 *   keys rotate             a new MAIN pair in two phases (no server ever refuses the live heads): the key asset
 *                           trusts the old AND the new key, the key file is replaced, typetorch.json updated, the
 *                           rekey hint (TypeTorch/rekey) published, and every prod-channel branch's LIVE head and the
 *                           settings record are re-signed with the new key. `keys rotate --finish` then checks the
 *                           live records and revokes the old key (resumable). `--revoke-now`: the old one-step order
 *                           for a LEAKED key. No restart.
 *   keys create|list|revoke named API keys with roles on the backend (plans/31): commands/apikeys.ts
 *   keys resign             republishes each prod-channel branch's LIVE head as a fresh signed deploy message:
 *                           same artifact and asset, a NEW seq, r = "resign" (kernels update the head, no swap). Under
 *                           the strict rule a head signed by a revoked main key is no longer valid, so this keeps new
 *                           servers booting. Goes through the approval policy like any prod publish.
 */
import { existsSync, renameSync, rmSync } from "node:fs";
import { flagBool, flagInt, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { updateProjectConfig, type Project } from "../config.ts";
import { registerSecret } from "../env.ts";
import { gitInfo } from "../git.ts";
import { interaction, NotInteractiveError, type Interaction } from "../interact.ts";
import { contentFromConfig, createKeyAsset, mergeKeys, publishRekey, REKEY_TOPIC, updateKeyAsset, type KeyAssetContent } from "../keyasset.ts";
import { assertOutsideRepos, KeyFileError, keyFilePaths, newKeyFile, readKeyFile, writeKeyFile, type KeyRole } from "../keyfiles.ts";
import { bold, dim, emitJson, info, isJson, Stopwatch, warn } from "../log.ts";
import { branchChannel, type BuildSources, type Channel } from "../naming.ts";
import type { OpenCloud } from "../opencloud.ts";
import { finishRelease, modeFor, type ReleaseRequest } from "./approve.ts";
import { KEY_FILE_FLAGS, noteRegistryFlags, openCloud, project, readHistory } from "./common.ts";
import { loadSigner } from "../keyfiles.ts";
import { readSettings, verifySettingsRecord } from "../settings.ts";
import { HEADS_KEY, readSharedSeq } from "../seqstore.ts";
import { keyFingerprint, RESIGN, verifyFields, type SignedFields } from "../signing.ts";
import { sleep } from "../runtime.ts";
import { changeSettings } from "./settings.ts";
import { apiKeysCommand, type ApiKeysDeps } from "./apikeys.ts";

export const keysFlags = {
	fallback: "boolean",
	force: "boolean",
	yes: "boolean",
	"moderation-timeout": "string",
	// keys rotate: phase 2 (revoke the old key), the one-step order for a leaked key, the wait before re-signing
	finish: "boolean",
	"revoke-now": "boolean",
	"propagation-wait": "string",
	"no-registry": "boolean",
	propose: "boolean",
	"proposed-by": "string",
	...KEY_FILE_FLAGS,
	// API keys on the backend (keys create / list / revoke, commands/apikeys.ts)
	name: "string",
	role: "string",
	expires: "string",
	all: "boolean",
} as const;

/** Open Cloud clients and the terminal, injectable for tests. */
export interface KeysDeps {
	io?: Interaction;
	/** Assets key (create / PATCH the key asset). */
	assets?: OpenCloud;
	/** Deploy key (the rekey hint); optional: without it servers pick up the change on their 10-minute re-read. */
	deploy?: OpenCloud | null;
	/** Tests: the propagation wait. */
	sleep?: (ms: number) => Promise<void>;
}

export interface KeysContext {
	proj: Project;
	/** The command line (the approval flags for re-signed heads). */
	args: ParsedArgs;
	paths: Record<KeyRole, string>;
	force: boolean;
	yes: boolean;
	noRegistry: boolean;
	moderationTimeout: number;
	/** keys rotate: --finish (phase 2), --revoke-now (one step), --propagation-wait (seconds before re-signing). */
	finish?: boolean;
	revokeNow?: boolean;
	propagationSeconds: number;
	deps: KeysDeps;
}

const assetsClient = (ctx: KeysContext) => ctx.deps.assets ?? openCloud("assets")!;
const deployClient = (ctx: KeysContext) => (ctx.deps.deploy === undefined ? openCloud("deploy", true) : (ctx.deps.deploy ?? undefined));

async function confirm(ctx: KeysContext, question: string) {
	if (ctx.yes) return;
	const io = ctx.deps.io ?? interaction();
	if (!io.interactive) throw new NotInteractiveError(`${question.replace(/\?$/, "")}: needs --yes, or a person at an interactive terminal`);
	if (!(await io.confirm(question))) throw new UsageError("cancelled; nothing changed");
}

function moderationNote(moderation: string, assetId: number) {
	if (moderation !== "Approved") warn(`key asset ${assetId} moderation is ${moderation}: servers can't load the new keys until it is Approved (typetorch doctor checks it)`);
}

async function rekey(ctx: KeysContext): Promise<{ published: boolean; error?: string }> {
	const oc = deployClient(ctx);
	if (!oc) {
		warn(`no Open Cloud deploy key: the ${REKEY_TOPIC} hint was not sent; servers pick up the key asset on their next 10-minute re-read`);
		return { published: false, error: "no deploy key" };
	}
	try {
		await publishRekey(oc, ctx.proj.config.universeId);
		return { published: true };
	} catch (error) {
		warn(`could not publish ${REKEY_TOPIC} (${(error as Error).message}); servers pick up the key asset on their next 10-minute re-read`);
		return { published: false, error: (error as Error).message };
	}
}

// keys init (main) -----------------------------------------------------------------------------------------------------

export async function initMain(ctx: KeysContext) {
	const { proj, paths } = ctx;
	if (ctx.force) throw new UsageError("--force replaces only the fallback key (keys init --fallback --force); a main key is replaced with `typetorch keys rotate`");
	const path = paths.main;
	assertOutsideRepos(path, proj.root);
	const c = proj.config;
	let existing: string | undefined;
	if (existsSync(path)) {
		existing = readKeyFile(path, { role: "main", universeId: c.universeId }).info.publicKey;
		if (c.signingPublicKeys?.length && !c.signingPublicKeys.includes(existing)) {
			throw new KeyFileError(
				`${path} (public ${existing}) is not in typetorch.json "signingPublicKeys" (${c.signingPublicKeys.join(", ")}); use the matching key file (--key-file), or \`typetorch keys rotate\` to replace the main key`,
			);
		}
		if (c.signingPublicKeys?.includes(existing) && c.keyAssetId) {
			if (isJson()) return emitJson({ status: "unchanged", keyFile: path, publicKey: existing, keyAssetId: c.keyAssetId });
			info(`the main key is already set up: ${path}, public ${existing}, key asset ${c.keyAssetId}`);
			info(dim("  `typetorch doctor` checks the key asset and the place; `typetorch keys rotate` replaces the key"));
			return;
		}
	} else if (c.signingPublicKeys?.length) {
		throw new KeyFileError(
			`typetorch.json already lists main keys (${c.signingPublicKeys.join(", ")}) but there is no key file at ${path}. Lost it: \`typetorch keys rotate\` makes a new one and updates the key asset. On another machine: copy the file here, or pass --key-file / set TYPETORCH_KEY_FILE`,
		);
	}
	// The key asset needs the assets key: check for it before anything is written.
	const assets = assetsClient(ctx);
	let publicKey: string;
	let created = false;
	if (existing) {
		publicKey = existing;
		info(`using the existing main key file ${path} (public ${publicKey})`);
	} else {
		const file = newKeyFile("main", c.universeId);
		registerSecret(file.seed);
		writeKeyFile(path, file);
		publicKey = file.publicKey;
		created = true;
		info(`  key file     ${path} (new main key; keep it safe, it is not encrypted)`);
	}
	if (c.fallbackPublicKey === publicKey) throw new KeyFileError("the main key equals the fallback key; they must be separate pairs");
	if (!c.signingPublicKeys?.includes(publicKey)) updateProjectConfig(proj, { signingPublicKeys: [publicKey] });

	const content: KeyAssetContent = { publicKeys: [publicKey], revokedKeys: [...(c.revokedKeys ?? [])] };
	let assetId: number;
	let moderation: string;
	if (proj.config.keyAssetId) {
		({ assetId, moderation } = await updateKeyAsset(assets, proj.config.keyAssetId, content, { moderationTimeout: ctx.moderationTimeout }));
		info(`  key asset    ${assetId} (new version: PublicKeys = this key)`);
	} else {
		({ assetId, moderation } = await createKeyAsset(assets, proj.config, content, {
			moderationTimeout: ctx.moderationTimeout,
			onCreated: (id) => updateProjectConfig(proj, { keyAssetId: id }),
		}));
		info(`  key asset    ${assetId} (created, owned by ${JSON.stringify(proj.config.creator)})`);
	}
	moderationNote(moderation, assetId);
	if (isJson()) return emitJson({ status: created ? "created" : "resumed", keyFile: path, publicKey, keyAssetId: assetId, moderation, config: proj.configPath });
	info(bold(`main signing key ${created ? "created" : "set up"}: public ${publicKey}`));
	info(`  typetorch.json  "signingPublicKeys" and "keyAssetId" updated (${proj.configPath}); commit it`);
	if (!proj.config.fallbackPublicKey) info("  next: `typetorch keys init --fallback`, then `typetorch kernel deploy`, then `typetorch doctor`");
	else info("  next: `typetorch kernel deploy` (stamps KeyAssetId), then `typetorch doctor`");
}

// keys init --fallback ---------------------------------------------------------------------------------------------------

export async function initFallback(ctx: KeysContext) {
	const { proj, paths } = ctx;
	const path = paths.fallback;
	assertOutsideRepos(path, proj.root);
	if (paths.fallback === paths.main) throw new UsageError("the fallback key file must be a different file than the main key file");
	const c = proj.config;
	const exists = existsSync(path);

	if (!ctx.force) {
		if (exists) {
			const { info: file } = readKeyFile(path, { role: "fallback", universeId: c.universeId });
			if (c.fallbackPublicKey === file.publicKey) {
				if (isJson()) return emitJson({ status: "unchanged", keyFile: path, publicKey: file.publicKey });
				info(`the fallback key is already set up: ${path}, public ${file.publicKey}`);
				return;
			}
			if (c.fallbackPublicKey) {
				throw new KeyFileError(
					`${path} (public ${file.publicKey}) is not typetorch.json "fallbackPublicKey" (${c.fallbackPublicKey}); use the matching file (--fallback-key-file), or replace the fallback key with --force (revokes the old one; then kernel deploy)`,
				);
			}
			if (c.signingPublicKeys?.includes(file.publicKey)) throw new KeyFileError(`${path} holds a main key; the fallback must be a separate pair`);
			updateProjectConfig(proj, { fallbackPublicKey: file.publicKey });
			if (isJson()) return emitJson({ status: "resumed", keyFile: path, publicKey: file.publicKey, config: proj.configPath });
			info(bold(`fallback key set up from ${path}: public ${file.publicKey}`));
			info("  next: `typetorch kernel deploy` (bakes it into the place as FallbackPublicKey), then `typetorch doctor`");
			return;
		}
		if (c.fallbackPublicKey) {
			throw new KeyFileError(
				`typetorch.json has a "fallbackPublicKey" (${c.fallbackPublicKey}) but there is no key file at ${path}. Copy it here (or pass --fallback-key-file / set TYPETORCH_FALLBACK_KEY_FILE), or replace the fallback key with \`typetorch keys init --fallback --force\` (revokes the old one) and then \`typetorch kernel deploy\``,
			);
		}
		const file = newKeyFile("fallback", c.universeId);
		registerSecret(file.seed);
		writeKeyFile(path, file);
		updateProjectConfig(proj, { fallbackPublicKey: file.publicKey });
		if (isJson()) return emitJson({ status: "created", keyFile: path, publicKey: file.publicKey, config: proj.configPath });
		info(bold(`fallback signing key created: public ${file.publicKey}`));
		info(`  key file     ${path} (keep it safe and separate from the main key; it is not encrypted)`);
		info(`  typetorch.json  "fallbackPublicKey" updated (${proj.configPath}); commit it`);
		info("  next: `typetorch kernel deploy` (bakes it into the place as FallbackPublicKey), then `typetorch doctor`");
		return;
	}

	// --force: replace the fallback pair; the old public key is revoked in the key asset first.
	let old = c.fallbackPublicKey;
	if (!old && exists) {
		try {
			old = readKeyFile(path, { role: "fallback" }).info.publicKey;
		} catch {}
	}
	const assets = old && c.keyAssetId ? assetsClient(ctx) : undefined; // before anything is written
	await confirm(
		ctx,
		old
			? `Replace the fallback key ${old}? It is added to RevokedKeys in the key asset first; servers keep the old baked-in key until \`typetorch kernel deploy\`.`
			: "Create a new fallback key (replacing any file at the path)?",
	);
	let revokedKeys = c.revokedKeys ?? [];
	let assetResult: { assetId: number; moderation: string } | undefined;
	let rekeyResult: Awaited<ReturnType<typeof rekey>> | undefined;
	if (old) {
		if (!c.keyAssetId) {
			warn(`no key asset yet (typetorch keys init), so the old fallback key ${old} can't be revoked; servers that still have it baked in trust it until \`typetorch kernel deploy\``);
		} else {
			revokedKeys = mergeKeys(c.revokedKeys, [old]);
			assetResult = await updateKeyAsset(assets!, c.keyAssetId, { ...contentFromConfig(c), revokedKeys }, { moderationTimeout: ctx.moderationTimeout });
			updateProjectConfig(proj, { revokedKeys });
			moderationNote(assetResult.moderation, assetResult.assetId);
			info(`  key asset    ${assetResult.assetId}: ${old} added to RevokedKeys`);
			rekeyResult = await rekey(ctx);
		}
	}
	const file = newKeyFile("fallback", proj.config.universeId);
	registerSecret(file.seed);
	writeKeyFile(path, file, { replace: true });
	updateProjectConfig(proj, { fallbackPublicKey: file.publicKey });
	if (isJson()) {
		return emitJson({ status: "replaced", keyFile: path, publicKey: file.publicKey, revoked: old ?? null, keyAsset: assetResult ?? null, rekey: rekeyResult ?? null, config: proj.configPath });
	}
	info(bold(`fallback signing key replaced: public ${file.publicKey}${old ? ` (revoked ${old})` : ""}`));
	info(`  key file     ${path}`);
	info(`  typetorch.json  "fallbackPublicKey"${old && c.keyAssetId ? ` and "revokedKeys"` : ""} updated (${proj.configPath}); commit it`);
	info(bold("  next: `typetorch kernel deploy` to bake the new fallback key into the place (servers restart), then `typetorch doctor`"));
}

// keys rotate ------------------------------------------------------------------------------------------------------------
//
// Two phases (plans/40 item 3), so no server ever holds a key list that refuses the live heads or settings:
//   1. `keys rotate`: the key asset trusts the old key(s) AND a new one (nothing revoked), the key file is replaced,
//      the rekey hint goes out, then (after PROPAGATION_SECONDS) every prod-channel branch's LIVE head and the settings
//      record are re-signed with the new key. Stopping anywhere here leaves both keys trusted: nothing is broken.
//   2. `keys rotate --finish`: re-signs whatever still isn't (resumable), checks the live records again, and only when
//      every prod head and the settings record verify with the new key does the key asset trust only it and revoke
//      the old one(s).
// `--revoke-now` is the one-step rotation for a LEAKED key: trust only the new key and revoke the old one first, then
// re-sign. Until the re-signs land, servers that reload the key asset refuse the old-signed heads and settings
// (booting servers fall back to the BootstrapHeads build).

/** Seconds between the overlap key asset and the re-signs: the rekey hint's 30 s rate limit plus LoadAsset's lag. */
export const PROPAGATION_SECONDS = 60;

/** Seqs above this are junk a game server wrote (the same bound as the audit's SEQ_SANE_MAX). */
const SANE_SEQ_MAX = 2 ** 40;

/** The key file's public key, or undefined (missing or unreadable: a lost key is one reason to rotate). */
function keyFilePublicKey(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	try {
		return readKeyFile(path, { role: "main" }).info.publicKey;
	} catch {
		return undefined;
	}
}

const describeKeys = (keys: readonly string[]) => keys.map((key) => `${keyFingerprint(key)} (${key})`).join(", ");

/** A rotation stopped between its phases: typetorch.json trusts the key file's key AND others (the old ones). */
export function pendingRotation(config: Pick<Project["config"], "signingPublicKeys">, filePublicKey: string | undefined): { fresh: string; old: string[] } | undefined {
	const trusted = config.signingPublicKeys ?? [];
	if (!filePublicKey || !trusted.includes(filePublicKey) || trusted.length < 2) return undefined;
	return { fresh: filePublicKey, old: trusted.filter((key) => key !== filePublicKey) };
}

export async function rotateMain(ctx: KeysContext) {
	const { proj, paths } = ctx;
	const c = proj.config;
	if (!c.keyAssetId) throw new UsageError("there is no key asset yet (typetorch.json \"keyAssetId\"): run `typetorch keys init` first");
	if (!c.signingPublicKeys?.length) throw new UsageError("typetorch.json has no \"signingPublicKeys\": run `typetorch keys init` first");
	const path = paths.main;
	assertOutsideRepos(path, proj.root);
	const filePublicKey = keyFilePublicKey(path);
	if (ctx.finish) return finishRotation(ctx, filePublicKey);
	if (ctx.revokeNow) return rotateNow(ctx, filePublicKey);
	const pending = pendingRotation(c, filePublicKey);
	if (pending) {
		throw new UsageError(
			`a rotation is already under way: typetorch.json trusts ${c.signingPublicKeys.length} main keys and ${path} holds ${keyFingerprint(pending.fresh)}. Finish it with \`typetorch keys rotate --finish\` (re-signs whatever isn't yet, then revokes ${describeKeys(pending.old)})`,
		);
	}
	const assets = assetsClient(ctx); // before anything is written
	if (!deployClient(ctx)) {
		throw new UsageError(
			"keys rotate re-signs the live prod heads and the settings record with the new key, which needs the Open Cloud deploy key (OPENCLOUD_DEPLOY_KEY or OPENCLOUD_API_KEY); nothing changed. For a leaked key with no deploy key at hand: keys rotate --revoke-now",
		);
	}
	const old = c.signingPublicKeys.filter((key) => key !== c.fallbackPublicKey);
	await confirm(
		ctx,
		`Rotate the main signing key (phase 1 of 2)? The key asset will trust ${describeKeys(old)} AND a new key, ${path} is replaced, and the live prod heads and the settings record are re-signed with the new key. \`typetorch keys rotate --finish\` revokes the old key later.`,
	);

	// The new seed is on disk (next to the key file) before the key asset changes, so it is never lost. A phase 1 that
	// moderation stopped left it there: the same key again.
	const pendingPath = `${path}.new`;
	const kept = keyFilePublicKey(pendingPath);
	const fresh = kept && !c.revokedKeys?.includes(kept) ? { publicKey: kept } : newKeyFile("main", c.universeId);
	if ("seed" in fresh) {
		registerSecret(fresh.seed);
		writeKeyFile(pendingPath, fresh, { replace: true });
	}
	const trusted = mergeKeys(old, [fresh.publicKey]);
	const revokedKeys = [...(c.revokedKeys ?? [])];
	let asset: Awaited<ReturnType<typeof updateKeyAsset>>;
	try {
		asset = await updateKeyAsset(assets, c.keyAssetId, { publicKeys: trusted, revokedKeys }, { moderationTimeout: ctx.moderationTimeout });
	} catch (error) {
		if ("seed" in fresh) rmSync(pendingPath, { force: true });
		throw new Error(`the key asset was not updated, nothing changed: ${(error as Error).message}`);
	}
	// Until it is Approved no server can load the new key: the old one has to stay the one that signs.
	if (asset.moderation !== "Approved") {
		throw new Error(
			`key asset ${asset.assetId} moderation is ${asset.moderation}: servers can't load the new key, so the old key in ${path} keeps signing and nothing else changed. The new key waits in ${pendingPath}; run \`typetorch keys rotate\` again once the asset is Approved`,
		);
	}
	// The key asset now trusts both keys: the new one signs from here on. The config first: it trusts both, so stopping in
	// between leaves the old key usable.
	updateProjectConfig(proj, { signingPublicKeys: trusted });
	renameSync(pendingPath, path);
	const hint = await rekey(ctx);
	if (!isJson()) {
		info(bold(`phase 1 of 2: the key asset trusts the old and the new main key (new: public ${fresh.publicKey})`));
		info(`  key file     ${path} (replaced; it holds the new key)`);
		info(`  key asset    ${asset.assetId}: PublicKeys = ${trusted.length} keys (old + new), nothing revoked${asset.revisionId ? `; revision ${asset.revisionId}` : ""}`);
		info(`  rekey        ${hint.published ? `${REKEY_TOPIC} published: servers re-read the key asset now` : "not sent (servers re-read the key asset within 10 minutes)"}`);
		info(`  typetorch.json  "signingPublicKeys" updated (${proj.configPath}); commit it`);
	}
	if (ctx.propagationSeconds > 0) {
		info(dim(`  waiting ${ctx.propagationSeconds} s for servers to load the new key asset before anything is signed with it`));
		await (ctx.deps.sleep ?? sleep)(ctx.propagationSeconds * 1000);
	}
	// The live heads and settings, re-signed with the new key while the old one is still trusted.
	const resigned = await resignHeads(ctx);
	const settings = await resignSettings(ctx);
	const open = resigned.filter((r) => r.outcome === "proposed" || r.outcome === "declined" || r.outcome === "failed").length + (settings.outcome === "failed" ? 1 : 0);
	if (isJson()) return emitJson({ status: "overlap", phase: 1, keyFile: path, publicKey: fresh.publicKey, trusted, keyAsset: asset, rekey: hint, resigned, settings, open, config: proj.configPath });
	if (open) info(bold(`both keys stay trusted: ${open} re-sign(s) aren't live yet (approve them, or retry with \`typetorch keys resign\`); then \`typetorch keys rotate --finish\``));
	else info(bold("next: `typetorch keys rotate --finish` (checks every live prod head and the settings record, then revokes the old key)"));
	info(dim("  no restart needed; both keys are trusted until --finish (a LEAKED key: finish now, or use --revoke-now next time)"));
}

/**
 * The live records signed with an old (still trusted) key: they block the revocation, which would make servers
 * refuse them. Records no key of ours signed (unsigned, forged, game-written) never block: servers ignore them already.
 */
async function oldSignedRecords(ctx: KeysContext, oc: OpenCloud, fresh: string, old: readonly string[]): Promise<{ blocking: string[]; ignored: string[] }> {
	const c = ctx.proj.config;
	const blocking: string[] = [];
	const ignored: string[] = [];
	const shared = await readSharedSeq(oc, c.universeId);
	if (!shared.readable || !shared.branches) return { blocking: [`the live heads (DataStore ${HEADS_KEY}) couldn't be read (${shared.error ?? "unknown"})`], ignored };
	for (const [branch, value] of Object.entries(shared.branches).sort(([a], [b]) => a.localeCompare(b))) {
		if (branchChannel(c, branch) !== "prod") continue;
		const head = asSignedHead(value);
		if (!head) continue;
		if (signedByProject(branch, head, [fresh], c.fallbackPublicKey)) continue;
		if (signedByProject(branch, head, old, c.fallbackPublicKey)) blocking.push(`heads.${branch} #${head.seq} (${head.artifactId}) is still signed with the old key`);
		else ignored.push(`heads.${branch} #${head.seq} isn't signed by your keys (unsigned, forged or game-written): servers already ignore it, so it doesn't block the rotation`);
	}
	const read = await readSettings(oc, c.universeId);
	if (read.error && !read.missing) blocking.push(`the settings record couldn't be read (${read.error})`);
	else if (read.record) {
		const byFresh = verifySettingsRecord(read.record, { main: fresh }) === "sig";
		const byOld = old.some((key) => verifySettingsRecord(read.record!, { main: key }) === "sig");
		if (!byFresh && byOld) blocking.push(`the settings record #${read.record.seq} is still signed with the old key`);
		else if (!byFresh) ignored.push(`the settings record #${read.record.seq} isn't signed by a main key of yours: it doesn't block the rotation`);
	}
	return { blocking, ignored };
}

async function finishRotation(ctx: KeysContext, filePublicKey: string | undefined) {
	const { proj, paths } = ctx;
	const c = proj.config;
	const path = paths.main;
	if (!filePublicKey) throw new UsageError(`no readable main key file at ${path}: --finish keeps the key file's key and revokes the others`);
	if (!c.signingPublicKeys!.includes(filePublicKey)) {
		throw new UsageError(`${path} (public ${filePublicKey}) isn't in typetorch.json "signingPublicKeys", so there is nothing to finish (use the key file \`keys rotate\` wrote)`);
	}
	const old = c.signingPublicKeys!.filter((key) => key !== filePublicKey);
	if (old.length === 0) {
		if (isJson()) return emitJson({ status: "unchanged", publicKey: filePublicKey });
		info(`no rotation to finish: typetorch.json trusts only ${keyFingerprint(filePublicKey)} (the key file's key)`);
		return;
	}
	const assets = assetsClient(ctx);
	const oc = deployClient(ctx);
	if (!oc) throw new UsageError("--finish checks the live heads and the settings record with the Open Cloud deploy key before it revokes anything; nothing changed");
	await confirm(ctx, `Finish the rotation? Live records not yet signed with ${keyFingerprint(filePublicKey)} are re-signed, then the key asset trusts only it and revokes ${describeKeys(old)}.`);
	// Servers verify the new signatures only once they hold the overlap key asset.
	const moderation = await assets.waitForModeration(c.keyAssetId!, ctx.moderationTimeout);
	if (moderation.state !== "Approved") {
		throw new Error(`key asset ${c.keyAssetId} moderation is ${moderation.state ?? "unknown"}: servers can't load the new key yet, so nothing is re-signed or revoked (both keys stay trusted). Run \`typetorch keys rotate --finish\` again once it is Approved`);
	}
	const resigned = await resignHeads(ctx);
	const settings = await resignSettings(ctx);
	const check = await oldSignedRecords(ctx, oc, filePublicKey, old);
	for (const line of check.ignored) warn(line);
	if (check.blocking.length) {
		for (const line of check.blocking) warn(`not revoking: ${line}`);
		if (isJson()) emitJson({ status: "overlap", phase: 2, blocking: check.blocking, ignored: check.ignored, resigned, settings });
		throw new Error(`not revoking yet: ${check.blocking.length} live record(s) aren't signed with the new key. Both keys stay trusted (nothing is broken); approve or retry the re-signs, then run \`typetorch keys rotate --finish\` again`);
	}
	const revokedKeys = mergeKeys(c.revokedKeys, old).filter((key) => key !== c.fallbackPublicKey);
	let asset: Awaited<ReturnType<typeof updateKeyAsset>>;
	try {
		asset = await updateKeyAsset(assets, c.keyAssetId!, { publicKeys: [filePublicKey], revokedKeys }, { moderationTimeout: ctx.moderationTimeout });
	} catch (error) {
		throw new Error(`the key asset was not updated, the old key is still trusted (run --finish again): ${(error as Error).message}`);
	}
	updateProjectConfig(proj, { signingPublicKeys: [filePublicKey], revokedKeys });
	moderationNote(asset.moderation, asset.assetId);
	const hint = await rekey(ctx);
	if (isJson()) return emitJson({ status: "rotated", phase: 2, publicKey: filePublicKey, revokedKeys, keyAsset: asset, rekey: hint, resigned, settings, ignored: check.ignored, config: proj.configPath });
	info(bold(`phase 2 of 2: main signing key rotated; the key asset trusts only ${keyFingerprint(filePublicKey)} and revokes ${old.map(keyFingerprint).join(", ")}`));
	info(`  key asset    ${asset.assetId}: PublicKeys = the new key; RevokedKeys = ${revokedKeys.length} key(s)${asset.revisionId ? `; revision ${asset.revisionId}` : ""}`);
	info(`  rekey        ${hint.published ? `${REKEY_TOPIC} published: servers re-read the key asset now` : "not sent (servers re-read the key asset within 10 minutes)"}`);
	info(`  typetorch.json  "signingPublicKeys" and "revokedKeys" updated (${proj.configPath}); commit it`);
	info(dim("  no restart needed"));
}

/** `--revoke-now`: the one-step rotation for a LEAKED main key (the old order: revoke first, then re-sign). */
async function rotateNow(ctx: KeysContext, filePublicKey: string | undefined) {
	const { proj, paths } = ctx;
	const c = proj.config;
	const path = paths.main;
	// The current key file's public key is revoked too (best effort: the file may be lost).
	const revokedKeys = mergeKeys(c.revokedKeys, c.signingPublicKeys, filePublicKey ? [filePublicKey] : []);
	if (c.fallbackPublicKey && revokedKeys.includes(c.fallbackPublicKey)) {
		// never revoke the fallback by rotating the main key
		revokedKeys.splice(revokedKeys.indexOf(c.fallbackPublicKey), 1);
	}
	const retired = mergeKeys(c.signingPublicKeys, filePublicKey ? [filePublicKey] : []).filter((key) => key !== c.fallbackPublicKey);
	const assets = assetsClient(ctx); // before anything is written
	warn(
		"--revoke-now: the old key is revoked BEFORE the live heads and settings are re-signed. Until the re-signs land, servers that reload the key asset refuse them, and booting servers fall back to the BootstrapHeads build. Use it for a leaked key; otherwise run `keys rotate` (two phases, no gap)",
	);
	await confirm(ctx, `Rotate the main signing key at once? The key asset will trust only a new key and revoke ${describeKeys(retired)}; ${path} is replaced.`);

	const fresh = newKeyFile("main", c.universeId);
	registerSecret(fresh.seed);
	const pendingPath = `${path}.new`;
	writeKeyFile(pendingPath, fresh, { replace: true });
	let asset: Awaited<ReturnType<typeof updateKeyAsset>>;
	try {
		asset = await updateKeyAsset(assets, c.keyAssetId!, { publicKeys: [fresh.publicKey], revokedKeys }, { moderationTimeout: ctx.moderationTimeout });
	} catch (error) {
		rmSync(pendingPath, { force: true });
		throw new Error(`the key asset was not updated, nothing changed: ${(error as Error).message}`);
	}
	renameSync(pendingPath, path);
	updateProjectConfig(proj, { signingPublicKeys: [fresh.publicKey], revokedKeys });
	moderationNote(asset.moderation, asset.assetId);
	const hint = await rekey(ctx);
	if (!isJson()) {
		info(bold(`main signing key rotated at once: public ${fresh.publicKey}`));
		info(`  key file     ${path} (replaced)`);
		info(`  key asset    ${asset.assetId}: PublicKeys = the new key; RevokedKeys = ${revokedKeys.length} key(s)${asset.revisionId ? `; revision ${asset.revisionId}` : ""}`);
		info(`  rekey        ${hint.published ? `${REKEY_TOPIC} published: servers re-read the key asset now` : "not sent (servers re-read the key asset within 10 minutes)"}`);
		info(`  typetorch.json  "signingPublicKeys" and "revokedKeys" updated (${proj.configPath}); commit it`);
	}
	// The live heads the project's keys signed (the retired key's `sig` still counts here, next to the fallback's
	// `sigF`, which a leaked main key alone can't make), re-signed with the new key.
	const resigned = await resignHeads(ctx, { alsoTrust: retired });
	const settings = await resignSettings(ctx, { alsoTrust: retired });
	if (isJson()) return emitJson({ status: "rotated", revokeNow: true, keyFile: path, publicKey: fresh.publicKey, revokedKeys, keyAsset: asset, rekey: hint, resigned, settings, config: proj.configPath });
	info(dim("  no restart needed"));
}

// keys resign --------------------------------------------------------------------------------------------------------

export interface ResignResult {
	branch: string;
	artifactId: string;
	assetId: number;
	/** The head's seq before the re-sign. */
	fromSeq: number;
	/** "current": already signed with the key file's key; "skipped": no head your keys signed (forged or unsigned). */
	outcome: "published" | "proposed" | "declined" | "failed" | "current" | "skipped";
	seq?: number;
	proposalId?: string;
	error?: string;
}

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

/**
 * What to re-sign on `branch`: the newest head the project's keys signed among the live `heads.<branch>`, its `prev`
 * list and this machine's last log line for the branch. `note` says why the live head itself isn't it.
 */
export function newestSigned(
	branch: string,
	live: unknown,
	local: unknown,
	mainKeys: readonly string[],
	fallbackKey: string | undefined,
): { head?: SignedHead; source?: "live" | "prev" | "log"; note?: string } {
	const liveHead = asSignedHead(live);
	const candidates: { head: SignedHead; source: "live" | "prev" | "log" }[] = [];
	if (liveHead) candidates.push({ head: liveHead, source: "live" });
	const prev = (live as { prev?: unknown } | null | undefined)?.prev;
	if (Array.isArray(prev)) for (const entry of prev) if (asSignedHead(entry)) candidates.push({ head: entry as SignedHead, source: "prev" });
	const localHead = asSignedHead(local);
	if (localHead) candidates.push({ head: localHead, source: "log" });
	const signed = candidates.filter((c) => signedByProject(branch, c.head, mainKeys, fallbackKey));
	signed.sort((a, b) => b.head.seq - a.head.seq || (a.source === "live" ? -1 : b.source === "live" ? 1 : 0));
	const best = signed[0];
	let note: string | undefined;
	if (!live) note = "has no live head in the DataStore";
	else if (!liveHead) note = "holds a live head that isn't a head (junk a game server could have written)";
	else if (!signed.some((c) => c.source === "live")) note = `#${liveHead.seq} (the live head) isn't signed by your keys (unsigned, forged or game-written; servers ignore it)`;
	else if (best && best.source !== "live") note = `#${liveHead.seq} (the live head) is older than #${best.head.seq} in this machine's log`;
	return best ? { head: best.head, source: best.source, note } : { note };
}

/**
 * Republishes each prod-channel branch's LIVE head as a fresh signed deploy message: same artifact and asset, a new
 * seq, r = "resign". What is re-signed comes from the kernel's DataStore `heads` (and their `prev`), checked against
 * the project's keys (signedByProject): a head they didn't sign is skipped with a warning and never blocks the rest;
 * this machine's log only fills in when the live copy is missing or isn't signed. A head already signed with the key
 * file's key is left alone ("current"), so a re-run only does what is left. Each one follows the approval policy (a
 * person's y/N, a proposal, or published at once) like any prod publish. Failures are reported, not thrown.
 */
export async function resignHeads(ctx: KeysContext, options: { alsoTrust?: readonly string[] } = {}): Promise<ResignResult[]> {
	const { proj } = ctx;
	const c = proj.config;
	const oc = deployClient(ctx);
	const failAll = (error: string): ResignResult[] => {
		warn(`not re-signing the heads: ${error}; run \`typetorch keys resign\` again`);
		return [{ branch: "*", artifactId: "", assetId: 0, fromSeq: 0, outcome: "failed", error }];
	};
	if (!oc || typeof oc.request !== "function") return failAll("the live heads are read with the Open Cloud deploy key, and there is none");
	const shared = await readSharedSeq(oc, c.universeId);
	if (!shared.readable || !shared.branches) return failAll(`the live heads (DataStore ${HEADS_KEY}) couldn't be read (${shared.error ?? "unknown"}); nothing is re-signed blind`);
	const history = await readHistory(proj);
	const trusted = mergeKeys(c.signingPublicKeys, options.alsoTrust);
	const current = keyFilePublicKey(ctx.paths.main);
	const branches = [...new Set([...Object.keys(shared.branches), ...history.heads.keys()])].filter((branch) => branchChannel(c, branch) === "prod").sort();
	if (branches.length === 0) {
		info("  resign       no prod-channel heads to re-sign");
		return [];
	}
	const io = ctx.deps.io ?? interaction();
	const by = gitInfo(proj.root).userName;
	const results: ResignResult[] = [];
	for (const branch of branches) {
		const rows = history.rows.filter((row) => row.branch === branch);
		const localRow = rows.at(-1) as SignedHead | undefined;
		const pick = newestSigned(branch, shared.branches[branch], localRow, trusted, c.fallbackPublicKey);
		const head = pick.head;
		if (!head) {
			results.push({ branch, artifactId: "", assetId: 0, fromSeq: 0, outcome: "skipped", error: pick.note });
			warn(`not re-signing ${branch}: it ${pick.note?.startsWith("#") ? `runs ${pick.note}` : pick.note ?? "has no head"}, and no earlier head of it carries your keys' signatures`);
			continue;
		}
		const base = { branch, artifactId: head.artifactId, assetId: head.assetId, fromSeq: head.seq };
		if (pick.source === "live" && current && signedByKey(branch, head, current)) {
			results.push({ ...base, outcome: "current" });
			info(`  resign       ${branch}: #${head.seq} is already signed with the current key`);
			continue;
		}
		if (pick.source !== "live") warn(`${branch} ${pick.note}; re-signing the newest head your keys signed: #${head.seq} ${head.artifactId} (from ${pick.source === "prev" ? "the live head's prev list" : "this machine's log"})`);
		// The commit hash, dirty flag and sources aren't signed: from this machine's log when it knows the asset.
		const known = [...rows].reverse().find((row) => row.assetId === head.assetId);
		const request: ReleaseRequest = {
			kind: "resign",
			branch,
			branchChannel: "prod",
			artifact: {
				artifactId: head.artifactId,
				assetId: head.assetId,
				channel: head.channel as Channel,
				commit: head.commit,
				commitHash: known?.commitHash ?? head.commitHash ?? "",
				dirty: known?.dirty ?? head.dirty ?? false,
				...(known?.sources ? { sources: known.sources } : {}),
			},
			changes: [`re-signed with the current keys (was #${head.seq})`],
			force: false,
			by,
			from: {
				branch,
				seq: head.seq,
				assetId: head.assetId,
				artifactId: head.artifactId,
				channel: head.channel as Channel,
				commit: head.commit,
				commitHash: known?.commitHash ?? "",
				deployedAt: head.deployedAt ?? head.at ?? "",
				by: known?.by ?? "",
			},
		};
		try {
			const { mode, proposer } = modeFor(proj, ctx.args, "prod", io);
			const outcome = await finishRelease({ proj, mode, proposer, request, oc, history, watch: new Stopwatch(), keyPaths: ctx.paths, io });
			if (outcome.kind === "published") {
				results.push({ ...base, outcome: "published", seq: outcome.result.entry.seq });
				info(`  resign       ${branch}: ${head.artifactId} (asset ${head.assetId}) #${head.seq} -> #${outcome.result.entry.seq}, signed with the current keys`);
			} else {
				results.push({ ...base, outcome: outcome.kind, proposalId: outcome.proposal.id });
				info(`  resign       ${branch}: ${outcome.kind === "proposed" ? `proposed, approve with: typetorch approve ${outcome.proposal.id}` : `not published (proposal ${outcome.proposal.id} stays pending)`}`);
			}
		} catch (error) {
			results.push({ ...base, outcome: "failed", error: (error as Error).message });
			warn(`could not re-sign ${branch} (${(error as Error).message}); run \`typetorch keys resign\` again`);
		}
	}
	return results;
}

/**
 * Kernel 0.3.8 (plans/20): re-signs the LIVE settings record with the current keys (same body, seq + 1), so servers
 * whose key asset loaded (only `sig` counts there) keep trusting it after a rotation. No record: nothing to do. Already
 * signed with the key file's key: "current". A record no key of ours signed (game-written): "skipped" with a warning,
 * never re-signed (`settings push --force` replaces it). Failures are reported, not thrown (`keys resign` retries).
 */
export async function resignSettings(ctx: KeysContext, options: { alsoTrust?: readonly string[] } = {}): Promise<{ outcome: "resigned" | "none" | "current" | "skipped" | "failed"; seq?: number; error?: string }> {
	const oc = deployClient(ctx);
	if (!oc) {
		warn("the settings record wasn't re-signed (no deploy key); run `typetorch keys resign` with one");
		return { outcome: "failed", error: "no deploy key" };
	}
	try {
		const read = await readSettings(oc, ctx.proj.config.universeId);
		if (read.missing) {
			info("  settings     no settings record to re-sign");
			return { outcome: "none" };
		}
		const signer = loadSigner(ctx.proj, ctx.paths);
		if (read.record) {
			if (verifySettingsRecord(read.record, { main: signer.main.publicKey }) === "sig") {
				info(`  settings     #${read.record.seq} is already signed with the current key`);
				return { outcome: "current", seq: read.record.seq };
			}
			const ours = mergeKeys(ctx.proj.config.signingPublicKeys, options.alsoTrust).some((key) => verifySettingsRecord(read.record!, { main: key }) === "sig");
			if (!ours && verifySettingsRecord(read.record, { fallback: ctx.proj.config.fallbackPublicKey }) !== "sigF") {
				warn(`the settings record #${read.record.seq} isn't signed by your keys (game-written or forged): not re-signed. Servers ignore it; \`typetorch settings push --force\` replaces it`);
				return { outcome: "skipped", seq: read.record.seq };
			}
		}
		const result = await changeSettings({ proj: ctx.proj, oc, signer, what: "re-sign the settings", mutate: (body) => body, resign: true });
		info(`  settings     re-signed with the current keys as #${result.seq}${result.pinged ? " (servers pinged)" : ""}`);
		return { outcome: "resigned", seq: result.seq };
	} catch (error) {
		warn(`could not re-sign the settings record (${(error as Error).message}); run \`typetorch keys resign\` again`);
		return { outcome: "failed", error: (error as Error).message };
	}
}


export async function resignCommand(ctx: KeysContext) {
	const results = await resignHeads(ctx);
	const settings = await resignSettings(ctx);
	if (isJson()) return emitJson({ resigned: results, settings });
	const failed = results.filter((r) => r.outcome === "failed").length + (settings.outcome === "failed" ? 1 : 0);
	if (failed) process.exitCode = 1;
}

export async function keysCommand(args: ParsedArgs, deps: KeysDeps & ApiKeysDeps = {}) {
	const sub = args.positionals[0];
	if (sub === "create" || sub === "list" || sub === "revoke") return apiKeysCommand(sub, args, { fetch: deps.fetch });
	if (sub !== "init" && sub !== "rotate" && sub !== "resign") throw new UsageError(`unknown keys subcommand "${sub ?? ""}" (init, init --fallback, rotate, resign; API keys: create, list, revoke)`);
	for (const flag of ["name", "role", "expires", "all"]) if (args.flags[flag] !== undefined) throw new UsageError(`--${flag} belongs to \`typetorch keys create\` / \`keys list\``);
	const proj = project(args);
	const ctx: KeysContext = {
		proj,
		args,
		paths: keyFilePaths(proj, { keyFile: flagString(args, "key-file"), fallbackKeyFile: flagString(args, "fallback-key-file") }),
		force: flagBool(args, "force"),
		yes: flagBool(args, "yes"),
		noRegistry: (noteRegistryFlags(args), false),
		moderationTimeout: flagInt(args, "moderation-timeout", 600),
		finish: flagBool(args, "finish"),
		revokeNow: flagBool(args, "revoke-now"),
		propagationSeconds: flagInt(args, "propagation-wait", PROPAGATION_SECONDS),
		deps,
	};
	if (sub !== "rotate") for (const flag of ["finish", "revoke-now", "propagation-wait"]) if (args.flags[flag] !== undefined) throw new UsageError(`--${flag} belongs to \`typetorch keys rotate\``);
	if (sub === "resign") return resignCommand(ctx);
	if (sub === "rotate") {
		if (flagBool(args, "fallback")) throw new UsageError("keys rotate replaces the main key; the fallback key is replaced with `keys init --fallback --force` + `kernel deploy`");
		if (ctx.force) throw new UsageError("keys rotate takes no --force (a leaked key: --revoke-now)");
		if (ctx.finish && ctx.revokeNow) throw new UsageError("--finish ends a two-phase rotation; --revoke-now is a one-step rotation: pick one");
		return rotateMain(ctx);
	}
	return flagBool(args, "fallback") ? initFallback(ctx) : initMain(ctx);
}
