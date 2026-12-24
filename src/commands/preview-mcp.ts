/**
 * The preview tools of `typetorch mcp` (preview.ts): an agent starts a Team Test server for a branch, runs Luau on it,
 * reads its log and stops it. The MCP server process keeps the servers it started alive (a ping every 75 s) until
 * nobody used one for its keep time, preview_stop, or the MCP server exits: then it stops every server it started.
 * Same opt-in as the CLI: typetorch.json "preview": { "enabled": true } (a test/dev place), TEAM_TEST servers only.
 */
import { loadProject } from "../config.ts";
import { join } from "node:path";
import { DEFAULT_EXEC_TIMEOUT, DEFAULT_KEEP_MINUTES, idleExpired, MAX_EXEC_TIMEOUT, MAX_KEEP_MINUTES, PING_SECONDS, PreviewError, type PreviewService } from "../preview.ts";
import { previewService } from "./preview.ts";
import type { GameServer } from "../gameservers.ts";

interface Kept {
	server: Pick<GameServer, "jobId" | "place">;
	svc: PreviewService;
	/** Unset while the server still boots. */
	timer?: ReturnType<typeof setInterval>;
}

const services = new Map<string, PreviewService>();
const kept = new Map<string, Kept>();

/** Tests replace the service. */
export function usePreviewService(root: string, svc: PreviewService | undefined) {
	if (svc) services.set(root, svc);
	else services.delete(root);
}

function service(root: string): PreviewService {
	let svc = services.get(root);
	if (!svc) {
		// stdout is the protocol: waiting notes go to stderr.
		svc = previewService(loadProject(join(root, "typetorch.json")), { note: (text) => process.stderr.write(`[typetorch preview] ${text}\n`) }).svc;
		services.set(root, svc);
	}
	return svc;
}

function keepAlive(svc: PreviewService, server: Pick<GameServer, "jobId" | "place">) {
	const timer = setInterval(() => {
		void (async () => {
			const record = svc.stillRecorded(server.jobId);
			// No record: preview_stop / `preview stop` ran, or another process rewrote previews.json; stop it either way
			// (a DELETE of a stopped server is a quick 404).
			if (!record || idleExpired(record)) {
				forget(server.jobId);
				await svc.stopServer(server).catch(() => undefined);
				return;
			}
			await svc.ping(server).catch(() => undefined);
		})();
	}, PING_SECONDS * 1000);
	kept.set(server.jobId, { server, svc, timer });
}

function forget(jobId: string) {
	const entry = kept.get(jobId);
	if (entry?.timer) clearInterval(entry.timer);
	kept.delete(jobId);
}

/** Stops every server this MCP process started (on exit). */
export async function stopMcpPreviews(): Promise<string[]> {
	// In parallel: MCP clients kill the process a few seconds after SIGTERM. Booting servers are in `kept` too.
	const all = [...kept.values()];
	for (const { server } of all) forget(server.jobId);
	const results = await Promise.allSettled(all.map(({ server, svc }) => svc.stopServer(server).then(() => server.jobId)));
	return results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const server = { type: "string", description: "the preview's JobId (or a prefix); default: the newest preview of this place" };

export const PREVIEW_TOOLS = [
	{
		name: "preview_start",
		description:
			'Starts a live Team Test server (no players, no Studio) where the place\'s real kernel runs a branch (the default branch\'s head; another branch through a ticket signed with the place\'s prod keys for that branch, kernel 0.5.15+). About 10-20 s. The MCP server keeps it alive until it is unused for keepMinutes, preview_stop, or the MCP server exits. Only on places whose typetorch.json has "preview": { "enabled": true }. Use preview_exec to run Luau there.',
		inputSchema: {
			type: "object" as const,
			properties: {
				branch: { type: "string", description: "the branch to run" },
				keepMinutes: { type: "number", description: `stop after this many minutes without an exec (default ${DEFAULT_KEEP_MINUTES}, max ${MAX_KEEP_MINUTES})` },
			},
			required: ["branch"],
		},
		run: async (root: string, input: Record<string, unknown>) => {
			const branch = str(input.branch);
			if (!branch) throw new PreviewError("branch is required");
			const keepMinutes = num(input.keepMinutes) ?? DEFAULT_KEEP_MINUTES;
			if (keepMinutes < 1 || keepMinutes > MAX_KEEP_MINUTES) throw new PreviewError(`keepMinutes must be from 1 to ${MAX_KEEP_MINUTES}`);
			const svc = service(root);
			let booting: string | undefined;
			try {
				const { record, boot, server } = await svc.start(branch, { keepMinutes, owner: "mcp", onServer: (s) => {
					booting = s.jobId;
					kept.set(s.jobId, { server: s, svc });
				} });
				keepAlive(svc, server);
				return { ok: true, ...record, label: boot.label };
			} catch (error) {
				if (booting) forget(booting); // start() stopped it
				throw error;
			}
		},
	},
	{
		name: "preview_exec",
		description:
			"Runs a Luau snippet on a preview server (a sandboxed Game Server task: game, workspace and the services work; no require of the game's modules, no _G; locals end with the call, `vars.name = value` keeps JSON values and Instances between calls). A one-line expression returns its value without `return`. Answers { ok, returns, output: [{kind, text}], error?, traceback?, ms, runs?, warning? }; `warning` says the server no longer runs the previewed build. Doesn't touch live servers.",
		inputSchema: {
			type: "object" as const,
			properties: {
				code: { type: "string", description: "the Luau to run" },
				server,
				timeoutSeconds: { type: "number", description: `default ${DEFAULT_EXEC_TIMEOUT}, max ${MAX_EXEC_TIMEOUT}` },
			},
			required: ["code"],
		},
		run: async (root: string, input: Record<string, unknown>) => {
			const code = typeof input.code === "string" ? input.code : undefined;
			if (code === undefined) throw new PreviewError("code is required");
			const jobId = str(input.server);
			return service(root).exec(code, { ...(jobId ? { jobId } : {}), timeoutSeconds: num(input.timeoutSeconds) ?? DEFAULT_EXEC_TIMEOUT });
		},
	},
	{
		name: "preview_logs",
		description: "The preview server's log (prints, warnings, errors, the kernel's too) from a ring of its last 500 lines. Pass the returned `last` as `since` to get only new lines.",
		inputSchema: { type: "object" as const, properties: { server, since: { type: "number" }, limit: { type: "number", description: "default 200" } } },
		run: async (root: string, input: Record<string, unknown>) => {
			const jobId = str(input.server);
			return service(root).logs({ ...(jobId ? { jobId } : {}), since: num(input.since) ?? 0, limit: num(input.limit) ?? 200 });
		},
	},
	{
		name: "preview_stop",
		description: "Stops a preview server (default: the newest of this place). Always stop the servers you started when done.",
		inputSchema: { type: "object" as const, properties: { server } },
		run: async (root: string, input: Record<string, unknown>) => {
			const jobId = str(input.server);
			const record = await service(root).stop(jobId);
			forget(record.jobId);
			return { ok: true, stopped: record.jobId };
		},
	},
];
