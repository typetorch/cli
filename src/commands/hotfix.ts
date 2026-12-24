/**
 * `typetorch hotfix list | show | draft` (plans/42, src/hotfix.ts): the backend's hotfix drafts, and drafting a fix
 * for one on this machine with the developer's own Claude Code. Ends with a deploy proposal at most.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { flagBool, flagString, UsageError, type ParsedArgs } from "../args.ts";
import { inheritedEnv, settings } from "../env.ts";
import { gitInfo } from "../git.ts";
import {
	cleanText,
	evidenceMarkdown,
	getDraft,
	HOTFIX_MODEL,
	listDrafts,
	reportDraft,
	runHotfixDraft,
	TOOL_OUTPUT_MAX,
	type CommitRange,
	type DraftStatus,
	type HotfixRunDeps,
} from "../hotfix.ts";
import { interaction } from "../interact.ts";
import { bold, dim, emitJson, info, isJson, table } from "../log.ts";
import { capture } from "../proc.ts";
import { which } from "../runtime.ts";
import { backendOptions } from "./apikeys.ts";
import { project, projectStateDir, withLocal } from "./common.ts";
import type { Project } from "../config.ts";

export const hotfixFlags = {
	latest: "boolean",
	draft: "string",
	status: "string",
	bisect: "boolean",
	twin: "boolean",
	"no-agent": "boolean",
	model: "string",
	to: "string",
	"no-test": "boolean",
	yes: "boolean",
	"dry-run": "boolean",
	resume: "boolean",
	reason: "string",
} as const;

export const HOTFIX_USAGE = `typetorch hotfix list [--status open|drafting|proposed|dismissed|failed] [--json]
typetorch hotfix show <draft id> [--json]
typetorch hotfix draft [<alert id> | --latest | --draft <id>] [--bisect] [--twin] [--no-agent] [--model <id>]
                       [--to <branch>] [--no-test] [--yes] [--dry-run] [--resume]
typetorch hotfix dismiss <draft id> [--reason <text>]

  Hotfix drafts: the backend records one when a prod error spike, a new error after a prod deploy or a prod build's
  crash dumps raise an alert (runtime setting hotfixDrafts, off by default: typetorch settings set hotfixDrafts on).
  The backend never acts on a draft. You start the drafting here, on your machine:

  draft    1. reads the draft (or makes one for <alert id>; --latest: the newest open one) and its evidence: the alert,
              top errors with stacks, crash dumps, recent deploys, plus the commit range from the local deploy log;
           2. shows the plan and asks y/N (--yes skips it; --dry-run shows the plan only);
           3. creates the git branch hotfix/<alert id>-<build> at the bad build's commit (else HEAD) and writes the
              evidence to .typetorch/hotfix/<draft id>/evidence.md (secrets removed, error text fenced as data);
           4. --bisect: typetorch bisect from the build before it; --twin: typetorch twin of the server that logged the
              top error most; their output goes into the evidence;
           5. starts your local Claude Code (claude on PATH; never installed by TypeTorch) on ${HOTFIX_MODEL} (--model to
              change), in its asking mode: it asks before edits and shell commands (except what your Claude Code settings already allow). It writes the fix and a test and commits on the
              branch. It runs without the TypeTorch secrets and with TYPETORCH_AGENT set, so the CLI refuses deploy,
              approve, keys, kernel, upload, rollback and the like inside it;
           6. after you exit Claude Code: the commits, y/N, then typetorch deploy --propose --test (build, upload, the cloud
              test, a PROPOSAL) to --to <branch> (default: the git branch's TypeTorch branch, hotfix-<...>; --to prod for
              a prod proposal; --no-test skips --test on a dev-channel branch);
           7. links the proposal to the draft on the backend. Nothing is approved, signed or published: a person runs
              typetorch approve <proposal id>.
           --no-agent: steps 1-4 only; write the fix yourself, then typetorch hotfix draft --draft <id> --resume.
           --resume: the fix is committed on the draft's branch: go to step 6.
           --yes skips the first y/N (and the second with --no-agent / --resume); after Claude Code ran, the second
           y/N is always asked, and the agent run needs a terminal.
  list / show / dismiss: the drafts, one draft's evidence, close one without a fix.
  Uses the backend's admin API key (TYPETORCH_ADMIN_TOKEN).`;

/** The bad build's commit and the build before it on its branch, from the local deploy log. */
export function commitRange(proj: Project, artifact: string | null): CommitRange {
	if (!artifact) return {};
	const rows = [...withLocal(proj).rows].sort((a, b) => a.seq - b.seq);
	const badIndex = rows.findIndex((r) => r.artifactId === artifact);
	if (badIndex < 0) return {};
	const bad = rows[badIndex]!;
	const before = rows.slice(0, badIndex).reverse().find((r) => r.branch === bad.branch && r.artifactId !== artifact);
	return {
		bad: bad.commitHash || bad.commit || undefined,
		...(before ? { good: before.commitHash || before.commit || undefined, goodArtifact: before.artifactId } : {}),
	} as CommitRange;
}

