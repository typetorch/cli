/**
 * Settings from the real environment and the game repo's `.env`, held in an explicit object. Nothing read from a file is
 * ever copied into process.env (security audit S-H2), and child processes get an explicit, minimal environment
 * (`childEnv`): OS, PATH and home-type variables only, never a key.
 *
 * Per game repo (plans/21 B): secrets in `.env` (gitignored, next to typetorch.json), everything else in typetorch.json.
 * Where a value comes from, highest priority first:
 *   1. the real environment (`export ...`, a shell, a container);
 *   2. the game repo's `.env`: the folder holding typetorch.json (`--config`'s folder, else the nearest one at or above
 *      the working directory, else the working directory). No other `.env` file is read (before CLI 0.9 every parent
 *      folder's `.env` counted too).
 * `--env-file <path>` or TYPETORCH_ENV_FILE (real environment) is an override: that file is read INSTEAD of the game's
 * `.env`. A `TYPETORCH_ENV_FILE=` line inside the game's `.env` (the CLI 0.8 layout) is still followed for one release
 * (that file wins over the `.env`), with a warning.
 * Values Bun auto-loads from the working directory's `.env*` files are not "the environment": they count as the file they
 * came from (and `.env.local` & co. don't count at all), so Bun and Node read the same values.
 * Values are never printed: only variable names and file paths.
 *
 * Open Cloud keys, one per job (decision D4; each falls back to the shared key):
 *   OPENCLOUD_ASSETS_KEY  asset uploads and moderation polling        asset:read, asset:write
 *                         hot assets (assets sync/status), the cloud test (typetorch test --cloud, the
 *                         pre-publish gate) and doctor's place check, also
 *                         universe.place.luau-execution-session:read + :write
 *   OPENCLOUD_DEPLOY_KEY  deploy messages, the shared seq (seqstore.ts), the durable heads and the signed settings
 *                         record (settings.ts: `settings`, `backend setup`, `access push`):
 *                         universe-messaging-service:publish; universe-datastores.objects:read, :create and :update
 *   OPENCLOUD_PLACE_KEY   kernel deploy / restore (manual only)      universe.place.luau-execution-session:read + :write
 *                         (the default luau engine: a task patches and saves the place), asset:read (place versions);
 *                         universe.place:write only to publish files (--place-file / restore <file> / --replace-place).
 *                         Roblox has no API-key route for downloading place files (legacy-asset:manage can't be
 *                         granted; universe.place:read only covers the version history)
 *   OPENCLOUD_GAMESERVERS_KEY  the swap rehearsal's Team Test servers (Game Server API); else the assets key
 *   shared: OPENCLOUD_API_KEY. Since CLI 0.9 TYPETORCH_API_KEY is never a Roblox key.
 *
 * The TypeTorch backend (backend.ts): its users, roles and API keys. TYPETORCH_ADMIN_TOKEN = the API key the CLI calls
 * it with (role admin; on the server it is the first-start / recovery admin key; it never leaves this PC).
 * TYPETORCH_API_KEY = the fleet API key (role fleet, write-only: game servers and the CLI's alerts post with it; it sits
 * in the signed settings record). `backend setup` creates it on the backend and saves it here, so nobody sets it by hand.
 * Removed names (CLI 0.20): ROBLOX_API_KEY, TYPETORCH_FLEET_KEY, TYPETORCH_FLEET_TOKEN, TYPETORCH_FLEET_INGEST_TOKEN: a
 * command that needs one fails, naming the variable to use instead (REMOVED_VARS).
 */
import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** The shared Open Cloud key variables, in priority order (used by every job without its own key). */
export const API_KEY_VARS = ["OPENCLOUD_API_KEY"] as const;

export type KeyJob = "assets" | "deploy" | "place";

export const JOB_KEY_VARS: Record<KeyJob, string> = {
	assets: "OPENCLOUD_ASSETS_KEY",
	deploy: "OPENCLOUD_DEPLOY_KEY",
	place: "OPENCLOUD_PLACE_KEY",
};

export const JOB_SCOPES: Record<KeyJob, string> = {
	assets: "asset:read, asset:write (+ universe.place.luau-execution-session:read/write for test --cloud, assets sync/status and doctor's place check)",
	deploy: "universe-messaging-service:publish, universe-datastores.objects:read, :create and :update (seqs, durable heads, the signed settings)",
	place: "universe.place.luau-execution-session:read/write, asset:read (+ universe.place:write to publish --place-file patches; no API key can download a place)",
};

