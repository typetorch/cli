/**
 * `typetorch exec`: REMOTE EXEC (plans/37, contract v1). Runs a Luau snippet on one live game server through the
 * backend's remote-debug channel and prints what it printed and returned.
 *
 *   1. compile the snippet here with Lune (`luau.compile`, optimizationLevel 1, debugLevel 1) -> bytecode;
 *   2. sign "tt1exec\n<id>\n<JobId>\n<sha256(bytecode)>\n<exp>\nvm\n<timeout>" with the main prod key (`sig`) and the
 *      fallback key when one is configured (`sigF`); the kernel runs only what its trusted keys signed;
 *   3. POST /v1/fleet/servers/<job>/exec { args, wait } with the admin token, then poll .../commands/<id> until answered.
 *
 * The kernel runs it in the Fiu VM (vendored) with an interrupt budget and a deadline, if the signed settings record's
 * `backend.exec` allows it (`exec enable [--prod]`). LOCAL GATE: a prod-rules server (a public server, or a prod
 * branch) also needs a live exec grant in <state dir>/exec-grant.json, which only a person at an interactive terminal
 * can make (`exec grant`): agents on this PC can sign, so they read on dev servers freely and on prod only while the
 * owner allows it. The grant is a convenience, not a security boundary (the PC holding the keys is trusted anyway).
 * Every exec is appended to <state dir>/exec-log.jsonl with its full source (the backend only ever sees bytecode).
 * Exit codes: 0 ok, 1 the snippet failed (or no answer), 2 refused (gate, settings, signature, rate, bad request).
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { flagBool, flagInt, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { backendCredentialsWarned, backendUrl } from "../backend.ts";
import { luneBinary, sha256 } from "../build.ts";
import type { Project } from "../config.ts";
import { ADMIN_TOKEN_VAR, childEnv } from "../env.ts";
import { fleetHint, fleetNetworkHint, shortBody } from "../httphints.ts";
import { interaction, type Interaction } from "../interact.ts";
import { readKeyFile, SigningSetupError } from "../keyfiles.ts";
import { bold, dim, emitJson, info, isJson, red, warn, yellow } from "../log.ts";
import type { OpenCloud } from "../opencloud.ts";
import { captureAsync } from "../runtime.ts";
import type { BackendExec, SettingsBody } from "../settings.ts";
import { EXEC_ENGINE, EXEC_TIMEOUT_MAX, EXEC_TIMEOUT_MIN, JOB_ID_PATTERN, signExec, type DualSigner, type ExecFields, type SigningKey } from "../signing.ts";
import { stateDir } from "../state.ts";
import { KEY_FILE_FLAGS, loadSignerOrExplain, openCloud, project, signingKeyPaths } from "./common.ts";
import { changeSettings, reportChange, settingsSigner } from "./settings.ts";

export const execFlags = {
	e: "string",
	file: "string",
	timeout: "string",
	label: "string",
	minutes: "string",
	job: "string",
	prod: "boolean",
	limit: "string",
	"no-ping": "boolean",
	...KEY_FILE_FLAGS,
} as const;

export const EXEC_USAGE = `typetorch exec <JobId> (-e <code> | --file <f.luau> | -) [--timeout <s>] [--label <text>] [--json]
typetorch exec grant [--minutes <n>] [--job <JobId>]      (interactive terminal only)
typetorch exec revoke
typetorch exec enable [--prod] | disable                  (the signed settings' backend.exec)
typetorch exec log [--limit <n>]
  Runs a Luau snippet on ONE live game server (kernel 0.6+) and prints what it printed (warnings yellow, errors red),
  what it returned (as JSON) and how long it took. The snippet is compiled here with Lune, signed with your prod keys
  and sent through the backend; the server runs it in a bytecode VM with a deadline (--timeout, 1-${EXEC_TIMEOUT_MAX} s, default
  10) and an instruction budget. Globals: game, workspace, the standard libraries, task, print/warn (captured),
  inspect(value, depth?), players (name -> Player), modules (name -> running module) and TypeTorch.
  - (dash) reads the code from stdin. --label names it in the backend's audit (default: the file name).
  grant    a prod-rules server (public server or prod branch) needs a live grant: y/N at your terminal, for --minutes
           (default 30, at most 240), optionally for one --job only. Agents can't make one.
  revoke   ends the grant now.
  enable   turns remote exec on for dev-rules servers (--prod: for prod-rules servers too; y/N at your terminal).
           Writes backend.exec into the signed settings record and pings servers. enable without --prod turns prod off.
  disable  the kill switch: servers stop running exec within seconds.
  log      this PC's exec history (<state dir>/exec-log.jsonl: time, JobId, id, label, full source, outcome, ms).
  Exit codes: 0 ok, 1 the snippet errored or no answer came, 2 refused (no grant, exec off, signature, rate limit).
  Needs typetorch.json "backend": { "url" }, ${ADMIN_TOKEN_VAR} in the game repo's .env, the main signing key (and the
  fallback key when typetorch.json has "fallbackPublicKey") and Lune (rokit, or TYPETORCH_LUNE).`;

/** Contract v1 limits. */
export const SOURCE_MAX = 32 * 1024;
export const BYTECODE_MAX = 64 * 1024;
export const LABEL_MAX = 80;
export const EXP_SECONDS = 120;
export const DEFAULT_TIMEOUT = 10;
export const GRANT_DEFAULT_MINUTES = 30;
export const GRANT_MAX_MINUTES = 240;
/** The POST holds up to this long for the answer (the backend takes 0-45). */
export const POST_WAIT = 40;
/** Bytecode versions Fiu (the kernel's VM) takes. */
export const BYTECODE_VERSION_MIN = 3;
export const BYTECODE_VERSION_MAX = 14;
/** The kernel's refusal codes (contract v1 "Kernel checks"): these exit 2, not 1. */
export const REFUSALS = new Set(["disabled", "rules", "bad_request", "wrong_job", "expired", "too_far", "replay", "hash", "signature", "busy", "rate_limited"]);