function draftId(value: string | undefined, what: string): number {
	const n = Number(value);
	if (!value || !Number.isInteger(n) || n < 1) throw new UsageError(`${what}: a draft id (a whole number)`);
	return n;
}

export function defaultDeps(proj: Project, passthrough: string[] = []): HotfixRunDeps {
	const root = proj.root;
	return {
		backend: backendOptions(proj, undefined, "hotfix drafts"),
		root,
		workDir: (id) => join(projectStateDir(proj), "hotfix", String(id)),
		stateDir: projectStateDir(proj),
		git: async (args) => {
			const r = await capture(["git", ...args], root);
			return { code: r.exitCode, stdout: r.stdout, stderr: r.stderr };
		},
		which: (name) => which(name),
		interactive: (cmd, args, env) =>
			new Promise((resolve, reject) => {
				const child = spawn(cmd, args, { cwd: root, stdio: "inherit", env });
				child.on("error", reject);
				child.on("close", (code) => resolve(code ?? 1));
			}),
		self: (args, options = {}) =>
			new Promise((resolve) => {
				// This CLI again, the developer's own process (not the agent's): its progress goes to the terminal too.
				const child = spawn(process.execPath, [...process.execArgv, process.argv[1] as string, ...args, ...passthrough], { cwd: root, stdio: ["inherit", "pipe", "pipe"], env: process.env });
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (b: Buffer) => (stdout = (stdout + b.toString("utf8")).slice(-200_000)));
				child.stderr.on("data", (b: Buffer) => {
					process.stderr.write(b);
					stderr = (stderr + b.toString("utf8")).slice(-TOOL_OUTPUT_MAX * 4);
				});
				const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs ?? 30 * 60_000);
				child.on("close", (code) => {
					clearTimeout(timer);
					resolve({ code: code ?? 1, stdout, stderr });
				});
			}),
		agentEnv: () => inheritedEnv(),
		confirm: (q) => interaction().confirm(q),
		canAsk: interaction().interactive,
		out: (line) => info(line),
		range: (artifact) => commitRange(proj, artifact),
		secrets: settings().secrets(),
		by: gitInfo(root).userName,
	};
}

