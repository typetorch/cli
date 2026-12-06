/**
 * Pairing helpers for `typetorch serve --remote`: one-time codes, the tunnel URL, and the old per-project pairing
 * file. Devices themselves live in the host store (devices.ts) since the serve hub (hub.ts): one pairing per PC.
 * Before it, each project kept its devices in `.typetorch/serve-remote.json`; the first serve of that project to
 * register with the hub moves them there (readLegacyPairing / markLegacyMigrated).
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";

export const PAIRING_FILE = join(".typetorch", "serve-remote.json");
/** No 0/O, 1/I/L: read aloud or retyped from a chat. */
export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 8;
export const CODE_MINUTES = 15;
export const TOKEN_DAYS = 30;
/** Wrong codes in a row (any caller) before pairing locks until the owner makes a new code. */
export const MAX_BAD_CODES = 5;

export function newCode(random: (n: number) => Buffer = randomBytes): string {
	const bytes = random(CODE_LENGTH);
	let code = "";
	for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
	return code;
}

/** Codes are typed by hand: case, spaces and dashes don't matter. */
export function normalizeCode(code: string): string {
	return code.toUpperCase().replace(/[\s-]/g, "");
}

/** `serve.example.com/` -> `https://serve.example.com`; throws on anything but an http(s) address (with an optional path). */
export function normalizeUrl(raw: string): string {
	let text = raw.trim().replace(/\/+$/, "");
	if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new Error(`not a URL: ${raw}`);
	}
	if (url.search || url.hash || url.username || url.password) throw new Error(`--url: just the tunnel's address, e.g. https://serve.example.com (got ${raw})`);
	return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

/** A device as `.typetorch/serve-remote.json` kept it before the hub (devices.ts migrates them once). */
export interface LegacyDevice {
	name: string;
	userId?: number;
	hash: string;
	createdAt: string;
	expiresAt: string;
}

/**
 * The devices and remembered tunnel URL of a project's old per-project pairing file, for the one-time move into the
 * host store (devices.ts). Undefined when there is nothing to move.
 */
export function readLegacyPairing(root: string): { url?: string; devices: LegacyDevice[] } | undefined {
	const file = join(root, PAIRING_FILE);
	if (!existsSync(file)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		const devices: LegacyDevice[] = Array.isArray(raw?.devices)
			? raw.devices.filter(
					(d: LegacyDevice) =>
						typeof d?.hash === "string" &&
						/^[0-9a-f]{64}$/.test(d.hash) &&
						typeof d?.name === "string" &&
						typeof d?.createdAt === "string" &&
						typeof d?.expiresAt === "string" &&
						(d.userId === undefined || (Number.isSafeInteger(d.userId) && d.userId > 0)),
				)
			: [];
		const url = typeof raw?.url === "string" ? raw.url : undefined;
		return devices.length || url ? { ...(url ? { url } : {}), devices } : undefined;
	} catch {
		return undefined;
	}
}

/** After the hub took them: the old file is renamed (kept for reference, never read again), so a revoke sticks. */
export function markLegacyMigrated(root: string) {
	const file = join(root, PAIRING_FILE);
	if (!existsSync(file)) return;
	renameSync(file, `${file}.migrated`);
}
