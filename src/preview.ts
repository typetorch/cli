/**
 * `typetorch preview` (plans/04 item, REQUIREMENTS #14): a live Team Test server for a branch, and Luau run on it.
 *
 *   preview <branch>   starts a TEAM_TEST server (Game Server API, gameservers.ts), installs a log collector there and
 *                      checks the kernel runs the branch, then keeps the server alive with light log polls until nobody used it for
 *                      `keep` minutes, Ctrl+C, or `preview stop`. Roblox stops an idle server after 3 min anyway.
 *   preview exec       sends one snippet as a Game Server task and prints its returns, prints, warnings and errors.
 *
 * How the branch boots (`PreviewMode`):
 *   - "kernel": the place's real kernel boots the default branch's head on every new server (a Team Test server looks
 *     like a reserved server with no stored branch). That is the branch every preview starts on.
 *   - "swap": any other branch. The kernel's rehearsal box (kernel 0.5.13+, branch tickets) takes a ticket signed with
 *     the place's prod keys for this server's JobId, the build it runs, the branch's live head and the branch itself
 *     (`b`), then swaps to that head the real way (swapTo) UNDER that branch: its name, channel and rules (a prod-channel
 *     branch still takes only prod-channel builds). Nothing is stored; the server follows that branch's deploys.
 *   Not possible: loading another branch with a stub kernel inside a task (the classic cloud test's way). Checked live
 *   2026-12-24: a task can LoadAsset a build but can't `require` it (the new instances aren't sandboxed, and tasks lack
 *   CapabilityControl to change that); and the kernel reads a reserved server's stored branch only at boot, before
 *   the server's id is known.
 *
 * Tasks are SANDBOXED (identity 11, checked live 2026-12-24): they can't `require` the kernel's modules and have no
 * `_G` / `shared`, but threads they spawn keep running after the task ends, and they can read and write instances and
 * attributes. Every task here is short; state between tasks lives in instances (ServerStorage.TypeTorchPreview).
 *
 * Safety: only places whose typetorch.json says `"preview": { "enabled": true }` (a test/dev place); only TEAM_TEST
 * servers (gameservers.ts never creates another type). A Team Test server uses the place's real DataStores, so the
 * opt-in is per place, for people and agents alike.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Project } from "./config.ts";
import type { DualSigner } from "./signing.ts";
import { REHEARSAL_HOOK, signTicket } from "./rehearsal.ts";
import { GameServers, taskSucceeded, type GameServer, type GameServerLog, type GameServerTask, type PlaceRef } from "./gameservers.ts";

export const PREVIEWS_FILE = "previews.json";
export const DEFAULT_KEEP_MINUTES = 10;
export const MAX_KEEP_MINUTES = 120;
export const DEFAULT_EXEC_TIMEOUT = 30;
export const MAX_EXEC_TIMEOUT = 300;
/** Seconds between log polls while `preview` runs in the foreground (each poll is 2-3 calls of the 45/min budget). */
export const LOG_POLL_SECONDS = 15;
/** Seconds between keep-alive pings when logs aren't streamed (Roblox's idle stop is 3 min). */
export const PING_SECONDS = 75;
/** Most code accepted (the task body). */
export const MAX_CODE_BYTES = 64 * 1024;

export type PreviewMode = "kernel" | "swap";

export class PreviewError extends Error {
	override name = "PreviewError";
}

/** One running preview, as previews.json in the state dir keeps it (so `exec` in another terminal finds it). */
export interface PreviewRecord {
	jobId: string;
	universeId: number;
	placeId: number;
	branch: string;
	mode: PreviewMode;
	/** The artifact the kernel runs. */
	artifactId?: string;
	assetId?: number;
	startedAt: string;
	/** Last exec / logs call; the foreground keeper stops the server `keepMinutes` after it. */
	lastUsedAt: string;
	keepMinutes: number;
	/** Who keeps it alive: a foreground `preview`, the MCP server, or nobody (`--detach`: Roblox's 3-min idle stop). */
	owner: "cli" | "mcp" | "detached";
	pid?: number;
}

// The local record --------------------------------------------------------------------------------------------------

export function readPreviews(dir: string): PreviewRecord[] {
	const file = join(dir, PREVIEWS_FILE);
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return Array.isArray(parsed) ? parsed.filter((r) => r && typeof r.jobId === "string") : [];
	} catch {
		return [];
	}
}

