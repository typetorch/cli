/**
 * Swap rehearsal: the cloud test on a REAL Team Test server (gameservers.ts) with the REAL kernel, as the default when
 * the key may use the Game Server API. Otherwise the classic gate (cloudtest.ts: one Luau Execution task, stub kernel)
 * runs, with one line saying why.
 *
 * What it does, on the place's latest published version (what live servers run):
 *   1. start a TEAM_TEST server there (never TEAM_CREATE: see gameservers.ts);
 *   2. task "prepare": wait for the place's kernel to boot and open its rehearsal box (below); report the kernel;
 *   3. task "rehearse", through the box only (the kernel's real swap path), after the kernel accepts a signed ticket:
 *      - make sure the server runs the FROM artifact (the branch's live head: what live servers run now);
 *      - put a known value in the kernel's persist store; run it for a moment (errors here are the live build's: warnings);
 *      - swap to the candidate (timed), run it for `seconds` collecting every error (failures), check the persist value
 *        crossed the swap, measure memory, then stop the generation the real way (within the stop deadline), and
 *        report errors after the stop and instances it left behind (warnings, as in the classic gate);
 *   4. always stop the server (DELETE), also on a failure and on Ctrl+C.
 *
 * Fallback happens only BEFORE the rehearsal starts (probe refused, no live head to swap from, the server can't be
 * created, the place's kernel has no hook). Once it has started, a failure is a failure, never a classic pass.
 *
 * The kernel's rehearsal box (protocol 2, kernel 0.5.11): `ServerStorage.TypeTorchRehearsal`, a Configuration the kernel
 * creates on non-public servers only (a Team Test server reads as reserved). Game Server API task threads are sandboxed:
 * they can't require the kernel's modules or invoke a BindableFunction (live 2026-12-24), but they can set attributes.
 * So a task writes the JSON attribute `Request` ({ id, action, args }) and polls `Reply` for the same id:
 *   "status"                       -> { v = 2, kernel, branch, generation?, artifactId?, assetId? (string), stopDeadline, busy, active }
 *   "begin", { ticket }            -> { ok, error? }: the ticket (signing.ts RehearsalFields + sig/sigF, signed with the
 *                                     place's prod keys) binds this server's JobId, the live build, the candidate, an
 *                                     expiry and a nonce. Nothing below runs without it; the server's fleet, error and
 *                                     bundle reporting go off and workspace.TypeTorchTest is set.
 *   "swap", { assetId, artifactId } -> the kernel's real swap ({ ok, error?, seconds?, generation? }); only to the
 *                                     ticket's two builds
 *   "persistSet" / "persistGet"    -> the kernel's persist store (the one generations hand over)
 *   "stop"                         -> the current generation's real stop ({ ok, seconds?, error? })
 * Requests are built here as JSON text (asset ids exact); the task only adds the id. Replies carry asset ids as strings.
 */
import { group, type GateInput, type GateVerdict, GateError } from "./cloudtest.ts";
import type { GameServer, GameServers, GameServerTask } from "./gameservers.ts";
import { taskSucceeded } from "./gameservers.ts";
import { debug } from "./log.ts";
import { type DualSigner, signRehearsalDual } from "./signing.ts";

export const REHEARSAL_HOOK = "TypeTorchRehearsal";
export const REHEARSAL_PROTOCOL = 2;
/** How far ahead a rehearsal ticket expires (the kernel takes at most 15 min). */
export const TICKET_SECONDS = 14 * 60;
/** How long the prepare task waits for the kernel's hook after the server starts. */
export const HOOK_WAIT_SECONDS = 60;

export interface RehearsalFrom {
	assetId: number;
	artifactId?: string;
	/** Where it came from, for the report ("live head of prod (#61)"). */
	from: string;
}

