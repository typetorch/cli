/**
 * `typetorch kernel deploy`: check, identify, build and publish the kernel into the place.
 *   1. `lune run scripts/check.luau` in the kernel package (syntax check of every kernel Luau file), before anything.
 *   2. Identity (security audit S-L5): the version must agree in package.json and src/shared/Constants.luau
 *      (KERNEL_VERSION, KERNEL_API = package.json typetorch.kernelApi), and a content hash covers place.project.json
 *      and every file under src/ (LF line endings). A git checkout must be clean and tagged `v<version>`
 *      (--allow-dirty / --allow-untagged override); a packaged kernel is identified by its version, hash, and the
 *      commit the template's packages manifest recorded. Version and hash are printed and recorded.
 *   3. Build the place with the identity stamped on ServerScriptService.TypeTorchKernel (attributes KernelVersion,
 *      KernelHash, KernelCommit) and the signing trust roots (plans/03 "Key asset"): KeyAssetId (number) and
 *      FallbackPublicKey (string), from typetorch.json "keyAssetId" / "fallbackPublicKey". Publishing refuses without
 *      both (prod servers could not verify any deploy); a fallback key file that doesn't match is refused too.
 *      Also BootstrapHeads (string): the JSON of the current prod-channel heads at deploy time,
 *      {"<branch>":{"a":assetId,"s":seq,"i":"artifactId"}}, from the local log. The
 *      kernel trusts exactly those heads unsigned (heads stored before signing have no sig); anything newer must be
 *      signed (plans/03 "Bootstrap heads").
 *      Kernel 0.3.6 (never an empty server): the BACKUP BUILD. The prod head's payload, kept locally at upload
 *      (payloads.ts: `<state dir>/payloads/<artifactId>.rbxm`), stamped with BackupArtifactId/Seq/Branch/Channel/At,
 *      goes in as `ServerStorage.TypeTorchBackup`: a slot of the stamped project, so the patch replaces it (refreshed by
 *      every kernel deploy) and `--replace-place` ships it too. Without a kept payload the slot isn't declared: the
 *      place keeps the backup it has, with a warning (`doctor` shows its artifact and age). `--no-backup` skips it.
 *   4. Publish, in one of two modes:
 *      - PATCH (default, `--patch`; plans/13 "Kernel deploy = patch, not replace", spike S12), with one of three engines:
 *        - `luau` (the default without --place-file; kernel-luau.ts): no download. The kernel slots go up as a `.rbxm`
 *          (binary input) to a Luau Execution task on the base version, which replaces ONLY the slots and the service
 *          settings, checks that nothing outside them changed, and (after the y/N) a second task does the same and
 *          calls AssetService:SavePlaceAsync(). Needs the place setting "Allow place to be updated using Save Place
 *          API" and no active Team Create session. `typetorch kernel restore --version <n>` republishes version n.
 *        - `splice` (the default with --place-file) / `lune`: patch a place FILE: `--place-file` (a copy downloaded in
 *          Studio; Roblox has no API-key route for downloading place files), save it to
 *          `.typetorch/place-backups/<placeId>-v<n>.rbxl`, replace ONLY the kernel slots (the TypeTorch* children of
 *          services in the kernel's place.project.json) and the service settings it declares, keep everything else byte
 *          for byte (placepatch.ts), verify twice (the CLI's binary reader and Lune), write
 *          `.typetorch/place-patches/<placeId>-v<n>-kernel-<version>.rbxl`, show a summary, ask y/N (or --yes), check
 *          that nobody published meanwhile, publish (Place Publishing API). `typetorch kernel restore <file>` publishes
 *          a backup (or any place file) back.
 *        A place without a kernel needs --install. `--dry-run` stops before anything is saved or published.
 *      - REPLACE (`--replace-place --yes`, for the template/test place only): publishes the whole kernel place, which
 *        wipes Studio/Team Create content.
 *      The place version before and after go to `<state dir>/kernel-deploys.jsonl`.
 *   5. Soft shutdown (kernel 0.5.14+, softshutdown.ts; never by default): after a successful publish, a person at the
 *      terminal is asked y/N whether old servers should move their players into new public servers now; `--soft-shutdown`
 *      sends it without asking. `--yes` doesn't answer it; without a terminal and without the flag nothing is sent.
 *      `typetorch kernel soft-shutdown` sends it later.
 */
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { flagBool, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { luneBinary, OUT_DIR, rojoBinary } from "../build.ts";
import type { Project } from "../config.ts";
import { gitInfo } from "../git.ts";
import { interaction } from "../interact.ts";
import { isRecord, parseJsonc } from "../json.ts";
import { inspectKeyFile } from "../keyfiles.ts";
import { BACKUP_DIR, chooseBase, kernelLayout, LunePatchError, PATCH_DIR, runLunePatch, runLuneVerify, summaryLines, writeLuneScript, type LuneVerification } from "../kernelpatch.ts";
import { bold, dim, emitJson, formatBytes, formatSeconds, info, isJson, Stopwatch, warn } from "../log.ts";
import { ApiError, type OpenCloud } from "../opencloud.ts";
import { patchPlace, PlaceFile, PlacePatchError, sha256Hex, summarizePlace, verifyPatch, type PatchReport, type SlotRef } from "../placepatch.ts";
import { capture, query, run } from "../proc.ts";
import { branchChannel } from "../naming.ts";
import { RbxmError } from "../rbxm.ts";
import { KEY_FILE_FLAGS, openCloud, project, projectStateDir, noteRegistryFlags, readHistory, signingKeyPaths, type History } from "./common.ts";
import { addBackupToProject, BACKUP_FILE, BACKUP_SLOT, BackupError, backupHead, backupRbxm, findKeptPayload, PAYLOADS_DIR, type BackupInfo } from "../payloads.ts";
import { luauDeploy, luauRestore, type HotAssetsInput, type LuauDeps } from "../kernel-luau.ts";
import { readAssetsLock } from "../assets.ts";
import { addPrivateKeyToProject, ensurePrivateRecordKey, kernelReadsPrivateKey, PRIVATE_SLOT, privateKeyFilePath, type PrivateKeyInfo } from "../privatekey.ts";
import { assetsNote, publishedAssets } from "../hotassets-vouch.ts";
import { readSlotsRbxm, settingValues, slotsProject, TASK_TIMEOUT_MAX } from "../kernelpatch-task.ts";
import { announce, markPosterFor } from "../marks.ts";
import { readSharedSeq, type SharedSeq } from "../seqstore.ts";
import { defaultBranchHead, deployDefaultHint, nothingToRunReason, type HeadState } from "../livecheck.ts";
import type { Interaction } from "../interact.ts";
import { deploySoftDecision, describePicture, lastKernelPublish, readFleetPicture, sendSoftShutdown, SOFT_MAX_AGE_MS, SOFT_SHUTDOWN_KERNEL, softOrder, versionBelow, newNonce } from "../softshutdown.ts";
import { resolveProposer } from "./approve.ts";
import { fleetFor } from "./fleet.ts";
import type { FleetClient } from "../fleet.ts";
import { pinBy } from "./pin.ts";
import { loadSigner } from "../keyfiles.ts";
import { SIGNATURE_PLACEHOLDER } from "./release.ts";

export const kernelFlags = {
	kernel: "string",
	"dry-run": "boolean",
	patch: "boolean",
	"replace-place": "boolean",
	install: "boolean",
	base: "string",
	engine: "string",
	"place-file": "string",
	yes: "boolean",
	"allow-dirty": "boolean",
	"allow-untagged": "boolean",
	"fallback-key-file": KEY_FILE_FLAGS["fallback-key-file"],
	"no-registry": "boolean",
	/** Kernel 0.3.6: don't bake the backup build (patch mode keeps the place's current one). */
	"no-backup": "boolean",
	/**
	 * Turn `loadstring` on in the place (ServerScriptService.LoadStringEnabled = true): only remote-claude's run_luau needs
	 * it (the test place). Without it a patch leaves the place's own value and --replace-place publishes it off.
	 */
	loadstring: "boolean",
	/** `kernel restore --version <n>`: republish place version n (luau engine, no file). */
	version: "string",
	/** The luau engine's task timeout in seconds (default and maximum 300). */
	timeout: "string",
	/** Publish even though the default branch has no verified head and no backup is baked (live servers kick players). */
	force: "boolean",
	/** Audit S2.1: the private record key file (default ~/.config/typetorch/keys/<universeId>.private-record.key). */
	"private-record-key-file": "string",
	/** Audit S2.1: make a new private record key (reserved servers' existing records then boot the default branch once). */
	"rotate-private-key": "boolean",
	/**
	 * Kernel 0.5.14: after the publish, move the players of old servers into new public servers (soft shutdown) without
	 * asking. Without it a person at the terminal is asked y/N; without a terminal nothing is sent.
	 */
	"soft-shutdown": "boolean",
	/** `kernel soft-shutdown`: the place version servers must reach (default: the last kernel deploy's). */
	"place-version": "string",
	/** The owner userId the order is sent as (default: the only typetorch.json owner, else the creator). */
	by: "string",
	"key-file": KEY_FILE_FLAGS["key-file"],
} as const;

/** One bootstrap head: what the kernel trusts unsigned for that branch (plans/03 "Bootstrap heads"). */
export interface BootstrapHead {
	a: number;
	s: number;
	i: string;
}

/** The current head of every prod-channel branch, keyed by branch (sorted), for the BootstrapHeads attribute. */
export function bootstrapHeads(proj: Pick<Project, "config">, history: Pick<History, "heads">): Record<string, BootstrapHead> {
	const out: Record<string, BootstrapHead> = {};
	for (const branch of [...history.heads.keys()].sort()) {
		const head = history.heads.get(branch)!;
		if (branchChannel(proj.config, branch) !== "prod") continue;
		out[branch] = { a: head.assetId, s: head.seq, i: head.artifactId };
	}
	return out;
}
export const PLACE_FILE = `${OUT_DIR}/place.rbxl`;
export const PLACE_GEN_PROJECT = `${OUT_DIR}/place.gen.project.json`;
export const KERNEL_LOG = "kernel-deploys.jsonl";
/** The folder the kernel's server scripts live in (plans/13 "owned slots"); identity attributes go on it. */
export const KERNEL_SLOT = ["ServerScriptService", "TypeTorchKernel"] as const;

export class KernelCheckError extends Error {
	override name = "KernelCheckError";
}

/** --kernel, else typetorch.json "kernel", else node_modules/@typetorch/kernel, else ../kernel (sibling checkout). */
export function resolveKernelDir(proj: Project, flag?: string): string {
	const candidates = flag
		? [flag]
		: proj.config.kernel
			? [proj.config.kernel]
			: ["node_modules/@typetorch/kernel", "../kernel"];
	for (const candidate of candidates) {
		const dir = resolve(proj.root, candidate);
		if (existsSync(join(dir, "place.project.json"))) return dir;
	}
	throw new UsageError(
		`no kernel place project found (looked for place.project.json in ${candidates.join(", ")}); pass --kernel <dir>`,
	);
}

export interface KernelIdentity {
	version: string;
	api?: number;
	/** sha256 (hex) of place.project.json and src/ (sorted paths, LF line endings). */
	hash: string;
	files: number;
	/** Where the identity came from: a git checkout, or a package (node_modules). */
	source: "git" | "package";
	commit?: string;
	dirty?: boolean;
	tag?: string;
}

function listFiles(dir: string, base = dir): string[] {
	const out: string[] = [];
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...listFiles(path, base));
		else out.push(relative(base, path).replace(/\\/g, "/"));
	}
	return out;
}