export const ENV_FILE_VAR = "TYPETORCH_ENV_FILE";
/** Extra variable names (comma-separated) that child processes may inherit; keys are never passed. */
export const CHILD_ENV_VAR = "TYPETORCH_CHILD_ENV";

/**
 * The Open Cloud key the backend sends experience notifications with, when it isn't OPENCLOUD_API_KEY (plans/29; needs
 * the user-notifications scope). The CLI only reads it for doctor's scope probe.
 */
export const NOTIFY_KEY_VAR = "OPENCLOUD_NOTIFY_KEY";

/** The TypeTorch backend's fleet API key (role fleet, write-only; what game servers hold in the settings record). */
export const BACKEND_KEY_VAR = "TYPETORCH_API_KEY";
/** The API key the CLI calls the backend with (role admin); the server's first-start / recovery admin key. */
export const ADMIN_TOKEN_VAR = "TYPETORCH_ADMIN_TOKEN";
/**
 * Names no longer read (CLI 0.20), each with the variable to use instead. Still secrets: redacted and never passed to a
 * child process. A command that needs the new one fails with the rename when only the old one is set.
 */
export const REMOVED_VARS: Readonly<Record<string, string>> = {
	ROBLOX_API_KEY: "OPENCLOUD_API_KEY",
	TYPETORCH_FLEET_KEY: BACKEND_KEY_VAR,
	TYPETORCH_FLEET_TOKEN: ADMIN_TOKEN_VAR,
	TYPETORCH_FLEET_INGEST_TOKEN: BACKEND_KEY_VAR,
};

/**
 * Moving analytics and history (plans/35, CLI 0.19). Secrets: the Basin stream send token (`backend setup --analytics
 * basin`, `backend migrate --to-basin`), Basin's R2 SQL token and the OLD server's admin API key (`backend migrate
 * --from-basin` / `--from`). Not secrets: the Cloudflare account, the R2 bucket and the Iceberg namespace.
 */
export const BASIN_SEND_TOKEN_VAR = "BASIN_SEND_TOKEN";
export const BASIN_SQL_TOKEN_VAR = "BASIN_SQL_TOKEN";
export const OLD_ADMIN_TOKEN_VAR = "TYPETORCH_OLD_ADMIN_TOKEN";
export const CLOUDFLARE_ACCOUNT_VAR = "CLOUDFLARE_ACCOUNT_ID";
export const BASIN_BUCKET_VAR = "BASIN_BUCKET";
export const BASIN_NAMESPACE_VAR = "BASIN_NAMESPACE";
export const BASIN_NAMESPACE_DEFAULT = "typetorch";

/**
 * The key for the swap rehearsal's Team Test servers (Game Server API, rehearsal.ts), when it isn't the assets key:
 * universe.place.luau-execution-session:read + :write and edit access to the universe. Falls back to the assets key
 * (OPENCLOUD_ASSETS_KEY, then the shared key). Only TEAM_TEST servers are ever started with it (they forward no scopes).
 */
export const GAMESERVERS_KEY_VAR = "OPENCLOUD_GAMESERVERS_KEY";
/** `typetorch infra`'s own Open Cloud key (products, passes, badges, localization, notification strings), else OPENCLOUD_API_KEY. */
export const INFRA_KEY_VAR = "OPENCLOUD_INFRA_KEY";

/** CLI 0.2's plaintext signing seed variable: no longer read, but still a secret wherever it is left. */
export const LEGACY_SIGNING_KEY_VAR = "TYPETORCH_SIGNING_KEY";
/** Variables holding secrets: never passed to a child, always redacted. */
export const SECRET_VARS: readonly string[] = [
	...API_KEY_VARS,
	...Object.values(JOB_KEY_VARS),
	NOTIFY_KEY_VAR,
	GAMESERVERS_KEY_VAR,
	INFRA_KEY_VAR,
	BACKEND_KEY_VAR,
	ADMIN_TOKEN_VAR,
	...Object.keys(REMOVED_VARS),
	LEGACY_SIGNING_KEY_VAR,
	BASIN_SEND_TOKEN_VAR,
	BASIN_SQL_TOKEN_VAR,
	OLD_ADMIN_TOKEN_VAR,
];