export interface PrepareRaw {
	hook: boolean;
	protocol?: number;
	kernel?: string;
	branch?: string;
	generation?: string;
	artifactId?: string;
	assetId?: number;
	isStudio?: boolean;
	privateServer?: boolean;
	placeVersion?: number;
	jobId?: string;
	waited?: number;
	/** The kernel said this server gets no hook (its rehearsal gate is closed). */
	off?: boolean;
	/** The hook was there, but the kernel never got to "a generation runs, no swap in progress". */
	hookSeen?: boolean;
	stopDeadline?: number;
}

export interface RehearsalRaw {
	fatal?: string;
	phase?: string;
	/** Errors by phase (p, m). */
	events: { phase: string; message: string; trace?: string }[];
	warnings: { phase: string; message: string }[];
	errorCount: number;
	output: string[];
	from?: { artifactId?: string; assetId?: number; loaded?: boolean; loadSeconds?: number };
	/** The kernel accepted the ticket. */
	begun?: boolean;
	/** The build the kernel ran at the end of the run phase (the candidate, unless the kernel rolled it back). */
	ranAtEnd?: string;
	swap?: { ok: boolean; seconds?: number; kernelSeconds?: number; error?: string; generation?: string };
	persist?: { ok: boolean; seen?: string };
	stop?: { ok: boolean; seconds?: number; error?: string };
	leaks: string[];
	leakCount: number;
	memory?: { before?: number; afterSwap?: number; afterStop?: number; luaBefore?: number; luaAfterSwap?: number; luaAfterStop?: number };
	seconds?: number;
}

/** The input of both tasks travels as JSON in a long bracket string (no Luau code is built from it). */
function embed(script: string, config: unknown): string {
	const json = JSON.stringify(config);
	if (json.includes("]==]")) throw new GateError("the rehearsal input can't be embedded in the task script");
	return script.replace("__CONFIG__", () => json);
}

export function prepareScript(waitSeconds = HOOK_WAIT_SECONDS): string {
	return embed(PREPARE_SCRIPT, { wait: waitSeconds, hook: REHEARSAL_HOOK, status: requestBody("status") });
}

/** A request's JSON text without its id: `{"action":...,"args":...}` (the task prepends the id). */
function requestBody(action: string, args: Record<string, unknown> = {}): string {
	return JSON.stringify({ action, args });
}

export interface RehearsalTicket {
	j: string;
	f: number;
	t: number;
	x: number;
	n: string;
	/** Kernel 0.5.13+: the branch the server takes `t` under (preview). */
	b?: string;
	sig: string;
	sigF: string;
}

/** A ticket for this server and these two builds, signed with the place's prod keys. */
export function signTicket(signer: DualSigner, jobId: string, from: number, to: number, nonce: string, now = Date.now(), branch?: string): RehearsalTicket {
	const fields = { j: jobId, f: from, t: to, x: Math.floor(now / 1000) + TICKET_SECONDS, n: nonce, ...(branch !== undefined ? { b: branch } : {}) };
	return { ...fields, ...signRehearsalDual(signer, fields) };
}

export function rehearseScript(input: GateInput, from: RehearsalFrom, nonce: string, ticket: RehearsalTicket): string {
	return embed(REHEARSE_SCRIPT, {
		hook: REHEARSAL_HOOK,
		idPrefix: nonce,
		from: { assetId: String(from.assetId), artifactId: from.artifactId ?? null },
		to: { assetId: String(input.assetId), artifactId: input.artifactId ?? null },
		seconds: input.seconds,
		nonce,
		requests: {
			status: requestBody("status"),
			begin: requestBody("begin", { ticket }),
			swapFrom: requestBody("swap", { assetId: String(from.assetId), artifactId: from.artifactId ?? null }),
			swapTo: requestBody("swap", { assetId: String(input.assetId), artifactId: input.artifactId ?? null }),
			persistSet: requestBody("persistSet", { key: "rehearsal", value: nonce }),
			persistGet: requestBody("persistGet", { key: "rehearsal" }),
			stop: requestBody("stop"),
		},
	});
}

