/**
 * The host-level store of paired Studios for the serve hub (hub.ts): one pairing per PC, not per project.
 * `~/.config/typetorch/serve-devices.json` (0600) holds each device's SHA-256 token hash (never the token), the Roblox
 * user the owner bound it to (the Claude tab's user), and its grant: "all" projects, or a list of projects by name +
 * universeId/placeId. It also remembers the projects whose serve registered before (for `serve pair --projects` and its
 * picker) and the owner's tunnel URL (`serve pair --url`).
 *
 * Pairing codes live in memory only (the hub's): several at once, each one-time, expiring after CODE_MINUTES, each
 * with its own grant and Claude user. MAX_BAD_CODES wrong codes in a row drop every outstanding code until the owner
 * makes a new one.
 *
 * One writer: the hub while it runs (the CLI goes through its admin API then); the CLI itself only when no hub is up.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODE_MINUTES, MAX_BAD_CODES, newCode, normalizeCode, normalizeUrl, TOKEN_DAYS, type LegacyDevice } from "./pairing.ts";

export const DEVICES_FILE = "serve-devices.json";
/** Outstanding pairing codes at once. */
export const MAX_CODES = 20;
/** Known projects kept for the picker. */
const MAX_KNOWN = 100;

/** A project as a grant names it: its typetorch.json name and its experience and place. */
export interface ProjectRef {
	project: string;
	universeId: number;
	placeId: number;
}

/** What a device may use: every project on this PC (also later ones), or these. */
export type Grant = "all" | ProjectRef[];

export interface HostDevice {
	/** What the person called their Studio (the plugin sends the Roblox user name). */
	name: string;
	/** The Roblox user the owner bound at pairing: whose prompts the Claude tab sends. Absent: no Claude tab. */
	userId?: number;
	/** SHA-256 of the token, hex. */
	hash: string;
	createdAt: string;
	expiresAt: string;
	grant: Grant;
	lastSeen?: string;
}

/** A device as the CLI shows it: `id` is the first 6 hex of its hash (the `#…` in its label), never the hash. */
export type DeviceView = Omit<HostDevice, "hash"> & { id: string; label: string };

export interface KnownProject extends ProjectRef {
	root?: string;
	lastSeen: string;
}

/** The CLI's per-user config folder (`~/.config/typetorch`, as the key files use). */
export function hostDir(): string {
	const home = (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) || homedir();
	return join(home, ".config", "typetorch");
}

export const hashOf = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

function sameHash(a: string, b: string): boolean {
	const x = Buffer.from(a, "hex");
	const y = Buffer.from(b, "hex");
	return x.length === y.length && timingSafeEqual(x, y);
}

export const deviceId = (hash: string) => hash.slice(0, 6);

/** A device's name plus the start of its token's hash: distinct for two devices with the same name. */
export function deviceLabel(name: string, hash: string): string {
	return `${name.replace(/[^\w .-]/g, "_").slice(0, 60)}#${deviceId(hash)}`;
}

const sameProject = (a: { universeId: number; placeId: number }, b: { universeId: number; placeId: number }) => a.universeId === b.universeId && a.placeId === b.placeId;

/** Whether a grant lets a device use this project (exact experience + place). */
export function grantAllows(grant: Grant, project: { universeId: number; placeId: number }): boolean {
	return grant === "all" || grant.some((g) => sameProject(g, project));
}

/** Whether a grant names any place of this experience (a target the hub may resolve to the experience's only serve). */
export function grantCoversExperience(grant: Grant, universeId: number): boolean {
	return grant === "all" || grant.some((g) => g.universeId === universeId);
}

export function describeGrant(grant: Grant): string {
	if (grant === "all") return "all projects";
	if (grant.length === 0) return "no projects";
	return grant.map((g) => `${g.project} (${g.universeId}/${g.placeId})`).join(", ");
}

function validRef(value: unknown): value is ProjectRef {
	const v = value as ProjectRef;
	return (
		typeof v?.project === "string" &&
		v.project.length > 0 &&
		v.project.length <= 100 &&
		Number.isSafeInteger(v.universeId) &&
		v.universeId > 0 &&
		Number.isSafeInteger(v.placeId) &&
		v.placeId > 0
	);
}