export async function hotfixCommand(args: ParsedArgs, deps?: HotfixRunDeps): Promise<void> {
	const [sub, arg] = args.positionals;
	const proj = project(args);
	// The deploy / bisect / twin runs use the same typetorch.json and env file as this one.
	const passthrough = [...(flagString(args, "config") ? ["--config", proj.configPath] : []), ...(flagString(args, "env-file") ? ["--env-file", flagString(args, "env-file") as string] : [])];
	const d = deps ?? defaultDeps(proj, passthrough);
	if (sub === "list") {
		const status = flagString(args, "status") as DraftStatus | undefined;
		if (status && !["open", "drafting", "proposed", "dismissed", "failed"].includes(status)) throw new UsageError("--status: open, drafting, proposed, dismissed or failed");
		const { enabled, drafts } = await listDrafts(d.backend, status);
		if (isJson()) return emitJson({ enabled, drafts });
		if (!enabled) info(dim("hotfixDrafts is off on the backend: no drafts are made by themselves (typetorch hotfix draft <alert id> still works)"));
		if (!drafts.length) return info("no hotfix drafts");
		info(
			table(
				["draft", "alert", "code", "build", "branch", "status", "git branch", "proposal", "created"],
				drafts.map((r) => [String(r.id), String(r.alertId), cleanText(r.code, 30), cleanText(r.artifact ?? "-", 40), cleanText(r.branch ?? "-", 24), r.status, cleanText(r.gitBranch ?? "-", 40), r.proposalId ? `${r.proposalId} -> ${cleanText(r.proposalBranch ?? "?", 24)}` : "-", r.createdAt.slice(0, 16).replace("T", " ")]),
			),
		);
		return;
	}
	if (sub === "show") {
		const draft = await getDraft(d.backend, draftId(arg, "show"));
		if (isJson()) return emitJson({ draft });
		info(bold(`draft ${draft.id}: ${draft.status}${draft.proposalId ? `, proposal ${draft.proposalId} -> ${draft.proposalBranch}` : ""}${draft.gitBranch ? `, git branch ${draft.gitBranch}` : ""}`));
		info(evidenceMarkdown(draft, d.range(draft.artifact), [], d.secrets ?? []));
		return;
	}
	if (sub === "dismiss") {
		const draft = await reportDraft(d.backend, draftId(arg, "dismiss"), { status: "dismissed", ...(flagString(args, "reason") ? { note: flagString(args, "reason") as string } : {}), by: d.by });
		if (isJson()) return emitJson({ draft });
		return info(`draft ${draft.id} dismissed`);
	}
	if (sub !== "draft") throw new UsageError("typetorch hotfix list | show <id> | draft [<alert id>|--latest|--draft <id>] | dismiss <id>");
	const latest = flagBool(args, "latest");
	const draftFlag = flagString(args, "draft");
	const picks = [arg !== undefined, latest, draftFlag !== undefined].filter(Boolean).length;
	if (picks !== 1) throw new UsageError("hotfix draft: give exactly one of <alert id>, --latest or --draft <id>");
	const alertId = arg !== undefined ? Number(arg) : undefined;
	if (alertId !== undefined && (!Number.isInteger(alertId) || alertId < 1)) throw new UsageError("hotfix draft <alert id>: a whole number (typetorch alerts lists them)");
	const model = flagString(args, "model");
	if (model !== undefined && !/^[a-z0-9][a-z0-9.-]{1,63}$/.test(model)) throw new UsageError("--model: a Claude model id, e.g. claude-opus-5-5");
	const to = flagString(args, "to");
	if (to !== undefined && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(to)) throw new UsageError("--to: a TypeTorch branch name");
	const yes = flagBool(args, "yes");
	const dryRun = flagBool(args, "dry-run");
	const agentRun = !flagBool(args, "no-agent") && !flagBool(args, "resume");
	// No unattended agent runs: Claude Code needs the developer at a terminal, and so does the y/N after it.
	if (agentRun && !dryRun && !interaction().interactive) throw new UsageError("hotfix draft starts Claude Code: run it at a terminal (or --dry-run for the plan, --no-agent to make the branch and evidence only)");
	if (!yes && !dryRun && !interaction().interactive) throw new UsageError("hotfix draft asks y/N: run it at a terminal, or pass --yes (with --no-agent or --resume)");
	const result = await runHotfixDraft(d, {
		...(alertId !== undefined ? { alertId } : {}),
		...(latest ? { latest } : {}),
		...(draftFlag !== undefined ? { draftId: draftId(draftFlag, "--draft") } : {}),
		bisect: flagBool(args, "bisect"),
		twin: flagBool(args, "twin"),
		agent: !flagBool(args, "no-agent"),
		...(model ? { model } : {}),
		...(to ? { to } : {}),
		test: !flagBool(args, "no-test"),
		yes,
		dryRun: flagBool(args, "dry-run"),
		resume: flagBool(args, "resume"),
	});
	if (isJson()) emitJson({ draft: result.draft, gitBranch: result.gitBranch ?? null, evidenceFile: result.evidenceFile ?? null, proposal: result.proposal ?? null, stopped: result.stopped ?? null });
	else if (result.stopped) info(dim(`stopped: ${result.stopped}`));
}