// Plain Luau strings only (no backticks: these are TypeScript template literals).
const PREPARE_SCRIPT = String.raw`--!nonstrict
local HttpService = game:GetService("HttpService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local RunService = game:GetService("RunService")
local ServerStorage = game:GetService("ServerStorage")
local CONFIG = HttpService:JSONDecode([==[__CONFIG__]==])
local out = { hook = false, isStudio = RunService:IsStudio(), privateServer = game.PrivateServerId ~= "", placeVersion = game.PlaceVersion, jobId = game.JobId }
-- The kernel folder's KernelVersion attribute (stamped by kernel deploy): a task thread is sandboxed and can't
-- require the kernel's Constants (verified live 2026-12-24).
local function kernelVersion()
	local folder = game:GetService("ServerScriptService"):FindFirstChild("TypeTorchKernel")
	local version = folder and folder:GetAttribute("KernelVersion")
	return if typeof(version) == "string" then version else nil
end
-- Kernels before 0.5.11 have no hook: no need to wait for one.
local function tooOld(version)
	local a, b, c = string.match(tostring(version), "^(%d+)%.(%d+)%.(%d+)")
	if not a then
		return false
	end
	a, b, c = tonumber(a), tonumber(b), tonumber(c)
	return a == 0 and (b < 5 or (b == 5 and c < 11))
end
-- One request to the kernel's box: Request = {"id":..,<body>}, then poll Reply for the same id.
local seq = 0
local function call(box, body, timeout)
	seq += 1
	local id = tostring(CONFIG.idPrefix or "prep") .. "-" .. seq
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
local started = os.clock()
while os.clock() - started < CONFIG.wait do
	out.kernel = out.kernel or kernelVersion()
	if out.kernel and tooOld(out.kernel) then
		break
	end
	local box = ServerStorage:FindFirstChild(CONFIG.hook)
	if box and box:IsA("Configuration") then
		out.hookSeen = true
		local status = call(box, CONFIG.status, 10)
		-- Ready once the boot swap is done: a generation runs and no swap is in progress.
		if status.ok and status.generation ~= nil and not status.busy then
			out.hook = true
			out.protocol = status.v
			out.kernel = status.kernel or out.kernel
			out.branch = status.branch
			out.generation = status.generation
			out.artifactId = status.artifactId
			out.assetId = status.assetId
			out.stopDeadline = status.stopDeadline
			break
		end
	end
	task.wait(0.5)
end
out.waited = os.clock() - started
return HttpService:JSONEncode(out)
`;

