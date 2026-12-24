/**
 * `typetorch assets rollback`: pin hot assets back to an older version.
 *
 * Servers never load a hot asset's "latest" version: the lockfile (stamped on every payload as the Assets attribute)
 * pins each key's assetVersionId and the framework calls `InsertService:LoadAssetVersion(ver)`. So a rollback is a
 * lockfile change, and a deploy rollback already brings back older assets with the older payload. Roblox's
 * `POST /assets/v1/assets/{id}/versions:rollback` (Beta) only moves the asset's latest version, which nothing
 * TypeTorch serves reads; its one use here is to learn an old version's assetVersionId when no lockfile in git
 * history recorded it (Open Cloud has no lookup from a version number to an assetVersionId, and Luau's
 * GetLatestAssetVersionAsync only answers for the latest version).
 *
 * Sources, in order: `--ref <git rev>` (the lockfile at that commit), `--to <n>` found in the lockfile's git history
 * (or the current lockfile), `--to <n>` not found: versions:rollback + a resolve task (asset:write + Luau Execution).
 */
import { ASSET_HASH_ATTRIBUTE, ASSETS_LOCK_FILE, AssetsError, assetKeyError, validateAssetsLock, type AssetsLock, type LockEntry } from "./assets.ts";
import { isRecord } from "./json.ts";
import { query } from "./proc.ts";

const positiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The lockfile at a git revision, or an error message. `root` is the game project's root (may be a repo subfolder). */
export function lockAtRev(root: string, rev: string): { lock?: AssetsLock; error?: string } {
	if (!/^[\w./~^@{}-]+$/.test(rev) || rev.startsWith("-")) return { error: `--ref "${rev}" isn't a git revision` };
	const commit = query(["git", "rev-parse", "--verify", "--quiet", `${rev}^{commit}`], root);
	if (!commit) return { error: `--ref ${rev}: no such commit` };
	const text = query(["git", "show", `${commit}:./${ASSETS_LOCK_FILE}`], root, false);
	if (text === undefined) return { error: `--ref ${rev}: ${ASSETS_LOCK_FILE} doesn't exist at ${commit.slice(0, 7)}` };
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { error: `--ref ${rev}: ${ASSETS_LOCK_FILE} isn't JSON: ${(error as Error).message}` };
	}
	const { lock, errors } = validateAssetsLock(raw);
	if (!lock) return { error: `--ref ${rev}: ${ASSETS_LOCK_FILE} is invalid: ${errors.join("; ")}` };
	return { lock };
}

/** Every committed version of the lockfile, newest first (at most `limit` commits). */
export function lockHistory(root: string, limit = 200): { rev: string; lock: AssetsLock }[] {
	const log = query(["git", "log", `-n${limit}`, "--format=%H", "--", ASSETS_LOCK_FILE], root);
	if (!log) return [];
	const out: { rev: string; lock: AssetsLock }[] = [];
	for (const rev of log.split("\n").filter(Boolean)) {
		const text = query(["git", "show", `${rev}:./${ASSETS_LOCK_FILE}`], root, false);
		let raw: unknown;
		try {
			raw = text === undefined ? undefined : JSON.parse(text);
		} catch {}
		const { lock } = validateAssetsLock(raw);
		if (lock) out.push({ rev, lock });
	}
	return out;
}

/** A recorded lock entry for version `n` of the key's asset `id`, from the given lockfiles (first match). */
export function findRecorded(locks: { rev: string; lock: AssetsLock }[], key: string, id: number, n: number): { rev: string; entry: LockEntry } | undefined {
	for (const { rev, lock } of locks) {
		const entry = lock.assets[key];
		if (entry && entry.id === id && entry.n === n) return { rev, entry };
	}
	return undefined;
}

/**
 * The rolled-back entry: the version's content fields (id, ver, n, hash, className) with the CURRENT entry's place
 * location (path, realm), so it replaces the copy where it lives now.
 */
export function pinnedEntry(current: LockEntry, version: Pick<LockEntry, "id" | "ver" | "n" | "hash"> & { className?: string }): LockEntry {
	return { ...current, id: version.id, ver: version.ver, n: version.n, hash: version.hash, className: version.className ?? current.className };
}

/**
 * The next lockfile. `whole`: the lockfile at --ref as is (it was true for its own placeVersion). Otherwise the
 * current one with `pins` applied; when any entry changes its placeVersion becomes 0, because the place's own copies
 * no longer match every entry: new servers must not adopt the place's copy of a rolled-back key
 * (framework decideAsset adopts the only baked copy when the place version matches).
 */
