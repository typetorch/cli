/**
 * Twin (plans/41, kernel 0.5.13): copy a live server's state into a fresh Team Test server running the same build, so
 * a prod bug can be reproduced on demand. `typetorch twin <jobId>` (commands/twin.ts) drives this:
 *
 *   1. CAPTURE on the source server (a Game Server API task on `<jobId>`): through the kernel's attribute box
 *      (ServerStorage.TypeTorchRehearsal, the swap rehearsal's protocol), "twinCapture" with a ticket signed with the
 *      place's prod keys (signing.ts TwinFields, order "capture", this JobId). The kernel snapshots its persist store
 *      (minus its own keys) and the game's twin hooks (framework 0.7.9 `TypeTorch.twin`), strips every secret it knows,
 *      SerializeValues and zstd-compresses each part into one TTW1 container and holds it in memory (10 minutes, until
 *      read). The task then reads it back in 1 MiB base64 chunks ("twinRead"), up to TASK_DATA_CHARS per task (a task's
 *      results are at most 4 MB); more tasks read the rest.
 *   2. The container stays in memory (a 0600 file only with --save) and its header is checked here: same place, a
 *      build to run, the parts.
 *   3. RESTORE on a new TEAM_TEST server on the snapshot's place version (GameServers.withServer: always stopped, on
 *      Ctrl+C too): wait for the kernel (0.5.13: the box says Twin = 1), "twinBegin" with a restore ticket (this new
 *      JobId, the build, the container's SHA-256 and base64 length), "twinPut" the chunks (tasks of at most
 *      TASK_DATA_CHARS), "twinRestore": the kernel checks the hash, stops its generation, puts the persist store back,
 *      swaps to the snapshot's build through its real swap path and runs the game's restore hooks.
 *   4. --run files run on the twin through `typetorch preview exec`'s wrapper (preview.ts execScript/parseExec). With
 *      --keep the twin is also written to previews.json, so `typetorch preview exec --server <jobId>` reaches it from
 *      another terminal (on places with "preview": { "enabled": true }); it is kept alive (a tiny task every minute)
 *      until --keep minutes pass without an exec, Ctrl+C or `preview stop`, then stopped.
 *
 * Nothing is stored at rest by TypeTorch beyond the local file: no DataStore, MemoryStore or backend copy. Roblox keeps
 * each task's results (here: the snapshot's chunks) for 24 hours, readable by holders of the universe's
 * luau-execution-session:read scope, who can run code on its servers anyway.
 */
import { createHash, randomUUID } from "node:crypto";
import type { GameServer, GameServerLog, GameServers, GameServerTask, PlaceRef } from "./gameservers.ts";
import { taskSucceeded } from "./gameservers.ts";
import { debug } from "./log.ts";
import { execScript, parseExec, type ExecResult } from "./preview.ts";
import { REHEARSAL_HOOK } from "./rehearsal.ts";
import { type DualSigner, signTwinDual, type TwinFields } from "./signing.ts";

export const TWIN_FORMAT = "TTW1";
/** The kernel's box says `Twin` = this. */
export const TWIN_PROTOCOL = 1;
/** The first kernel with twin. */
export const TWIN_KERNEL = "0.5.13";
/** Ticket lifetime (the kernel takes at most 15 min ahead). */
export const TWIN_TICKET_SECONDS = 14 * 60;
/** The kernel's chunk (base64 characters). */
export const TWIN_CHUNK = 1024 * 1024;
/** Base64 characters per task, in results (capture/read) or in the script (put): under the 4 MB task limits. */
export const TASK_DATA_CHARS = 3 * TWIN_CHUNK;
/** The kernel's container cap (24 MiB) in base64 characters, plus slack. */
export const MAX_SNAPSHOT_CHARS = Math.ceil((24 * 1024 * 1024 * 4) / 3) + 4096;
/** How long a wait task waits for the twin's kernel to boot. */
export const KERNEL_WAIT_SECONDS = 90;
/** --keep's cap, minutes. */
export const MAX_KEEP_MINUTES = 60;
/** However often it is used, a twin is stopped after this long (a Team Test server holding a copy of player data). */
export const TWIN_KEEP_HARD_MINUTES = 120;