const REHEARSE_SCRIPT = String.raw`--!nonstrict
local HttpService = game:GetService("HttpService")
local LogService = game:GetService("LogService")
local ScriptContext = game:GetService("ScriptContext")
local ServerStorage = game:GetService("ServerStorage")
local Stats = game:GetService("Stats")
local CONFIG = HttpService:JSONDecode([==[__CONFIG__]==])
local box = ServerStorage:FindFirstChild(CONFIG.hook)
local started = os.clock()
local r = { events = {}, warnings = {}, errorCount = 0, output = {}, leaks = {}, leakCount = 0, memory = {} }
local phase = "baseline"
local MAX = 100

local function clip(value, size)
	local text = tostring(value)
	if #text > size then
		return string.sub(text, 1, size) .. "..."
	end
	return text
end
ScriptContext.Error:Connect(function(message, trace)
	r.errorCount += 1
	if #r.events < MAX then
		table.insert(r.events, { p = phase, m = clip(message, 1000), tr = clip(trace or "", 1200) })
	end
end)
LogService.MessageOut:Connect(function(message, kind)
	if kind == Enum.MessageType.MessageWarning and #r.warnings < MAX then
		table.insert(r.warnings, { p = phase, m = clip(message, 600) })
	end
	if kind ~= Enum.MessageType.MessageError then
		table.insert(r.output, clip(message, 300))
		if #r.output > 40 then
			table.remove(r.output, 1)
		end
	end
end)
-- One request to the kernel's box: Request = {"id":..,<body>}, then poll Reply for the same id.
local seq = 0
local function request(box, body, timeout)
	seq += 1
	local id = tostring(CONFIG.idPrefix or "prep") .. "-" .. seq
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
local function call(name, timeout)
	return request(box, CONFIG.requests[name], timeout or 30)
end
local function memory()
	return Stats:GetTotalMemoryUsageMb(), gcinfo() / 1024
end
local function finish(fatal)
	r.fatal = fatal
	r.phase = phase
	r.seconds = os.clock() - started
	return HttpService:JSONEncode(r)
end
if not box then
	return finish("the kernel's rehearsal box is gone")
end

-- 0. The signed ticket: this server, these two builds.
phase = "from"
local begun = call("begin")
if not begun.ok then
	return finish("the kernel refused the rehearsal ticket: " .. tostring(begun.error))
end
r.begun = true

-- 1. The live build first (what live servers run now).
local status = call("status")
r.from = { artifactId = CONFIG.from.artifactId, assetId = tonumber(CONFIG.from.assetId), loaded = status.assetId == CONFIG.from.assetId }
if not r.from.loaded then
	local t0 = os.clock()
	local report = call("swapFrom", 120)
	r.from.loadSeconds = os.clock() - t0
	if not report.ok then
		return finish("the live build " .. tostring(CONFIG.from.artifactId or CONFIG.from.assetId) .. " didn't load: " .. tostring(report.error))
	end
	r.from.loaded = true
end
local set = call("persistSet")
if not set.ok then
	return finish("persistSet failed: " .. tostring(set.error))
end
phase = "baseline"
task.wait(2)

-- 2. The swap, timed, through the kernel's real swap path.
local watched = { "Workspace", "ReplicatedStorage", "ReplicatedFirst", "ServerStorage", "ServerScriptService", "Lighting", "StarterGui", "StarterPack", "StarterPlayer", "SoundService", "Teams" }
local added = setmetatable({}, { __mode = "k" })
local tracking = true
for _, name in watched do
	local service = game:FindFirstChildOfClass(name) or game:FindFirstChild(name)
	if service then
		service.DescendantAdded:Connect(function(instance)
			if tracking then
				added[instance] = true
			end
		end)
	end
end
r.memory.before, r.memory.luaBefore = memory()
phase = "swap"
local t0 = os.clock()
local report = call("swapTo", 120)
r.swap = { ok = report.ok == true, seconds = os.clock() - t0, kernelSeconds = report.seconds, error = report.error and clip(report.error, 1000) or nil, generation = report.generation }
if not report.ok then
	return finish("the swap to " .. tostring(CONFIG.to.artifactId or CONFIG.to.assetId) .. " failed: " .. tostring(report.error))
end

-- 3. Run the candidate; the persist store must have crossed the swap.
phase = "run"
task.wait(CONFIG.seconds)
-- The kernel may have rolled the candidate back on its own (its health check): then it isn't the build running.
local after = call("status")
r.ranAtEnd = after.assetId
local got = call("persistGet")
r.persist = { ok = got.ok == true and got.value == CONFIG.nonce, seen = got.value ~= nil and clip(got.value, 80) or nil }
r.memory.afterSwap, r.memory.luaAfterSwap = memory()

-- 4. Stop it the real way, then watch for errors and leftovers.
phase = "stop"
local stopped = call("stop", 60)
r.stop = { ok = stopped.ok == true, seconds = stopped.seconds, error = stopped.error and clip(stopped.error, 1000) or nil }
tracking = false
phase = "after-stop"
task.wait(1)
for instance in added do
	if instance.Parent ~= nil and instance:IsDescendantOf(game) and not instance:IsDescendantOf(ServerStorage:FindFirstChild("TypeTorch") or Instance.new("Folder")) then
		local parent = instance.Parent
		if not (parent and added[parent]) then
			r.leakCount += 1
			if #r.leaks < 10 then
				table.insert(r.leaks, instance:GetFullName() .. " (" .. instance.ClassName .. ")")
			end
		end
	end
end
r.memory.afterStop, r.memory.luaAfterStop = memory()
return finish(nil)
`;

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Game Server task results are strings (the spec); the scripts return one JSON string. */
function firstResult(results: unknown[], what: string): Record<string, any> {
	let value: unknown = results[0];
	// Each result is a JSON-encoded value (live 2026-12-24: a returned string arrives as a JSON string literal), and
	// the scripts return a JSON string: decode until it is a table (at most twice).
	for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
		const text = value;
		try {
			value = JSON.parse(text);
		} catch {
			throw new GateError(`the ${what} task returned ${text.slice(0, 300)}, not JSON`);
		}
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new GateError(`the ${what} task returned ${JSON.stringify(results).slice(0, 300)}, not a result table`);
	return value as Record<string, any>;
}