/** A grant from JSON (a file or the admin API); throws on anything else. */
export function parseGrant(value: unknown): Grant {
	if (value === "all") return "all";
	if (!Array.isArray(value) || value.length === 0 || value.length > 100 || !value.every(validRef)) throw new Error('grant: "all" or a list of {project, universeId, placeId}');
	const out: ProjectRef[] = [];
	for (const ref of value) if (!out.some((r) => sameProject(r, ref))) out.push({ project: ref.project, universeId: ref.universeId, placeId: ref.placeId });
	return out;
}

/** Adds a project to a grant ("all" stays "all"). */
export function widenGrant(grant: Grant, ref: ProjectRef): Grant {
	if (grant === "all" || grant.some((g) => sameProject(g, ref))) return grant;
	return [...grant, { project: ref.project, universeId: ref.universeId, placeId: ref.placeId }];
}

interface Code {
	expiresAt: number;
	userId?: number;
	grant: Grant;
}

export interface CodeResult {
	code: string;
	expiresAt: string;
	grant: Grant;
	url?: string;
	link?: string;
	userId?: number;
}

export class DeviceStore {
	private devices: HostDevice[] = [];
	private projects: KnownProject[] = [];
	/** The owner's tunnel URL (`serve pair --url`), remembered for links. */
	url?: string;
	private readonly codes = new Map<string, Code>();
	private badCodes = 0;
	private stamp = "";
	readonly file: string;

	constructor(
		readonly dir: string,
		private readonly now: () => number = Date.now,
	) {
		this.file = join(dir, DEVICES_FILE);
		this.load();
		this.prune();
	}

	private fileStamp(): string {
		try {
			const stat = statSync(this.file);
			return `${stat.mtimeMs}:${stat.size}`;
		} catch {
			return "";
		}
	}

	/** Reads the file again when someone else changed it (the CLI while no hub ran, a hand edit). */
	private load() {
		const stamp = this.fileStamp();
		if (stamp === this.stamp) return;
		this.stamp = stamp;
		const seen = new Map(this.devices.map((d) => [d.hash, d.lastSeen]));
		this.devices = [];
		this.projects = [];
		this.url = undefined;
		if (!stamp) return;
		try {
			const raw = JSON.parse(readFileSync(this.file, "utf8"));
			if (typeof raw?.url === "string") this.url = raw.url;
			for (const d of Array.isArray(raw?.devices) ? raw.devices : []) {
				if (typeof d?.hash !== "string" || !/^[0-9a-f]{64}$/.test(d.hash) || typeof d?.name !== "string") continue;
				if (typeof d.createdAt !== "string" || typeof d.expiresAt !== "string") continue;
				if (d.userId !== undefined && !(Number.isSafeInteger(d.userId) && d.userId > 0)) continue;
				let grant: Grant;
				try {
					grant = parseGrant(d.grant);
				} catch {
					continue;
				}
				const lastSeen = seen.get(d.hash);
				this.devices.push({ name: d.name, ...(d.userId !== undefined ? { userId: d.userId } : {}), hash: d.hash, createdAt: d.createdAt, expiresAt: d.expiresAt, grant, ...(lastSeen ? { lastSeen } : {}) });
			}
			for (const p of Array.isArray(raw?.projects) ? raw.projects : []) {
				if (validRef(p) && typeof (p as KnownProject).lastSeen === "string") {
					const k = p as KnownProject;
					this.projects.push({ project: k.project, universeId: k.universeId, placeId: k.placeId, ...(typeof k.root === "string" ? { root: k.root } : {}), lastSeen: k.lastSeen });
				}
			}
		} catch {
			// unreadable: start empty (the next save rewrites it)
		}
	}