/** The kernel content hash: place.project.json + every file under src/, sorted by path, CRLF normalized to LF. */
export function kernelContentHash(kernelDir: string): { hash: string; files: number } {
	const files = ["place.project.json", ...listFiles(join(kernelDir, "src")).map((p) => `src/${p}`)].sort();
	const hash = createHash("sha256");
	for (const file of files) {
		const text = readFileSync(join(kernelDir, file), "utf8").replace(/\r\n/g, "\n");
		hash.update(`${file}\0${text}\0`);
	}
	return { hash: hash.digest("hex"), files: files.length };
}

/** KERNEL_VERSION and KERNEL_API from src/shared/Constants.luau. */
export function kernelConstants(text: string): { version?: string; api?: number } {
	const version = /KERNEL_VERSION\s*=\s*"([^"]+)"/.exec(text)?.[1];
	const api = /KERNEL_API\s*=\s*(\d+)/.exec(text)?.[1];
	return { version, api: api === undefined ? undefined : Number(api) };
}

/** Version agreement between package.json and Constants.luau; returns the problems. */
export function versionProblems(pkg: any, constants: { version?: string; api?: number }): string[] {
	const problems: string[] = [];
	const version = typeof pkg?.version === "string" ? pkg.version : undefined;
	if (!version) problems.push("package.json has no version");
	if (!constants.version) problems.push("src/shared/Constants.luau has no KERNEL_VERSION");
	if (version && constants.version && version !== constants.version) {
		problems.push(`package.json version ${version} != Constants.luau KERNEL_VERSION ${constants.version}`);
	}
	const api = pkg?.typetorch?.kernelApi;
	if (typeof api === "number" && constants.api !== undefined && api !== constants.api) {
		problems.push(`package.json typetorch.kernelApi ${api} != Constants.luau KERNEL_API ${constants.api}`);
	}
	return problems;
}

/** Reads and checks the kernel's identity (version, hash, provenance). Throws KernelCheckError on problems. */
export function kernelIdentity(proj: Project, kernelDir: string, options: { allowDirty: boolean; allowUntagged: boolean }): KernelIdentity {
	let pkg: any;
	try {
		pkg = JSON.parse(readFileSync(join(kernelDir, "package.json"), "utf8"));
	} catch {
		throw new KernelCheckError(`${kernelDir}/package.json is missing or invalid`);
	}
	const constantsPath = join(kernelDir, "src", "shared", "Constants.luau");
	const constants = existsSync(constantsPath) ? kernelConstants(readFileSync(constantsPath, "utf8")) : {};
	const problems = versionProblems(pkg, constants);
	if (problems.length > 0) throw new KernelCheckError(`kernel version check failed:\n  - ${problems.join("\n  - ")}`);
	const { hash, files } = kernelContentHash(kernelDir);
	const identity: KernelIdentity = { version: pkg.version, api: constants.api, hash, files, source: "package" };

	// A git checkout of the kernel (its own repo, with the place project tracked): clean and tagged.
	const tracked = query(["git", "ls-files", "--error-unmatch", "place.project.json"], kernelDir) !== undefined;
	if (tracked) {
		const git = gitInfo(kernelDir);
		identity.source = "git";
		identity.commit = git.commit;
		identity.dirty = (query(["git", "status", "--porcelain", "--", "."], kernelDir) ?? "") !== "";
		const tags = (query(["git", "tag", "--points-at", "HEAD"], kernelDir) ?? "").split(/\r?\n/).filter(Boolean);
		identity.tag = tags.find((tag) => tag === `v${identity.version}` || tag === `kernel-v${identity.version}`);
		if (identity.dirty && !options.allowDirty) {
			throw new KernelCheckError(`the kernel checkout ${kernelDir} has uncommitted changes; commit them (or pass --allow-dirty)`);
		}
		if (!identity.tag && !options.allowUntagged) {
			throw new KernelCheckError(
				`kernel ${identity.version} @ ${identity.commit} is not tagged v${identity.version}; publish only tagged kernels (git tag v${identity.version}), or pass --allow-untagged`,
			);
		}
		return identity;
	}
	// A package (node_modules): the template's packages manifest says which commit it was packed from.
	try {
		const manifest = JSON.parse(readFileSync(join(proj.root, OUT_DIR, "packages", "manifest.json"), "utf8"));
		const packed = manifest?.packages?.kernel;
		if (isRecord(packed) && typeof packed.commit === "string") {
			identity.commit = packed.commit.slice(0, 7);
			identity.dirty = packed.dirty === true;
		}
	} catch {}
	if (identity.dirty && !options.allowDirty) {
		throw new KernelCheckError(`the kernel package was packed from a dirty checkout (${identity.commit}*); repack from a clean commit (or pass --allow-dirty)`);
	}
	return identity;
}

/** Rewrites every `$path` to an absolute path, so the stamped copy can live outside the kernel dir. */
export function absolutePaths(node: unknown, base: string): unknown {
	if (Array.isArray(node)) return node.map((child) => absolutePaths(child, base));
	if (!isRecord(node)) return node;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(node)) {
		out[key] = key === "$path" && typeof value === "string" ? resolve(base, value).replace(/\\/g, "/") : absolutePaths(value, base);
	}
	return out;
}

/**
 * The signing attributes `kernel deploy` stamps (plans/03): KeyAssetId and FallbackPublicKey, plus the problems that
 * block a publish (missing values, a fallback key file that doesn't match typetorch.json).
 */
export function signingAttributes(proj: Pick<Project, "config">, fallbackKeyFile: string): { attributes: Record<string, string | number>; problems: string[]; warnings: string[] } {
	const c = proj.config;
	const attributes: Record<string, string | number> = {};
	const problems: string[] = [];
	const warnings: string[] = [];
	if (c.keyAssetId) attributes.KeyAssetId = c.keyAssetId;
	else problems.push('typetorch.json has no "keyAssetId" (run `typetorch keys init`): prod servers would have no main keys');
	if (c.fallbackPublicKey) attributes.FallbackPublicKey = c.fallbackPublicKey;
	else problems.push('typetorch.json has no "fallbackPublicKey" (run `typetorch keys init --fallback`): prod servers would have no fallback key');
	if (c.fallbackPublicKey) {
		if ((c.revokedKeys ?? []).includes(c.fallbackPublicKey)) problems.push(`the fallback key ${c.fallbackPublicKey} is in "revokedKeys"; run \`typetorch keys init --fallback --force\``);
		const file = inspectKeyFile(fallbackKeyFile, { role: "fallback", universeId: c.universeId });
		if (file.missing) warnings.push(`no fallback key file at ${fallbackKeyFile}: this machine can't sign prod deploys with the key being baked in`);
		else if (file.error) problems.push(file.error);
		else if (file.info?.publicKey !== c.fallbackPublicKey) {
			problems.push(`the fallback key file ${fallbackKeyFile} (public ${file.info?.publicKey}) doesn't match typetorch.json "fallbackPublicKey" ${c.fallbackPublicKey}`);
		}
	}
	return { attributes, problems, warnings };
}

/**
 * The place project with `ServerScriptService.$properties.LoadStringEnabled` set to `on` (a copy). The kernel build then
 * carries the value the patch copies (with --loadstring) and --replace-place publishes.
 */
export function withLoadstring(projectJson: unknown, on: boolean): unknown {
	const copy = JSON.parse(JSON.stringify(projectJson));
	const tree = isRecord(copy) ? copy.tree : undefined;
	if (!isRecord(tree)) return copy;
	const key = Object.keys(tree).find((name) => isRecord(tree[name]) && ((tree[name] as Record<string, unknown>).$className ?? name) === "ServerScriptService");
	const node = (key ? tree[key] : (tree.ServerScriptService = { $className: "ServerScriptService" })) as Record<string, unknown>;
	node.$properties = { ...(isRecord(node.$properties) ? node.$properties : {}), LoadStringEnabled: on };
	return copy;
}

/** The place project with the identity attributes on ServerScriptService.TypeTorchKernel. */
export function stampKernelProject(projectJson: any, kernelDir: string, attributes: Record<string, string | number>): { project: any; stamped: boolean } {
	const copy = absolutePaths(projectJson, kernelDir) as any;
	let node = copy?.tree;
	for (const name of KERNEL_SLOT) node = isRecord(node) ? node[name] : undefined;
	if (!isRecord(node)) return { project: copy, stamped: false };
	node.$attributes = { ...(isRecord(node.$attributes) ? node.$attributes : {}), ...attributes };
	return { project: copy, stamped: true };
}