export function parsePrepare(results: unknown[]): PrepareRaw {
	const r = firstResult(results, "prepare");
	return {
		hook: r.hook === true,
		protocol: num(r.protocol),
		kernel: str(r.kernel),
		branch: str(r.branch),
		generation: str(r.generation),
		artifactId: str(r.artifactId),
		assetId: num(r.assetId),
		isStudio: typeof r.isStudio === "boolean" ? r.isStudio : undefined,
		privateServer: typeof r.privateServer === "boolean" ? r.privateServer : undefined,
		placeVersion: num(r.placeVersion),
		jobId: str(r.jobId),
		waited: num(r.waited),
		...(r.off === true ? { off: true } : {}),
		...(r.hookSeen === true ? { hookSeen: true } : {}),
		...(num(r.stopDeadline) !== undefined ? { stopDeadline: num(r.stopDeadline) } : {}),
	};
}

export function parseRehearsal(results: unknown[]): RehearsalRaw {
	const r = firstResult(results, "rehearsal");
	const event = (e: any) => ({ phase: str(e?.p) ?? "?", message: str(e?.m) ?? String(e?.m ?? ""), ...(str(e?.tr) ? { trace: e.tr } : {}) });
	const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : undefined);
	const from = obj(r.from);
	const swap = obj(r.swap);
	const persist = obj(r.persist);
	const stop = obj(r.stop);
	const memory = obj(r.memory);
	return {
		...(str(r.fatal) ? { fatal: r.fatal } : {}),
		...(str(r.phase) ? { phase: r.phase } : {}),
		events: list(r.events).map(event),
		warnings: list(r.warnings).map(event),
		errorCount: num(r.errorCount) ?? 0,
		output: list(r.output).map(String),
		...(r.begun === true ? { begun: true } : {}),
		...(str(r.ranAtEnd) ? { ranAtEnd: r.ranAtEnd } : {}),
		...(from ? { from: { artifactId: str(from.artifactId), assetId: num(from.assetId), loaded: from.loaded === true, loadSeconds: num(from.loadSeconds) } } : {}),
		...(swap ? { swap: { ok: swap.ok === true, seconds: num(swap.seconds), kernelSeconds: num(swap.kernelSeconds), error: str(swap.error), generation: str(swap.generation) } } : {}),
		...(persist ? { persist: { ok: persist.ok === true, seen: str(persist.seen) } } : {}),
		...(stop ? { stop: { ok: stop.ok === true, seconds: num(stop.seconds), error: str(stop.error) } } : {}),
		leaks: list(r.leaks).map(String),
		leakCount: num(r.leakCount) ?? 0,
		...(memory
			? {
					memory: {
						before: num(memory.before),
						afterSwap: num(memory.afterSwap),
						afterStop: num(memory.afterStop),
						luaBefore: num(memory.luaBefore),
						luaAfterSwap: num(memory.luaAfterSwap),
						luaAfterStop: num(memory.luaAfterStop),
					},
				}
			: {}),
		seconds: num(r.seconds),
	};
}

/**
 * Pass or fail. Fails: a fatal (the live build didn't load, the swap failed...), any error from the swap on (swap, run,
 * stop), the persist value missing after the swap, a stop that failed or overran `stopDeadline`. Warnings: the live
 * build's own errors before the swap, errors after the stop, leftover instances, game warnings.
 */