export class TwinError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TwinError";
	}
}

export interface TwinMeta {
	jobId?: string;
	placeId?: number;
	placeVersion?: number;
	serverType?: string;
	kernel?: string;
	branch?: string;
	generation?: string;
	artifactId?: string;
	assetId?: string;
	at?: number;
	players?: number;
	hooks?: number;
}

export interface TwinHeader {
	v: number;
	meta: TwinMeta;
	parts: { name: string; size: number; raw: number }[];
	notes: string[];
}

export interface Snapshot {
	/** The TTW1 container. */
	bytes: Buffer;
	header: TwinHeader;
	/** Lowercase hex SHA-256 of `bytes`. */
	hash: string;
	/** base64 of `bytes`. */
	base64: string;
}

/** Parses and checks a TTW1 container (the kernel's Twin.encode layout). */
export function parseSnapshot(bytes: Buffer): Snapshot {
	if (bytes.length < 8 || bytes.subarray(0, 4).toString("latin1") !== TWIN_FORMAT) throw new TwinError("not a TypeTorch twin snapshot (no TTW1 mark)");
	const headerLength = bytes.readUInt32LE(4);
	if (8 + headerLength > bytes.length) throw new TwinError("the snapshot is cut short (header)");
	let header: TwinHeader;
	try {
		header = JSON.parse(bytes.subarray(8, 8 + headerLength).toString("utf8"));
	} catch {
		throw new TwinError("the snapshot's header is not JSON");
	}
	if (!header || typeof header !== "object" || !Array.isArray(header.parts) || typeof header.meta !== "object" || header.meta === null) throw new TwinError("the snapshot's header is malformed");
	if (!Array.isArray(header.notes)) header.notes = [];
	let total = 0;
	for (const part of header.parts) {
		if (typeof part?.name !== "string" || !Number.isSafeInteger(part.size) || part.size < 0) throw new TwinError("a part entry is malformed");
		total += part.size;
	}
	if (8 + headerLength + total !== bytes.length) throw new TwinError(`the snapshot's parts don't add up (${bytes.length - 8 - headerLength} bytes after the header, parts say ${total})`);
	return { bytes, header, hash: createHash("sha256").update(bytes).digest("hex"), base64: bytes.toString("base64") };
}

/** The snapshot's build as an asset id (the restore ticket's `a`). */
export function snapshotAssetId(snapshot: Snapshot): number {
	const id = Number(snapshot.header.meta.assetId);
	if (!Number.isSafeInteger(id) || id <= 0) throw new TwinError("the snapshot names no build (no generation ran on the source server)");
	return id;
}

export function newNonce(): string {
	return `${Date.now().toString(36)}-${randomUUID().slice(0, 13)}`;
}

export type TwinTicket = TwinFields & { sig: string; sigF: string };

export function signCapture(signer: DualSigner, jobId: string, nonce: string, now = Date.now()): TwinTicket {
	const fields: TwinFields = { o: "capture", j: jobId, a: 0, h: "", l: 0, x: Math.floor(now / 1000) + TWIN_TICKET_SECONDS, n: nonce };
	return { ...fields, ...signTwinDual(signer, fields) };
}

export function signRestore(signer: DualSigner, jobId: string, snapshot: Snapshot, nonce: string, now = Date.now()): TwinTicket {
	const fields: TwinFields = { o: "restore", j: jobId, a: snapshotAssetId(snapshot), h: snapshot.hash, l: snapshot.base64.length, x: Math.floor(now / 1000) + TWIN_TICKET_SECONDS, n: nonce };
	return { ...fields, ...signTwinDual(signer, fields) };
}

// Task scripts ----------------------------------------------------------------------------------------------------------

/** The input travels as JSON in a long bracket string (no Luau code is built from it). */
function embed(script: string, config: unknown): string {
	const json = JSON.stringify(config);
	if (json.includes("]==]")) throw new TwinError("the twin input can't be embedded in the task script");
	return script.replace("__CONFIG__", () => json);
}

/** A request's JSON text without its id (the task prepends it). */
function body(action: string, args: Record<string, unknown> = {}): string {
	return JSON.stringify({ action, args });
}

