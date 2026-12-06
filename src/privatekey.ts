/**
 * The private record key (kernel audit 2026-12-05 S2.1). A reserved server boots the branch (and pin) its DataStore
 * record `private/<PrivateServerId>` names. Anyone who can write the universe's DataStores (a leaked Open Cloud key)
 * could point reserved servers at a branch they control, so the kernel MACs every record it writes (HMAC-SHA256) with a
 * random secret that only the place holds: `kernel deploy` bakes it as the attribute `PrivateRecordKey` on
 * `ServerStorage.TypeTorchKernelSecrets` (a kernel slot: never replicated, never in a DataStore). The kernel reads it
 * once at boot and removes the folder before any payload runs; a reserved server follows a non-default branch or a pin
 * only when the record's mac verifies.
 *
 * The key is generated ONCE per universe and kept stable across kernel deploys (records written before a deploy must
 * still verify after it), in a key file beside the signing keys, outside every repo:
 *   ~/.config/typetorch/keys/<universeId>.private-record.key       (--private-record-key-file)
 *   { "v": 1, "kind": "typetorch-private-record-key", "universeId": 123, "key": "<64 lowercase hex>", "createdAt": "<ISO>" }
 * Mode 0600 (folder 0700). `--rotate-private-key` makes a new one: it waits in `<file>.new` until the deploy publishes,
 * then replaces the file (the old one is kept as `<file>.old-<time>`); records
 * MACed with the old key then fail and their reserved servers boot the default branch once.
 *
 * Nothing here prints, logs or returns the key except `readPrivateKeyFile` / `ensurePrivateRecordKey` (to bake it);
 * messages and records carry only its fingerprint (the first 8 hex digits of its SHA-256), and every key read is
 * registered for redaction (env.ts registerSecret).
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { registerSecret } from "./env.ts";
import { isRecord } from "./json.ts";
import { assertOutsideRepos, KeyFileError } from "./keyfiles.ts";

export const PRIVATE_KEY_KIND = "typetorch-private-record-key";
/** The kernel slot that carries the key, and its attribute (the kernel's Kernel.server.luau reads these names). */
export const PRIVATE_SLOT = { service: "ServerStorage", name: "TypeTorchKernelSecrets" } as const;
export const PRIVATE_KEY_ATTRIBUTE = "PrivateRecordKey";

export interface PrivateKeyFile {
	v: 1;
	kind: typeof PRIVATE_KEY_KIND;
	universeId: number;
	key: string;
	createdAt: string;
}

/** What a deploy says and logs about the key (never the key). */
export interface PrivateKeyInfo {
	fingerprint: string;
	/** "reused" (the file existed), "new" (made now), "rotated" (--rotate-private-key), "ephemeral" (a dry run without a file: not saved). */
	state: "reused" | "new" | "rotated" | "ephemeral";
	path: string;
	createdAt: string;
}

const home = () => (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) || homedir();

export function defaultPrivateKeyFile(universeId: number): string {
	return join(home(), ".config", "typetorch", "keys", `${universeId}.private-record.key`);
}

/** The key file: the flag, else the default beside the signing keys. */
export function privateKeyFilePath(universeId: number, flag?: string): string {
	return resolve(flag ?? defaultPrivateKeyFile(universeId));
}

/** The key's fingerprint: the first 8 hex digits of the SHA-256 of its text. Safe to print. */
export function privateKeyFingerprint(key: string): string {
	return createHash("sha256").update(key).digest("hex").slice(0, 8);
}

export function isPrivateKey(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** A new key file (32 random bytes as 64 lowercase hex digits). */
export function newPrivateKeyFile(universeId: number, now = new Date()): PrivateKeyFile {
	return { v: 1, kind: PRIVATE_KEY_KIND, universeId, key: randomBytes(32).toString("hex"), createdAt: now.toISOString() };
}

/** Writes a key file: folder 0700, a 0600 temp file renamed into place (a crash never leaves half a key). */
export function writePrivateKeyFile(path: string, file: PrivateKeyFile) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(file, null, "\t") + "\n", { mode: 0o600 });
	try {
		chmodSync(temp, 0o600);
	} catch {}
	try {
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

/** A key file other users can read (POSIX): the warning, else undefined. */
export function loosePrivateKeyWarning(path: string, platform: NodeJS.Platform = process.platform): string | undefined {
	if (platform === "win32") return undefined;
	try {
		const mode = statSync(path).mode;
		return (mode & 0o077) === 0 ? undefined : `${path} can be read by other users (mode ${(mode & 0o777).toString(8)}): run chmod 600 "${path}"`;
	} catch {
		return undefined;
	}
}

/** Reads and checks a key file. Errors name the file, never the key. */
export function readPrivateKeyFile(path: string, universeId: number): PrivateKeyFile {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw new KeyFileError(`${path} is not a TypeTorch private record key file (not JSON)`);
	}
	if (!isRecord(raw) || raw.kind !== PRIVATE_KEY_KIND || raw.v !== 1) throw new KeyFileError(`${path} is not a TypeTorch private record key file (kind ${PRIVATE_KEY_KIND}, v 1)`);
	if (!isPrivateKey(raw.key)) throw new KeyFileError(`${path} holds no valid key (64 lowercase hex digits)`);
	registerSecret(raw.key);
	if (raw.universeId !== universeId) throw new KeyFileError(`${path} is for universe ${String(raw.universeId)}, not ${universeId}`);
	return { v: 1, kind: PRIVATE_KEY_KIND, universeId, key: raw.key, createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "" };
}