export function judgeRehearsal(raw: RehearsalRaw, stopDeadline = 5, candidateAssetId?: number): GateVerdict {
	const problems: { phase: string; message: string; trace?: string }[] = [];
	const warnings: { phase: string; message: string; trace?: string }[] = [];
	if (raw.fatal) problems.push({ phase: raw.phase ?? "rehearsal", message: raw.fatal });
	for (const event of raw.events) {
		if (event.phase === "from" || event.phase === "baseline") warnings.push({ ...event, message: `the live build, before the swap: ${event.message}` });
		else if (event.phase === "after-stop") warnings.push({ ...event, message: `after the stop (a thread the soft stop didn't end; live servers' hard stop kills it): ${event.message}` });
		else problems.push(event);
	}
	if (raw.errorCount > raw.events.length) problems.push({ phase: "run", message: `${raw.errorCount - raw.events.length} more error(s) not listed` });
	if (!raw.fatal) {
		if (candidateAssetId !== undefined && raw.ranAtEnd !== undefined && raw.ranAtEnd !== String(candidateAssetId))
			problems.push({ phase: "run", message: `the kernel rolled the candidate back during the run (asset ${raw.ranAtEnd} ran at the end, not ${candidateAssetId})` });
		if (raw.persist && !raw.persist.ok) problems.push({ phase: "persist", message: `the persist store value set before the swap wasn't there after it (saw ${raw.persist.seen ?? "nothing"})` });
		if (!raw.persist) problems.push({ phase: "persist", message: "the persist handoff wasn't checked" });
		if (raw.stop && !raw.stop.ok) problems.push({ phase: "stop", message: `the stop failed${raw.stop.error ? `: ${raw.stop.error}` : ""}` });
		if (raw.stop?.seconds !== undefined && raw.stop.seconds > stopDeadline) problems.push({ phase: "stop", message: `the stop took ${raw.stop.seconds.toFixed(2)} s, over the kernel's ${stopDeadline} s deadline` });
	}
	if (raw.leakCount > 0) warnings.push({ phase: "after-stop", message: `${raw.leakCount} instance(s) created after the swap are still there after the stop: ${raw.leaks.join(", ")}${raw.leakCount > raw.leaks.length ? ", ..." : ""}` });
	for (const w of raw.warnings) warnings.push(w);
	return { ok: problems.length === 0, problems: group(problems), warnings: group(warnings) };
}

export type RehearsalOutcome =
	/** It ran (passed or failed): never replaced by the classic gate. */
	| { kind: "ran"; verdict: GateVerdict; raw?: RehearsalRaw; prepare: PrepareRaw; server: GameServer; placeVersion?: number; logs: number; seconds: number }
	/** It couldn't start; the classic gate runs instead. */
	| { kind: "fallback"; reason: string; prepare?: PrepareRaw };

function taskFailure(task: GameServerTask, what: string): string {
	return `the ${what} task ended ${task.state}${task.error ? `: ${task.error.code ?? ""} ${task.error.message ?? ""}`.trimEnd() : ""}`;
}

/**
 * Runs the rehearsal on one Team Test server (always stopped at the end). `placeVersion`: the latest published version,
 * or undefined (the place's current one).
 */