export function captureScript(ticket: TwinTicket, budget = TASK_DATA_CHARS): string {
	return embed(READ_SCRIPT, { hook: REHEARSAL_HOOK, wait: 20, budget, idPrefix: ticket.n, capture: body("twinCapture", { ticket }) });
}

export function readScript(capture: string, offset: number, budget = TASK_DATA_CHARS): string {
	return embed(READ_SCRIPT, { hook: REHEARSAL_HOOK, wait: 20, budget, idPrefix: `read-${offset}`, read: { capture, offset } });
}

export function waitScript(waitSeconds = KERNEL_WAIT_SECONDS): string {
	return embed(WAIT_SCRIPT, { hook: REHEARSAL_HOOK, wait: waitSeconds, status: body("status") });
}

/** One upload task: `begin` (first task), the chunks from `offset`, `restore` (last task). */
export function restoreScript(step: { ticket?: TwinTicket; offset: number; data: string; restore?: { artifactId?: string } }, nonce: string): string {
	const puts: { offset: number; data: string }[] = [];
	for (let at = 0; at < step.data.length; at += TWIN_CHUNK) puts.push({ offset: step.offset + at, data: step.data.slice(at, at + TWIN_CHUNK) });
	return embed(RESTORE_SCRIPT, {
		hook: REHEARSAL_HOOK,
		idPrefix: `${nonce}-${step.offset}`,
		begin: step.ticket ? body("twinBegin", { ticket: step.ticket }) : null,
		puts,
		restore: step.restore ? body("twinRestore", { artifactId: step.restore.artifactId ?? null }) : null,
	});
}

export const KEEPALIVE_SCRIPT = `return game.JobId`;

// Plain Luau strings only (no backticks: these are TypeScript template literals).
const PRELUDE = String.raw`--!nonstrict
local HttpService = game:GetService("HttpService")
local ServerStorage = game:GetService("ServerStorage")
local CONFIG = HttpService:JSONDecode([==[__CONFIG__]==])
local out = { jobId = game.JobId, placeVersion = game.PlaceVersion }
-- One request to the kernel's box: Request = {"id":..,<body>}, then poll Reply for the same id.
local seq = 0
local function call(box, body, timeout)
	seq += 1
	local id = tostring(CONFIG.idPrefix or "twin") .. "-" .. seq
	box:SetAttribute("Request", '{"id":' .. HttpService:JSONEncode(id) .. "," .. string.sub(body, 2))
	local deadline = os.clock() + timeout
	while os.clock() < deadline do
		local raw = box:GetAttribute("Reply")
		if typeof(raw) == "string" then
			local ok, reply = pcall(HttpService.JSONDecode, HttpService, raw)
			if ok and typeof(reply) == "table" and reply.id == id then
				return reply
			end
		end
		task.wait(0.05)
	end
	return { ok = false, error = "no reply within " .. timeout .. " s" }
end
local function findBox(wait)
	local deadline = os.clock() + wait
	repeat
		local box = ServerStorage:FindFirstChild(CONFIG.hook)
		if box and box:IsA("Configuration") then
			return box
		end
		task.wait(0.25)
	until os.clock() > deadline
	return nil
end
local function kernelVersion()
	local folder = game:GetService("ServerScriptService"):FindFirstChild("TypeTorchKernel")
	local version = folder and folder:GetAttribute("KernelVersion")
	return if typeof(version) == "string" then version else nil
end
`;