const REFUSAL_HINTS: Record<string, string> = {
	disabled: "remote exec is off in the signed settings: `typetorch exec enable` (the owner)",
	rules: "this server runs prod rules and the settings allow exec on dev rules only: `typetorch exec enable --prod` (the owner)",
	signature: "the server didn't trust the signature: is this key in the key asset (or the fallback key baked into the place)?",
	expired: "the request expired before the server ran it: check this PC's clock",
	too_far: "the request's expiry is too far ahead of the server's clock: check this PC's clock",
	busy: "another exec is running on that server; try again in a few seconds",
	rate_limited: "at most 6 execs a minute per server; try again in a minute",
	replay: "the server already ran a request with this id",
	hash: "the bytecode didn't match its signed hash",
	wrong_job: "the request was signed for another server",
	bad_request: "the server didn't understand the request (a kernel/CLI version mismatch?)",
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export interface ExecSigner {
	main: SigningKey;
	fallback?: SigningKey;
}

export interface ExecDeps {
	fetch?: typeof fetch;
	/** Unix ms. */
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	compile?: (source: string) => Promise<Uint8Array>;
	signer?: ExecSigner;
	io?: Interaction;
	stdin?: () => Promise<string>;
	/** A fresh 32-hex request id. */
	newId?: () => string;
	/** enable / disable: the settings record. */
	oc?: Pick<OpenCloud, "request" | "publishMessage">;
	settingsSigner?: DualSigner;
}

// Arguments -------------------------------------------------------------------------------------------------------------

export interface ExecRequestArgs {
	job: string;
	source: { kind: "eval"; code: string } | { kind: "file"; path: string } | { kind: "stdin" };
	timeout: number;
	label?: string;
}

/** `typetorch exec <JobId> (-e | --file | -)`: checks everything that needs no file, network or key. */
export function parseExecArgs(args: ParsedArgs): ExecRequestArgs {
	const [job, dash, extra] = args.positionals;
	if (job === undefined) throw new UsageError("typetorch exec <JobId> (-e <code> | --file <f.luau> | -)");
	if (!JOB_ID_PATTERN.test(job)) throw new UsageError(`"${job.slice(0, 80)}" isn't a JobId (letters, digits and -; \`typetorch servers\` lists them)`);
	if (job.toLowerCase() === "studio") throw new UsageError("Studio has no remote debug: exec runs on live servers only (use `typetorch studio` locally)");
	if (extra !== undefined || (dash !== undefined && dash !== "-")) throw new UsageError(`unexpected argument "${extra ?? dash}"`);
	const code = flagString(args, "e");
	const file = flagString(args, "file");
	const given = [code !== undefined, file !== undefined, dash === "-"].filter(Boolean).length;
	if (given !== 1) throw new UsageError("give the code exactly one way: -e <code>, --file <f.luau> or - (stdin)");
	const timeout = flagInt(args, "timeout", DEFAULT_TIMEOUT);
	if (timeout < EXEC_TIMEOUT_MIN || timeout > EXEC_TIMEOUT_MAX) throw new UsageError(`--timeout must be ${EXEC_TIMEOUT_MIN}-${EXEC_TIMEOUT_MAX} seconds`);
	let label = flagString(args, "label") ?? (file !== undefined ? basename(file) : undefined);
	if (label !== undefined) {
		label = label.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, LABEL_MAX);
		if (!label) label = undefined;
	}
	const source: ExecRequestArgs["source"] = code !== undefined ? { kind: "eval", code } : file !== undefined ? { kind: "file", path: file } : { kind: "stdin" };
	return { job, source, timeout, ...(label ? { label } : {}) };
}