export function writePreviews(dir: string, records: PreviewRecord[]) {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, PREVIEWS_FILE);
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`);
	renameSync(tmp, file);
}

export function savePreview(dir: string, record: PreviewRecord) {
	writePreviews(dir, [...readPreviews(dir).filter((r) => r.jobId !== record.jobId), record]);
}

export function forgetPreview(dir: string, jobId: string) {
	const records = readPreviews(dir);
	if (records.some((r) => r.jobId === jobId)) writePreviews(dir, records.filter((r) => r.jobId !== jobId));
}

export function touchPreview(dir: string, jobId: string, now = new Date()) {
	const records = readPreviews(dir);
	const record = records.find((r) => r.jobId === jobId);
	if (!record) return;
	record.lastUsedAt = now.toISOString();
	writePreviews(dir, records);
}

/** The preview `exec` talks to: `--server <jobId>` (a prefix is enough), else the newest one of this place. */
export function pickPreview(records: PreviewRecord[], place: PlaceRef, jobId?: string): PreviewRecord {
	const mine = records.filter((r) => r.universeId === place.universeId && r.placeId === place.placeId);
	if (jobId) {
		const matches = mine.filter((r) => r.jobId === jobId || r.jobId.startsWith(jobId));
		if (matches.length === 1) return matches[0];
		if (matches.length > 1) throw new PreviewError(`--server ${jobId} matches ${matches.length} previews; give more of the JobId`);
		throw new PreviewError(`no preview ${jobId} on this place (typetorch preview list)`);
	}
	const newest = [...mine].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
	if (!newest) throw new PreviewError("no preview server is running for this place; start one with `typetorch preview <branch>` (or --detach)");
	return newest;
}

/** Whether the keeper should stop the server now (nobody used it for `keepMinutes`). */
export function idleExpired(record: Pick<PreviewRecord, "lastUsedAt" | "keepMinutes">, now = Date.now()): boolean {
	return now - Date.parse(record.lastUsedAt) >= record.keepMinutes * 60_000;
}

/** Why previews are refused on this place; undefined when typetorch.json opted in. */
export function previewRefusal(proj: Project): string | undefined {
	if (proj.config.preview?.enabled === true) return undefined;
	return (
		`typetorch preview is off for place ${proj.config.placeId}: a Team Test server uses the place's real DataStores and runs any Luau you send. ` +
		`Turn it on only for a test/dev place, in ${proj.configPath}: "preview": { "enabled": true }`
	);
}

// The Luau ----------------------------------------------------------------------------------------------------------

const STATEMENT_START = /^(local|if|for|while|repeat|return|function|do|break|continue|export|type|goto)\b/;

/**
 * True when a snippet is one expression, so the REPL can print its value without `return` (`#workspace:GetChildren()`).
 * A heuristic: one line, no statement keyword first, no assignment (`=` that isn't `==`, `~=`, `<=`, `>=`).
 */
export function looksLikeExpression(code: string): boolean {
	const text = code.trim();
	if (!text || text.includes("\n") || text.endsWith(";")) return false;
	if (STATEMENT_START.test(text)) return false;
	if (text.startsWith("--")) return false;
	const bare = stripStringsAndComments(text);
	if (/(^|[^=~<>!])=($|[^=])/.test(bare)) return false;
	if (/\b(local|end|do|then)\b/.test(bare)) return false;
	return true;
}