const READ_SCRIPT = `${PRELUDE}
local box = findBox(CONFIG.wait)
out.kernel = kernelVersion()
if not box then
	out.error = "no kernel box (ServerStorage." .. CONFIG.hook .. ") within " .. CONFIG.wait .. " s"
	return HttpService:JSONEncode(out)
end
out.twin = box:GetAttribute("Twin")
if out.twin ~= 1 then
	out.error = "the kernel has no twin (needs kernel 0.5.13+)"
	return HttpService:JSONEncode(out)
end
local capture, offset
if CONFIG.capture then
	local reply = call(box, CONFIG.capture, 60)
	reply.id = nil
	out.capture = reply
	if not reply.ok then
		return HttpService:JSONEncode(out)
	end
	capture, offset = reply.capture, 0
else
	capture, offset = CONFIG.read.capture, CONFIG.read.offset
end
local chunks, got = {}, 0
while got < CONFIG.budget do
	local piece = call(box, HttpService:JSONEncode({ action = "twinRead", args = { capture = capture, offset = offset } }), 30)
	if not piece.ok then
		out.readError = piece.error
		break
	end
	table.insert(chunks, piece.data)
	got += #piece.data
	offset = piece.next
	if piece.done then
		out.done = true
		break
	end
end
out.data = table.concat(chunks)
out.next = offset
return HttpService:JSONEncode(out)
`;

const WAIT_SCRIPT = `${PRELUDE}
local started = os.clock()
local status
while os.clock() - started < CONFIG.wait do
	local box = findBox(1)
	if box then
		out.twin = box:GetAttribute("Twin")
		if out.twin ~= 1 and box:GetAttribute("Protocol") ~= nil then
			break
		end
		status = call(box, CONFIG.status, 10)
		if status.ok and status.generation and not status.busy then
			break
		end
	end
	task.wait(0.5)
end
out.kernel = kernelVersion()
out.waited = os.clock() - started
if status then
	status.id = nil
	out.status = status
end
return HttpService:JSONEncode(out)
`;

const RESTORE_SCRIPT = `${PRELUDE}
local box = findBox(10)
if not box then
	out.error = "no kernel box"
	return HttpService:JSONEncode(out)
end
if CONFIG.begin then
	local reply = call(box, CONFIG.begin, 20)
	reply.id = nil
	out.begin = reply
	if not reply.ok then
		return HttpService:JSONEncode(out)
	end
end
out.puts = 0
for _, put in CONFIG.puts do
	local reply = call(box, HttpService:JSONEncode({ action = "twinPut", args = put }), 20)
	if not reply.ok then
		out.putError = tostring(reply.error) .. " (offset " .. put.offset .. ")"
		return HttpService:JSONEncode(out)
	end
	out.puts += 1
	out.have = reply.have
end
if CONFIG.restore then
	local reply = call(box, CONFIG.restore, 150)
	reply.id = nil
	out.restore = reply
end
return HttpService:JSONEncode(out)
`;

// Results ---------------------------------------------------------------------------------------------------------------

/** Task results are JSON-encoded values; the scripts return one JSON string: decode until it is a table. */
export function taskResult(task: GameServerTask, what: string): Record<string, any> {
	let value: unknown = task.results[0];
	for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
		try {
			value = JSON.parse(value as string);
		} catch {
			throw new TwinError(`the ${what} task returned ${String(value).slice(0, 300)}, not JSON`);
		}
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TwinError(`the ${what} task returned no result table`);
	return value as Record<string, any>;
}

function taskFailure(task: GameServerTask, what: string): string {
	return `the ${what} task ended ${task.state}${task.error ? `: ${task.error.code ?? ""} ${task.error.message ?? ""}`.trimEnd() : ""}`;
}

async function runChecked(gs: GameServers, server: Pick<GameServer, "jobId" | "place">, script: string, timeout: number, what: string): Promise<Record<string, any>> {
	const task = await gs.runTask(server, script, timeout);
	if (!taskSucceeded(task)) throw new TwinError(taskFailure(task, what));
	return taskResult(task, what);
}

// Capture -----------------------------------------------------------------------------------------------------------------

export interface CaptureReport {
	snapshot: Snapshot;
	/** What the kernel said about it. */
	capture: { size: number; length: number; parts: number; notes: number; ms?: number };
	kernel?: string;
	tasks: number;
}

