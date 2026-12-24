/** `typetorch twin <jobId>`: copy a live server's state into a Team Test server running the same build (src/twin.ts). */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { flagBool, flagList, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { GameServers, type GameServer } from "../gameservers.ts";
import type { ExecResult } from "../preview.ts";
import { bold, dim, emitJson, green, info, isJson, red, warn, yellow } from "../log.ts";
import { forgetPreview, idleExpired, MAX_CODE_BYTES, readPreviews, savePreview, type PreviewRecord } from "../preview.ts";
import { onInterrupt } from "../progress.ts";
import { printExec } from "./preview.ts";
import type { DualSigner } from "../signing.ts";
import {
	captureServer,
	keepAlive,
	MAX_KEEP_MINUTES,
	parseSnapshot,
	restoreOnServer,
	runOnTwin,
	snapshotAssetId,
	TwinError,
	TWIN_KEEP_HARD_MINUTES,
	type CaptureReport,
	type Snapshot,
	type TwinServerReport,
} from "../twin.ts";
import { gameServersCloud, KEY_FILE_FLAGS, loadSignerOrExplain, project, projectStateDir, signingKeyPaths } from "./common.ts";

export const twinFlags = { keep: "string", run: "list", save: "string", "from-file": "string", "capture-only": "boolean", ...KEY_FILE_FLAGS } as const;

export const TWIN_USAGE = `typetorch twin <jobId> [--keep <min>] [--run <file.luau>]... [--save <file>] [--capture-only] [--json]
typetorch twin --from-file <file> [--keep <min>] [--run <file.luau>]...

  Copies a live server's state into a fresh Team Test server running the same build, so a prod bug can be reproduced
  on demand (plans/41; kernel 0.5.13+ on both servers, framework 0.7.9+ for the game's own state):
  1. captures server <jobId> of typetorch.json's place through a Game Server API task: the kernel's persist store
     (minus its own keys) and every \`TypeTorch.twin.register\` hook's snapshot, secrets it knows replaced with
     "<redacted>", each part SerializeValue'd and zstd-compressed (4 MiB a part, 24 MiB in all), with a ticket
     signed with the place's prod keys;
  2. starts a TEAM_TEST server on the snapshot's place version, where the place's real kernel checks a signed restore
     ticket, takes the snapshot (SHA-256 checked), restores the persist store, swaps to the snapshot's build through
     its real swap path and runs the game's restore hooks; prints what each hook said and what the capture dropped;
  3. runs each --run file on it (as \`typetorch preview exec --file\`: a sandboxed task that can read and change the
     DataModel but can't require game modules; prints, returns and errors shown), then with --keep <min> (default 0,
     at most ${MAX_KEEP_MINUTES}) keeps it as a preview: \`typetorch preview exec --server <jobId>\` runs Luau on it from
     another terminal (places with "preview": { "enabled": true }), and it is stopped after <min> minutes without an
     exec (at most ${TWIN_KEEP_HARD_MINUTES} in all), on Ctrl+C or on \`typetorch preview stop\`. The server is always stopped, also
     on a failure.
  --save <file>     keep the snapshot there (0600); otherwise it is only in memory
  --from-file <f>   restore a saved snapshot instead of capturing (no <jobId>)
  --capture-only    capture and save (needs --save); no Team Test server
  The snapshot holds PLAYER DATA (whatever the persist store and the hooks hold): keep --save files private and
  delete them when the bug is found. Roblox keeps task results (the snapshot's chunks) for 24 hours, readable with the
  universe's luau-execution-session:read scope. Needs universe.place.luau-execution-session:read and :write (edit
  access to the universe): OPENCLOUD_GAMESERVERS_KEY, else the assets key. Both tickets need the prod key files
  (--key-file / --fallback-key-file).`;

const JOB_ID = /^[A-Za-z0-9-]{1,64}$/;

function writePrivate(file: string, bytes: Buffer) {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	// A fresh file (never through an old one's looser mode, or a link someone left there).
	rmSync(file, { force: true });
	writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
	chmodSync(file, 0o600);
}

function describeSnapshot(snapshot: Snapshot): string[] {
	const meta = snapshot.header.meta;
	const lines = [
		`  source ${meta.jobId ?? "?"} (${meta.serverType ?? "?"} server, ${meta.players ?? "?"} player(s)), place v${meta.placeVersion ?? "?"}, kernel ${meta.kernel ?? "?"}`,
		`  build ${meta.artifactId ?? "?"} (asset ${meta.assetId ?? "?"}) on ${meta.branch ?? "?"}, ${meta.hooks ?? 0} hook(s)`,
		`  ${snapshot.header.parts.length} part(s), ${snapshot.bytes.length} bytes: ${snapshot.header.parts.map((p) => p.name).join(", ") || "(none)"}`,
	];
	for (const note of snapshot.header.notes.slice(0, 20)) lines.push(dim(`  dropped: ${note}`));
	if (snapshot.header.notes.length > 20) lines.push(dim(`  ... ${snapshot.header.notes.length - 20} more note(s)`));
	return lines;
}

export interface TwinDeps {
	gameServers?: GameServers;
	signer?: DualSigner;
	/** Tests: no real waiting in --keep. */
	sleep?: (ms: number) => Promise<void>;
}

export async function twinCommand(args: ParsedArgs, deps: TwinDeps = {}) {
	const fromFile = flagString(args, "from-file");
	const jobId = args.positionals[0];
	if (args.positionals.length > 1) throw new UsageError(`unexpected argument "${args.positionals[1]}"`);
	if (fromFile && jobId) throw new UsageError("give <jobId> or --from-file, not both");
	if (!fromFile && !jobId) throw new UsageError("typetorch twin needs the source server's <jobId> (typetorch servers lists them) or --from-file");
	if (jobId && !JOB_ID.test(jobId)) throw new UsageError(`not a JobId: ${jobId}`);
	const keepText = flagString(args, "keep");
	const keep = keepText === undefined ? 0 : Number(keepText);
	if (!Number.isInteger(keep) || keep < 0 || keep > MAX_KEEP_MINUTES) throw new UsageError(`--keep must be whole minutes from 0 to ${MAX_KEEP_MINUTES}`);
	const save = flagString(args, "save");
	const captureOnly = flagBool(args, "capture-only");
	if (captureOnly && !save) throw new UsageError("--capture-only needs --save <file> (else the snapshot would be thrown away)");
	if (captureOnly && fromFile) throw new UsageError("--capture-only captures; --from-file restores");
	const runs = flagList(args, "run").map((file) => {
		const path = resolve(file);
		if (!existsSync(path)) throw new UsageError(`--run: no file ${file}`);
		const text = readFileSync(path, "utf8");
		if (Buffer.byteLength(text) > MAX_CODE_BYTES) throw new UsageError(`--run: ${file} is over ${MAX_CODE_BYTES / 1024} KB`);
		return { file, text };
	});
	if (captureOnly && runs.length) throw new UsageError("--run needs a twin (not with --capture-only)");

	const proj = project(args);
	const place = { universeId: proj.config.universeId, placeId: proj.config.placeId };
	const signer = deps.signer ?? loadSignerOrExplain(proj, signingKeyPaths(proj, args), "a twin ticket is signed with the place's prod keys");
	let gs = deps.gameServers;
	if (!gs) {
		const cloud = gameServersCloud();
		if (!cloud) throw new UsageError("no Open Cloud key for the Game Server API (OPENCLOUD_GAMESERVERS_KEY or the assets key)");
		gs = new GameServers(cloud, { onWait: (text) => info(dim(`  ${text}`)) });
	}
	const onWait = (text: string) => {
		if (!isJson()) info(dim(`  ${text}`));
	};
	const probe = await gs.probe(place);
	if (!probe.ok) throw new TwinError(`the Game Server API isn't usable here: ${probe.reason}`);

	// The snapshot: captured (kept in memory; on disk only with --save) or read from --from-file.
	let snapshot: Snapshot;
	let captured: CaptureReport | undefined;
	if (fromFile) {
		snapshot = parseSnapshot(readFileSync(resolve(fromFile)));
	} else {
		captured = await captureServer(gs, place, jobId!, signer, { onWait });
		snapshot = captured.snapshot;
		if (save) writePrivate(resolve(save), snapshot.bytes);
	}
	if (snapshot.header.meta.placeId !== undefined && snapshot.header.meta.placeId !== place.placeId) {
		throw new TwinError(`the snapshot is of place ${snapshot.header.meta.placeId}, not typetorch.json's ${place.placeId}`);
	}
	if (!isJson()) {
		info(bold(fromFile ? `snapshot ${fromFile}` : `captured ${jobId}${captured?.kernel ? ` (kernel ${captured.kernel})` : ""}${save ? `: saved to ${save} (0600, holds player data)` : ""}`));
		for (const line of describeSnapshot(snapshot)) info(line);
	}
	if (captureOnly) {
		if (isJson()) emitJson({ ok: true, captured: true, saved: save, meta: snapshot.header.meta, parts: snapshot.header.parts, notes: snapshot.header.notes, hash: snapshot.hash });
		return;
	}
	snapshotAssetId(snapshot);

	let report: TwinServerReport | undefined;
	const runResults: (ExecResult & { file: string })[] = [];
	const stateDir = projectStateDir(proj);
	let recorded: string | undefined;
	let stopRequested = false;
	const unregisterKeep = onInterrupt(async () => {
		stopRequested = true;
	});
	try {
		await gs.withServer(
			place,
			snapshot.header.meta.placeVersion,
			async (server: GameServer) => {
				report = await restoreOnServer(gs!, server, snapshot, signer, { onWait });
				if (!isJson()) {
					const r = report.restore;
					info(bold(`${r.ok ? green("twin ready") : red("twin restore failed")}: Team Test server ${server.jobId}${report.kernel ? ` (kernel ${report.kernel})` : ""}`));
					if (r.error) info(red(`  ${r.error}`));
					info(`  ${r.persist ?? 0} persist key(s) restored, ${r.parts ?? 0} part(s); generation ${r.generation ?? "?"}${r.seconds !== undefined ? ` swapped in ${r.seconds.toFixed(2)} s` : ""}`);
					for (const [name, hook] of Object.entries(r.hooks ?? {})) info(hook.ok ? `  hook ${name}: ${green("restored")}` : `  hook ${name}: ${red(hook.error ?? "failed")}`);
					if (r.hooksCut) info(dim(`  ... ${r.hooksCut} more hook answer(s) not shown${r.hooksFailed ? ` (${r.hooksFailed} failed in all)` : ""}`));
				}
				if (!report.restore.ok) return;
				for (const run of runs) {
					const result = await runOnTwin(gs!, server, run.text);
					runResults.push({ ...result, file: run.file });
					if (!isJson()) {
						info(bold(`--run ${run.file}: ${result.ok ? green("ok") : red("failed")}`));
						printExec(result);
					}
				}
				if (keep > 0) {
					// A preview record: `typetorch preview exec --server <jobId>` finds the twin; each exec there resets the idle clock.
					const now = new Date().toISOString();
					const record: PreviewRecord = {
						jobId: server.jobId,
						universeId: place.universeId,
						placeId: place.placeId,
						branch: `twin:${snapshot.header.meta.branch ?? "?"}`,
						mode: "kernel",
						...(snapshot.header.meta.artifactId ? { artifactId: snapshot.header.meta.artifactId } : {}),
						assetId: snapshotAssetId(snapshot),
						startedAt: now,
						lastUsedAt: now,
						keepMinutes: keep,
						owner: "cli",
						pid: process.pid,
					};
					savePreview(stateDir, record);
					recorded = server.jobId;
					if (!isJson()) {
						info(yellow(`keeping twin ${server.jobId} until ${keep} minute(s) pass without an exec (at most ${TWIN_KEEP_HARD_MINUTES}); Ctrl+C stops it now`));
						info(dim(`  run Luau on it: typetorch preview exec --server ${server.jobId} '<code>'  (needs "preview": { "enabled": true } in typetorch.json)`));
					}
					const current = () => readPreviews(stateDir).find((r) => r.jobId === server.jobId);
					await keepAlive(gs!, server, TWIN_KEEP_HARD_MINUTES, {
						sleep: deps.sleep,
						stop: () => {
							if (stopRequested) return true;
							const live = current();
							// Gone: `preview stop` stopped it.
							return !live || idleExpired(live);
						},
					});
				}
			},
			(error, server) => warn(`couldn't stop Team Test server ${server.jobId} (${error.message.slice(0, 200)}); Roblox stops it after 3 idle minutes`),
		);
	} finally {
		unregisterKeep();
		if (recorded) forgetPreview(stateDir, recorded);
	}
	// A failed restore hook means the twin is incomplete: exit 1 (the twin still ran, and --keep kept it).
	const hooksFailed = report ? (report.restore.hooksFailed ?? Object.values(report.restore.hooks ?? {}).filter((h) => !h.ok).length) : 0;
	const ok = report?.restore.ok === true && hooksFailed === 0 && runResults.every((r) => r.ok);
	if (!ok) process.exitCode = 1;
	if (isJson()) {
		emitJson({ ok, source: snapshot.header.meta, parts: snapshot.header.parts, notes: snapshot.header.notes, hash: snapshot.hash, twin: report ? { jobId: report.server.jobId, kernel: report.kernel ?? null, restore: report.restore } : null, runs: runResults, saved: save ?? null });
	} else {
		info(dim("twin server stopped"));
	}
}