/** The signing key files (keyfiles.ts). Read from the real environment only; never passed to a child process. */
export const KEY_FILE_VAR = "TYPETORCH_KEY_FILE";
export const FALLBACK_KEY_FILE_VAR = "TYPETORCH_FALLBACK_KEY_FILE";
export const KEY_PATH_VARS = [KEY_FILE_VAR, FALLBACK_KEY_FILE_VAR] as const;
/** Never inherited by a child process, even when listed in TYPETORCH_CHILD_ENV. */
export const NEVER_CHILD_VARS: readonly string[] = [...SECRET_VARS, ...KEY_PATH_VARS];

/** Secret values read at run time (signing seeds): redacted like the keys. Never printed. */
const runtimeSecrets = new Set<string>();

/** Registers a secret value (a seed read from a key file) so `redact` and `childEnv` treat it like a key. */
export function registerSecret(value: string | undefined) {
	if (value && value.length >= 8) runtimeSecrets.add(value);
}

/**
 * Removed names set without the variable that replaced them (among `targets`, default all), with what to use instead.
 * An old name next to its new one is just left over (doctor lists it), not a failure.
 */
export function removedNames(config: Pick<Settings, "get">, targets?: readonly string[]): { name: string; use: string }[] {
	return Object.entries(REMOVED_VARS)
		.filter(([old, use]) => (!targets || targets.includes(use)) && config.get(old) && !config.get(use))
		.map(([name, use]) => ({ name, use }));
}

/** One line for a removed name that is still set: it fails the command that needs the new one. */
export function removedMessage(found: { name: string; use: string }, where: string): string {
	return `${found.name} is no longer read (removed in CLI 0.20): rename it to ${found.use} in ${where}`;
}

/**
 * Sets or replaces `KEY=value` lines in an env file, keeping every other line as it is. A missing file is created.
 * Values are written as they are (no quotes), which is what env.ts reads back.
 */
export function upsertDotEnv(file: string, values: Record<string, string>): { created: boolean; changed: string[] } {
	const created = !existsSync(file);
	const lines = created ? [] : readFileSync(file, "utf8").split(/\r?\n/);
	const changed: string[] = [];
	const seen = new Set<string>();
	const out = lines.map((line) => {
		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line);
		if (!match || !(match[1] in values)) return line;
		seen.add(match[1]);
		const next = `${match[1]}=${values[match[1]]}`;
		if (next !== line) changed.push(match[1]);
		return next;
	});
	while (out.length && out[out.length - 1] === "") out.pop();
	for (const [key, value] of Object.entries(values)) {
		if (seen.has(key)) continue;
		out.push(`${key}=${value}`);
		changed.push(key);
	}
	// The file holds keys and tokens: owner-only on POSIX (audit S5; Windows ignores the mode).
	writeFileSync(file, out.join("\n") + "\n", { mode: 0o600 });
	if (process.platform !== "win32") {
		try {
			chmodSync(file, 0o600);
		} catch {}
	}
	return { created, changed };
}

export function parseDotEnv(text: string): Record<string, string> {
	const values: Record<string, string> = {};
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#")) continue;
		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
		if (!match) continue;
		let value = match[2];
		const quote = value[0];
		if ((quote === '"' || quote === "'" || quote === "`") && value.lastIndexOf(quote) > 0) {
			value = value.slice(1, value.lastIndexOf(quote));
			if (quote === '"') value = value.replace(/\\n/g, "\n");
		} else {
			// Unquoted: strip a trailing " # comment".
			value = value.replace(/\s+#.*$/, "").trim();
		}
		values[match[1]] = value;
	}
	return values;
}