/** Captures `jobId`'s state and reads it back (one task, more when it is over TASK_DATA_CHARS). */
export async function captureServer(gs: GameServers, place: PlaceRef, jobId: string, signer: DualSigner, options: { nonce?: string; now?: number; onWait?: (text: string) => void } = {}): Promise<CaptureReport> {
	const server = { jobId, place };
	const ticket = signCapture(signer, jobId, options.nonce ?? newNonce(), options.now ?? Date.now());
	options.onWait?.(`capturing server ${jobId}`);
	const first = await runChecked(gs, server, captureScript(ticket), 120, "capture");
	if (typeof first.error === "string") throw new TwinError(`server ${jobId}${first.kernel ? ` (kernel ${first.kernel})` : ""}: ${first.error}`);
	const capture = first.capture;
	if (!capture?.ok) throw new TwinError(`the kernel refused the capture: ${capture?.error ?? "no answer"}`);
	if (typeof capture.capture !== "string" || !Number.isSafeInteger(capture.length) || typeof capture.hash !== "string") throw new TwinError("the kernel's capture answer is malformed");
	if (capture.length > MAX_SNAPSHOT_CHARS) throw new TwinError(`the snapshot is ${capture.length} base64 characters, over the ${MAX_SNAPSHOT_CHARS} cap`);
	const pieces: string[] = [typeof first.data === "string" ? first.data : ""];
	let have = pieces[0].length;
	let done = first.done === true;
	let next = Number(first.next ?? have);
	let tasks = 1;
	if (typeof first.readError === "string" && !done) throw new TwinError(`reading the capture failed: ${first.readError}`);
	while (!done) {
		if (tasks > Math.ceil(MAX_SNAPSHOT_CHARS / TASK_DATA_CHARS) + 2) throw new TwinError("reading the capture took too many tasks");
		options.onWait?.(`reading the capture (${Math.round((100 * have) / capture.length)} %)`);
		const more = await runChecked(gs, server, readScript(capture.capture, next), 120, "read");
		tasks++;
		if (typeof more.error === "string") throw new TwinError(more.error);
		if (typeof more.data === "string" && more.data.length > 0) {
			pieces.push(more.data);
			have += more.data.length;
		}
		if (typeof more.readError === "string" && more.done !== true) throw new TwinError(`reading the capture failed: ${more.readError}`);
		done = more.done === true;
		const after = Number(more.next ?? next);
		if (!done && after <= next) throw new TwinError("reading the capture made no progress");
		next = after;
	}
	const text = pieces.join("");
	if (text.length !== capture.length) throw new TwinError(`the capture read back ${text.length} of ${capture.length} base64 characters`);
	const bytes = Buffer.from(text, "base64");
	const snapshot = parseSnapshot(bytes);
	if (snapshot.hash !== capture.hash) throw new TwinError("the capture's SHA-256 doesn't match what the kernel said");
	return { snapshot, capture: { size: capture.size, length: capture.length, parts: capture.parts, notes: capture.notes, ms: capture.ms }, kernel: first.kernel, tasks };
}

// Restore -----------------------------------------------------------------------------------------------------------------

export interface RestoreAnswer {
	ok: boolean;
	error?: string;
	seconds?: number;
	generation?: string;
	persist?: number;
	parts?: number;
	/** How many notes the snapshot carries (the notes themselves are in its header). */
	notes?: number;
	hooks?: Record<string, { ok: boolean; error?: string }>;
	/** Failed hooks in all, and answers the kernel left out (it keeps 50, failed ones first). */
	hooksFailed?: number;
	hooksCut?: number;
}

export interface TwinServerReport {
	server: GameServer;
	kernel?: string;
	restore: RestoreAnswer;
	tasks: number;
}