export function rolledBackLock(current: AssetsLock, pins: Map<string, LockEntry>, whole?: AssetsLock): AssetsLock {
	if (whole) return whole;
	const assets = { ...current.assets };
	let changed = false;
	for (const [key, entry] of pins) {
		const before = assets[key];
		if (!before || before.ver !== entry.ver || before.hash !== entry.hash) changed = true;
		assets[key] = entry;
	}
	return { v: 1, placeVersion: changed ? 0 : current.placeVersion, assets };
}

/** `assets/{id}/versions/{n}` -> n. */
export function versionNumberOf(path: unknown): number | undefined {
	if (typeof path !== "string") return undefined;
	const n = Number(path.split("/").pop());
	return positiveInt(n) ? n : undefined;
}

export interface RollbackResolveItem {
	key: string;
	id: number;
	/** The assetVersionId that was latest before the rollback: wait until Roblox serves another one. */
	notVer: number;
}

/**
 * After versions:rollback: GetLatestAssetVersionAsync until it names a version other than `notVer` (the lookup can
 * lag), then LoadAssetVersion it to read its TypeTorchAssetHash. Read-only. Returns `{key, id, ver?, hash?, error?, tries}`.
 */
export function rollbackResolveScript(items: RollbackResolveItem[], waitSeconds = 60): string {
	for (const item of items) {
		if (assetKeyError(item.key) || !positiveInt(item.id) || !positiveInt(item.notVer)) throw new AssetsError(`bad rollback resolve item ${JSON.stringify(item)}`);
	}
	const list = items.map((i) => `\t{ key = "${i.key}", id = ${i.id}, notVer = ${i.notVer} },`).join("\n");
	return `-- TypeTorch: typetorch assets rollback (resolve the rolled-back version). Read-only.
local InsertService = game:GetService("InsertService")
local ITEMS = {
${list}
}
local WAIT = ${waitSeconds}
local results = {}
for _, item in ITEMS do
	local result = { key = item.key, id = string.format("%d", item.id), tries = 0 }
	results[#results + 1] = result
	local deadline = os.clock() + WAIT
	while true do
		result.tries += 1
		local ok, version = pcall(function()
			return InsertService:GetLatestAssetVersionAsync(item.id)
		end)
		if ok and typeof(version) == "number" and version ~= item.notVer then
			result.ver = string.format("%d", version)
			local loaded, container = pcall(function()
				return InsertService:LoadAssetVersion(version)
			end)
			if loaded then
				result.error = nil
				for _, candidate in { container, unpack(container:GetChildren()) } do
					local value = candidate:GetAttribute("${ASSET_HASH_ATTRIBUTE}")
					if value ~= nil then
						result.hash = tostring(value)
						break
					end
				end
				container:Destroy()
				break
			end
			result.error = "LoadAssetVersion(" .. result.ver .. "): " .. tostring(container)
		elseif not ok then
			result.error = "GetLatestAssetVersionAsync: " .. tostring(version)
		else
			result.error = "Roblox still serves the version from before the rollback"
		end
		if os.clock() >= deadline then
			break
		end
		task.wait(2)
	end
end
return results
`;
}

/** The resolve task's answer: assetVersionId + hash of the new latest version, or why not. */
export function parseRollbackResolve(results: unknown[], item: RollbackResolveItem): { ver?: number; hash?: string; error?: string } {
	const rows = Array.isArray(results[0]) ? (results[0] as unknown[]).filter(isRecord) : [];
	const row = rows.find((r) => String(r.key) === item.key);
	if (!row) return { error: "the resolve task returned nothing for it" };
	const ver = typeof row.ver === "string" && /^\d+$/.test(row.ver) ? Number(row.ver) : undefined;
	const hash = typeof row.hash === "string" ? row.hash.toLowerCase() : undefined;
	if (ver === undefined || !positiveInt(ver) || ver === item.notVer) return { error: typeof row.error === "string" ? row.error : "no new version" };
	if (!hash || !/^[0-9a-f]{12}$/.test(hash)) return { ver, error: `version ${ver} carries no ${ASSET_HASH_ATTRIBUTE} (not a version \`typetorch assets sync\` uploaded)` };
	return { ver, hash };
}