/** Code with string/long-string contents and comments blanked out (for the shape checks; keeps quotes). */
export function stripStringsAndComments(code: string): string {
	let out = "";
	let i = 0;
	while (i < code.length) {
		const ch = code[i];
		const long = /^\[(=*)\[/.exec(code.slice(i));
		if (code.startsWith("--", i)) {
			const longComment = /^--\[(=*)\[/.exec(code.slice(i));
			if (longComment) {
				const close = code.indexOf(`]${longComment[1]}]`, i);
				i = close === -1 ? code.length : close + longComment[1].length + 2;
			} else {
				const nl = code.indexOf("\n", i);
				i = nl === -1 ? code.length : nl;
			}
			continue;
		}
		if (long) {
			const close = code.indexOf(`]${long[1]}]`, i + long[0].length);
			out += '""';
			i = close === -1 ? code.length : close + long[1].length + 2;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			let j = i + 1;
			while (j < code.length && code[j] !== ch && code[j] !== "\n") j += code[j] === "\\" ? 2 : 1;
			out += `${ch}${ch}`;
			i = j + 1;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

/**
 * True when a REPL chunk is unfinished (an open block, bracket or string): the REPL asks for another line. Counts
 * `function`, `do`, `if`, `repeat` against `end` / `until`, and ( { [ against ) } ].
 */
export function needsMoreInput(code: string): boolean {
	const bare = stripStringsAndComments(code);
	if (/\[=*\[/.test(code) && !/\]=*\]/.test(code)) return true;
	const words = bare.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
	let depth = 0;
	for (const word of words) {
		if (word === "function" || word === "do" || word === "if" || word === "repeat") depth++;
		else if (word === "end" || word === "until") depth--;
	}
	let brackets = 0;
	for (const ch of bare) {
		if (ch === "(" || ch === "{" || ch === "[") brackets++;
		else if (ch === ")" || ch === "}" || ch === "]") brackets--;
	}
	return depth > 0 || brackets > 0 || /(\b(and|or|not)|[+\-*/^%,=<>~.]|\.\.)\s*$/.test(bare.trimEnd());
}

// Everything before the user's code is ONE line, so their line N is the task's line N + 1 (errors are renumbered).
const EXEC_PRELUDE = [
	`local __ttH = game:GetService("HttpService")`,
	`local function __ttS(v, d, seen)`,
	` local t = typeof(v)`,
	` if t == "nil" or t == "boolean" then return v end`,
	` if t == "string" then if #v > 20000 then return string.sub(v, 1, 20000) .. "...(cut)" end return v end`,
	` if t == "number" then if v ~= v or v == math.huge or v == -math.huge then return tostring(v) end return v end`,
	` if t == "Instance" then return "Instance(" .. v.ClassName .. ") " .. v:GetFullName() end`,
	` if t == "function" or t == "thread" or t == "userdata" then return "<" .. t .. ">" end`,
	` if t ~= "table" then return t .. "(" .. tostring(v) .. ")" end`,
	` if seen[v] then return "<cycle>" end`,
	` if d >= 6 then return "<table>" end`,
	` seen[v] = true`,
	` local n, count, out = #v, 0, {}`,
	` for _ in v do count += 1 end`,
	` if n > 0 and n == count then for i = 1, math.min(n, 2000) do out[i] = __ttS(v[i], d + 1, seen) end`,
	` else local k = 0 for key, value in v do k += 1 if k > 2000 then out["..."] = (count - 2000) .. " more" break end out[tostring(key)] = __ttS(value, d + 1, seen) end end`,
	` seen[v] = nil`,
	` return out`,
	` end`,
	`local __ttF = game:GetService("ServerStorage"):FindFirstChild("TypeTorchPreview")`,
	`local __ttB = __ttF and __ttF:FindFirstChild("Vars")`,
	`local function __ttK(k) if not __ttB then error("this server has no vars store (not started by typetorch preview)", 3) end if typeof(k) ~= "string" or not string.match(k, "^[%a_][%w_]*$") or #k > 100 then error("vars keys are names (letters, digits, _)", 3) end return k end`,
	`local vars = setmetatable({}, {`,
	` __index = function(_, k) if k == "keys" then return function() local out = {} if __ttB then for name in __ttB:GetAttributes() do table.insert(out, name) end for _, o in __ttB:GetChildren() do table.insert(out, o.Name) end end return out end end`,
	`  __ttK(k) local raw = __ttB:GetAttribute(k) if raw ~= nil then return __ttH:JSONDecode(raw) end local o = __ttB:FindFirstChild(k) return o and o.Value end,`,
	` __newindex = function(_, k, v) __ttK(k) local o = __ttB:FindFirstChild(k) if o then o:Destroy() end __ttB:SetAttribute(k, nil)`,
	`  if typeof(v) == "Instance" then o = Instance.new("ObjectValue") o.Name = k o.Value = v o.Parent = __ttB elseif v ~= nil then __ttB:SetAttribute(k, __ttH:JSONEncode(v)) end end })`,
	`local __ttR = table.pack(xpcall(function()`,
].join(" ");

const EXEC_EPILOGUE = `
end, function(e) return { e = tostring(e), tb = debug.traceback(nil, 2) } end))
local __ttAok, __ttA = pcall(function() local root = game:GetService("ReplicatedStorage"):FindFirstChild("TypeTorch") return root and root:GetAttribute("ArtifactId") end)
__ttA = if __ttAok and typeof(__ttA) == "string" then __ttA else nil
if not __ttR[1] then
	local f = __ttR[2]
	if typeof(f) ~= "table" then f = { e = tostring(f) } end
	return { tt = 1, ok = false, err = f.e, tb = f.tb, a = __ttA }
end
local __ttV = {}
for i = 2, __ttR.n do
	local ok, text = pcall(__ttH.JSONEncode, __ttH, __ttS(__ttR[i], 0, {}))
	__ttV[i - 1] = if ok then text else __ttH:JSONEncode("<" .. typeof(__ttR[i]) .. ": not serializable>")
end
return { tt = 1, ok = true, n = __ttR.n - 1, v = __ttV, a = __ttA }`;

/** The task body for one snippet: `return <expr>` for an expression, else the code as a function body. */
export function execScript(code: string, options: { expression?: boolean } = {}): string {
	if (Buffer.byteLength(code) > MAX_CODE_BYTES) throw new PreviewError(`the snippet is over ${MAX_CODE_BYTES / 1024} KB`);
	const expression = options.expression ?? looksLikeExpression(code);
	return `${EXEC_PRELUDE}\n${expression ? `return ${code.trim()}` : code}${EXEC_EPILOGUE}`;
}

export interface ExecOutputLine {
	kind: "print" | "info" | "warn" | "error";
	text: string;
}

export interface ExecResult {
	ok: boolean;
	jobId: string;
	taskId: string;
	/** The returned values, decoded (nil = null). */
	returns: unknown[];
	output: ExecOutputLine[];
	error?: string;
	traceback?: string;
	/** Roblox's task state (COMPLETE / FAILED) and error code when the task itself failed (syntax error, timeout). */
	state: string;
	code?: string;
	ms: number;
	/** The build the kernel ran when the snippet finished (ReplicatedStorage.TypeTorch.ArtifactId). */
	runs?: string;
	/** Set when that isn't the build the preview started on (a deploy, rollback or reload swapped the server since). */
	warning?: string;
}

const KINDS: ExecOutputLine["kind"][] = ["print", "info", "warn", "error"];

/** A task the Luau compiler refused (a syntax error at the user's first line). */
export function isCompileError(task: GameServerTask): boolean {
	return task.done && task.error?.code === "SCRIPT_ERROR" && /:2: (Expected|Incomplete|Malformed|Unexpected|Cannot)/.test(task.error?.message ?? "");
}

/** "<taskId>:3:" → "exec:2:" (the prelude is line 1). */
export function renumber(text: string, taskId: string): string {
	if (!text) return text;
	const id = taskId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return text.replace(new RegExp(`(?:\\[string "${id}"\\]|${id}):(\\d+)`, "g"), (_, line) => `exec:${Math.max(1, Number(line) - 1)}`);
}

export function parseExec(task: GameServerTask, logs: GameServerLog[], jobId: string, ms: number): ExecResult {
	let body: any;
	const first = task.results[0];
	if (typeof first === "string") {
		try {
			body = JSON.parse(first);
		} catch {
			body = undefined;
		}
	} else if (first && typeof first === "object") body = first;
	const failedMessage = task.error?.message;
	const output = logs
		.filter((line) => !(failedMessage && line.severity === 3 && line.message === failedMessage))
		.map((line) => ({ kind: KINDS[line.severity] ?? "print", text: renumber(line.message, task.taskId) }));
	const runs = body && typeof body.a === "string" ? { runs: body.a as string } : {};
	const base = { jobId, taskId: task.taskId, output, state: task.state, ms, ...runs };
	if (!taskSucceeded(task) || !body || body.tt !== 1) {
		const why = failedMessage ?? (task.done ? `the task ended ${task.state} without a result` : `the task is still ${task.state}`);
		return { ...base, ok: false, returns: [], error: renumber(why, task.taskId), ...(task.error?.code ? { code: task.error.code } : {}) };
	}
	if (body.ok !== true) {
		return { ...base, ok: false, returns: [], error: renumber(String(body.err ?? "error"), task.taskId), ...(body.tb ? { traceback: renumber(String(body.tb), task.taskId) } : {}) };
	}
	const values = Array.isArray(body.v) ? body.v : [];
	const returns: unknown[] = [];
	for (let i = 0; i < (Number(body.n) || 0); i++) {
		const raw = values[i];
		try {
			returns.push(typeof raw === "string" ? JSON.parse(raw) : null);
		} catch {
			returns.push(raw);
		}
	}
	return { ...base, ok: true, returns };
}

/** Installs the log ring (once per server) and reports what the server runs. One short task. */
export const INSPECT_SCRIPT = String.raw`
local SS = game:GetService("ServerStorage")
local LogService = game:GetService("LogService")
local ScriptContext = game:GetService("ScriptContext")
local folder = SS:FindFirstChild("TypeTorchPreview")
if not folder then
	folder = Instance.new("Folder")
	folder.Name = "TypeTorchPreview"
	folder.Parent = SS
	local log = Instance.new("Folder")
	log.Name = "Log"
	log.Parent = folder
	local seq = 0
	local function add(kind, text)
		seq += 1
		local entry = Instance.new("StringValue")
		entry.Name = tostring(seq)
		entry.Value = string.sub(tostring(text), 1, 4000)
		entry:SetAttribute("K", kind)
		entry:SetAttribute("T", DateTime.now().UnixTimestampMillis)
		entry.Parent = log
		folder:SetAttribute("Seq", seq)
		local old = log:FindFirstChild(tostring(seq - 500))
		if old then old:Destroy() end
	end
	local ok, history = pcall(LogService.GetLogHistory, LogService)
	if ok and typeof(history) == "table" then
		for _, item in history do add(item.messageType.Value, item.message) end
	end
	LogService.MessageOut:Connect(function(message, kind) add(kind.Value, message) end)
	-- vars: values kept between exec tasks (tasks have no _G and can't call task-made functions): JSON attributes
	-- and ObjectValues on this folder.
	local vars = Instance.new("Folder")
	vars.Name = "Vars"
	vars.Parent = folder
	ScriptContext.Error:Connect(function(message, trace) add(3, message .. (if trace and trace ~= "" then "\n" .. trace else "")) end)
end
local generations = {}
local storage = SS:FindFirstChild("TypeTorch")
local gens = storage and storage:FindFirstChild("Generations")
if gens then
	for _, tree in gens:GetChildren() do
		table.insert(generations, { name = tree.Name, artifactId = tree:GetAttribute("ArtifactId"), branch = tree:GetAttribute("Branch"), channel = tree:GetAttribute("Channel"), assetId = tree:GetAttribute("AssetId") })
	end
end
local kernel = game:GetService("ServerScriptService"):FindFirstChild("TypeTorchKernel")
local root = game:GetService("ReplicatedStorage"):FindFirstChild("TypeTorch")
local active = nil
if root and root:GetAttribute("ArtifactId") then
	active = { artifactId = root:GetAttribute("ArtifactId"), branch = root:GetAttribute("Branch"), serverType = root:GetAttribute("ServerType"), rules = root:GetAttribute("Channel"), unverified = root:GetAttribute("Unverified") }
end
return {
	active = active,
	placeVersion = game.PlaceVersion,
	kernel = kernel ~= nil,
	kernelCommit = kernel and kernel:GetAttribute("KernelCommit") or nil,
	generations = generations,
	preview = workspace:GetAttribute("TypeTorchPreview"),
	seq = folder:GetAttribute("Seq") or 0,
}`;

export interface ServerView {
	placeVersion?: number;
	/** The kernel's active generation (ReplicatedStorage.TypeTorch attributes). */
	active?: { artifactId: string; branch?: string; serverType?: string; rules?: string; unverified?: boolean };
	kernel: boolean;
	kernelCommit?: string;
	generations: { name: string; artifactId?: string; branch?: string; channel?: string; assetId?: number }[];
	preview?: string;
	seq: number;
}

export function parseView(task: GameServerTask): ServerView {
	if (!taskSucceeded(task)) throw new PreviewError(`the inspect task failed: ${task.error?.message ?? task.state}`);
	const raw = typeof task.results[0] === "string" ? JSON.parse(task.results[0] as string) : (task.results[0] as any);
	return {
		...(typeof raw?.placeVersion === "number" ? { placeVersion: raw.placeVersion } : {}),
		...(raw?.active && typeof raw.active.artifactId === "string" ? { active: raw.active } : {}),
		kernel: raw?.kernel === true,
		...(typeof raw?.kernelCommit === "string" ? { kernelCommit: raw.kernelCommit } : {}),
		generations: Array.isArray(raw?.generations) ? raw.generations : [],
		...(typeof raw?.preview === "string" ? { preview: raw.preview } : {}),
		seq: Number(raw?.seq) || 0,
	};
}

export interface LogEntry {
	seq: number;
	kind: ExecOutputLine["kind"];
	text: string;
	at: number;
}

/** The server log since `since` (the ring keeps the last 500 lines). */
export function logsScript(since: number, limit = 200): string {
	return String.raw`
local folder = game:GetService("ServerStorage"):FindFirstChild("TypeTorchPreview")
local log = folder and folder:FindFirstChild("Log")
if not log then return { installed = false, last = 0, entries = {} } end
local last = folder:GetAttribute("Seq") or 0
local since = math.max(${Math.max(0, Math.floor(since))}, last - ${Math.max(1, Math.floor(limit))})
local entries = {}
for seq = since + 1, last do
	local entry = log:FindFirstChild(tostring(seq))
	if entry then table.insert(entries, { s = seq, k = entry:GetAttribute("K"), t = entry:GetAttribute("T"), m = entry.Value }) end
end
return { installed = true, last = last, entries = entries }`;
}

export function parseLogs(task: GameServerTask): { installed: boolean; last: number; entries: LogEntry[] } {
	if (!taskSucceeded(task)) throw new PreviewError(`the logs task failed: ${task.error?.message ?? task.state}`);
	const raw = typeof task.results[0] === "string" ? JSON.parse(task.results[0] as string) : (task.results[0] as any);
	const entries: LogEntry[] = (Array.isArray(raw?.entries) ? raw.entries : []).map((e: any) => ({ seq: Number(e.s), kind: KINDS[Number(e.k)] ?? "print", text: String(e.m ?? ""), at: Number(e.t) || 0 }));
	return { installed: raw?.installed === true, last: Number(raw?.last) || 0, entries };
}

// The service (CLI and MCP) -----------------------------------------------------------------------------------------

export interface BootInfo {
	mode: PreviewMode;
	/** One line for people: what runs and how. */
	label: string;
	view: ServerView;
	artifactId?: string;
	assetId?: number;
}

/** Where "swap" mode gets a branch's build and the keys to sign its ticket (commands/preview.ts: the deployments log, the key files). */
export interface SwapSource {
	head(branch: string): { assetId: number; artifactId?: string; seq?: number; channel?: string } | undefined;
	/** The place's prod keys; throws with why when this machine has none. */
	signer(): DualSigner;
	nonce?: () => string;
	now?: () => number;
}

/**
 * Asks the kernel's rehearsal box (0.5.13+, `BranchTickets`) to begin (the ticket, signed with `b` = the branch) and swap
 * to the branch's head, which the kernel then runs under that branch. Input as JSON (no code built from it).
 */
const SWAP_SCRIPT = String.raw`--!nonstrict
local HttpService = game:GetService("HttpService")
local CONFIG = HttpService:JSONDecode([==[__CONFIG__]==])
local box = game:GetService("ServerStorage"):WaitForChild(CONFIG.hook, 30)
if not box or not box:IsA("Configuration") then
	return { stage = "box", error = "the place's kernel has no rehearsal box (needs kernel 0.5.13+)" }
end
if box:GetAttribute("BranchTickets") ~= true then
	return { stage = "box", error = "the place's kernel (" .. tostring(box:GetAttribute("Kernel")) .. ") doesn't take branch tickets (needs kernel 0.5.13+)" }
end
local seq = 0
local function call(body, timeout)
	seq += 1
	local id = CONFIG.idPrefix .. "-" .. seq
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
local begin = call(CONFIG.begin, 30)
if begin.ok ~= true then
	return { stage = "begin", error = tostring(begin.error) }
end
local swap = call(CONFIG.swap, 150)
if swap.ok ~= true then
	return { stage = "swap", error = tostring(swap.error) }
end
return { stage = "done", seconds = swap.seconds, generation = swap.generation }`;

export function swapScript(nonce: string, ticket: unknown, to: { assetId: number; artifactId?: string; seq?: number }): string {
	const json = JSON.stringify({
		hook: REHEARSAL_HOOK,
		idPrefix: `preview-${nonce}`,
		begin: JSON.stringify({ action: "begin", args: { ticket } }),
		swap: JSON.stringify({ action: "swap", args: { assetId: String(to.assetId), artifactId: to.artifactId ?? null, ...(to.seq !== undefined ? { seq: to.seq } : {}) } }),
	});
	if (json.includes("]==]")) throw new PreviewError("the swap input can't be embedded in the task script");
	return SWAP_SCRIPT.replace("__CONFIG__", () => json);
}

export interface PreviewServiceOptions {
	proj: Project;
	swap?: SwapSource;
	gs: GameServers;
	stateDir: string;
	onWait?: (text: string) => void;
	now?: () => Date;
	sleep?: (ms: number) => Promise<void>;
}

export class PreviewService {
	constructor(private readonly o: PreviewServiceOptions) {}

	get stateDir(): string {
		return this.o.stateDir;
	}

	get place(): PlaceRef {
		return { universeId: this.o.proj.config.universeId, placeId: this.o.proj.config.placeId };
	}

	private now(): Date {
		return this.o.now?.() ?? new Date();
	}

	/** Throws when the place hasn't opted in. */
	assertAllowed() {
		const refusal = previewRefusal(this.o.proj);
		if (refusal) throw new PreviewError(refusal);
	}

	/** Installs the log ring, waits (up to ~20 s) for the kernel's generation, boots the branch (bootBranch). */
	async boot(server: Pick<GameServer, "jobId" | "place">, branch: string): Promise<BootInfo> {
		let view = parseView(await this.o.gs.runTask(server, INSPECT_SCRIPT, 30));
		for (let i = 0; i < 6 && view.kernel && !view.active; i++) {
			this.o.onWait?.("waiting for the place's kernel to boot its generation");
			await (this.o.sleep ?? sleepMs)(3_000);
			view = parseView(await this.o.gs.runTask(server, INSPECT_SCRIPT, 30));
		}
		if (view.active && view.active.branch !== branch && this.o.swap && branch !== this.o.proj.config.defaultBranch) return this.swapBranch(server, branch, view);
		return this.bootBranch(branch, view);
	}

	/** "swap" mode: a signed ticket for this server, then the kernel's real swap to the branch's live head. */
	async swapBranch(server: Pick<GameServer, "jobId" | "place">, branch: string, view: ServerView): Promise<BootInfo> {
		const source = this.o.swap!;
		const head = source.head(branch);
		if (!head) throw new PreviewError(`${branch} has no live build to preview (deploy it first)`);
		const running = view.active!;
		const from = view.generations.find((g) => g.artifactId === running.artifactId && typeof g.assetId === "number")?.assetId;
		if (from === undefined) throw new PreviewError(`can't tell which asset the kernel runs (${running.artifactId}), so no ticket can name it`);
		const signer = source.signer();
		const nonce = source.nonce?.() ?? `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 13)}`;
		// `b` = the branch: the kernel (0.5.13+) runs the head under it (its name, channel and rules), never stored.
		const ticket = signTicket(signer, server.jobId, from, head.assetId, nonce, source.now?.() ?? Date.now(), branch);
		const task = await this.o.gs.runTask(server, swapScript(nonce, ticket, head), 220);
		if (!taskSucceeded(task)) throw new PreviewError(`the swap task failed: ${task.error?.message ?? task.state}`);
		const raw = typeof task.results[0] === "string" ? JSON.parse(task.results[0] as string) : (task.results[0] as any);
		if (raw?.stage !== "done") {
			const why = String(raw?.error ?? "no answer");
			const where = `${view.kernelCommit ? ` (kernel ${view.kernelCommit}` : " ("}${view.placeVersion !== undefined ? `, place version ${view.placeVersion})` : ")"}`;
			const what = raw?.stage === "box" ? "take the preview ticket" : raw?.stage === "begin" ? "accept the preview ticket" : `swap to ${branch}'s build ${head.artifactId ?? head.assetId}`;
			throw new PreviewError(`the place's kernel refused to ${what}${where === " ()" ? "" : where}: ${why}`);
		}
		const after = parseView(await this.o.gs.runTask(server, INSPECT_SCRIPT, 30));
		const active = after.active;
		if (!active || (head.artifactId && active.artifactId !== head.artifactId) || (active.branch !== undefined && active.branch !== branch)) {
			throw new PreviewError(`the kernel said it swapped, but it runs ${active?.artifactId ?? "nothing"} on ${active?.branch ?? "?"}, not ${head.artifactId ?? head.assetId} on ${branch}`);
		}
		return {
			mode: "swap",
			label: `the place's kernel swapped this server to ${branch}'s live build ${active.artifactId}${head.seq !== undefined ? ` (#${head.seq})` : ""} (this machine's last deploy of it) with a ticket signed for ${branch}, in ${Number(raw.seconds ?? 0).toFixed(2)} s; it now runs under ${branch}'s name and rules (${active.rules ?? "?"} rules) and follows ${branch}'s deploys`,
			view: after,
			artifactId: active.artifactId,
			assetId: head.assetId,
		};
	}

	/**
	 * Why `branch` can't be previewed on this place, judged before a server starts (undefined: it can): another branch
	 * needs a live build and keys to sign its ticket. (Whether the kernel takes branch tickets shows only on the server.)
	 */
	branchRefusal(branch: string): string | undefined {
		const fallback = this.o.proj.config.defaultBranch;
		if (branch === fallback) return undefined;
		if (this.o.swap) {
			const head = this.o.swap.head(branch);
			if (!head) return `${branch} has no live build to preview (no deploy of it in this machine's deployments log)`;
			try {
				this.o.swap.signer();
			} catch (error) {
				return `previewing ${branch} needs a ticket signed with the place's prod keys, and this machine can't sign one: ${(error as Error).message.split("\n")[0].slice(0, 200)}`;
			}
			return undefined;
		}
		return (
			`only ${fallback} can be previewed here: the place's kernel boots the default branch on a Team Test server, and moving it to ${branch} needs ` +
			`a branch ticket signed with the place's prod keys (none can be made here). Loading ${branch} with a stub kernel inside a task doesn't ` +
			`work on Game Servers (tasks are sandboxed and can't run the modules they load).`
		);
	}

	/** Picks how the branch runs: the kernel's own boot ("kernel"); another branch goes through swapBranch ("swap"). */
	bootBranch(branch: string, view: ServerView): BootInfo {
		const running = view.active;
		if (running && running.branch === branch) {
			const tree = view.generations.find((g) => g.artifactId === running.artifactId);
			return {
				mode: "kernel",
				label: `the place's kernel runs ${branch} (${running.artifactId}) as on a ${running.serverType ?? "live"} server${running.unverified ? " (UNVERIFIED head: the boot fail-safe)" : ""}`,
				view,
				artifactId: running.artifactId,
				...(typeof tree?.assetId === "number" ? { assetId: tree.assetId } : {}),
			};
		}
		if (!view.kernel) throw new PreviewError("the place has no TypeTorch kernel (ServerScriptService.TypeTorchKernel); publish one with typetorch kernel deploy");
		if (!running) throw new PreviewError("the place's kernel didn't start a generation within about 20 s (its log: typetorch preview logs while the server lives)");
		throw new PreviewError(`the place's kernel runs ${running.branch ?? "?"} (${running.artifactId}) on this server, not ${branch}; ${this.branchRefusal(branch) ?? "the signed settings' default branch differs from typetorch.json's"}`);
	}

	record(server: GameServer, branch: string, boot: BootInfo, keepMinutes: number, owner: PreviewRecord["owner"]): PreviewRecord {
		const at = this.now().toISOString();
		const record: PreviewRecord = {
			jobId: server.jobId,
			universeId: server.place.universeId,
			placeId: server.place.placeId,
			branch,
			mode: boot.mode,
			...(boot.artifactId ? { artifactId: boot.artifactId } : {}),
			...(boot.assetId !== undefined ? { assetId: boot.assetId } : {}),
			startedAt: at,
			lastUsedAt: at,
			keepMinutes,
			owner,
			...(owner === "detached" ? {} : { pid: process.pid }),
		};
		savePreview(this.o.stateDir, record);
		return record;
	}

	/** Starts a server and boots the branch; stops the server again if booting fails. */
	async start(
		branch: string,
		options: { keepMinutes: number; owner: PreviewRecord["owner"]; onServer?: (server: GameServer) => void },
	): Promise<{ record: PreviewRecord; boot: BootInfo; server: GameServer }> {
		this.assertAllowed();
		const refusal = this.branchRefusal(branch);
		if (refusal) throw new PreviewError(refusal);
		const server = await this.o.gs.start(this.place);
		// Callers that must stop it on a signal learn of it before the 10-20 s boot.
		options.onServer?.(server);
		try {
			const boot = await this.boot(server, branch);
			return { record: this.record(server, branch, boot, options.keepMinutes, options.owner), boot, server };
		} catch (error) {
			await this.o.gs.stop(server, 5).catch(() => undefined);
			throw error;
		}
	}

	pick(jobId?: string): PreviewRecord {
		return pickPreview(readPreviews(this.o.stateDir), this.place, jobId);
	}

	serverOf(record: Pick<PreviewRecord, "jobId" | "universeId" | "placeId">) {
		return { jobId: record.jobId, place: { universeId: record.universeId, placeId: record.placeId } };
	}

	async exec(code: string, options: { jobId?: string; timeoutSeconds?: number; expression?: boolean } = {}): Promise<ExecResult> {
		this.assertAllowed();
		const record = this.pick(options.jobId);
		const timeout = options.timeoutSeconds ?? DEFAULT_EXEC_TIMEOUT;
		if (timeout < 1 || timeout > MAX_EXEC_TIMEOUT) throw new PreviewError(`the timeout must be from 1 to ${MAX_EXEC_TIMEOUT} s`);
		touchPreview(this.o.stateDir, record.jobId, this.now());
		const server = this.serverOf(record);
		const started = Date.now();
		const guessed = options.expression === undefined && looksLikeExpression(code);
		let task = await this.o.gs.runTask(server, execScript(code, { expression: options.expression ?? guessed }), timeout);
		// The expression guess was wrong (`print(1) return 2`): the compiler refused `return <code>`; run it as statements.
		if (guessed && isCompileError(task)) task = await this.o.gs.runTask(server, execScript(code, { expression: false }), timeout);
		const ms = Date.now() - started;
		let logs: GameServerLog[] = [];
		try {
			logs = await this.o.gs.taskLogs(server, task.taskId, 2);
		} catch {
			// the result still counts without its prints
		}
		touchPreview(this.o.stateDir, record.jobId, this.now());
		const result = parseExec(task, logs, record.jobId, ms);
		if (result.runs && record.artifactId && result.runs !== record.artifactId) {
			result.warning = `this server now runs ${result.runs}, not the previewed build ${record.artifactId} (${record.branch}): a deploy, rollback or reload swapped it since`;
		}
		return result;
	}

	async logs(options: { jobId?: string; since?: number; limit?: number } = {}) {
		const record = this.pick(options.jobId);
		touchPreview(this.o.stateDir, record.jobId, this.now());
		return { jobId: record.jobId, ...(await this.readLogs(this.serverOf(record), options.since ?? 0, options.limit ?? 200)) };
	}

	/** A log poll without touching lastUsedAt (the keeper's own polls aren't use). */
	async readLogs(server: Pick<GameServer, "jobId" | "place">, since: number, limit = 200) {
		return parseLogs(await this.o.gs.runTask(server, logsScript(since, limit), 20));
	}

	async ping(server: Pick<GameServer, "jobId" | "place">) {
		await this.o.gs.runTask(server, "return 1", 10);
	}

	/** Stops a preview (Roblox DELETE) and forgets it. */
	async stop(jobId?: string): Promise<PreviewRecord> {
		const record = this.pick(jobId);
		await this.stopServer(this.serverOf(record));
		return record;
	}

	/** Stops a server this process started, whether or not its record is still in previews.json. */
	async stopServer(server: Pick<GameServer, "jobId" | "place">) {
		await this.o.gs.stop(server, 5);
		forgetPreview(this.o.stateDir, server.jobId);
	}

	/** Drops records of servers Roblox no longer lists (stopped, idle-stopped, crashed). */
	async prune(): Promise<{ live: PreviewRecord[]; dropped: PreviewRecord[] }> {
		const records = readPreviews(this.o.stateDir);
		const mine = records.filter((r) => r.universeId === this.place.universeId && r.placeId === this.place.placeId);
		if (!mine.length) return { live: [], dropped: [] };
		const running = new Set((await this.o.gs.list(this.place)).map((s) => s.jobId));
		const dropped = mine.filter((r) => !running.has(r.jobId));
		if (dropped.length) writePreviews(this.o.stateDir, records.filter((r) => !dropped.includes(r)));
		return { live: mine.filter((r) => running.has(r.jobId)), dropped };
	}

	stillRecorded(jobId: string): PreviewRecord | undefined {
		return readPreviews(this.o.stateDir).find((r) => r.jobId === jobId);
	}
}

function sleepMs(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A value as the REPL prints it (strings quoted, tables as compact JSON). */
export function formatValue(value: unknown): string {
	if (value === null || value === undefined) return "nil";
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "object") {
		const text = JSON.stringify(value);
		return text.length > 2000 ? `${JSON.stringify(value, null, 2).slice(0, 4000)}...` : text;
	}
	return String(value);
}