/**
 * The explorer's chart mark for a kernel publish or restore (marks.ts), from its kernel-deploys.jsonl record. Best
 * effort: never fails the publish.
 */
export function kernelMark(record: Record<string, unknown>): { kernel?: string; placeVersion?: number | null; message: string } {
	const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
	const after = typeof record.placeVersionAfter === "number" ? record.placeVersionAfter : null;
	if (record.mode === "restore") {
		const kernel = str(record.fileKernel);
		const from = typeof record.fromVersion === "number" ? `place v${record.fromVersion}` : (str(record.file) ?? "a place file");
		return { ...(kernel ? { kernel } : {}), placeVersion: after, message: `restored ${from}${kernel ? ` (kernel ${kernel})` : ""}` };
	}
	const kernel = str(record.kernelVersion);
	const how = [str(record.mode), str(record.engine)].filter(Boolean).join(", ");
	const versions = typeof record.placeVersionBefore === "number" ? `, place v${record.placeVersionBefore} -> v${after ?? "?"}` : "";
	return { ...(kernel ? { kernel } : {}), placeVersion: after, message: `kernel ${kernel ?? "?"}${how ? ` (${how})` : ""}${versions}` };
}

async function announceKernel(proj: Project, record: Record<string, unknown>): Promise<void> {
	const mark = kernelMark(record);
	await announce(markPosterFor(proj), "the kernel publish", (p) => p.mark({ kind: "kernel", ...mark }));
}

/** luauDeps that also keeps the published / restored records (their chart marks go out after the engine returns). */
function luauDepsKeeping(proj: Project, done: Record<string, unknown>[]): LuauDeps {
	const deps = luauDeps(proj);
	const record = deps.record;
	return {
		...deps,
		record: (entry) => {
			record(entry);
			if (entry.event === "kernel-published" || entry.event === "kernel-restored") done.push(entry);
		},
	};
}