/** Waits for the twin's kernel, then begins, uploads and restores. Throws TwinError for anything that stops it. */
export async function restoreOnServer(gs: GameServers, server: GameServer, snapshot: Snapshot, signer: DualSigner, options: { nonce?: string; now?: number; onWait?: (text: string) => void } = {}): Promise<TwinServerReport> {
	options.onWait?.(`Team Test server ${server.jobId} on place v${server.placeVersion ?? "?"}: waiting for the kernel`);
	const waited = await runChecked(gs, server, waitScript(), KERNEL_WAIT_SECONDS + 30, "wait");
	const status = waited.status;
	if (waited.twin !== TWIN_PROTOCOL) throw new TwinError(`the place's kernel${waited.kernel ? ` ${waited.kernel}` : ""} has no twin (needs kernel ${TWIN_KERNEL}+, ServerStorage.${REHEARSAL_HOOK} with Twin = 1)`);
	if (!status?.ok || !status.generation) throw new TwinError(`the twin's kernel${waited.kernel ? ` ${waited.kernel}` : ""} didn't get a generation running within ${KERNEL_WAIT_SECONDS} s`);
	const nonce = options.nonce ?? newNonce();
	const ticket = signRestore(signer, server.jobId, snapshot, nonce, options.now ?? Date.now());
	const text = snapshot.base64;
	let tasks = 1;
	let offset = 0;
	let restore: RestoreAnswer | undefined;
	do {
		const data = text.slice(offset, offset + TASK_DATA_CHARS);
		const last = offset + data.length >= text.length;
		options.onWait?.(last ? "uploading the snapshot and restoring" : `uploading the snapshot (${Math.round((100 * offset) / text.length)} %)`);
		const step = await runChecked(gs, server, restoreScript({ ...(offset === 0 ? { ticket } : {}), offset, data, ...(last ? { restore: { artifactId: snapshot.header.meta.artifactId } } : {}) }, nonce), last ? 240 : 120, "restore");
		tasks++;
		if (typeof step.error === "string") throw new TwinError(step.error);
		if (step.begin && !step.begin.ok) throw new TwinError(`the twin's kernel refused the restore ticket: ${step.begin.error ?? "no answer"}`);
		if (typeof step.putError === "string") throw new TwinError(`the upload failed: ${step.putError}`);
		offset += data.length;
		if (last) {
			const answer = step.restore;
			if (!answer || typeof answer !== "object") throw new TwinError("the restore gave no answer");
			restore = {
				ok: answer.ok === true,
				...(typeof answer.error === "string" ? { error: answer.error } : {}),
				...(typeof answer.seconds === "number" ? { seconds: answer.seconds } : {}),
				...(typeof answer.generation === "string" ? { generation: answer.generation } : {}),
				...(typeof answer.persist === "number" ? { persist: answer.persist } : {}),
				...(typeof answer.parts === "number" ? { parts: answer.parts } : {}),
				...(typeof answer.notes === "number" ? { notes: answer.notes } : {}),
				hooks: answer.hooks && typeof answer.hooks === "object" && !Array.isArray(answer.hooks) ? answer.hooks : {},
				...(typeof answer.hooksFailed === "number" ? { hooksFailed: answer.hooksFailed } : {}),
				...(typeof answer.hooksCut === "number" ? { hooksCut: answer.hooksCut } : {}),
			};
		}
	} while (!restore);
	debug(`twin restore: ${JSON.stringify(restore)}`);
	return { server, kernel: waited.kernel, restore, tasks };
}

/** Runs a Luau file on the twin as one task, through `typetorch preview exec`'s wrapper (prints, returns, errors). */
export async function runOnTwin(gs: GameServers, server: Pick<GameServer, "jobId" | "place">, code: string, timeoutSeconds = 120): Promise<ExecResult> {
	const started = Date.now();
	const task = await gs.runTask(server, execScript(code, { expression: false }), timeoutSeconds);
	let logs: GameServerLog[] = [];
	try {
		logs = await gs.taskLogs(server, task.taskId, 2);
	} catch (error) {
		debug(`twin task logs unreadable: ${(error as Error).message}`);
	}
	return parseExec(task, logs, server.jobId, Date.now() - started);
}

/** Keeps the twin alive for `minutes` (a tiny task each minute); resolves early when `stop()` says so. */
export async function keepAlive(gs: GameServers, server: GameServer, minutes: number, options: { sleep?: (ms: number) => Promise<void>; onTick?: (left: number) => void; stop?: () => boolean } = {}): Promise<number> {
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	let ticks = 0;
	for (let left = minutes; left > 0; left--) {
		if (options.stop?.()) break;
		options.onTick?.(left);
		await sleep(60_000);
		if (options.stop?.()) break;
		const task = await gs.runTask(server, KEEPALIVE_SCRIPT, 30);
		ticks++;
		if (!taskSucceeded(task)) throw new TwinError(`the twin stopped answering (${taskFailure(task, "keep-alive")})`);
	}
	return ticks;
}