// Compiling -------------------------------------------------------------------------------------------------------------

/** The Lune script: compiles args[1] into args[2]; a syntax error goes to stderr with exit 3. */
const COMPILE_SCRIPT = `local fs = require("@lune/fs")
local luau = require("@lune/luau")
local process = require("@lune/process")
local stdio = require("@lune/stdio")
local ok, result = pcall(luau.compile, fs.readFile(process.args[1]), { optimizationLevel = 1, debugLevel = 1 })
if not ok then
	stdio.ewrite(tostring(result))
	process.exit(3)
end
fs.writeFile(process.args[2], result)
`;

export class CompileError extends Error {
	override name = "CompileError";
}

/** A Luau compile error without Lune's chunk-name noise: `snippet:1: Expected ...`. */
export function cleanCompileError(text: string): string {
	const first = text.trim().split(/\r?\n/).find((line) => line.trim() && !/^\[Stack|^\s*Script '/.test(line)) ?? text.trim();
	return first
		.trim()
		.replace(/^syntax error:\s*/i, "")
		.replace(/^.*?\[string "[^"]*"\]:/, "snippet:")
		.replace(/^.*?src\.luau:/, "snippet:")
		.replace(/^:?(\d+:)/, "snippet:$1")
		.trim();
}

/** Compiles with Lune in a temp dir (30 s limit). `cwd` is the game repo, where rokit finds the pinned Lune. */
export async function compileWithLune(source: string, cwd: string, lune = luneBinary()): Promise<Uint8Array> {
	const dir = mkdtempSync(join(tmpdir(), "tt-exec-"));
	try {
		writeFileSync(join(dir, "compile.luau"), COMPILE_SCRIPT);
		writeFileSync(join(dir, "src.luau"), source);
		const result = await captureAsync([lune, "run", join(dir, "compile.luau"), join(dir, "src.luau"), join(dir, "out.bin")], { cwd, env: childEnv(), timeoutMs: 30_000 });
		if (result.exitCode === 3) throw new CompileError(cleanCompileError(result.stderr));
		if (result.exitCode === 124) throw new Error("compiling with Lune took over 30 s");
		if (result.exitCode === 127) throw new Error(`Lune isn't installed (\`${lune}\`): add lune to the game repo's rokit.toml (rokit install), or set TYPETORCH_LUNE`);
		if (result.exitCode !== 0 || !existsSync(join(dir, "out.bin"))) throw new Error(`compiling with Lune failed (exit ${result.exitCode}): ${shortBody(`${result.stderr}${result.stdout}`)}`);
		return new Uint8Array(readFileSync(join(dir, "out.bin")));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Refuses what the kernel's VM can't run: a compile error blob (version 0) or a version Fiu doesn't take. */
export function checkBytecode(bytecode: Uint8Array) {
	if (bytecode.length === 0) throw new CompileError("the compiler returned no bytecode");
	const version = bytecode[0];
	if (version === 0) throw new CompileError(cleanCompileError(Buffer.from(bytecode.subarray(1)).toString("utf8")));
	if (version < BYTECODE_VERSION_MIN || version > BYTECODE_VERSION_MAX) {
		throw new CompileError(`bytecode version ${version} isn't one the server's VM takes (${BYTECODE_VERSION_MIN}-${BYTECODE_VERSION_MAX}): use the Lune version the game repo's rokit.toml pins`);
	}
	if (bytecode.length > BYTECODE_MAX) throw new CompileError(`the bytecode is ${bytecode.length} bytes, over the ${BYTECODE_MAX / 1024} KB limit`);
}

// The request -----------------------------------------------------------------------------------------------------------

export interface ExecArgsPayload {
	v: 1;
	id: string;
	h: string;
	exp: number;
	engine: typeof EXEC_ENGINE;
	timeout: number;
	bytecode: string;
	sig: string;
	sigF?: string;
	label?: string;
}

/** The command args (contract v1), signed. `nowMs` = this PC's clock. */
export function buildExecArgs(input: { id: string; job: string; bytecode: Uint8Array; timeout: number; label?: string; nowMs: number; signer: ExecSigner }): { args: ExecArgsPayload; fields: ExecFields } {
	const fields: ExecFields = {
		id: input.id,
		j: input.job,
		h: sha256(input.bytecode),
		exp: Math.floor(input.nowMs / 1000) + EXP_SECONDS,
		engine: EXEC_ENGINE,
		timeout: input.timeout,
	};
	const signatures = signExec(input.signer, fields);
	return {
		fields,
		args: {
			v: 1,
			id: fields.id,
			h: fields.h,
			exp: fields.exp,
			engine: EXEC_ENGINE,
			timeout: fields.timeout,
			bytecode: Buffer.from(input.bytecode).toString("base64"),
			sig: signatures.sig,
			...(signatures.sigF ? { sigF: signatures.sigF } : {}),
			...(input.label ? { label: input.label } : {}),
		},
	};
}

/**
 * The exec signer: the main key (one of typetorch.json "signingPublicKeys", not revoked) and, when typetorch.json has a
 * "fallbackPublicKey", the fallback key too (both checked like deploys).
 */
export function loadExecSigner(proj: Project, args: ParsedArgs): ExecSigner {
	const paths = signingKeyPaths(proj, args);
	const why = "remote exec requests are signed with your prod keys";
	if (proj.config.fallbackPublicKey) return loadSignerOrExplain(proj, paths, why);
	const c = proj.config;
	if (!c.signingPublicKeys?.length) throw new SigningSetupError(`${why}: typetorch.json has no "signingPublicKeys"; set them up with \`typetorch keys init\``);
	let main: ReturnType<typeof readKeyFile>;
	try {
		main = readKeyFile(paths.main, { role: "main", universeId: c.universeId });
	} catch (error) {
		throw new SigningSetupError(`${why}: ${(error as Error).message} (another path: --key-file / TYPETORCH_KEY_FILE)`);
	}
	if (!c.signingPublicKeys.includes(main.info.publicKey)) throw new SigningSetupError(`${why}: the main key (${main.info.path}) is not in typetorch.json "signingPublicKeys"`);
	if ((c.revokedKeys ?? []).includes(main.info.publicKey)) throw new SigningSetupError(`${why}: the main key (${main.info.path}) is revoked; run \`typetorch keys rotate\``);
	return { main: main.key };
}

// Prod rules and the grant ----------------------------------------------------------------------------------------------

/**
 * Whether a server runs prod rules, from its fleet row: a public server, or a prod branch (channel or rules "prod").
 * No row means we can't tell: treated as prod.
 */
export function isProdRules(server: unknown): boolean {
	const s = obj(server);
	if (!Object.keys(s).length) return true;
	return s.serverType === "public" || s.channel === "prod" || s.rules === "prod";
}

export interface ExecGrant {
	/** Unix ms. */
	until: number;
	/** Only this JobId, when set. */
	job?: string;
	/** Unix ms of the grant. */
	at?: number;
}

export const grantPath = (dir: string) => join(dir, "exec-grant.json");
export const logPath = (dir: string) => join(dir, "exec-log.jsonl");

export function readGrant(dir: string): ExecGrant | undefined {
	try {
		const raw = obj(JSON.parse(readFileSync(grantPath(dir), "utf8")));
		if (typeof raw.until !== "number" || !Number.isFinite(raw.until)) return undefined;
		return { until: raw.until, ...(typeof raw.job === "string" ? { job: raw.job } : {}), ...(typeof raw.at === "number" ? { at: raw.at } : {}) };
	} catch {
		return undefined;
	}
}

/** Whether the grant lets this PC exec on `job` now; else why not. */
export function grantAllows(grant: ExecGrant | undefined, job: string, nowMs: number): { ok: true } | { ok: false; why: string } {
	if (!grant) return { ok: false, why: "there is no exec grant" };
	if (grant.until <= nowMs) return { ok: false, why: `the exec grant expired at ${new Date(grant.until).toISOString()}` };
	if (grant.job !== undefined && grant.job !== job) return { ok: false, why: `the exec grant is for server ${grant.job} only` };
	return { ok: true };
}

export const grantCommandFor = (job: string) => `typetorch exec grant --minutes ${GRANT_DEFAULT_MINUTES} --job ${job}`;

// The answer ------------------------------------------------------------------------------------------------------------

export interface Outcome {
	code: 0 | 1 | 2;
	/** "ok", "error", "refused:<code>", "failed", "expired", "no answer". */
	outcome: string;
	message?: string;
}

/** The exit code and outcome of a command view ({ id, state, result?, error? }). */
export function classify(view: unknown): Outcome {
	const v = obj(view);
	const state = v.state;
	if (state === "done") {
		const r = obj(v.result);
		if (r.ok === true) return { code: 0, outcome: "ok" };
		const error = typeof r.error === "string" ? r.error : "failed";
		if (REFUSALS.has(error) && r.traceback === undefined) return { code: 2, outcome: `refused:${error}`, message: REFUSAL_HINTS[error] };
		return { code: 1, outcome: "error", message: error };
	}
	if (state === "failed") {
		const error = typeof v.error === "string" ? v.error : "failed";
		if (REFUSALS.has(error)) return { code: 2, outcome: `refused:${error}`, message: REFUSAL_HINTS[error] };
		if (/unknown op|not allowed|unsupported/i.test(error)) return { code: 2, outcome: "refused:op", message: `${error} (the server's kernel is older than 0.6, or remote exec isn't built in)` };
		return { code: 1, outcome: "failed", message: error };
	}
	if (state === "expired") return { code: 1, outcome: "expired", message: "the server never answered (closed, not on kernel 0.6, or not polling)" };
	return { code: 1, outcome: "no answer", message: `no answer yet (state ${String(state ?? "?")})` };
}

const short = (text: string) => text.replace(/\r?\n$/, "");

/** The answer as lines for a terminal (colors applied). */
export function renderResult(view: unknown): string[] {
	const v = obj(view);
	const r = obj(v.result);
	const lines: string[] = [];
	for (const raw of list(r.output)) {
		const e = obj(raw);
		const text = short(String(e.text ?? ""));
		lines.push(e.kind === "warning" ? yellow(text) : e.kind === "error" ? red(text) : text);
	}
	const returns = list(r.returns);
	returns.forEach((value, i) => lines.push(`${returns.length > 1 ? `[${i + 1}] ` : ""}${JSON.stringify(value, null, 2) ?? "nil"}`));
	if (v.state === "done" && r.ok !== true) {
		lines.push(red(`error: ${String(r.error ?? "failed")}`));
		if (typeof r.traceback === "string" && r.traceback.trim()) for (const line of r.traceback.trimEnd().split(/\r?\n/)) lines.push(red(`  ${line}`));
	}
	for (const note of typeof r.notes === "string" ? [r.notes] : list(r.notes)) lines.push(dim(`note: ${String(note)}`));
	if (r.truncated) lines.push(yellow("(cut: over the output or returns limit)"));
	const ms = typeof r.ms === "number" ? r.ms : typeof v.ms === "number" ? v.ms : undefined;
	const facts = [ms !== undefined ? `${ms} ms` : undefined, typeof r.interrupts === "number" ? `${r.interrupts} interrupts` : undefined].filter(Boolean).join(", ");
	if (v.state === "done") lines.push(dim(`${r.ok === true ? "ok" : "failed"}${facts ? ` in ${facts}` : ""}`));
	return lines;
}

// Backend ---------------------------------------------------------------------------------------------------------------

interface Reply {
	status: number;
	body: Json;
	text: string;
}

function backend(proj: Project, deps: ExecDeps) {
	const url = backendUrl(proj);
	if (!url) throw new UsageError(`the backend isn't configured: set typetorch.json "backend": { "url": ... } (typetorch backend setup --url <url>)`);
	const creds = backendCredentialsWarned();
	if (!creds.admin) throw new UsageError(`the backend's admin token isn't set: put ${ADMIN_TOKEN_VAR} in the game repo's .env (or the environment)`);
	const base = url.replace(/\/+$/, "");
	const host = new URL(base).host;
	const token = creds.admin.value;
	const doFetch = deps.fetch ?? fetch;
	return async (method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 30_000): Promise<Reply> => {
		let response: Response;
		try {
			response = await doFetch(`${base}${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
				...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			throw new Error(fleetNetworkHint(error as Error, host) ?? `the backend at ${host} didn't answer: ${(error as Error).message}`);
		}
		const text = await response.text();
		if (response.status === 401) throw new Error(`the backend refused the admin token (401): check ${ADMIN_TOKEN_VAR} in the game repo's .env`);
		let parsed: Json = {};
		try {
			parsed = obj(text ? JSON.parse(text) : {});
		} catch {
			if (response.ok) throw new Error(`${method} ${path.split("?")[0]} answered something that isn't JSON`);
		}
		if (!response.ok && ![400, 403, 404, 409, 413, 429].includes(response.status)) {
			throw new Error(fleetHint(response.status, text, host) ?? `${method} ${path.split("?")[0]} -> ${response.status} ${shortBody(text)}`);
		}
		return { status: response.status, body: parsed, text };
	};
}

// Commands --------------------------------------------------------------------------------------------------------------

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
	return Buffer.concat(chunks).toString("utf8");
}

function refuse(message: string, extra: Json = {}): 2 {
	if (isJson()) emitJson({ ok: false, refused: true, message, ...extra });
	else console.error(red(`refused: ${message}`));
	return 2;
}

export interface ExecLogEntry {
	t: string;
	job: string;
	id: string;
	label?: string;
	h?: string;
	source: string;
	outcome: string;
	ms?: number;
	error?: string;
}

export function appendExecLog(dir: string, entry: ExecLogEntry) {
	mkdirSync(dir, { recursive: true });
	appendFileSync(logPath(dir), `${JSON.stringify(entry)}\n`);
}

export function readExecLog(dir: string): ExecLogEntry[] {
	if (!existsSync(logPath(dir))) return [];
	const out: ExecLogEntry[] = [];
	for (const line of readFileSync(logPath(dir), "utf8").split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const e = obj(JSON.parse(line));
			if (typeof e.job === "string" && typeof e.source === "string") out.push(e as unknown as ExecLogEntry);
		} catch {
			// a torn line: skipped
		}
	}
	return out;
}

async function runExec(args: ParsedArgs, deps: ExecDeps): Promise<number> {
	const request = parseExecArgs(args);
	const proj = project(args);
	const dir = stateDir(proj.root);
	const now = deps.now ?? Date.now;
	let source: string;
	if (request.source.kind === "eval") source = request.source.code;
	else if (request.source.kind === "file") {
		const path = resolve(request.source.path);
		if (!existsSync(path)) throw new UsageError(`no file ${request.source.path}`);
		source = readFileSync(path, "utf8");
	} else source = await (deps.stdin ?? readStdin)();
	if (!source.trim()) throw new UsageError("the snippet is empty");
	if (Buffer.byteLength(source, "utf8") > SOURCE_MAX) throw new UsageError(`the snippet is over ${SOURCE_MAX / 1024} KB`);
	const call = backend(proj, deps);

	// Which rules the server runs (and that the backend knows it).
	const row = await call("GET", `/v1/fleet/servers/${encodeURIComponent(request.job)}`);
	if (row.status === 403) return refuse(`the backend refused to read server ${request.job} (403): ${typeof row.body.error === "string" ? row.body.error : "the admin role is needed"}`);
	if (row.status === 404 && row.body.state === undefined) return refuse(`the backend doesn't know server ${request.job} (\`typetorch servers\` lists the live ones)`);
	const state = typeof row.body.state === "string" ? row.body.state : "unknown";
	if (state === "closed" || state === "gone" || state === "unknown") return refuse(`server ${request.job} is ${state === "unknown" ? "unknown to the backend" : state} (\`typetorch servers\` lists the live ones)`);
	if (state === "lost") warn(`server ${request.job} missed its heartbeats lately (lost); trying anyway`);
	const prod = isProdRules(row.body.server);
	if (prod) {
		const allowed = grantAllows(readGrant(dir), request.job, now());
		if (!allowed.ok) {
			return refuse(
				`server ${request.job} runs prod rules (a public server or a prod branch) and ${allowed.why}. The owner grants it at their own terminal: ${grantCommandFor(request.job)}` +
					" (agents: ask the owner; never make a grant yourself)",
				{ grant: grantCommandFor(request.job) },
			);
		}
	}

	const bytecode = await (deps.compile ?? ((code: string) => compileWithLune(code, proj.root)))(source);
	checkBytecode(bytecode);
	const signer = deps.signer ?? loadExecSigner(proj, args);
	const id = (deps.newId ?? (() => randomBytes(16).toString("hex")))();
	const { args: payload, fields } = buildExecArgs({ id, job: request.job, bytecode, timeout: request.timeout, label: request.label, nowMs: now(), signer });

	// Signed and about to leave this PC: from here on every path is logged, a throw too (the server may have run it).
	let logged = false;
	const log = (outcome: string, ms?: number, error?: string) => {
		logged = true;
		appendExecLog(dir, { t: new Date(now()).toISOString(), job: request.job, id, ...(request.label ? { label: request.label } : {}), h: fields.h, source, outcome, ...(ms !== undefined ? { ms } : {}), ...(error ? { error } : {}) });
	};

	if (!isJson()) info(dim(`exec ${id.slice(0, 8)} on ${request.job}${prod ? " (prod rules, granted)" : ""}: ${bytecode.length} bytes of bytecode, timeout ${request.timeout} s`));
	try {
		const posted = await call("POST", `/v1/fleet/servers/${encodeURIComponent(request.job)}/exec`, { args: payload, wait: POST_WAIT }, (POST_WAIT + 15) * 1000);
		if (posted.status !== 200 && posted.status !== 202) {
			const why = typeof posted.body.error === "string" ? posted.body.error : shortBody(posted.text);
			if (posted.status === 404 && !posted.body.error) throw new Error("the backend has no exec route (POST /v1/fleet/servers/<job>/exec): update the backend");
			log(`refused:http-${posted.status}`, undefined, why);
			return refuse(`the backend refused the exec (${posted.status}): ${why}`);
		}
		let view: Json = posted.body;
		const commandId = typeof view.id === "string" ? view.id : id;
		const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
		const deadline = now() + (request.timeout + 45) * 1000;
		while ((view.state === "queued" || view.state === "sent") && now() < deadline) {
			await sleep(1000);
			const polled = await call("GET", `/v1/fleet/servers/${encodeURIComponent(request.job)}/commands/${encodeURIComponent(commandId)}`);
			if (polled.status === 404) {
				view = { ...view, state: "expired" };
				break;
			}
			view = polled.body;
		}
		const outcome = classify(view);
		const r = obj(view.result);
		const ms = typeof r.ms === "number" ? r.ms : typeof view.ms === "number" ? view.ms : undefined;
		log(outcome.outcome, ms, outcome.code === 0 ? undefined : (outcome.message ?? (typeof r.error === "string" ? r.error : undefined)));
		if (isJson()) {
			emitJson(view);
			return outcome.code;
		}
		for (const line of renderResult(view)) info(line);
		if (outcome.code === 2) console.error(red(`refused: ${outcome.outcome.slice("refused:".length)}${outcome.message ? `: ${outcome.message}` : ""}`));
		else if (outcome.code === 1 && view.state !== "done") console.error(red(`error: ${outcome.message ?? outcome.outcome}`));
		return outcome.code;
	} catch (error) {
		if (!logged) log("unknown", undefined, (error as Error).message);
		throw error;
	}
}

async function grantCommand(args: ParsedArgs, deps: ExecDeps): Promise<number> {
	if (args.positionals.length > 1) throw new UsageError(`unexpected argument "${args.positionals[1]}"`);
	const minutes = flagInt(args, "minutes", GRANT_DEFAULT_MINUTES);
	if (minutes < 1 || minutes > GRANT_MAX_MINUTES) throw new UsageError(`--minutes must be 1-${GRANT_MAX_MINUTES}`);
	const job = flagString(args, "job");
	if (job !== undefined && !JOB_ID_PATTERN.test(job)) throw new UsageError(`"${job.slice(0, 80)}" isn't a JobId`);
	const io = deps.io ?? interaction();
	if (!io.interactive) {
		return refuse("an exec grant needs the owner at an interactive terminal (stdin, stdout and stderr all terminals); agents and scripts can't make one");
	}
	const proj = project(args);
	const now = (deps.now ?? Date.now)();
	const question = `Let this PC (and agents on it) run exec snippets on ${job ? `prod-rules server ${job}` : "EVERY prod-rules server (public servers, prod branches)"} for ${minutes} minutes?`;
	if (!(await io.confirm(question))) return refuse("cancelled; no grant written");
	const grant: ExecGrant = { until: now + minutes * 60_000, ...(job ? { job } : {}), at: now };
	const dir = stateDir(proj.root);
	mkdirSync(dir, { recursive: true });
	writeFileSync(grantPath(dir), `${JSON.stringify(grant, null, "\t")}\n`);
	if (isJson()) emitJson(grant);
	else info(bold(`exec grant: ${job ? `server ${job}` : "every prod-rules server"} until ${new Date(grant.until).toISOString()} (typetorch exec revoke ends it)`));
	return 0;
}

function revokeCommand(args: ParsedArgs): number {
	if (args.positionals.length > 1) throw new UsageError(`unexpected argument "${args.positionals[1]}"`);
	const dir = stateDir(project(args).root);
	const had = existsSync(grantPath(dir));
	rmSync(grantPath(dir), { force: true });
	if (isJson()) emitJson({ revoked: had });
	else info(had ? "exec grant revoked" : dim("no exec grant"));
	return 0;
}

function logCommand(args: ParsedArgs): number {
	if (args.positionals.length > 1) throw new UsageError(`unexpected argument "${args.positionals[1]}"`);
	const limit = flagInt(args, "limit", 20);
	const entries = readExecLog(stateDir(project(args).root)).slice(-Math.max(1, limit));
	if (isJson()) {
		emitJson({ entries });
		return 0;
	}
	if (!entries.length) {
		info(dim("no execs from this PC yet"));
		return 0;
	}
	for (const e of entries) {
		const first = e.source.split(/\r?\n/).find((line) => line.trim()) ?? "";
		const outcome = e.outcome === "ok" ? e.outcome : e.outcome.startsWith("refused") ? yellow(e.outcome) : red(e.outcome);
		info(`${e.t.slice(0, 19).replace("T", " ")}  ${e.job}  ${e.id.slice(0, 8)}  ${outcome}${e.ms !== undefined ? ` ${e.ms} ms` : ""}  ${e.label ? `${e.label}  ` : ""}${dim(first.slice(0, 80))}`);
	}
	info(dim(`full sources: ${logPath(stateDir(project(args).root))}`));
	return 0;
}

/** `exec enable [--prod]` / `exec disable`: backend.exec in the signed settings record. */
async function switchCommand(args: ParsedArgs, deps: ExecDeps, enable: boolean): Promise<number> {
	if (args.positionals.length > 1) throw new UsageError(`unexpected argument "${args.positionals[1]}"`);
	const prod = flagBool(args, "prod");
	if (prod && !enable) throw new UsageError("exec disable takes no --prod (it turns exec off everywhere; `exec enable` turns prod off and keeps dev)");
	const proj = project(args);
	if (prod) {
		const io = deps.io ?? interaction();
		if (!io.interactive) return refuse("turning remote exec on for prod-rules servers needs the owner at an interactive terminal");
		if (!(await io.confirm("Turn remote exec ON for prod-rules servers (public servers, prod branches)? Code signed by your keys can then run there"))) {
			return refuse("cancelled; nothing written");
		}
	}
	const next: BackendExec = enable ? { enabled: true, rules: prod ? ["dev", "prod"] : ["dev"] } : { enabled: false, rules: ["dev"] };
	let noBackend = false;
	const mutate = (body: SettingsBody): SettingsBody | undefined => {
		if (!body.backend) {
			noBackend = true;
			return undefined;
		}
		const before = body.backend.exec;
		if (before && before.enabled === next.enabled && JSON.stringify(before.rules) === JSON.stringify(next.rules)) return undefined;
		if (!enable && before) next.rules = [...before.rules];
		return { ...body, backend: { ...body.backend, exec: next } };
	};
	const what = enable ? `exec enable${prod ? " --prod" : ""}` : "exec disable";
	const oc = deps.oc ?? openCloud("deploy")!;
	const signer = deps.settingsSigner ?? settingsSigner(proj, args);
	const result = await changeSettings({ proj, oc, signer, mutate, what, noPing: flagBool(args, "no-ping"), now: deps.now ? () => new Date(deps.now!()) : undefined, fetch: deps.fetch });
	if (noBackend) throw new Error("the settings record has no backend section: run `typetorch backend setup` first (servers get exec through the backend); nothing was written");
	if (isJson()) {
		emitJson({ outcome: result.outcome ?? null, seq: result.seq ?? null, pinged: result.pinged ?? false, exec: result.after?.backend?.exec ?? next });
		return 0;
	}
	reportChange(result, what);
	const exec = result.after?.backend?.exec ?? next;
	info(dim(`  remote exec ${exec.enabled ? `on for ${exec.rules.join(" + ")} rules${exec.rules.includes("prod") ? "" : " (prod-rules servers refuse)"}` : "off"}; kernels before 0.6 ignore it`));
	return 0;
}

const SUBCOMMANDS = new Set(["grant", "revoke", "enable", "disable", "log"]);

/** Runs `typetorch exec ...` and returns its exit code. */
export async function execRun(args: ParsedArgs, deps: ExecDeps = {}): Promise<number> {
	const [sub] = args.positionals;
	if (sub === undefined) throw new UsageError("typetorch exec <JobId> (-e <code> | --file <f.luau> | -), or grant | revoke | enable | disable | log");
	if (SUBCOMMANDS.has(sub)) {
		for (const flag of ["e", "file", "timeout", "label"]) if (args.flags[flag] !== undefined) throw new UsageError(`exec ${sub} takes no --${flag}`);
		if (sub === "grant") return grantCommand(args, deps);
		if (sub === "revoke") return revokeCommand(args);
		if (sub === "log") return logCommand(args);
		return switchCommand(args, deps, sub === "enable");
	}
	for (const flag of ["minutes", "job", "prod", "limit"]) if (args.flags[flag] !== undefined) throw new UsageError(`--${flag} belongs to exec grant / enable / log`);
	return runExec(args, deps);
}

/** The entry point: sets the process exit code (1 snippet error, 2 refused). */
export async function execCommand(args: ParsedArgs, deps: ExecDeps = {}) {
	const code = await execRun(args, deps);
	if (code !== 0) process.exitCode = code;
}