function logKernel(dir: string, record: Record<string, unknown>) {
	mkdirSync(dir, { recursive: true });
	appendFileSync(join(dir, KERNEL_LOG), JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n");
}

const PLACE_MAGIC = "<roblox!";

/** A path for messages: relative to the game root when inside it, else absolute; forward slashes. */
function displayPath(root: string, path: string): string {
	const rel = relative(root, path);
	return (rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path).replace(/\\/g, "/");
}

/**
 * The hot-asset lockfile's placeVersion, for every command here that saves the place: the luau engine's save tasks stamp
 * the backup so new servers keep adopting the place's copies; a place file publish can't, and says so (hotassets-vouch.ts).
 */
export function hotAssetsInput(proj: Project): HotAssetsInput | undefined {
	const lockPlaceVersion = readAssetsLock(proj.root)?.placeVersion;
	return lockPlaceVersion === undefined ? undefined : { lockPlaceVersion, branch: proj.config.defaultBranch };
}

/** After a place file publish: new servers on the new version load hot assets from their uploads unless the lock names it. */
export function fileAssetsNote(proj: Project, after: number | null) {
	const assets = hotAssetsInput(proj);
	if (assets) assetsNote(publishedAssets(assets.lockPlaceVersion, after), assets.branch, "  ");
}

/** Why `--engine splice|lune` without `--place-file` can't download the place, and what to do instead. */
export const DOWNLOAD_SCOPE_HINT =
	"Roblox has no API-key route for downloading place files: Asset Delivery needs legacy-asset:manage, which can't be granted to API keys, and universe.place:read only covers the place version history (/place-version-history-api/v1/{placeId}/history and /contributors; a key limited to one experience even gets 403 \"Scope must be configured to allow all resources\" there). Use the default luau engine (drop --engine: it patches the place inside a Luau Execution task, no download), or download a copy in Studio (File > Download a Copy) and pass --place-file <file> --base <version>";

/** The kernel slots `.rbxm` the luau engine sends to its task, and the Rojo project it is built from. */
export const SLOTS_FILE = `${OUT_DIR}/kernel-slots.rbxm`;
/** The kernel folder whose attributes identify the kernel. */
export const IDENTITY_SLOT: SlotRef = { service: KERNEL_SLOT[0], name: KERNEL_SLOT[1] };

/**
 * Builds a slots project (kernelpatch-task.ts `slotsProject`, or the backup slot alone) with Rojo into `outFile`
 * (relative to the game root) and reads it back with the CLI's own reader. Throws KernelCheckError when it can't be read.
 */
export async function buildSlotsRbxm(proj: Project, projectJson: unknown, slots: SlotRef[], identitySlot: SlotRef, outFile: string): Promise<{ bytes: Uint8Array; read: ReturnType<typeof readSlotsRbxm> }> {
	const gen = outFile.replace(/\.rbxm$/, ".gen.project.json");
	mkdirSync(join(proj.root, OUT_DIR), { recursive: true });
	writeFileSync(join(proj.root, gen), JSON.stringify(projectJson, null, "\t"));
	try {
		await run([rojoBinary(), "build", gen, "-o", outFile], proj.root);
	} finally {
		rmSync(join(proj.root, gen), { force: true });
	}
	const bytes = new Uint8Array(readFileSync(join(proj.root, outFile)));
	try {
		return { bytes, read: readSlotsRbxm(bytes, slots, identitySlot) };
	} catch (error) {
		throw new KernelCheckError(`the slots build ${outFile} can't be read: ${(error as Error).message}`);
	}
}

/** `--timeout <s>` for the luau engine's tasks: 30 to 300 s, default 300 (Roblox's maximum). */
export function taskTimeout(args: ParsedArgs): number {
	const raw = flagString(args, "timeout");
	if (raw === undefined) return TASK_TIMEOUT_MAX;
	if (!/^\d+$/.test(raw) || Number(raw) < 30 || Number(raw) > TASK_TIMEOUT_MAX) throw new UsageError(`--timeout must be a number of seconds from 30 to ${TASK_TIMEOUT_MAX} (Luau Execution's limit)`);
	return Number(raw);
}

/** The luau engine's dependencies for a real run: the place key's Open Cloud client, the terminal, the log. */
export function luauDeps(proj: Project): LuauDeps {
	const io = interaction();
	const stateDir = projectStateDir(proj);
	return { oc: openCloud("place")!, interactive: io.interactive, confirm: (question) => io.confirm(question), record: (entry) => logKernel(stateDir, entry) };
}

export async function kernelCommand(args: ParsedArgs) {
	const sub = args.positionals[0];
	if (sub === "deploy") return kernelDeploy(args);
	if (sub === "restore") return kernelRestore(args);
	if (sub === "soft-shutdown") return kernelSoftShutdown(args);
	throw new UsageError(`unknown kernel subcommand "${sub ?? ""}" (deploy, restore, soft-shutdown)`);
}

interface PreparedKernel {
	proj: Project;
	kernelDir: string;
	identity: KernelIdentity;
	signing: ReturnType<typeof signingAttributes>;
	heads: Record<string, BootstrapHead>;
	stamped: unknown;
	bytes: Uint8Array;
	watch: Stopwatch;
	where: string;
	/** Kernel 0.3.6: the backup build baked into the place (null: none this time). */
	backup: BackupInfo | null;
	/** Audit S2.1: the private record key baked (its fingerprint, never the key), or why none was. */
	privateKey: PrivateKeyInfo | { skipped: string };
	/** A rotated private record key: makes it the key file. Every flow calls it right before it publishes. */
	commitPrivateKey?: () => void;
}

/** Steps 1-3: check, identify, build the stamped kernel place (.typetorch/place.rbxl). */
async function prepareKernel(args: ParsedArgs): Promise<PreparedKernel> {
	const proj = project(args);
	const kernelDir = resolveKernelDir(proj, flagString(args, "kernel"));
	const watch = new Stopwatch();
	const where = `universe ${proj.config.universeId}, place ${proj.config.placeId}`;

	// 1. Syntax check, before anything else.
	if (!existsSync(join(kernelDir, "scripts", "check.luau"))) {
		throw new KernelCheckError(
			`${kernelDir} has no scripts/check.luau; the kernel package must ship it (or pass --kernel <kernel checkout>)`,
		);
	}
	const check = await watch.stage("check", () => capture([luneBinary(), "run", "scripts/check.luau"], kernelDir));
	const checkSummary = check.stdout.trim().split(/\r?\n/).pop() ?? "";
	if (check.exitCode !== 0) {
		const failed = check.stdout.split(/\r?\n/).filter((line) => line.startsWith("FAIL") || line.startsWith("      "));
		throw new KernelCheckError(
			`kernel check failed (lune run scripts/check.luau in ${kernelDir}, exit ${check.exitCode}): ${checkSummary || check.stderr.trim().split(/\r?\n/).slice(-5).join(" ")}${failed.length ? `\n${failed.slice(0, 20).join("\n")}` : ""}`,
		);
	}
	info(`  check    ${formatSeconds(watch.timings.check)}  ${checkSummary}`);

	// 2. Identity.
	const identity = kernelIdentity(proj, kernelDir, { allowDirty: flagBool(args, "allow-dirty"), allowUntagged: flagBool(args, "allow-untagged") });
	const provenance =
		identity.source === "git"
			? `git ${identity.commit}${identity.dirty ? "*" : ""}${identity.tag ? ` (tag ${identity.tag})` : " (untagged)"}`
			: `package${identity.commit ? ` packed from ${identity.commit}${identity.dirty ? "*" : ""}` : ""}`;
	info(`  kernel   ${identity.version} (api ${identity.api ?? "?"})  hash ${identity.hash.slice(0, 16)}  ${identity.files} files  ${provenance}`);

	// 3. Build, with the identity and the signing trust roots stamped on the kernel slot.
	const attributes: Record<string, string | number> = { KernelVersion: identity.version, KernelHash: identity.hash };
	if (identity.commit) attributes.KernelCommit = `${identity.commit}${identity.dirty ? "*" : ""}`;
	const signing = signingAttributes(proj, signingKeyPaths(proj, args).fallback);
	Object.assign(attributes, signing.attributes);
	for (const warning of signing.warnings) warn(warning);
	for (const problem of signing.problems) warn(problem);
	info(`  keys     KeyAssetId ${signing.attributes.KeyAssetId ?? "(none)"}  FallbackPublicKey ${signing.attributes.FallbackPublicKey ?? "(none)"}`);
	// The prod heads stored before signing (no sig): the kernel trusts exactly these unsigned.
	noteRegistryFlags(args);
	const history = await readHistory(proj);
	const heads = bootstrapHeads(proj, history);
	attributes.BootstrapHeads = JSON.stringify(heads);
	const listed = Object.entries(heads).map(([branch, head]) => `${branch}=#${head.s} ${head.i} (asset ${head.a})`);
	info(`  heads    BootstrapHeads ${listed.length ? listed.join(", ") : "{} (no prod-channel heads yet)"}  (this machine's log: deploys made from another machine are missing)`);
	mkdirSync(join(proj.root, OUT_DIR), { recursive: true });
	const placeProject = parseJsonc(readFileSync(join(kernelDir, "place.project.json"), "utf8"));
	const stampedKernel = stampKernelProject(placeProject, kernelDir, attributes);
	// Kernel 0.3.6: the prod head's kept payload becomes ServerStorage.TypeTorchBackup (a kernel slot, refreshed by
	// every kernel deploy). Without one the place keeps the backup it has.
	const backup = flagBool(args, "no-backup") ? { skipped: "--no-backup" } : prepareBackup(proj, history);
	if (backup.info) {
		info(`  backup   ${backup.info.artifactId} (#${backup.info.seq}, ${backup.info.branch}) from ${relative(proj.root, backup.source!).replace(/\\/g, "/")} -> ServerStorage.${BACKUP_SLOT.name}`);
	} else {
		warn(`no backup build baked: ${backup.skipped}. ${backup.skipped === "--no-backup" ? "" : "The place keeps the backup it has (doctor shows its age); "}a server that can load nothing else then has no backup and moves its players to another server`);
	}
	const { project: withBackupOnly, stamped: didStamp } = backup.model ? { project: addBackupToProject(stampedKernel.project, backup.model), stamped: stampedKernel.stamped } : stampedKernel;
	// Audit S2.1: the private record key, as ServerStorage.TypeTorchKernelSecrets (a slot, replaced by every kernel deploy).
	const privateKey = preparePrivateKey(args, proj, kernelDir);
	// The built files hold the key: only this user may open the folder.
	if (privateKey.key && process.platform !== "win32") chmodSync(join(proj.root, OUT_DIR), 0o700);
	const withBackup = privateKey.key ? addPrivateKeyToProject(withBackupOnly, privateKey.key) : withBackupOnly;
	// LoadStringEnabled: the flag decides (the kernel's own place.project.json says false from kernel 0.3.6). Patch mode
	// applies it only with --loadstring (kernelLayout); --replace-place publishes the stamped value either way.
	const loadstring = flagBool(args, "loadstring");
	const stamped = withLoadstring(withBackup, loadstring);
	info(`  loadstring ${loadstring ? "ON (--loadstring: ServerScriptService.LoadStringEnabled = true, for remote-claude's run_luau)" : "off (patch: the place keeps its own LoadStringEnabled; --replace-place: false)"}`);
	if (!didStamp) warn(`place.project.json has no ${KERNEL_SLOT.join(".")}; the kernel identity attributes were not stamped`);
	const genPath = join(proj.root, PLACE_GEN_PROJECT);
	writeFileSync(genPath, JSON.stringify(stamped, null, "\t"));
	try {
		await watch.stage("build", () => run([rojoBinary(), "build", PLACE_GEN_PROJECT, "-o", PLACE_FILE], proj.root));
	} finally {
		rmSync(genPath, { force: true });
	}
	const bytes = new Uint8Array(readFileSync(join(proj.root, PLACE_FILE)));
	info(`  build    ${formatSeconds(watch.timings.build)}  ${relative(proj.root, join(kernelDir, "place.project.json"))} -> ${PLACE_FILE}  ${formatBytes(bytes.length)}`);
	return { proj, kernelDir, identity, signing, heads, stamped, bytes, watch, where, backup: backup.info ?? null, privateKey: privateKey.info, commitPrivateKey: privateKey.commit };
}

/**
 * Audit S2.1: the private record key for this deploy (privatekey.ts): the universe's key file, made once and reused, or
 * none for a kernel that doesn't read it (it would leave the folder where game code can read it). Prints one line with
 * the fingerprint; the key itself only goes into the build.
 */
export function preparePrivateKey(args: ParsedArgs, proj: Pick<Project, "root" | "config">, kernelDir: string, options: { now?: Date } = {}): { key?: string; info: PrivateKeyInfo | { skipped: string }; commit?: () => void } {
	const rotate = flagBool(args, "rotate-private-key");
	if (!kernelReadsPrivateKey(kernelDir)) {
		const skipped = "this kernel doesn't read PrivateRecordKey (kernel 0.5.10+ does): not baked; reserved servers keep trusting their private/<id> records unchecked";
		if (rotate) throw new UsageError(`--rotate-private-key: ${skipped}`);
		warn(skipped);
		return { info: { skipped } };
	}
	const dryRun = flagBool(args, "dry-run");
	const path = privateKeyFilePath(proj.config.universeId, flagString(args, "private-record-key-file"));
	const { key, info: keyInfo, warnings, commit } = ensurePrivateRecordKey({ universeId: proj.config.universeId, path, projectRoot: proj.root, rotate: rotate && !dryRun, dryRun, now: options.now });
	for (const line of warnings) warn(line);
	const shown = displayPath(proj.root, path);
	if (dryRun && rotate && keyInfo.state === "reused") info(dim(`  private  --rotate-private-key: a real deploy makes a new key (dry run: the current one is shown)`));
	if (keyInfo.state === "reused") info(`  private  PrivateRecordKey ${keyInfo.fingerprint} (from ${shown}, made ${keyInfo.createdAt || "?"}) -> ServerStorage.${PRIVATE_SLOT.name}`);
	else if (keyInfo.state === "ephemeral") info(`  private  PrivateRecordKey ${keyInfo.fingerprint} (dry run: a throwaway key; a real deploy ${rotate ? "rotates" : "creates"} ${shown})`);
	else {
		info(`  private  PrivateRecordKey ${keyInfo.fingerprint} (${keyInfo.state === "rotated" ? "ROTATED" : "new"}: ${shown}, mode 600) -> ServerStorage.${PRIVATE_SLOT.name}`);
		warn(
			keyInfo.state === "rotated"
				? "publishing this rotates the private record key: reserved servers whose records were written with the old key boot the default branch (until a dev moves them again)"
				: `a NEW private record key was made. If this universe's place already has one (a kernel deploy from another machine), stop and copy that machine's ${shown} here instead: with a new key, reserved servers on other branches made before this deploy boot the default branch`,
		);
	}
	return { key, info: keyInfo, commit };
}

/**
 * Kernel 0.3.6: the backup build for the place. The prod head (the default branch's, else the newest prod-channel head)
 * whose payload this machine kept (`<state dir>/payloads/<artifactId>.rbxm`, written at upload), stamped with the
 * Backup* attributes into `.typetorch/backup.rbxm`. `skipped` says why there is none.
 */
export function prepareBackup(
	proj: Pick<Project, "root" | "config">,
	history: Pick<History, "heads">,
	options: { stateDir?: string; now?: Date } = {},
): { info?: BackupInfo; model?: string; source?: string; skipped?: string } {
	const head = backupHead(proj.config, history.heads);
	if (!head) return { skipped: "no prod-channel head is known on this machine (deploy prod first)" };
	const stateDir = options.stateDir ?? projectStateDir(proj as Project);
	const source = findKeptPayload(stateDir, head.artifactId);
	if (!source) {
		return { skipped: `the prod head ${head.artifactId} (#${head.seq}) has no kept payload in ${relative(proj.root, join(stateDir, PAYLOADS_DIR)).replace(/\\/g, "/") || PAYLOADS_DIR} (it was uploaded from another machine, or by a CLI before 0.3.6: deploy prod from here once)` };
	}
	const info: BackupInfo = { artifactId: head.artifactId, seq: head.seq, branch: head.branch, channel: "prod", at: (options.now ?? new Date()).toISOString() };
	try {
		const bytes = backupRbxm(new Uint8Array(readFileSync(source)), info);
		const model = join(proj.root, OUT_DIR, BACKUP_FILE);
		mkdirSync(join(proj.root, OUT_DIR), { recursive: true });
		writeFileSync(model, bytes);
		return { info, model, source };
	} catch (error) {
		if (error instanceof BackupError) return { skipped: `the kept payload of ${head.artifactId} can't be the backup: ${error.message}` };
		throw error;
	}
}

async function kernelDeploy(args: ParsedArgs) {
	const replacePlace = flagBool(args, "replace-place");
	if (replacePlace && flagBool(args, "patch")) throw new UsageError("--patch and --replace-place are two different modes; pick one");
	if (replacePlace) {
		for (const flag of ["install", "base", "engine", "place-file", "timeout"]) {
			if (args.flags[flag] !== undefined) throw new UsageError(`--${flag} belongs to patch mode, not --replace-place`);
		}
	}
	if (args.flags.version !== undefined) throw new UsageError("--version belongs to `kernel restore` (republish a place version)");
	const placeFile = flagString(args, "place-file");
	// The luau engine needs no place file; a place file is patched by the splice engine unless --engine lune says so.
	const engine = flagString(args, "engine") ?? (placeFile ? "splice" : "luau");
	if (engine !== "luau" && engine !== "splice" && engine !== "lune") throw new UsageError(`--engine must be "luau", "splice" or "lune", got "${engine}"`);
	if (engine === "luau" && placeFile) throw new UsageError("--place-file patches a local file (the splice or lune engine); the luau engine patches the place inside a Luau Execution task and needs no file");
	if (engine !== "luau" && args.flags.timeout !== undefined) throw new UsageError("--timeout is for the luau engine's tasks");
	const timeout = engine === "luau" ? taskTimeout(args) : TASK_TIMEOUT_MAX;
	const prepared = await prepareKernel(args);
	// The default branch's head (the kernel's DataStore heads, else the BootstrapHeads stamped now) before publishing.
	await checkDefaultBranch(args, prepared.proj, { backup: prepared.backup !== null, bootstrap: prepared.heads as Record<string, unknown> });
	if (replacePlace) return replacePlaceFlow(args, prepared);
	if (engine === "luau") return luauFlow(args, prepared, timeout);
	return patchFlow(args, prepared, engine, placeFile);
}

/** guardDefaultBranch with the head read now: the DataStore heads (deploy key), this machine's log, `bootstrap`. */
async function checkDefaultBranch(args: ParsedArgs, proj: Project, place: { backup: boolean; bootstrap?: Record<string, unknown> }): Promise<void> {
	const deployer = openCloud("deploy", true);
	const shared: SharedSeq | undefined = deployer ? await readSharedSeq(deployer, proj.config.universeId) : undefined;
	await guardDefaultBranch({
		config: proj.config,
		head: defaultBranchHead({ config: proj.config, shared, local: (await readHistory(proj)).heads, bootstrap: place.bootstrap }),
		backupBaked: place.backup,
		force: flagBool(args, "force"),
		dryRun: flagBool(args, "dry-run"),
		io: interaction(),
	});
}

/**
 * Kernel 0.3.6+ ("never an empty server"): a kernel whose default branch has no verified head, published without a
 * backup build, moves every player of the live game out after 15 s and kicks them after 3 bounces (cecot, 2026-10).
 * So: refuse unless a person says y (or --force). A dry run only warns; an unreadable DataStore only warns.
 */
export async function guardDefaultBranch(input: {
	config: Pick<Project["config"], "defaultBranch" | "branches">;
	head: HeadState;
	backupBaked: boolean;
	force: boolean;
	dryRun: boolean;
	io: Pick<Interaction, "interactive" | "confirm">;
}): Promise<void> {
	const { config, head } = input;
	if (input.backupBaked || head.state === "verified") return;
	const fix = `Deploy ${config.defaultBranch} first (${deployDefaultHint(config)}): servers without the kernel ignore it`;
	if (head.state === "unknown") {
		warn(`can't tell whether ${config.defaultBranch} has a verified head (${head.detail}) and no backup build is baked: if it was never deployed, ${nothingToRunReason(config.defaultBranch)}. ${fix}`);
		return;
	}
	const reason = `${nothingToRunReason(config.defaultBranch)} (${head.detail}; the place keeps any older backup it has: \`typetorch doctor\` shows it)`;
	if (input.dryRun) {
		warn(`a real deploy would ask first: ${reason}. ${fix}`);
		return;
	}
	if (input.force) {
		warn(`${reason} (--force)`);
		return;
	}
	if (!input.io.interactive) throw new KernelCheckError(`refusing to publish the kernel: ${reason}. ${fix}, or pass --force`);
	warn(reason);
	if (!(await input.io.confirm(`Publish the kernel anyway? Live players are moved out and kicked until ${config.defaultBranch} is deployed`))) {
		throw new KernelCheckError(`not published. ${fix}`);
	}
}

/**
 * Step 4, patch mode with the luau engine (kernel-luau.ts): build the kernel slots `.rbxm`, read it back with the
 * CLI's own reader, then the check task, y/N, the save task and the verify task.
 */
async function luauFlow(args: ParsedArgs, prepared: PreparedKernel, timeoutSeconds: number) {
	const { proj, kernelDir, identity, signing, heads, watch, where } = prepared;
	const { placeId, universeId } = proj.config;
	const outDir = join(proj.root, OUT_DIR);
	const layout = kernelLayout(prepared.stamped, { loadstring: flagBool(args, "loadstring") });
	if (layout.slots.length === 0) throw new KernelCheckError(`${join(kernelDir, "place.project.json")} declares no TypeTorch* slot under a service; nothing to patch`);
	const { settings, unusable } = settingValues(prepared.stamped, layout.serviceProps);
	if (unusable.length) throw new KernelCheckError(`the kernel project sets ${unusable.join(", ")} to a value the luau engine can't apply (it applies booleans, numbers and strings)`);
	info(`  slots    ${layout.slots.map((s) => `${s.service}.${s.name}`).join(", ")}${settings.length ? `  settings ${settings.map((s) => `${s.service}.${s.prop} = ${s.value}`).join(", ")}` : ""}`);

	// The kernel slots alone, as an .rbxm (one Folder, a Folder per service, the slots).
	const { bytes: slotsBytes, read: cli } = await watch.stage("slots", () => buildSlotsRbxm(proj, slotsProject(prepared.stamped, layout.slots), layout.slots, IDENTITY_SLOT, SLOTS_FILE));
	if (cli.identity.KernelHash !== identity.hash) throw new KernelCheckError(`${SLOTS_FILE} carries KernelHash ${String(cli.identity.KernelHash)}, the kernel is ${identity.hash}`);
	info(`  input    ${formatSeconds(watch.timings.slots)}  ${SLOTS_FILE}  ${formatBytes(slotsBytes.length)}  ${cli.slots.map((s) => `${s.slot} ${s.instances} (${s.scripts} scripts)`).join(", ")}`);

	mkdirSync(join(outDir, PATCH_DIR), { recursive: true });
	const reportPath = join(outDir, PATCH_DIR, `${placeId}-kernel-${identity.version}-luau.json`);
	const done: Record<string, unknown>[] = [];
	await luauDeploy(
		{
			universeId,
			placeId,
			where,
			kernel: { version: identity.version, hash: identity.hash, commit: identity.commit, dirty: identity.dirty, api: identity.api },
			slots: layout.slots,
			settings,
			identitySlot: IDENTITY_SLOT,
			slotsBytes,
			slotsFile: SLOTS_FILE,
			cliSlots: cli.slots,
			baseFlag: flagString(args, "base"),
			install: flagBool(args, "install"),
			dryRun: flagBool(args, "dry-run"),
			yes: flagBool(args, "yes"),
			timeoutSeconds,
			blockers: signing.problems,
			beforeSave: prepared.commitPrivateKey,
			reportPath,
			reportDisplay: displayPath(proj.root, reportPath),
			logFields: {
				kernelTag: identity.tag,
				kernelSource: identity.source,
				kernelDirty: identity.dirty,
				keyAssetId: proj.config.keyAssetId ?? null,
				fallbackPublicKey: proj.config.fallbackPublicKey ?? null,
				bootstrapHeads: heads,
				backupBuild: prepared.backup,
				privateRecordKey: prepared.privateKey,
				loadstring: flagBool(args, "loadstring"),
				by: gitInfo(proj.root).userName,
			},
			assets: hotAssetsInput(proj),
		},
		luauDepsKeeping(proj, done),
	);
	for (const entry of done) await announceKernel(proj, entry);
	const published = done.find((entry) => entry.event === "kernel-published");
	await afterPublish(args, proj, identity.version, typeof published?.placeVersionAfter === "number" ? published.placeVersionAfter : null);
}

/** Step 4, patch mode (the default). */
async function patchFlow(args: ParsedArgs, prepared: PreparedKernel, engine: "splice" | "lune", placeFile: string | undefined) {
	const { proj, kernelDir, identity, signing, heads, watch, where } = prepared;
	const dryRun = flagBool(args, "dry-run");
	const yes = flagBool(args, "yes");
	const install = flagBool(args, "install");
	const baseFlag = flagString(args, "base");
	const { placeId, universeId } = proj.config;
	const outDir = join(proj.root, OUT_DIR);
	const layout = kernelLayout(prepared.stamped, { loadstring: flagBool(args, "loadstring") });
	if (layout.slots.length === 0) throw new KernelCheckError(`${join(kernelDir, "place.project.json")} declares no TypeTorch* slot under a service; nothing to patch`);
	info(`  slots    ${layout.slots.map((s) => `${s.service}.${s.name}`).join(", ")}${layout.serviceProps.length ? `  settings ${layout.serviceProps.map((p) => `${p.service}.${p.prop}`).join(", ")}` : ""}`);

	// The base place: downloaded (and backed up), or a local file.
	let oc: OpenCloud | undefined;
	let original: Uint8Array;
	let originalPath: string;
	let backup: string | undefined;
	// newest: the place's newest version when the base was chosen; the publish refuses if the place moved past it.
	let base: { version?: number; newest?: number; published?: boolean; skipped: number[]; source: string; bytes: number; seconds?: number };
	if (placeFile) {
		if (baseFlag !== undefined && !/^\d+$/.test(baseFlag)) throw new UsageError("with --place-file, --base is the version number the file was taken from");
		originalPath = resolve(process.cwd(), placeFile);
		if (!existsSync(originalPath)) throw new UsageError(`--place-file ${placeFile} does not exist`);
		original = new Uint8Array(readFileSync(originalPath));
		const claimed = baseFlag === undefined ? undefined : Number(baseFlag);
		base = { version: claimed, newest: claimed, skipped: [], source: `local file ${displayPath(proj.root, originalPath)}`, bytes: original.length };
	} else {
		oc = openCloud("place")!;
		let versions;
		try {
			versions = await watch.stage("versions", () => oc!.placeVersions(placeId, 1));
		} catch (error) {
			if (error instanceof ApiError && error.isScopeError) throw new KernelCheckError(`listing the place's versions needs asset:read on the place key: ${error.message}`);
			throw error;
		}
		const choice = chooseBase(versions, baseFlag);
		if (!choice.ok) throw new KernelCheckError(choice.reason);
		let download;
		try {
			download = await watch.stage("download", () => oc!.downloadPlace(placeId, choice.version));
		} catch (error) {
			if (error instanceof ApiError && error.isScopeError) throw new KernelCheckError(`${DOWNLOAD_SCOPE_HINT} (${error.status} from the Asset Delivery API)`);
			throw error;
		}
		original = download.bytes;
		mkdirSync(join(outDir, BACKUP_DIR), { recursive: true });
		originalPath = join(outDir, BACKUP_DIR, `${placeId}-v${choice.version}.rbxl`);
		if (!existsSync(originalPath) || sha256Hex(new Uint8Array(readFileSync(originalPath))) !== sha256Hex(original)) writeFileSync(originalPath, original);
		backup = displayPath(proj.root, originalPath);
		base = { version: choice.version, newest: versions[0].version, published: choice.published, skipped: choice.skipped, source: "downloaded", bytes: original.length, seconds: download.seconds };
	}
	if (new TextDecoder().decode(original.subarray(0, 8)) !== PLACE_MAGIC) {
		throw new KernelCheckError(`the base place is not a binary place file (.rbxl)${original.subarray(0, 7).every((b, i) => b === "<roblox".charCodeAt(i)) ? ": it is XML (.rbxlx); save it as .rbxl" : ""}`);
	}
	let parsed: PlaceFile;
	try {
		parsed = new PlaceFile(original);
	} catch (error) {
		if (error instanceof PlacePatchError || error instanceof RbxmError) throw new KernelCheckError(`the base place can't be read: ${error.message}`);
		throw error;
	}
	const before = summarizePlace(parsed, layout.slots);
	const hasKernel = before.slots.some((s) => s.copies > 0);

	// Patch.
	mkdirSync(join(outDir, PATCH_DIR), { recursive: true });
	const stem = `${placeId}-v${base.version ?? "local"}-kernel-${identity.version}${engine === "lune" ? "-lune" : ""}`;
	const patchedPath = join(outDir, PATCH_DIR, `${stem}.rbxl`);
	const specPath = join(outDir, PATCH_DIR, `${stem}.spec.json`);
	writeFileSync(specPath, JSON.stringify({ slots: layout.slots, settings: layout.serviceProps }));
	const kernelBuildPath = join(proj.root, PLACE_FILE);
	const lune = luneBinary();
	const script = writeLuneScript(outDir);
	let patched: Uint8Array;
	let report: PatchReport | undefined;
	let lunePatch: { removed: number; added: number } | undefined;
	try {
		if (engine === "splice") {
			const result = await watch.stage("patch", async () => patchPlace({ original, kernel: prepared.bytes, slots: layout.slots, serviceProps: layout.serviceProps, seed: identity.hash }));
			patched = result.bytes;
			report = result.report;
			writeFileSync(patchedPath, patched);
		} else {
			lunePatch = await watch.stage("patch", () => runLunePatch(lune, kernelDir, script, { original: originalPath, kernel: kernelBuildPath, spec: specPath, out: patchedPath }));
			patched = new Uint8Array(readFileSync(patchedPath));
		}
	} catch (error) {
		if (error instanceof PlacePatchError) throw new KernelCheckError(`the splice engine can't patch this place: ${error.message}\n  --engine lune re-encodes the whole place through rbx-dom instead (it migrates some properties; see \`typetorch help kernel\`)`);
		if (error instanceof LunePatchError) throw new KernelCheckError(error.message);
		throw error;
	}

	// Verify twice: the CLI's own binary reader, then Lune (rbx-dom).
	const ts = verifyPatch(original, patched, prepared.bytes, layout.slots);
	let luneResult: LuneVerification;
	try {
		luneResult = await watch.stage("verify", () => runLuneVerify(lune, kernelDir, script, { original: originalPath, patched: patchedPath, kernel: kernelBuildPath, spec: specPath, out: join(outDir, PATCH_DIR, `${stem}.lune.json`) }));
	} catch (error) {
		if (error instanceof LunePatchError) throw new KernelCheckError(error.message);
		throw error;
	}
	// The lune engine re-encodes everything: its property migrations are expected (shown), anything else is a failure.
	const tsProblems = engine === "lune" ? ts.problems.filter((p) => !p.startsWith("properties lost")) : ts.problems;
	const problems = [...tsProblems.map((p) => `binary check: ${p}`), ...luneResult.problems.map((p) => `Lune check: ${p}`)];
	// References re-pointed by path keep their target's full name; only the cleared ones may change (to nil).
	if (report && luneResult.references.length !== report.references.cleared.length) {
		problems.push(`Lune check: ${luneResult.references.length} reference(s) outside the slots point elsewhere, the patch cleared ${report.references.cleared.length}: ${luneResult.references.slice(0, 5).join("; ")}`);
	}
	const firstInstall = !hasKernel;

	const output = { path: displayPath(proj.root, patchedPath), bytes: patched.length, sha256: sha256Hex(patched) };
	const record = {
		universeId,
		placeId,
		mode: "patch",
		engine,
		base,
		backup,
		firstInstall,
		oldKernel: before.kernel,
		kernel: identity,
		slots: layout.slots,
		settings: layout.serviceProps,
		report,
		lunePatch,
		verification: { ok: problems.length === 0, problems, binary: ts, lune: luneResult },
		output,
		bootstrapHeads: heads,
		backupBuild: prepared.backup,
		privateRecordKey: prepared.privateKey,
	};
	writeFileSync(join(outDir, PATCH_DIR, `${stem}.json`), JSON.stringify(record, null, "\t"));
	if (!isJson()) {
		info("");
		for (const line of summaryLines({ where, base, backup, before, engine, report, lunePatch, newKernel: { version: identity.version, hash: identity.hash, commit: identity.commit }, ts, lune: luneResult, output })) info(`  ${line}`);
		if (report?.filled.length) info(dim(`  filled   ${report.filled.length} value(s) the kernel build doesn't set (UniqueId, SourceAssetId, Tags...): see ${output.path.replace(/\.rbxl$/, ".json")}`));
		// A property only the kernel build has is now written explicitly (zero) for the game's own instances too.
		for (const line of report?.filled.filter((f) => f.includes("existing instance")) ?? []) warn(`game instances get an explicit default: ${line}`);
		info("");
	}
	if (problems.length > 0) {
		throw new KernelCheckError(`the patched place failed verification (nothing published; files in ${relative(proj.root, join(outDir, PATCH_DIR))}):\n  - ${problems.slice(0, 15).join("\n  - ")}`);
	}
	if (firstInstall && !install) {
		const text = `place ${placeId}${base.version !== undefined ? ` v${base.version}` : ""} has no TypeTorch kernel yet (none of ${layout.slots.map((s) => `${s.service}.${s.name}`).join(", ")}): a first install adds them; check the summary, then run again with --install`;
		if (!dryRun) throw new UsageError(text);
		warn(text);
	}
	if (hasKernel && before.slots.some((s) => s.copies === 0)) warn(`the place has only part of the kernel (${before.slots.filter((s) => s.copies > 0).map((s) => s.slot).join(", ")}); the patch adds the missing slots`);
	if (dryRun) {
		if (isJson()) return emitJson({ dryRun: true, ...record });
		info(bold(`dry run: kernel ${identity.version} patched into ${base.version !== undefined ? `v${base.version}` : "the local place file"}; nothing published`));
		info(dim(`  patched place: ${output.path} (sha256 ${output.sha256.slice(0, 16)}), report next to it`));
		info(dim(`  publish: typetorch kernel deploy${placeFile ? ` --place-file ${displayPath(proj.root, originalPath)}${base.version !== undefined ? ` --base ${base.version}` : " --base <version>"}` : base.version !== undefined && baseFlag ? ` --base ${baseFlag}` : ""}${firstInstall ? " --install" : ""} (patches again and asks y/N), or publish this exact file: typetorch kernel restore ${output.path}`));
		return;
	}
	if (signing.problems.length > 0) {
		throw new KernelCheckError(`refusing to publish a kernel that can't verify prod deploys:\n  - ${signing.problems.join("\n  - ")}`);
	}
	if (base.version === undefined) {
		throw new UsageError("--place-file needs --base <version> to publish: the version the file was taken from, so the deploy can check that nobody published since");
	}
	if (!yes) {
		const io = interaction();
		if (!io.interactive) throw new UsageError(`refusing to publish without --yes (no interactive terminal to ask); check the summary above, then run again with --yes`);
		if (!(await io.confirm(`Publish the patched place as the new live version of place ${placeId}?`))) {
			info("not published");
			return;
		}
	}
	oc ??= openCloud("place")!;
	let latest: number;
	try {
		latest = await oc.latestPlaceVersion(placeId);
	} catch (error) {
		throw new KernelCheckError(`can't read the place's current version (asset:read on the place key), so the deploy can't check that nobody published since v${base.version}: ${(error as Error).message}`);
	}
	if (latest !== base.newest) {
		throw new KernelCheckError(`the place changed since the patch was made (newest version then v${base.newest}, now v${latest}); nothing published. Run the deploy again to patch the new version`);
	}
	prepared.commitPrivateKey?.();
	await publishPatched({ args, proj, identity, heads, watch, where, bytes: patched, base: base.version, extra: { mode: "patch", engine, backup, backupBuild: prepared.backup, privateRecordKey: prepared.privateKey, firstInstall, patchedSha256: output.sha256, patchedFile: output.path, oldKernelVersion: before.kernel.version ?? null } });
	if (backup) info(dim(`  restore the previous version: typetorch kernel restore ${backup}`));
}

/** Publishes a patched place, with the kernel-deploys.jsonl records around it. */
async function publishPatched(input: {
	args: ParsedArgs;
	proj: Project;
	identity: KernelIdentity;
	heads: Record<string, BootstrapHead>;
	watch: Stopwatch;
	where: string;
	bytes: Uint8Array;
	base: number;
	extra: Record<string, unknown>;
}) {
	const { proj, identity, watch, where } = input;
	const oc = openCloud("place")!;
	const stateDir = projectStateDir(proj);
	const record = {
		universeId: proj.config.universeId,
		placeId: proj.config.placeId,
		...input.extra,
		kernelVersion: identity.version,
		kernelApi: identity.api,
		kernelHash: identity.hash,
		kernelCommit: identity.commit,
		kernelDirty: identity.dirty,
		kernelTag: identity.tag,
		kernelSource: identity.source,
		keyAssetId: proj.config.keyAssetId ?? null,
		fallbackPublicKey: proj.config.fallbackPublicKey ?? null,
		bootstrapHeads: input.heads,
		placeVersionBefore: input.base,
		by: gitInfo(proj.root).userName,
	};
	logKernel(stateDir, { event: "kernel-publishing", ...record });
	let response: any;
	try {
		response = await watch.stage("publish", () => oc.publishPlace(proj.config.universeId, proj.config.placeId, input.bytes));
	} catch (error) {
		logKernel(stateDir, { event: "kernel-failed", ...record, error: (error as Error).message.slice(0, 500) });
		if (error instanceof ApiError && error.status === 409) {
			throw new KernelCheckError(`the place didn't take the publish (409): an active Team Create session blocks it. Ask everyone to close the place in Studio, then run again (nothing was published): ${error.message}`);
		}
		throw error;
	}
	const after = typeof response?.versionNumber === "number" ? response.versionNumber : null;
	const timings = watch.total();
	logKernel(stateDir, { event: "kernel-published", ...record, placeVersionAfter: after, timings });
	await announceKernel(proj, { ...record, placeVersionAfter: after });
	if (isJson()) return emitJson({ ...record, placeVersionAfter: after, timings, softShutdown: await afterPublish(input.args, proj, identity.version, after) });
	info(`  publish  ${formatSeconds(timings.publish)}  place version ${input.base} -> ${after ?? "?"}`);
	info(bold(`published kernel ${identity.version} (hash ${identity.hash.slice(0, 16)}) into ${where}; servers run it after they restart`));
	await afterPublish(input.args, proj, identity.version, after);
	fileAssetsNote(proj, after);
	info(dim(`  recorded in ${join(stateDir, KERNEL_LOG)}`));
}

/** Step 4, --replace-place: the whole kernel place (template/test place only). */
async function replacePlaceFlow(args: ParsedArgs, prepared: PreparedKernel) {
	const { proj, kernelDir, identity, signing, heads, bytes, watch, where } = prepared;
	const dryRun = flagBool(args, "dry-run");
	const yes = flagBool(args, "yes");
	const summary = {
		kernelDir,
		kernel: identity,
		file: PLACE_FILE,
		bytes: bytes.length,
		universeId: proj.config.universeId,
		placeId: proj.config.placeId,
		keyAssetId: proj.config.keyAssetId ?? null,
		fallbackPublicKey: proj.config.fallbackPublicKey ?? null,
		bootstrapHeads: heads,
		backupBuild: prepared.backup,
		privateRecordKey: prepared.privateKey,
	};
	warn(`--replace-place REPLACES THE WHOLE PLACE (${where}) with the kernel place: every Studio/Team Create edit (maps, UI, builders' work) is wiped from the live version. It stays in the place's version history. Real games: use the default patch mode.`);
	if (dryRun) {
		if (isJson()) return emitJson({ dryRun: true, mode: "replace-place", ...summary });
		info(bold(`dry run: would publish ${PLACE_FILE} to ${where}, replacing the place`));
		return;
	}
	if (!yes) {
		throw new UsageError(`refusing to publish without --yes (this replaces the whole place at ${where}); check the output above, then run again with --yes`);
	}
	if (signing.problems.length > 0) {
		throw new KernelCheckError(`refusing to publish a kernel that can't verify prod deploys:\n  - ${signing.problems.join("\n  - ")}`);
	}

	const oc = openCloud("place")!;
	const stateDir = projectStateDir(proj);
	let before: number | undefined;
	let beforeError: string | undefined;
	try {
		before = await oc.latestPlaceVersion(proj.config.placeId);
	} catch (error) {
		beforeError = (error as Error).message;
		warn(`could not read the place's current version (the place key needs asset:read): ${beforeError}`);
	}
	const by = gitInfo(proj.root).userName;
	const record = {
		universeId: proj.config.universeId,
		placeId: proj.config.placeId,
		mode: "replace-place",
		kernelVersion: identity.version,
		kernelApi: identity.api,
		kernelHash: identity.hash,
		kernelCommit: identity.commit,
		kernelDirty: identity.dirty,
		kernelTag: identity.tag,
		kernelSource: identity.source,
		keyAssetId: proj.config.keyAssetId ?? null,
		fallbackPublicKey: proj.config.fallbackPublicKey ?? null,
		bootstrapHeads: heads,
		backupBuild: prepared.backup,
		privateRecordKey: prepared.privateKey,
		placeVersionBefore: before ?? null,
		...(beforeError ? { placeVersionBeforeError: beforeError.slice(0, 300) } : {}),
		by,
	};
	prepared.commitPrivateKey?.();
	logKernel(stateDir, { event: "kernel-publishing", ...record });
	let response: any;
	try {
		response = await watch.stage("publish", () => oc.publishPlace(proj.config.universeId, proj.config.placeId, bytes));
	} catch (error) {
		logKernel(stateDir, { event: "kernel-failed", ...record, error: (error as Error).message.slice(0, 500) });
		throw error;
	}
	const after = typeof response?.versionNumber === "number" ? response.versionNumber : null;
	logKernel(stateDir, { event: "kernel-published", ...record, placeVersionAfter: after, timings: watch.total() });
	await announceKernel(proj, { ...record, placeVersionAfter: after });
	const timings = watch.total();
	if (isJson()) return emitJson({ ...summary, placeVersionBefore: before ?? null, placeVersionAfter: after, timings, softShutdown: await afterPublish(args, proj, identity.version, after) });
	info(`  publish  ${formatSeconds(timings.publish)}  place version ${before ?? "?"} -> ${after ?? "?"}`);
	info(bold(`published kernel ${identity.version} (hash ${identity.hash.slice(0, 16)}) to ${where}; servers run it after they restart`));
	await afterPublish(args, proj, identity.version, after);
	fileAssetsNote(proj, after);
	info(dim(`  recorded in ${join(stateDir, KERNEL_LOG)}; revert from the place's version history in Creator Hub if needed`));
}

/** A restored version's kernel identity (the restore check task) says it has the kernel. */
export function restoredKernel(identity: Record<string, unknown>): boolean {
	return identity.KernelVersion !== undefined || identity.KernelHash !== undefined || identity.constantsVersion !== undefined;
}

/** The default slots, for describing a place file outside a deploy (restore). */
export const DEFAULT_SLOTS: SlotRef[] = [
	{ service: "ServerScriptService", name: "TypeTorchKernel" },
	{ service: "ReplicatedStorage", name: "TypeTorchKernelShared" },
	{ service: "ReplicatedFirst", name: "TypeTorchKernelClient" },
];

/** `<placeId>-v<n>` at the start of a backup's or patched file's name. */
export function placeFileName(name: string): { placeId: number; version: number } | undefined {
	const match = /^(\d+)-v(\d+)\b/.exec(name);
	return match ? { placeId: Number(match[1]), version: Number(match[2]) } : undefined;
}

/**
 * `typetorch kernel restore <file>`: publishes a place file as the new live version: a backup from
 * .typetorch/place-backups/ (undo a kernel deploy), or a dry run's patched file from .typetorch/place-patches/.
 */
async function kernelRestore(args: ParsedArgs) {
	const versionFlag = flagString(args, "version");
	if (versionFlag !== undefined) {
		if (args.positionals.length > 1) throw new UsageError("kernel restore takes a place file OR --version <n>, not both");
		if (!/^\d+$/.test(versionFlag) || Number(versionFlag) < 1) throw new UsageError(`--version must be a place version number, got "${versionFlag}"`);
		const proj = project(args);
		const done: Record<string, unknown>[] = [];
		await luauRestore(
			{
				universeId: proj.config.universeId,
				placeId: proj.config.placeId,
				where: `universe ${proj.config.universeId}, place ${proj.config.placeId}`,
				version: Number(versionFlag),
				identitySlot: IDENTITY_SLOT,
				dryRun: flagBool(args, "dry-run"),
				yes: flagBool(args, "yes"),
				timeoutSeconds: taskTimeout(args),
				// A version with the kernel and no backup, while the default branch has nothing: the same guard as a deploy.
				guard: (identity) => (restoredKernel(identity) ? checkDefaultBranch(args, proj, { backup: identity.BackupArtifactId !== undefined }) : Promise.resolve()),
				assets: hotAssetsInput(proj),
			},
			luauDepsKeeping(proj, done),
		);
		for (const entry of done) await announceKernel(proj, entry);
		return;
	}
	const file = args.positionals[1];
	if (!file || args.positionals.length > 2) throw new UsageError("usage: typetorch kernel restore <file.rbxl> | --version <n> [--dry-run] [--yes]");
	const proj = project(args);
	const path = resolve(process.cwd(), file);
	if (!existsSync(path)) throw new UsageError(`${file} does not exist`);
	const bytes = new Uint8Array(readFileSync(path));
	if (new TextDecoder().decode(bytes.subarray(0, 8)) !== PLACE_MAGIC) throw new KernelCheckError(`${file} is not a binary place file (.rbxl)`);
	let summary;
	try {
		summary = summarizePlace(new PlaceFile(bytes), [...DEFAULT_SLOTS, BACKUP_SLOT]);
	} catch (error) {
		throw new KernelCheckError(`${file} can't be read as a place: ${(error as Error).message}`);
	}
	const { placeId, universeId } = proj.config;
	const named = placeFileName(basename(path));
	if (named && named.placeId !== placeId) {
		throw new KernelCheckError(`${basename(path)} is a file of place ${named.placeId}, but typetorch.json is place ${placeId}`);
	}
	const where = `universe ${universeId}, place ${placeId}`;
	const sha = sha256Hex(bytes);
	const kernel = summary.kernel.version ? `kernel ${summary.kernel.version}${summary.kernel.commit ? ` @ ${summary.kernel.commit}` : ""}` : "no TypeTorch kernel";
	info(`  file     ${displayPath(proj.root, path)}  ${formatBytes(bytes.length)}  sha256 ${sha.slice(0, 16)}${named ? `  (taken from v${named.version})` : ""}`);
	info(`  content  ${summary.instances} instances in ${summary.services} services, ${kernel}`);
	const dryRun = flagBool(args, "dry-run");
	// A dry run works without a key (it only can't show the current version); a publish needs one.
	const oc = openCloud("place", dryRun);
	let latest: number | undefined;
	if (!oc) warn("no place key: the place's current version isn't shown");
	else {
		try {
			latest = await oc.latestPlaceVersion(placeId);
			info(`  place    ${where}, now at v${latest}`);
		} catch (error) {
			warn(`could not read the place's current version (asset:read): ${(error as Error).message}`);
		}
	}
	if (summary.kernel.version) await checkDefaultBranch(args, proj, { backup: (summary.slots.find((slot) => slot.slot === `${BACKUP_SLOT.service}.${BACKUP_SLOT.name}`)?.copies ?? 0) > 0 });
	const since = named && latest !== undefined && latest > named.version ? ` (versions v${named.version + 1}..v${latest} were saved after the version this file comes from)` : "";
	warn(`this publishes ${basename(path)} as the new live version of place ${placeId}: everything published after it (Studio work, other kernel deploys) leaves the live place (it stays in version history)${since}`);
	if (dryRun || !oc) {
		if (isJson()) return emitJson({ dryRun: true, file: path, bytes: bytes.length, sha256: sha, placeId, latest: latest ?? null, kernel: summary.kernel });
		info(bold("dry run: nothing published"));
		return;
	}
	if (!flagBool(args, "yes")) {
		const io = interaction();
		if (!io.interactive) throw new UsageError("refusing to publish without --yes (no interactive terminal to ask)");
		if (!(await io.confirm(`Publish ${basename(path)} as the new live version of place ${placeId}?`))) {
			info("not published");
			return;
		}
	}
	const stateDir = projectStateDir(proj);
	const record = { universeId, placeId, mode: "restore", file: displayPath(proj.root, path), sha256: sha, fileKernel: summary.kernel.version ?? null, placeVersionBefore: latest ?? null, by: gitInfo(proj.root).userName };
	logKernel(stateDir, { event: "kernel-restoring", ...record });
	let response: any;
	const watch = new Stopwatch();
	try {
		response = await watch.stage("publish", () => oc.publishPlace(universeId, placeId, bytes));
	} catch (error) {
		logKernel(stateDir, { event: "kernel-restore-failed", ...record, error: (error as Error).message.slice(0, 500) });
		throw error;
	}
	const after = typeof response?.versionNumber === "number" ? response.versionNumber : null;
	logKernel(stateDir, { event: "kernel-restored", ...record, placeVersionAfter: after });
	await announceKernel(proj, { ...record, placeVersionAfter: after });
	if (isJson()) return emitJson({ ...record, placeVersionAfter: after });
	info(`  publish  ${formatSeconds(watch.timings.publish)}  place version ${latest ?? "?"} -> ${after ?? "?"}`);
	info(bold(`published ${basename(path)} to ${where}; servers run it after they restart`));
	fileAssetsNote(proj, after);
}

// SOFT SHUTDOWN (kernel 0.5.14+; softshutdown.ts) ------------------------------------------------------------------------

/**
 * After a successful kernel publish: the soft shutdown question (y/N at a terminal, default no) or `--soft-shutdown`.
 * Never throws for a refusal: the publish already happened, so a failure here is a warning with the command to retry.
 */
async function afterPublish(args: ParsedArgs, proj: Project, kernelVersion: string, placeVersion: number | null): Promise<{ sent: boolean; why: string; n?: string; placeVersion?: number }> {
	const io = interaction();
	const flag = flagBool(args, "soft-shutdown");
	const decision = await deploySoftDecision({
		flag,
		dryRun: flagBool(args, "dry-run"),
		kernelVersion,
		published: placeVersion !== null,
		io,
		json: isJson(),
		devServer: resolveProposer(undefined, io.interactive).name.startsWith("dev-server"),
	});
	if (!decision.send) {
		if (flag || !isJson()) info(dim(`  soft shutdown: not sent (${decision.why})`));
		return { sent: false, why: decision.why };
	}
	try {
		const order = await sendOrder(args, proj, placeVersion!, decision.why, kernelVersion);
		return { sent: true, why: decision.why, n: order.n, placeVersion: placeVersion! };
	} catch (error) {
		warn(`soft shutdown NOT sent: ${(error as Error).message}. Old servers run until they close; retry: typetorch kernel soft-shutdown --place-version ${placeVersion}`);
		return { sent: false, why: (error as Error).message };
	}
}

/** Signs (both keys) and publishes the order; prints what the fleet API says will happen. */
export interface SoftShutdownDeps {
	io?: Interaction;
	/** The deploy key's client (MessagingService publish). */
	oc?: Pick<OpenCloud, "publishMessage">;
	fleet?: FleetClient;
	now?: () => number;
}

async function sendOrder(args: ParsedArgs, proj: Project, placeVersion: number, reason: string, kernelVersion?: string, deps: SoftShutdownDeps = {}) {
	const by = pinBy(proj, flagString(args, "by"));
	const signer = loadSigner(proj, signingKeyPaths(proj, args));
	const oc = deps.oc ?? openCloud("deploy")!;
	const fleet = deps.fleet ? { client: deps.fleet } : fleetFor(proj);
	const picture = await readFleetPicture(fleet.client, kernelVersion ?? SOFT_SHUTDOWN_KERNEL);
	const order = await sendSoftShutdown({ universeId: proj.config.universeId, placeId: proj.config.placeId, placeVersion, by, signer, stateDir: projectStateDir(proj), reason, kernelVersion }, { publish: (u, topic, text) => oc.publishMessage(u, topic, text), now: deps.now });
	if (!isJson()) {
		info(bold(`  soft shutdown sent (${reason}): public servers below place version ${placeVersion} move their players into new public servers`));
		info(`    order ${order.n} by ${by}, signed (sig + sigF), on TypeTorch/deploy; servers act within ${SOFT_MAX_AGE_MS / 1000} s of now`);
		if (picture) for (const line of describePicture(picture)) info(`    ${line}`);
		else info(dim(`    fleet API not configured: ${"missing" in fleet ? fleet.missing : "no answer"} (servers report progress in their heartbeats as ss)`));
		info(dim("    progress: typetorch servers (old servers disappear as they empty); alerts: typetorch alerts (soft_shutdown_partial)"));
	}
	return order;
}

/** `typetorch kernel soft-shutdown [--place-version <n>] [--dry-run] [--yes] [--by <userId>]`. */
export async function kernelSoftShutdown(args: ParsedArgs, deps: SoftShutdownDeps = {}) {
	const proj = project(args);
	const stateDir = projectStateDir(proj);
	const last = lastKernelPublish(stateDir);
	const flagged = flagString(args, "place-version");
	if (flagged !== undefined && (!/^\d+$/.test(flagged) || Number(flagged) < 1)) throw new UsageError(`--place-version must be a place version number, got "${flagged}"`);
	const placeVersion = flagged !== undefined ? Number(flagged) : last?.placeVersion;
	if (placeVersion === undefined) throw new UsageError("which place version must servers reach? pass --place-version <n> (no kernel deploy is recorded in this state dir)");
	const kernelVersion = flagged !== undefined && last?.placeVersion !== placeVersion ? undefined : last?.kernelVersion;
	if (kernelVersion && versionBelow(kernelVersion, SOFT_SHUTDOWN_KERNEL)) {
		throw new UsageError(`place version ${placeVersion} carries kernel ${kernelVersion}: the lobby and the restore need kernel ${SOFT_SHUTDOWN_KERNEL}+ there (typetorch kernel deploy first)`);
	}
	if (!kernelVersion) warn(`the kernel in place version ${placeVersion} isn't recorded here: it must be ${SOFT_SHUTDOWN_KERNEL}+ (players land in its lobby and need it to move on)`);
	const by = pinBy(proj, flagString(args, "by"));
	if (flagBool(args, "dry-run")) {
		const order = { ...softOrder({ pl: proj.config.placeId, pv: placeVersion, by, t: Date.now(), n: newNonce() }), sig: SIGNATURE_PLACEHOLDER, sigF: SIGNATURE_PLACEHOLDER };
		const picture = await readFleetPicture(deps.fleet ?? fleetFor(proj).client, kernelVersion ?? SOFT_SHUTDOWN_KERNEL);
		if (isJson()) return emitJson({ dryRun: true, placeVersion, kernelVersion: kernelVersion ?? null, by, topic: "TypeTorch/deploy", order, fleet: picture ?? null });
		info(bold(`dry run: would ask public servers below place version ${placeVersion} to move their players into new public servers`));
		info(`  message   TypeTorch/deploy ${JSON.stringify(order)}`);
		if (picture) for (const line of describePicture(picture)) info(`  ${line}`);
		return;
	}
	const io = deps.io ?? interaction();
	const proposer = resolveProposer(undefined, io.interactive);
	if (proposer.name.startsWith("dev-server")) throw new Error("the dev-server never sends a soft shutdown");
	if (io.interactive && !flagBool(args, "yes")) {
		info(bold(`soft shutdown: public servers below place version ${placeVersion} move their players (a 10 s notice, then a few seconds in a lobby, then new public servers with their session)`));
		if (!(await io.confirm("Send the soft shutdown order?"))) {
			info("not sent");
			return;
		}
	} else if (!flagBool(args, "yes")) {
		throw new UsageError("a soft shutdown moves live players: answer y/N at a terminal, or pass --yes");
	}
	const order = await sendOrder(args, proj, placeVersion, io.interactive && !flagBool(args, "yes") ? "you answered y" : "--yes", kernelVersion, deps);
	if (isJson()) emitJson({ sent: true, placeVersion, by, n: order.n, t: order.t });
}