/**
 * The key to bake: the existing file's (reused), else a new one written now. `rotate` with an existing file writes the
 * new key to `<file>.new` (an earlier unpublished one is reused); call `commit` right before publishing: it makes that
 * file the key file (the old one is kept as `<file>.old-<time>`). `dryRun` never writes: without a file it returns an ephemeral key, and a rotation is only
 * described. Returns the key (to bake; never print it) and what may be shown.
 */
export function ensurePrivateRecordKey(input: { universeId: number; path: string; projectRoot: string; rotate?: boolean; dryRun?: boolean; now?: Date }): { key: string; info: PrivateKeyInfo; warnings: string[]; commit?: () => void } {
	const { universeId, path } = input;
	const warnings: string[] = [];
	const exists = existsSync(path);
	if (exists && !input.rotate) {
		const file = readPrivateKeyFile(path, universeId);
		const loose = loosePrivateKeyWarning(path);
		if (loose) warnings.push(loose);
		return { key: file.key, info: { fingerprint: privateKeyFingerprint(file.key), state: "reused", path, createdAt: file.createdAt }, warnings };
	}
	assertOutsideRepos(path, input.projectRoot);
	const next = `${path}.new`;
	const file = exists && existsSync(next) ? readPrivateKeyFile(next, universeId) : newPrivateKeyFile(universeId, input.now);
	registerSecret(file.key);
	if (input.dryRun) {
		return { key: file.key, info: { fingerprint: privateKeyFingerprint(file.key), state: "ephemeral", path, createdAt: file.createdAt }, warnings };
	}
	writePrivateKeyFile(exists ? next : path, file);
	const commit = () => {
		const stamp = (input.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
		renameSync(path, `${path}.old-${stamp}`);
		renameSync(next, path);
	};
	return { key: file.key, info: { fingerprint: privateKeyFingerprint(file.key), state: exists ? "rotated" : "new", path, createdAt: file.createdAt }, warnings, ...(exists ? { commit } : {}) };
}

/** Whether a kernel checkout reads the key (kernel 0.5.10+): its Kernel.server.luau names the slot. Older kernels never
 * remove the folder, so game code could read it there: the key is baked only for a kernel that consumes it. */
export function kernelReadsPrivateKey(kernelDir: string): boolean {
	try {
		return readFileSync(join(kernelDir, "src", "server", "Kernel.server.luau"), "utf8").includes(`"${PRIVATE_SLOT.name}"`);
	} catch {
		return false;
	}
}

/** The place project with `ServerStorage.TypeTorchKernelSecrets` (PrivateRecordKey = key) added (a copy). */
export function addPrivateKeyToProject(project: unknown, key: string): unknown {
	if (!isPrivateKey(key)) throw new KeyFileError("the private record key must be 64 lowercase hex digits");
	const copy = JSON.parse(JSON.stringify(project));
	if (!isRecord(copy) || !isRecord(copy.tree)) return copy;
	const tree = copy.tree as Record<string, unknown>;
	const key0 = Object.keys(tree).find((name) => isRecord(tree[name]) && ((tree[name] as Record<string, unknown>).$className ?? name) === PRIVATE_SLOT.service);
	const service = (key0 ? tree[key0] : (tree[PRIVATE_SLOT.service] = { $className: PRIVATE_SLOT.service })) as Record<string, unknown>;
	service[PRIVATE_SLOT.name] = { $className: "Folder", $attributes: { [PRIVATE_KEY_ATTRIBUTE]: key } };
	return copy;
}