	private save() {
		mkdirSync(this.dir, { recursive: true });
		const body = {
			v: 1,
			...(this.url ? { url: this.url } : {}),
			devices: this.devices.map(({ lastSeen: _, ...d }) => d),
			projects: this.projects,
		};
		const tmp = `${this.file}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(body, null, "\t")}\n`, { mode: 0o600 });
		renameSync(tmp, this.file);
		try {
			chmodSync(this.file, 0o600);
		} catch {}
		this.stamp = this.fileStamp();
	}

	private prune() {
		const now = this.now();
		const kept = this.devices.filter((d) => Date.parse(d.expiresAt) > now);
		if (kept.length !== this.devices.length) {
			this.devices = kept;
			this.save();
		}
		for (const [code, entry] of this.codes) if (now > entry.expiresAt) this.codes.delete(code);
	}

	/**
	 * A new one-time code with its grant and, optionally, the Roblox user the device will act as in the Claude tab.
	 * `url`: the owner's tunnel URL, remembered. `liveUrl`: the hub's tunnel right now (wins for the link).
	 */
	newCode(options: { grant: Grant; userId?: number; url?: string; liveUrl?: string }): CodeResult {
		const { userId } = options;
		if (userId !== undefined && (!Number.isSafeInteger(userId) || userId <= 0)) throw new Error("userId: expected a Roblox user id");
		const grant = parseGrant(options.grant);
		this.load();
		this.prune();
		if (options.url !== undefined) {
			this.url = normalizeUrl(options.url);
			this.save();
		}
		if (this.codes.size >= MAX_CODES) throw new Error(`${MAX_CODES} pairing codes are already waiting: use one, or wait for them to expire (${CODE_MINUTES} min)`);
		let code = newCode();
		while (this.codes.has(code)) code = newCode();
		const expiresAt = this.now() + CODE_MINUTES * 60_000;
		this.codes.set(code, { expiresAt, grant, ...(userId !== undefined ? { userId } : {}) });
		this.badCodes = 0;
		const url = options.liveUrl ?? this.url;
		return { code, expiresAt: new Date(expiresAt).toISOString(), grant, ...(url ? { url, link: `${url}#${code}` } : {}), ...(userId !== undefined ? { userId } : {}) };
	}

	/** How many codes wait right now. */
	pendingCodes(): number {
		this.prune();
		return this.codes.size;
	}

	/**
	 * Trades a code for a device token; each code works once. `userId` (what the plugin says its user is) must match the
	 * one the owner bound to the code, if any; the device gets the bound one, never the caller's.
	 */
	pair(code: string, name: string, userId?: number): { token: string; expiresAt: string; grant: Grant } {
		this.prune();
		if (this.badCodes >= MAX_BAD_CODES) throw new Error("too many wrong codes: ask the owner for a new one (`typetorch serve pair`)");
		if (this.codes.size === 0) throw new Error("no pairing code is active: ask the owner to run `typetorch serve pair`");
		const key = normalizeCode(code);
		const current = this.codes.get(key);
		if (!current) {
			this.badCodes++;
			if (this.badCodes >= MAX_BAD_CODES) this.codes.clear();
			throw new Error("wrong pairing code");
		}
		this.codes.delete(key);
		if (current.userId !== undefined && userId !== current.userId) throw new Error("this pairing link is for another Roblox user: ask the owner for one made for you");
		this.badCodes = 0;
		this.load();
		const token = randomBytes(32).toString("base64url");
		const createdAt = this.now();
		const device: HostDevice = {
			name: name.slice(0, 60) || "Studio",
			...(current.userId !== undefined ? { userId: current.userId } : {}),
			hash: hashOf(token),
			createdAt: new Date(createdAt).toISOString(),
			expiresAt: new Date(createdAt + TOKEN_DAYS * 86_400_000).toISOString(),
			grant: current.grant,
		};
		this.devices.push(device);
		this.save();
		return { token, expiresAt: device.expiresAt, grant: device.grant };
	}

	/** The device a token belongs to, or undefined (unknown, revoked or expired). */
	check(token: string | undefined): HostDevice | undefined {
		if (!token || token.length > 200) return undefined;
		this.load();
		this.prune();
		const hash = hashOf(token);
		const device = this.devices.find((d) => sameHash(d.hash, hash));
		if (device) device.lastSeen = new Date(this.now()).toISOString();
		return device;
	}

	list(): DeviceView[] {
		this.load();
		this.prune();
		return this.devices.map(({ hash, ...rest }) => ({ ...rest, id: deviceId(hash), label: deviceLabel(rest.name, hash) }));
	}

	/** Devices a selector names: an id (`a1b2c3`, or a label `name#a1b2c3`), else every device with that exact name. */
	private select(selector: string): HostDevice[] {
		const id = /(?:^|#)([0-9a-f]{6})$/.exec(selector.trim())?.[1];
		if (id) {
			const byId = this.devices.filter((d) => deviceId(d.hash) === id);
			if (byId.length) return byId;
		}
		return this.devices.filter((d) => d.name === selector);
	}

	/** Revokes the devices a selector names (see select), or all of them (`undefined`); returns how many. */
	revoke(selector?: string): number {
		this.load();
		const before = this.devices.length;
		if (selector === undefined) this.devices = [];
		else {
			const gone = new Set(this.select(selector));
			this.devices = this.devices.filter((d) => !gone.has(d));
		}
		if (this.devices.length !== before) this.save();
		return before - this.devices.length;
	}

	/** Replaces one device's grant. The selector must name exactly one device. */
	setGrant(selector: string, grant: Grant): DeviceView {
		this.load();
		const parsed = parseGrant(grant);
		const found = this.select(selector);
		if (found.length === 0) throw new Error(`no paired device "${selector}" (\`typetorch serve devices\` lists them)`);
		if (found.length > 1) throw new Error(`${found.length} devices are called "${selector}": name one by its id (${found.map((d) => deviceId(d.hash)).join(", ")})`);
		found[0].grant = parsed;
		this.save();
		const { hash, ...rest } = found[0];
		return { ...rest, id: deviceId(hash), label: deviceLabel(rest.name, hash) };
	}

	/** Remembers a project whose serve registered (for `serve pair --projects` and the picker). */
	seeProject(ref: ProjectRef & { root?: string }) {
		this.load();
		const at = new Date(this.now()).toISOString();
		const existing = this.projects.find((p) => sameProject(p, ref));
		if (existing) {
			if (existing.project === ref.project && existing.root === ref.root && this.now() - Date.parse(existing.lastSeen) < 3_600_000) return;
			Object.assign(existing, { project: ref.project, lastSeen: at, ...(ref.root ? { root: ref.root } : {}) });
		} else {
			this.projects.push({ project: ref.project, universeId: ref.universeId, placeId: ref.placeId, ...(ref.root ? { root: ref.root } : {}), lastSeen: at });
			this.projects.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
			this.projects.splice(MAX_KNOWN);
		}
		this.save();
	}

	knownProjects(): KnownProject[] {
		this.load();
		return this.projects.map((p) => ({ ...p }));
	}

	/**
	 * Moves a project's old per-project devices (pairing.ts readLegacyPairing) in: same token hashes, so their tokens keep
	 * working, granted that project. A hash already here gets the project added to its grant. Returns how many were new.
	 */
	migrate(project: ProjectRef, legacy: { url?: string; devices: LegacyDevice[] }): number {
		this.load();
		const now = this.now();
		let added = 0;
		for (const d of legacy.devices) {
			if (!/^[0-9a-f]{64}$/.test(d.hash) || !(Date.parse(d.expiresAt) > now)) continue;
			const existing = this.devices.find((x) => x.hash === d.hash);
			if (existing) {
				existing.grant = widenGrant(existing.grant, project);
				continue;
			}
			this.devices.push({
				name: String(d.name).slice(0, 60) || "Studio",
				...(d.userId !== undefined && Number.isSafeInteger(d.userId) && d.userId > 0 ? { userId: d.userId } : {}),
				hash: d.hash,
				createdAt: d.createdAt,
				expiresAt: d.expiresAt,
				grant: [{ project: project.project, universeId: project.universeId, placeId: project.placeId }],
			});
			added++;
		}
		if (!this.url && legacy.url) {
			try {
				this.url = normalizeUrl(legacy.url);
			} catch {}
		}
		this.save();
		return added;
	}

	/** Whether the store file exists yet. */
	exists(): boolean {
		return existsSync(this.file);
	}
}