/** The game repo for a folder: the nearest folder at or above it that holds typetorch.json, else the folder itself. */
export function gameDirFor(startDir: string): string {
	const start = resolve(startDir);
	let dir = start;
	while (true) {
		if (existsSync(join(dir, "typetorch.json"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) return start;
		dir = parent;
	}
}

/** `~/x` → home; relative paths against `base`. */
export function expandPath(path: string, base: string): string {
	const home = path === "~" || path.startsWith("~/") || path.startsWith("~\\");
	if (home) return join(homedir(), path.slice(1));
	return isAbsolute(path) ? path : resolve(base, path);
}

export interface Setting {
	value: string;
	/** Env file path, or "environment". */
	source: string;
}

export interface ApiKeyInfo {
	key: string;
	/** Variable name. */
	name: string;
	/** Env file path, or "environment". */
	source: string;
	/** True when this is the job's own key, false for the shared fallback. */
	dedicated: boolean;
}

export interface SettingsOptions {
	/** The game repo whose `.env` is read (default: `gameDirFor(startDir)`). */
	gameDir?: string;
	/** Where the typetorch.json search starts (default: the working directory). */
	startDir?: string;
	/** `--env-file`; wins over TYPETORCH_ENV_FILE. Read instead of the game's `.env`. */
	envFile?: string;
	/** The real environment (default: process.env). */
	env?: Record<string, string | undefined>;
}

export class Settings {
	/** Every env file read, highest priority first. */
	readonly files: string[] = [];
	/** The game repo whose `.env` is the default env file. */
	readonly gameDir: string;
	/** The game repo's `.env` (read unless an override replaces it; it may not exist). */
	readonly dotEnv: string;
	/** The override (`--env-file`, else TYPETORCH_ENV_FILE from the real environment), resolved; it replaces `.env`. */
	readonly envFile?: string;
	/** Where the override came from. */
	readonly envFileFrom?: "--env-file" | typeof ENV_FILE_VAR;
	readonly envFileMissing: boolean = false;
	/** The CLI 0.8 layout: a `TYPETORCH_ENV_FILE=` line inside the game's `.env` (followed for one more release). */
	readonly declaredEnvFile?: string;
	readonly declaredEnvFileMissing: boolean = false;
	/** One-line notes about old layouts (names and paths, never values); the entry point prints them. */
	readonly warnings: string[] = [];
	private readonly values = new Map<string, Setting>();
	private readonly real: Record<string, string | undefined>;
	/** Values Bun auto-loaded from the working directory's .env files (they look like real env vars, but aren't). */
	private readonly autoLoaded = new Map<string, string[]>();

	constructor(options: SettingsOptions = {}) {
		this.real = options.env ?? process.env;
		if (!options.env) for (const [key, values] of autoLoadedDotEnv(process.cwd())) this.autoLoaded.set(key, values);
		this.gameDir = resolve(options.gameDir ?? gameDirFor(options.startDir ?? process.cwd()));
		this.dotEnv = join(this.gameDir, ".env");

		// The override: --env-file, else TYPETORCH_ENV_FILE from the real environment (both relative to the working dir).
		const fromEnv = this.realValue(ENV_FILE_VAR);
		let override: string | undefined;
		if (options.envFile?.trim()) {
			override = expandPath(options.envFile.trim(), process.cwd());
			this.envFileFrom = "--env-file";
		} else if (fromEnv) {
			override = expandPath(fromEnv, process.cwd());
			this.envFileFrom = ENV_FILE_VAR;
		}
		const sources: string[] = [];
		if (override) {
			this.envFile = override;
			if (existsSync(override)) sources.push(override);
			else this.envFileMissing = true;
		} else {
			const declared = readEnvFile(this.dotEnv)?.[ENV_FILE_VAR]?.trim();
			if (declared) {
				// CLI 0.8 recommended a repo .env holding only this line, pointing at a file outside the repo.
				this.declaredEnvFile = expandPath(declared, this.gameDir);
				if (existsSync(this.declaredEnvFile)) sources.push(this.declaredEnvFile);
				else this.declaredEnvFileMissing = true;
				this.warnings.push(
					`${this.dotEnv} names another env file (${ENV_FILE_VAR}=...${this.declaredEnvFileMissing ? ", which doesn't exist" : ""}). CLI 0.9 still reads it, for this release only: move its keys into the game repo's .env and delete that line (or set ${ENV_FILE_VAR} in the environment)`,
				);
			}
			sources.push(this.dotEnv);
		}
		for (const file of sources) {
			const values = readEnvFile(file);
			if (!values || this.files.includes(file)) continue;
			this.files.push(file);
			for (const [key, value] of Object.entries(values)) {
				if (key === ENV_FILE_VAR) continue;
				if (!this.values.has(key) && value !== "") this.values.set(key, { value, source: file });
			}
		}
	}

	/** A value from the real environment, unless Bun only auto-loaded it from a `.env*` file in the working directory. */
	private realValue(name: string): string | undefined {
		const real = this.real[name]?.trim();
		if (!real) return undefined;
		if (this.autoLoaded.get(name)?.some((value) => value.trim() === real)) return undefined;
		return real;
	}

	/** Whether Bun auto-loaded this value from a `.env*` file in the working directory (not a real env var). */
	autoLoadedValue(name: string, value: string): boolean {
		return this.autoLoaded.get(name)?.some((loaded) => loaded.trim() === value.trim()) ?? false;
	}

	get(name: string): Setting | undefined {
		const real = this.realValue(name);
		if (real) return { value: real, source: "environment" };
		return this.values.get(name);
	}

	first(names: readonly string[]): (Setting & { name: string }) | undefined {
		for (const name of names) {
			const found = this.get(name);
			if (found) return { ...found, name };
		}
		return undefined;
	}

	/** Where values come from, in words: "the environment, then <file>". */
	describeSources(): string {
		if (this.envFile) return `the environment, then ${this.envFile}${this.envFileMissing ? " (missing)" : ""} (${this.envFileFrom}, read instead of ${this.dotEnv})`;
		const named = this.declaredEnvFile ? `${this.declaredEnvFile}${this.declaredEnvFileMissing ? " (missing)" : ""} (named in it), then ` : "";
		return `the environment, then ${named}${this.dotEnv}${existsSync(this.dotEnv) ? "" : " (missing)"}`;
	}

	/** The key for a job: its own variable, else the shared one. Without a job: the shared key only. */
	apiKey(job?: KeyJob): ApiKeyInfo | undefined {
		if (job) {
			const own = this.first([JOB_KEY_VARS[job]]);
			if (own) return { key: own.value, name: own.name, source: own.source, dedicated: true };
		}
		const shared = this.first(API_KEY_VARS);
		return shared ? { key: shared.value, name: shared.name, source: shared.source, dedicated: false } : undefined;
	}

	requireApiKey(job: KeyJob): ApiKeyInfo {
		const found = this.apiKey(job);
		if (found) return found;
		// A removed name (ROBLOX_API_KEY) or CLI 0.8's TYPETORCH_API_KEY: say what changed instead of only "no key".
		const removed = removedNames(this, ["OPENCLOUD_API_KEY"])[0];
		const renamed = removed
			? `. ${removed.name} is set, but it is no longer read: rename it to ${removed.use}`
			: this.get(BACKEND_KEY_VAR)
			? `. ${BACKEND_KEY_VAR} is set, but since CLI 0.9 it is the TypeTorch backend's fleet API key, never a Roblox key: if it holds your Open Cloud key, rename it to OPENCLOUD_API_KEY`
			: "";
		throw new Error(`no Open Cloud API key for ${job}: set ${JOB_KEY_VARS[job]} (scopes ${JOB_SCOPES[job]}) or ${API_KEY_VARS.join(" / ")} in ${this.describeSources()}${renamed}`);
	}

	/** Every secret value known (for redaction): the keys, and seeds read from key files. */
	secrets(): string[] {
		const out: string[] = [...runtimeSecrets];
		for (const name of SECRET_VARS) {
			const setting = this.get(name);
			if (setting) out.push(setting.value);
		}
		return out;
	}
}

function readEnvFile(file: string): Record<string, string> | undefined {
	try {
		return parseDotEnv(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/** Key -> values found in the working directory's `.env*` files (what Bun loads into process.env by itself). */
function autoLoadedDotEnv(cwd: string): Map<string, string[]> {
	const found = new Map<string, string[]>();
	let names: string[] = [];
	try {
		names = readdirSync(cwd).filter((name) => /^\.env(\..+)?$/.test(name));
	} catch {}
	for (const name of names) {
		for (const [key, value] of Object.entries(readEnvFile(join(cwd, name)) ?? {})) {
			if (!found.has(key)) found.set(key, []);
			found.get(key)!.push(value);
		}
	}
	return found;
}

// The settings of this run -------------------------------------------------------------------------------------------

let current: Settings | undefined;

/** The settings of this run (loaded on first use from the working directory). */
export function settings(): Settings {
	current ??= new Settings();
	return current;
}

/** Replaces the settings of this run (the entry point, with --env-file; tests). */
export function useSettings(next: Settings | undefined) {
	current = next;
}

/** Removes every known secret from text before it is printed (defense in depth: responses should never echo it). */
export function redact(text: string): string {
	let out = text;
	for (const secret of settings().secrets()) {
		if (secret.length >= 8) out = out.split(secret).join("<secret>");
	}
	return out;
}

// Child processes ------------------------------------------------------------------------------------------------------

/**
 * The only variables a child process (rbxtsc, rojo, lune, bun scripts, git) inherits: what the OS, git, Bun, Rokit and
 * the Roblox tools need to run. An allowlist, not a denylist, so a secret under an unexpected name never reaches a
 * build script or a dependency's postinstall. Compared case-insensitively (Windows). Mirrors dev-server/src/env.ts.
 */
export const CHILD_ENV_ALLOW: ReadonlySet<string> = new Set([
	"PATH",
	"PATHEXT",
	"SYSTEMROOT",
	"SYSTEMDRIVE",
	"WINDIR",
	"COMSPEC",
	"TEMP",
	"TMP",
	"TMPDIR",
	"HOME",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"APPDATA",
	"LOCALAPPDATA",
	"PROGRAMDATA",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
	"PROGRAMW6432",
	"COMMONPROGRAMFILES",
	"COMMONPROGRAMFILES(X86)",
	"COMMONPROGRAMW6432",
	"USER",
	"LOGNAME",
	"USERNAME",
	"USERDOMAIN",
	"COMPUTERNAME",
	"OS",
	"PROCESSOR_ARCHITECTURE",
	"PROCESSOR_IDENTIFIER",
	"NUMBER_OF_PROCESSORS",
	"LANG",
	"LANGUAGE",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"TERM",
	"SHELL",
	"NO_COLOR",
	"FORCE_COLOR",
	"CI",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_CACHE_HOME",
	"BUN_INSTALL",
	"ROKIT_ROOT",
]);

/**
 * The environment for a child process: CHILD_ENV_ALLOW plus the names listed in TYPETORCH_CHILD_ENV (secrets never),
 * minus anything Bun auto-loaded from a .env file and any value equal to a known secret; then `extra`.
 */
export function childEnv(extra: Record<string, string> = {}, options: { env?: Record<string, string | undefined>; settings?: Settings } = {}): Record<string, string> {
	const real = options.env ?? process.env;
	const config = options.settings ?? settings();
	const secretNames = new Set(NEVER_CHILD_VARS.map((name) => name.toUpperCase()));
	const allow = new Set(CHILD_ENV_ALLOW);
	for (const name of (config.get(CHILD_ENV_VAR)?.value ?? "").split(",")) {
		const upper = name.trim().toUpperCase();
		if (upper && !secretNames.has(upper)) allow.add(upper);
	}
	const secrets = new Set(config.secrets().filter((s) => s.length >= 8));
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(real)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (!allow.has(upper) || secretNames.has(upper) || secrets.has(value)) continue;
		if (config.get(key)?.source !== "environment" && options.env === undefined) continue; // auto-loaded from a .env file
		env[key] = value;
	}
	env.GIT_TERMINAL_PROMPT = "0";
	return { ...env, ...extra };
}

/**
 * The real environment minus every secret, for a child that needs the user's own setup rather than CHILD_ENV_ALLOW
 * (Claude Code started by `init`, a package manager in `update`, an OS installer, the dev-server): drops
 * NEVER_CHILD_VARS (except the names in `keep`), any value equal to a known secret, and whatever Bun auto-loaded from a
 * `.env*` file (audit 2026-12-05, S3).
 */
export function inheritedEnv(options: { keep?: readonly string[]; env?: Record<string, string | undefined>; settings?: Settings } = {}): Record<string, string> {
	const real = options.env ?? process.env;
	const config = options.settings ?? settings();
	const keep = new Set((options.keep ?? []).map((name) => name.toUpperCase()));
	const secretNames = new Set(NEVER_CHILD_VARS.map((name) => name.toUpperCase()).filter((name) => !keep.has(name)));
	const keptValues = new Set([...keep].map((name) => real[name]).filter((value): value is string => typeof value === "string"));
	const secrets = new Set(config.secrets().filter((s) => s.length >= 8 && !keptValues.has(s)));
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(real)) {
		if (value === undefined) continue;
		if (secretNames.has(key.toUpperCase()) || secrets.has(value)) continue;
		const source = config.get(key)?.source;
		if (source !== undefined && source !== "environment") continue; // from the game's .env, not the environment
		if (config.autoLoadedValue(key, value)) continue; // Bun auto-loaded it (.env.local & co.)
		env[key] = value;
	}
	return env;
}