export async function rehearse(
	gs: GameServers,
	place: { universeId: number; placeId: number },
	placeVersion: number | undefined,
	input: GateInput,
	from: RehearsalFrom,
	signer: DualSigner,
	options: { onWait?: (text: string) => void; onStopError?: (error: Error, server: GameServer) => void; nonce?: string; now?: () => number } = {},
): Promise<RehearsalOutcome> {
	const started = performance.now();
	let server: GameServer | undefined;
	try {
		return await gs.withServer(
			place,
			placeVersion,
			async (s) => {
				server = s;
				options.onWait?.(`Team Test server ${s.jobId} on place v${s.placeVersion ?? placeVersion ?? "?"}: waiting for the kernel`);
				let prepTask: GameServerTask;
				try {
					prepTask = await gs.runTask(s, prepareScript(), HOOK_WAIT_SECONDS + 30);
				} catch (error) {
					return { kind: "fallback", reason: `the prepare task couldn't run: ${(error as Error).message.slice(0, 300)}` } as const;
				}
				if (!taskSucceeded(prepTask)) return { kind: "fallback", reason: taskFailure(prepTask, "prepare") } as const;
				let prepare: PrepareRaw;
				try {
					prepare = parsePrepare(prepTask.results);
				} catch (error) {
					return { kind: "fallback", reason: (error as Error).message } as const;
				}
				debug(`rehearsal prepare: ${JSON.stringify(prepare)}`);
				if (!prepare.hook) {
					const why = prepare.off
						? "keeps its rehearsal box off on Team Test servers"
						: prepare.hookSeen
							? `has its rehearsal box, but its boot swap didn't finish within ${HOOK_WAIT_SECONDS} s`
							: prepare.kernel
							? `has no rehearsal box (needs kernel 0.5.11+, ServerStorage.${REHEARSAL_HOOK})`
							: `didn't boot within ${HOOK_WAIT_SECONDS} s`;
					return { kind: "fallback", reason: `the place's kernel${prepare.kernel ? ` ${prepare.kernel}` : ""} ${why}`, prepare } as const;
				}
				if (prepare.branch !== undefined && prepare.branch !== input.branch) {
					return { kind: "fallback", reason: `the Team Test server's kernel runs ${prepare.branch}, not ${input.branch}`, prepare } as const;
				}
				if (prepare.protocol !== REHEARSAL_PROTOCOL) {
					return { kind: "fallback", reason: `the place's kernel speaks rehearsal protocol ${prepare.protocol ?? "?"}; this CLI speaks ${REHEARSAL_PROTOCOL}`, prepare } as const;
				}
				// From here on it has started: a problem is a failure, never a fallback.
				const nonce = options.nonce ?? `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 13)}`;
				let task: GameServerTask;
				try {
					const ticket = signTicket(signer, s.jobId, from.assetId, input.assetId, nonce, options.now?.() ?? Date.now());
					task = await gs.runTask(s, rehearseScript(input, from, nonce, ticket), Math.min(600, 120 + input.seconds));
				} catch (error) {
					const verdict: GateVerdict = { ok: false, problems: [{ phase: "task", message: `the rehearsal task didn't finish: ${(error as Error).message.slice(0, 500)}`, count: 1 }], warnings: [] };
					return { kind: "ran", verdict, prepare, server: s, placeVersion: s.placeVersion ?? placeVersion, logs: 0, seconds: Math.round(performance.now() - started) / 1000 } as const;
				}
				let logs = 0;
				try {
					logs = (await gs.taskLogs(s, task.taskId)).length;
				} catch (error) {
					debug(`rehearsal logs unreadable: ${(error as Error).message}`);
				}
				const seconds = Math.round(performance.now() - started) / 1000;
				if (!taskSucceeded(task)) {
					const verdict: GateVerdict = { ok: false, problems: [{ phase: "task", message: taskFailure(task, "rehearsal"), count: 1 }], warnings: [] };
					return { kind: "ran", verdict, prepare, server: s, placeVersion: s.placeVersion ?? placeVersion, logs, seconds } as const;
				}
				const raw = parseRehearsal(task.results);
				return { kind: "ran", verdict: judgeRehearsal(raw, prepare.stopDeadline, input.assetId), raw, prepare, server: s, placeVersion: prepare.placeVersion ?? s.placeVersion ?? placeVersion, logs, seconds } as const;
			},
			options.onStopError,
		);
	} catch (error) {
		// Creating the server failed (refused, the 5-server cap, the API down): nothing started.
		if (!server) return { kind: "fallback", reason: `the Team Test server couldn't start: ${(error as Error).message.slice(0, 300)}` };
		throw error;
	}
}
