#!/usr/bin/env node
/**
 * typetorch: build, upload and hot-swap roblox-ts game code on live Roblox servers.
 * Run inside a game repo (a folder with typetorch.json). See README.md.
 * Runs under Node (the npm package: dist/index.js) and Bun (development: `bun src/index.ts`).
 */
import { readFileSync } from "node:fs";
import { flagBool, flagString, parseArgs, UsageError, type FlagSpec, type ParsedArgs } from "./args.ts";
import { ACCESS_USAGE, accessCommand, accessFlags } from "./commands/access.ts";
import { assetsCommand, assetsFlags } from "./commands/assets.ts";
import { BACKEND_USAGE, backendCommand, backendFlags } from "./commands/backend.ts";
import { buildCommand, buildFlags, uploadCommand, uploadFlags } from "./commands/build.ts";
import { SECRETS_USAGE } from "./commands/secrets.ts";
import { SETTINGS_USAGE, settingsCommand, settingsFlags } from "./commands/settings.ts";
import { EXPERIMENT_USAGE, experimentCommand, experimentFlags } from "./commands/experiment.ts";
import { ANALYTICS_USAGE, analyticsCommand, analyticsFlags } from "./commands/analytics.ts";
import { deployCommand, deployFlags } from "./commands/deploy.ts";
import { EXEC_USAGE, execCommand, execFlags } from "./commands/exec.ts";
import { doctorCommand, doctorFlags } from "./commands/doctor.ts";
import {
	ALERTS_USAGE,
	alertsCommand,
	alertsFlags,
	FLEET_USAGE,
	fleetCommand,
	fleetFlags,
	REPORT_USAGE,
	reportCommand,
	reportFlags,
	SERVERS_USAGE,
	serversCommand,
	serversFlags,
	WAIT_USAGE,
} from "./commands/fleet.ts";
import { GATE_USAGE, TEST_USAGE, testCommand, testFlags } from "./commands/test.ts";
import { BISECT_USAGE, bisectCommand, bisectFlags } from "./commands/bisect.ts";
import { TWIN_USAGE, twinCommand, twinFlags } from "./commands/twin.ts";
import { HOTFIX_USAGE, hotfixCommand, hotfixFlags } from "./commands/hotfix.ts";
import { agentRefusal } from "./hotfix.ts";
import { ROLLOUT_USAGE, WIDEN_USAGE } from "./rollout.ts";
import { deploymentsCommand, deploymentsFlags } from "./commands/history.ts";
import { JOIN_URL_USAGE, joinUrlCommand, joinUrlFlags } from "./commands/joinurl.ts";
import { PREVIEW_USAGE, previewCommand, previewFlags } from "./commands/preview.ts";
import { branchCommand, branchFlags } from "./commands/branch.ts";
import { approveCommand, approveFlags, proposalsCommand, proposalsFlags, rejectCommand, rejectFlags } from "./commands/approve.ts";
import { INIT_USAGE, initCommand, initFlags } from "./commands/init.ts";
import { kernelCommand, kernelFlags } from "./commands/kernel.ts";
import { backupCommand, backupFlags } from "./commands/backup.ts";
import { MIGRATE_USAGE, migrateCommand, migrateFlags } from "./commands/migrate.ts";
import { keysCommand, keysFlags } from "./commands/keys.ts";
import { API_KEYS_USAGE, apiKeysEntry, apiKeysFlags } from "./commands/apikeys.ts";
import { ROLES_USAGE, rolesCommand, rolesFlags } from "./commands/roles.ts";
import { USERS_USAGE, usersCommand, usersFlags } from "./commands/users.ts";
import { pinCommand, pinFlags } from "./commands/pin.ts";
import { promoteCommand, promoteFlags } from "./commands/promote.ts";
import { REMOTE_CLAUDE_USAGE, remoteClaudeCommand } from "./commands/remote-claude.ts";
import { rollbackCommand, rollbackFlags } from "./commands/rollback.ts";
import { MCP_USAGE, mcpServe } from "./commands/mcp.ts";
import { NOTIFY_USAGE, notifyCommand, notifyFlags } from "./commands/notify.ts";
import { INFRA_USAGE, infraCommand, infraFlags } from "./commands/infra.ts";
import { SERVE_USAGE, serveCommand, serveFlags, STUDIO_USAGE, studioCommand, studioFlags } from "./commands/serve.ts";
import { UPDATE_USAGE, updateCommandRun, updateFlags } from "./commands/update.ts";
import { gameDirFor, redact, Settings, useSettings } from "./env.ts";
import { closestCommand, renderHelp } from "./help.ts";
import { interaction } from "./interact.ts";
import { isJson, red, setOutputMode, warn } from "./log.ts";
import { afterCommandUpdateCheck, updateCheckSkip } from "./updatecheck.ts";
import { progress } from "./progress.ts";
import { dirname, resolve } from "node:path";

/** package.json sits one level above both src/ (Bun) and dist/ (Node). */
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

interface Command {
	flags: FlagSpec;
	run: (args: ParsedArgs) => Promise<void>;
	usage: string;
	summary: string;
	/** Takes the arguments as they are (no option parsing, --help included) and returns the exit code. */
	raw?: (argv: string[]) => Promise<number>;
	/** Not listed in the help (a one-release stub that says where the command moved). */
	hidden?: boolean;
}

const COMMANDS: Record<string, Command> = {
	build: {
		flags: buildFlags,
		run: buildCommand,
		summary: "compile and pack the payload",
		usage: `typetorch build [--branch <b>] [--channel prod|dev] [--clean] [--no-minify]

  Writes src/shared/build.ts, runs the compiler (goblox when installed, else rbxtsc; typetorch.json "compiler" or
  TYPETORCH_COMPILER picks one) (prod channel: $print/$warn compiled away, no source paths), then
  rojo-builds default.project.json with the identity stamped on the root ($attributes ArtifactId, KernelApi, Channel,
  Commit, BuiltAt, SourceTemplate/Framework/Kernel) into .typetorch/payload.rbxm (only Folders and ModuleScripts
  allowed), plus .typetorch/payload.json. Artifact id: <commit7>-<hash6>, or <commit7>-dirty-<hash6>.
  --branch   TypeTorch branch (default: typetorch.json "branches"[git branch], else the git branch, lowercased, / -> -)
  --channel  override the branch's channel (default: "channels"[branch], else prod for defaultBranch, else dev)
  --clean    git clean -fdX out/ and include/ first, then restore the build cache (deploy and upload always do;
             TYPETORCH_BUILD_CACHE=0: no cache)`,
	},
	upload: {
		flags: uploadFlags,
		run: uploadCommand,
		summary: "build and upload a payload, no deploy",
		usage: `typetorch upload [--branch <b>] [--channel prod|dev] [--no-minify] [--no-build] [--one-way] [--moderation-timeout <s>]

  Uploads the payload as a NEW private Model asset named tt-<branch>-<commit>[-dirty] and waits for moderation.
  Does not touch live servers.
  --one-way  the build migrates player data: HealthRollback = false, so \`promote --one-way\` can send it. Automatic
             when typetorch.json "dataVersion" is above the branch's data floor`,
	},
	deploy: {
		flags: deployFlags,
		run: deployCommand,
		summary: "build, upload, approve and send to live servers",
		usage: `typetorch deploy [--branch <b>] [--channel prod|dev] [--no-build] [--no-minify] [--dry-run] [--message <text>] [--force] [--reupload <build>]
                 [--no-registry] [--moderation-timeout <s>] [--propose] [--proposed-by <who>]
                 [--one-way] [--force-data] [--replace-live]
                 [--key-file <path>] [--fallback-key-file <path>]

  clean build -> upload (new Model asset) -> moderation = Approved -> "uploaded" record -> approval ->
  deploy message -> deployments.jsonl (in the state dir: TYPETORCH_STATE_DIR, default .typetorch/)
  Approval (typetorch.json "approval": "all" by default, "prod", or "none"): a person at a terminal approves right
  after the upload (y/N). Anyone else (an agent, the dev-server, --propose) only writes a proposal:
  approve it with \`typetorch approve <id>\`.
  --propose            write a proposal even when you could approve now
  --proposed-by <who>  who prepares it: cli, agent, dev-server/claude... (default: cli at a terminal, else agent)
  --dry-run      build and show what would be uploaded and sent; nothing leaves the machine except the seq read
  --no-build     deploy the last build (.typetorch/payload.rbxm)
  --force        allow a dev-channel or dirty artifact on a prod-channel branch; on prod, also send the message when
                 the deploy key lacks the DataStore scopes (otherwise refused before the upload)
  Save before send: the branch head goes into the DataStore first (compare-and-set on the head this deploy read: a
  deploy that landed meanwhile stops this one, naming it), then deployments.jsonl, then the message (a failed message
  is a warning: servers read the stored head within about 60 s).
  Prod-channel branches: refused when this checkout is behind the live commit, the live commit isn't in this clone
  (git fetch), or it diverged from a live deploy made elsewhere; diverged from one made on this machine: a warning.
  --replace-live   deploy anyway
  --one-way        this deploy migrates player data: the branch's data floor is written to the DataStore before it
                 goes live, the build gets HealthRollback = false, no automatic rollback, and rollback / promote / pin
                 below it need --force-data. A raise of typetorch.json "dataVersion" above the branch's floor makes a deploy one-way by
                 itself (the first deploy to a branch only records its dataVersion as the starting floor).
                 --reupload follows the same rules with the build's own dataVersion.
                 A guard against operator mistakes only: the kernel's own fallbacks can still run older builds
  --force-data     deploy a typetorch.json "dataVersion" below the branch's data floor (--reupload: an older build too)
  --no-registry  does nothing since CLI 0.8 (there is no ConfigService registry; accepted for old scripts)
  Prod-channel branches: the message is signed with both keys (sig + sigF) when it is published; the key files are
  checked before the upload. Dev-channel messages are unsigned. See \`typetorch keys\`.
  --reupload <artifactId|#seq|commit|assetId>  moderation took down an approved build: upload the exact bytes it had
                 (kept in <state dir>/payloads at upload) as a NEW asset, wait for moderation, then deploy it as usual
                 (cloud test, approval, new seq, signed on prod). No rebuild; the artifact id stays. --branch picks the
                 branch (default: the build's own). uploads.jsonl records reuploadOf = the old asset id
  After a prod deploy of the default branch at your terminal, the place's backup build becomes the build it replaced
  once that one is proven healthy (typetorch backup refresh; typetorch.json "backup"). Never fails the deploy.
  A deploy (or --dry-run) to another branch while the default branch has no verified head warns when the published
  place has the kernel: public servers run the default branch, not this one, and have nothing to run.
${GATE_USAGE}
${WAIT_USAGE}
${ROLLOUT_USAGE}
${WIDEN_USAGE}`,
	},
	promote: {
		flags: promoteFlags,
		run: promoteCommand,
		summary: "point a branch at an uploaded build, no rebuild",
		usage: `typetorch promote <branch> <artifactId|assetId|#seq|commit> [--force] [--one-way] [--force-data] [--dry-run] [--no-registry] [--message <text>]
                  [--key-file <path>] [--fallback-key-file <path>]

  Re-publishes an approved payload asset to <branch> with a new seq (signed with both keys on a prod-channel branch).
  Finds it in the deployments (any branch) or in uploads.jsonl (an upload whose deploy stopped, or \`typetorch
  upload\`). A prod-channel branch takes only prod-channel artifacts, even with --force ("rebuild for prod"); a dirty
  one needs --force. \`promote <artifact> <branch>\` works too when only the second is a known branch.
  The live history: the DataStore heads (with prev) and deployments join this machine's log (a warning when they
  can't be read); "from" is the branch's live head, and the publish is a compare-and-set on it.
  --one-way      the build migrates player data: the data floor is written first. Automatic when the build's dataVersion
                 is above the branch's floor. Refused for a build with HealthRollback on (upload --one-way builds one
                 with it off); no automatic rollback
  --force-data   promote a build older than the branch's data floor (a one-way deploy; see deploy --one-way)
  Approval (typetorch.json "approval": "all" by default, "prod", or "none"): a person at a terminal approves right
  after the upload (y/N). Anyone else (an agent, the dev-server, --propose) only writes a proposal:
  approve it with \`typetorch approve <id>\`.
  --propose            write a proposal even when you could approve now
  --proposed-by <who>  who prepares it: cli, agent, dev-server/claude... (default: cli at a terminal, else agent)
${GATE_USAGE}
${WAIT_USAGE}
${ROLLOUT_USAGE}`,
	},
	rollback: {
		flags: rollbackFlags,
		run: rollbackCommand,
		summary: "point a branch back at an earlier build",
		usage: `typetorch rollback [--branch <b>] [--to <commit|artifactId|assetId|#seq>] [--force] [--force-data] [--dry-run] [--no-registry]
                   [--key-file <path>] [--fallback-key-file <path>]

  No build, upload or moderation wait. Without --to: the newest earlier deployment on the branch whose artifact
  differs from the live one. Searches the live history: the DataStore heads (with prev) and deployments, so deploys
  made elsewhere count, plus the local log (the local log alone, with a warning, when the DataStore can't be read).
  The publish is a compare-and-set on the live head it read.
  --force-data   roll back below the branch's data floor (a one-way deploy; see deploy --one-way)
  Approval (typetorch.json "approval": "all" by default, "prod", or "none"): a person at a terminal approves right
  after the upload (y/N). Anyone else (an agent, the dev-server, --propose) only writes a proposal:
  approve it with \`typetorch approve <id>\`.
  --propose            write a proposal even when you could approve now
  --proposed-by <who>  who prepares it: cli, agent, dev-server/claude... (default: cli at a terminal, else agent)
  The cloud test is off for rollbacks (an earlier build); --test runs it.
${GATE_USAGE}
${WAIT_USAGE}`,
	},
	deployments: {
		flags: deploymentsFlags,
		run: deploymentsCommand,
		summary: "deploy history (* = live)",
		usage: `typetorch deployments [--branch <b>] [--limit <n>] [--json]`,
	},
	"join-url": {
		flags: joinUrlFlags,
		run: joinUrlCommand,
		summary: "a roblox:// link that puts a dev on a new server of a branch",
		usage: JOIN_URL_USAGE,
	},
	preview: {
		flags: previewFlags,
		run: (args) => previewCommand(args),
		summary: "a live Team Test server for a branch, and Luau run on it (exec, a REPL; for agents too)",
		usage: PREVIEW_USAGE,
	},
	branch: {
		flags: branchFlags,
		run: branchCommand,
		summary: "branches, channels and live heads; remove a dev branch",
		usage: `typetorch branch ls [--json]
typetorch branch rm <branch> [--dry-run] [--yes] [--force] [--json]

  ls  every branch: the kernel's DataStore heads (the deploy key) and this machine's log, with the channel, the head,
      whether a prod head is signed, live servers per branch (the backend's fleet API) and the git branches
      typetorch.json maps to it. Servers record at most 32 branches; it warns from 28.
  rm  removes a DEV branch's head from the DataStore heads (version-guarded) and records it in
      <state dir>/branches.jsonl, so this machine's log hides it too. Refuses the default branch and every
      prod-channel branch (--force doesn't change that), a branch live servers run, and a head that changed since it
      was read. Without the fleet API it can't check for live servers: --force removes it anyway. Servers' MemoryStore
      copy (API keys can't write it) keeps the branch until it expires (45 days after its last write); deploying the
      branch again recreates it. y/N, or --yes`,
	},
	settings: {
		flags: settingsFlags,
		run: (args) => settingsCommand(args),
		summary: "the signed settings record (branches, dev access, game values)",
		usage: `${SETTINGS_USAGE}

${SECRETS_USAGE}`,
	},
	analytics: {
		flags: analyticsFlags,
		run: (args) => analyticsCommand(args),
		summary: "extended recording dials (analytics.extended: seconds, hz, streams, ...) in the signed settings, no deploy",
		usage: ANALYTICS_USAGE,
	},
	experiment: {
		flags: experimentFlags,
		run: (args) => experimentCommand(args),
		summary: "live analytics experiment overrides: weights, settle on a variant, stop (signed settings, no deploy)",
		usage: EXPERIMENT_USAGE,
	},
	apikeys: {
		flags: apiKeysFlags,
		run: (args) => apiKeysEntry(args),
		summary: "the backend's API keys and their roles (create, list, edit, regenerate, revoke)",
		usage: API_KEYS_USAGE,
	},
	roles: {
		flags: rolesFlags,
		run: (args) => rolesCommand(args),
		summary: "the backend's roles: sets of permissions (list, create, edit, delete)",
		usage: ROLES_USAGE,
	},
	users: {
		flags: usersFlags,
		run: (args) => usersCommand(args),
		summary: "Roblox users who may sign in to the backend, and their roles (list, add, edit, remove)",
		usage: USERS_USAGE,
	},
	access: {
		flags: accessFlags,
		run: (args) => accessCommand(args),
		summary: "push members and revoked into the signed settings",
		usage: ACCESS_USAGE,
	},
	backup: {
		flags: backupFlags,
		run: backupCommand,
		summary: "refresh the place's backup build (the build servers run when nothing else can)",
		usage: `typetorch backup refresh [--build <artifactId|#seq|commit|assetId>] [--dry-run] [--yes] [--force] [--timeout <s>]

  Puts a prod build's kept payload into the place as ServerStorage.TypeTorchBackup (kernel 0.3.6+ runs it only when the
  head, the last known good and the builds other servers run all fail). Default build: the prod head. Through the luau
  engine with ONLY that slot: a check task, y/N (or --yes), a save task (SavePlaceAsync), a verify task; the rest of the
  place must not change, and the same rules as kernel deploy apply (published base, Team Create, "Allow place to be
  updated using Save Place API"). The build must be proven healthy: fleet reports for its seq with no failure or
  rollback, no failed or degraded server running it, and live for backup.healthyHours (typetorch.json, default 3).
  --force skips that proof.
  Automatic: a prod deploy, approve or promote of the default branch at your terminal refreshes the backup to the build
  it replaced once that one is proven (one line in the output, never an error). typetorch.json
  "backup": { "refresh": "off" } turns that off. Records go to kernel-deploys.jsonl (backup-refreshed).`,
	},
	kernel: {
		flags: kernelFlags,
		run: kernelCommand,
		summary: "install or update the kernel in the place; restore an earlier version; soft shutdown",
		usage: `typetorch kernel deploy [--patch] [--dry-run] [--yes] [--install] [--base published|latest|<n>] [--engine luau|splice|lune]
                        [--place-file <file>] [--timeout <s>] [--kernel <dir>] [--allow-dirty] [--allow-untagged]
                        [--fallback-key-file <path>] [--no-backup] [--loadstring] [--force]
                        [--private-record-key-file <path>] [--rotate-private-key] [--soft-shutdown]
typetorch kernel soft-shutdown [--place-version <n>] [--dry-run] [--yes] [--by <userId>]
typetorch kernel deploy --replace-place [--dry-run] [--yes] [--no-backup] [--loadstring] [--force]      (template/test place only: wipes Studio content)
typetorch kernel restore --version <n> [--dry-run] [--yes] [--force] [--timeout <s>]
typetorch kernel restore <file.rbxl> [--dry-run] [--yes] [--force]

  1. lune run scripts/check.luau in the kernel dir  2. version (package.json = Constants.luau) + content hash, printed;
  a git checkout must be clean and tagged v<version>  3. rojo build <kernel>/place.project.json -> .typetorch/place.rbxl
  with KernelVersion/KernelHash/KernelCommit, KeyAssetId + FallbackPublicKey (typetorch.json; publishing refuses
  without them) and BootstrapHeads on ServerScriptService.TypeTorchKernel. Kernel 0.3.6: the prod head's payload (kept
  in <state dir>/payloads/<artifactId>.rbxm by every upload; API keys can't download assets) becomes the backup build,
  ServerStorage.TypeTorchBackup (a kernel slot, refreshed by every kernel deploy, both modes); servers run it only when
  nothing else can run. No kept payload: the place keeps its backup, with a warning. --no-backup skips it.
  Kernel 0.5.10 (audit S2.1): the universe's PRIVATE RECORD KEY goes in as ServerStorage.TypeTorchKernelSecrets
  (attribute PrivateRecordKey; a kernel slot, never replicated, never in a DataStore). The kernel MACs the private/<id>
  records it writes with it, and a reserved server follows a stored non-default branch or pin only when the mac
  verifies. Made once, kept in ~/.config/typetorch/keys/<universeId>.private-record.key (mode 600; or
  --private-record-key-file <path>) and reused by every kernel deploy: copy that file to any other machine that deploys
  the kernel. --rotate-private-key makes a new one (the old file is kept as <file>.old-<time>; reserved servers whose
  records used the old key boot the default branch). Only the fingerprint is ever printed. Older kernels: not baked.
  4. Patch (default). Base: the place's newest version, which must be published (--base published|latest|<n>). Only
  the kernel slots (the TypeTorch* children of services in place.project.json) and its service settings (HttpEnabled;
  LoadStringEnabled only with --loadstring) change; everything outside the slots is checked unchanged. y/N (or --yes),
  a check that nobody published meanwhile, then the place is saved. A place without a kernel needs --install.
  --engine luau   (default without --place-file) no download: the slots go up as .typetorch/kernel-slots.rbxm (a Luau
                  Execution binary input, max 100 MiB) to a task on the base version that patches the place in memory and
                  reports (the check); after the y/N a second task repeats it and calls AssetService:SavePlaceAsync()
                  (publishes); a third task verifies the new version. Needs the place setting "Allow place to be updated
                  using Save Place API" (Creator Hub > the experience > Places > the place > Permissions) and no active
                  Team Create session. Report: .typetorch/place-patches/<placeId>-kernel-<version>-luau.json.
                  --timeout <s> per task (30-300, default 300)
  --place-file    (splice engine, the default with a file) patch a local .rbxl downloaded in Studio (File > Download a
                  Copy): back it up, splice the slots in byte by byte, verify (binary + Lune), write
                  .typetorch/place-patches/<placeId>-v<n>-kernel-<version>.rbxl, publish (Place Publishing API);
                  publishing also needs --base <the version it was taken from>
  --engine lune   with --place-file: re-encode the whole place with Lune (rbx-dom) when the splice engine refuses;
                  rbx-dom migrates some properties (Image -> ImageContent, ...) and drops a few, listed in the summary
  --dry-run       everything except the save or publish (the luau check task never calls SavePlaceAsync)
  --force         publish even though the default branch has no verified head and no backup build is baked. Without
                  it the deploy asks y/N (refuses without a terminal): kernel 0.3.6+ with nothing to run moves every
                  player out after 15 s and kicks after 3 bounces. Deploy the default branch first. kernel restore asks the
                  same when the version or file it publishes has the kernel and no backup build
  --loadstring    turn loadstring on (ServerScriptService.LoadStringEnabled = true), for remote-claude's run_luau (the test
                  place); without it a patch leaves the place's value and --replace-place publishes it off. The property
                  isn't scriptable, so a luau deploy that has to change it stops before saving: turn it on in Studio
                  once (or use --place-file)
  --soft-shutdown after the publish, move the players of old public servers into new public servers now (kernel
                  0.5.14+: a 10 s notice, a few seconds in a reserved lobby, then matchmaking; the game's
                  api:onSoftShutdown handlers carry each player's session). Never by default: without the flag a person
                  at the terminal is asked y/N (default no; --yes doesn't answer it); without a terminal nothing is sent.
                  Private and reserved servers keep their players; kernels before 0.5.14 ignore the order
  soft-shutdown   send that order later (default --place-version: the last kernel deploy's): y/N at a terminal, or
                  --yes. Signed with both keys (--key-file / --fallback-key-file), sent as --by (default: the only owner)
  restore --version <n>  republish place version n (a task on it calls SavePlaceAsync): the undo of a luau deploy
  restore <file>  publish a place file (a backup, or a dry run's patched file) as the new live version
  Scopes (the place key): universe.place.luau-execution-session:read + :write and asset:read (luau engine, restore
  --version); universe.place:write to publish files (--place-file, restore <file>, --replace-place). Roblox has no
  API-key route for downloading place files (Asset Delivery needs legacy-asset:manage, which keys can't get;
  universe.place:read only covers the version history). Records go to kernel-deploys.jsonl in the state dir. Kernel
  dir: --kernel, else typetorch.json "kernel", else node_modules/@typetorch/kernel, else ../kernel.`,
	},
	approve: {
		flags: approveFlags,
		run: approveCommand,
		summary: "review a deploy proposal and publish it (y/N)",
		usage: `typetorch approve [id] [--no-registry] [--key-file <path>] [--fallback-key-file <path>]

  Lists pending proposals (newest first), shows the one you pick (branch, artifact, notes, sources, size, proposer,
  age), asks y/N, then publishes it like a deploy (signed with both keys on a prod-channel branch). Refuses when
  stdin isn't an interactive terminal. A prod deploy or promote proposal without a passed (or skipped) cloud test
  runs it before the y/N. --rollout overrides the proposal's.
  --import <dir>       first copy the pending proposals of another state dir (a CI run's typetorch-state artifact)
                       into this one, with their upload and test records: prod proposals made in CI are approved here
${GATE_USAGE}
${WAIT_USAGE}
${ROLLOUT_USAGE}`,
	},
	test: {
		flags: testFlags,
		run: (args) => testCommand(args),
		summary: "boot a build headless in the place (the prod gate)",
		usage: TEST_USAGE,
	},
	bisect: {
		flags: bisectFlags,
		run: (args) => bisectCommand(args),
		summary: "find the first bad build, 5 builds tested at once",
		usage: BISECT_USAGE,
	},
	twin: {
		flags: twinFlags,
		run: (args) => twinCommand(args),
		summary: "copy a live server's state into a Team Test server (reproduce a bug)",
		usage: TWIN_USAGE,
	},
	hotfix: {
		flags: hotfixFlags,
		run: (args) => hotfixCommand(args),
		summary: "draft a fix for a prod error spike with your Claude Code; ends as a proposal",
		usage: HOTFIX_USAGE,
	},
	servers: {
		flags: serversFlags,
		run: (args) => serversCommand(args),
		summary: "live servers: branch, build, health, players",
		usage: SERVERS_USAGE,
	},
	exec: {
		flags: execFlags,
		run: (args) => execCommand(args),
		summary: "run a signed Luau snippet on one live server and print its output (remote exec)",
		usage: EXEC_USAGE,
	},
	report: {
		flags: reportFlags,
		run: (args) => reportCommand(args),
		summary: "what the servers reported for a deploy",
		usage: REPORT_USAGE,
	},
	alerts: {
		flags: alertsFlags,
		run: (args) => alertsCommand(args),
		summary: "server, deploy and auto-rollback alerts",
		usage: ALERTS_USAGE,
	},
	backend: {
		flags: backendFlags,
		run: (args) => backendCommand(args),
		summary: "point game servers at the TypeTorch backend (checked first; analytics there or in Basin); `backend run`: it on this PC behind a quick tunnel; `backend migrate`: move history between servers and Basin",
		usage: BACKEND_USAGE,
	},
	fleet: {
		flags: fleetFlags,
		run: (args) => fleetCommand(args),
		summary: "moved: typetorch backend setup",
		usage: FLEET_USAGE,
		hidden: true,
	},
	infra: {
		flags: infraFlags,
		run: (args) => infraCommand(args),
		summary: "infrastructure as code: plan / apply products, passes, badges, localization, notification strings",
		usage: INFRA_USAGE,
	},
	notify: {
		flags: notifyFlags,
		run: (args) => notifyCommand(args),
		summary: "experience notifications: push the kinds, status, test / one-off sends, key rotate, pause / resume",
		usage: NOTIFY_USAGE,
	},
	pin: {
		flags: pinFlags,
		run: (args) => pinCommand(args),
		summary: "A/B pins: run a build on some servers",
		usage: `typetorch pin <artifactId|assetId|#seq|commit> --branch <b> (--servers <jobId,...> | --pct <1-99>) [--by <userId>]
typetorch pin --unpin --branch <b> (--servers <jobId,...> | --all) [<artifact>] [--by <userId>]
              [--dry-run] [--no-registry] [--force-data] [--key-file <path>] [--fallback-key-file <path>]

  Publishes TypeTorch/pin (kernel 0.2.3): servers of branch <b> whose JobId is listed, or whose bucket is below
  --pct, run the artifact until the next deploy reaches them, an unpin, or they close. --all (unpin only) = every
  server. Prod-channel branches: signed with both keys (sig + sigF) when published. Approval follows typetorch.json
  "approval" like a deploy: a y/N here (pins can't be proposals: servers drop them after 120 s). --by: the userId
  sent as the pinner (default: the only "owner" in members, else the creator userId); servers accept owners only.
  Many JobIds are split over several messages (1 KiB each), each signed.
  A build below the branch's data floor (a one-way deploy) needs --force-data. When this PC's clock is more than 30 s
  off Roblox's (the DataStore read's Date header), the pin's time comes from Roblox's clock (logged in pins.jsonl).`,
	},
	keys: {
		flags: keysFlags,
		run: (args) => keysCommand(args),
		summary: "prod signing keys (init, rotate, resign); create, list, edit, revoke = typetorch apikeys",
		usage: `typetorch keys init [--key-file <path>]
typetorch keys init --fallback [--force] [--yes] [--fallback-key-file <path>]
typetorch keys rotate [--yes] [--propagation-wait <seconds>] [--key-file <path>] [--fallback-key-file <path>]
typetorch keys rotate --finish [--yes]
typetorch keys rotate --revoke-now [--yes]
typetorch keys resign [--key-file <path>] [--fallback-key-file <path>]

  Prod-channel deploys are signed with two Ed25519 keys (plans/03): sig (MAIN key) and sigF (FALLBACK key). Seeds
  live in plaintext key files outside every repo and are never printed:
    main      ~/.config/typetorch/keys/<universeId>.key           (--key-file, or TYPETORCH_KEY_FILE)
    fallback  ~/.config/typetorch/keys/<universeId>.fallback.key  (--fallback-key-file, or TYPETORCH_FALLBACK_KEY_FILE)
  (the variables are read from the real environment only, never from an env file).
  init             the main pair; its public key goes into typetorch.json "signingPublicKeys" and into the KEY ASSET
                   (a group-owned Model, created through Open Cloud; its id goes into "keyAssetId"). Resumes a
                   half-finished run. Needs the assets key.
  init --fallback  the fallback pair; its public key goes into "fallbackPublicKey". Then \`typetorch kernel deploy\`
                   bakes KeyAssetId and FallbackPublicKey into the place.
    --force        replace the fallback pair (a leaked one): the old public key is added to the key asset's
                   RevokedKeys first, then a new pair is made; then \`typetorch kernel deploy\`
  rotate           a new main pair, phase 1 of 2: the key asset trusts the old AND the new key (nothing revoked),
                   the key file is replaced, TypeTorch/rekey tells servers to re-read it, and after
                   --propagation-wait seconds (default 60) every prod-channel branch's LIVE head and the settings
                   record are re-signed with the new key. Heads your keys didn't sign (forged, game-written) are
                   skipped with a warning. No restart.
    --finish       phase 2: re-signs whatever isn't yet, checks the live heads and settings, then the key asset
                   trusts only the new key and revokes the old one. Resumable; refuses while anything live is still
                   signed with the old key (both keys stay trusted meanwhile).
    --revoke-now   one step for a LEAKED main key: revoke first, then re-sign (servers refuse the old-signed heads
                   and settings until the re-signs land)
  resign           republish each prod-channel branch's LIVE head (DataStore heads) as a fresh signed message: same
                   artifact and asset, a new seq, r = "resign" (servers update the head, no swap); heads already
                   signed with the current key are left alone; the settings record too. Follows the approval policy.
  --yes            skip the y/N (rotate, init --fallback --force)
  \`typetorch doctor\` checks both key files against typetorch.json, the key asset and the place.

${API_KEYS_USAGE}`,
	},
	reject: {
		flags: rejectFlags,
		run: rejectCommand,
		summary: "reject a deploy proposal",
		usage: `typetorch reject <id> [--reason <text>]`,
	},
	proposals: {
		flags: proposalsFlags,
		run: proposalsCommand,
		summary: "list deploy proposals",
		usage: `typetorch proposals [--all] [--json]

  Proposals live in proposals.jsonl in the state dir and expire after 24 h.`,
	},
	assets: {
		flags: assetsFlags,
		run: (args) => assetsCommand(args),
		summary: "sync hot assets from the place",
		usage: `typetorch assets sync [--dry-run] [--deploy <branch>] [--place-version <n>] [--moderation-timeout <s>]
typetorch assets status [--place-version <n>]
typetorch assets sync|status --studio-export <file>
typetorch assets rollback <key>... (--ref <git rev> | --to <n>) [--dry-run]
typetorch assets rollback --all --ref <git rev> [--dry-run]
typetorch assets list
typetorch assets types [--out <file>]

  Hot assets (TypeTorch plans/13): instances in the place with the attribute TypeTorchAsset = "<key>" (lowercase
  a-z 0-9 / - _, at most 64 characters, unique, no scripts inside, not inside another hot asset).
  sync    1. a Luau Execution task on the place's latest PUBLISHED version (or --place-version) serializes each one
          2. SHA-256 (first 12 hex) vs typetorch.assets.lock.json
          3. new key: a group-owned Model (a placeholder reserves the id, the export is its next version); changed key:
             a new version of the SAME asset (PATCH). Uploaded copies carry TypeTorchAssetId and TypeTorchAssetHash;
             the place is never changed. Waits for moderation; logged to assets.jsonl in the state dir
          4. a second task resolves each new version's assetVersionId (GetLatestAssetVersionAsync, hash checked)
          5. writes typetorch.assets.lock.json (commit it); \`typetorch deploy\` stamps its asset map on the payload as
             the Assets attribute
  --dry-run          stop after the diff (= assets status)
  --studio-export <file>  step 1 from the Studio plugin's export of the open place (what its Hot assets buttons use,
                     through \`typetorch serve\`): no publish needed. Changed entries record place version 0
  --deploy <branch>  then deploy that branch (same approval policy; --message, --propose, --proposed-by,
                     --no-registry and the key file flags are passed on). A prod-channel branch needs the lockfile
                     committed first, so --deploy refuses it when the sync changes the lockfile.
  status  export + diff, nothing uploaded or written
  rollback  pins keys back to an older version in the lockfile; nothing is uploaded. Servers load the pinned
          assetVersionId, so the lockfile is the rollback (commit it, then deploy; a deploy rollback brings older
          assets back with its payload by itself).
    --ref <rev>   the key's entry from the lockfile at that git commit (--all: that whole lockfile)
    --to <n>      the key's version n, from any committed lockfile; when none recorded it, Roblox's versions:rollback
                  (Beta, asset:write) makes it the latest version and a resolve task reads its assetVersionId
    A per-key rollback records place version 0 (the place's copies no longer match every entry: new servers load
    every key whose place copy carries no matching hash). The next sync uploads the place's copies again: fix the
    place first.
  list    the lockfile
  types   writes src/shared/assets.gen.ts (or --out): HOT_ASSETS (key -> class) and the HotAssetKey type, from the
          lockfile; sync refreshes it once it exists
  Scopes (the assets key): asset:read, asset:write, universe.place.luau-execution-session:read and :write.`,
	},
	serve: {
		flags: serveFlags,
		run: serveCommand,
		summary: "the Studio dev loop: watch + Rojo + plugin control, one process",
		usage: SERVE_USAGE,
	},
	studio: {
		flags: studioFlags,
		run: studioCommand,
		summary: "drive the attached Studio: reconnect, play, stop, logs; install the plugin",
		usage: STUDIO_USAGE,
	},
	mcp: {
		flags: {},
		run: async () => {},
		raw: (argv) => {
			if (argv.length) {
				console.error(argv.some((a) => HELP_WORDS.has(a)) ? MCP_USAGE : `typetorch mcp takes no arguments\n${MCP_USAGE}`);
				return Promise.resolve(argv.some((a) => HELP_WORDS.has(a)) ? 0 : 2);
			}
			return mcpServe(pkg.version);
		},
		summary: "an MCP server (stdio) with serve and studio as tools, for agents",
		usage: MCP_USAGE,
	},
	"remote-claude": {
		flags: {},
		run: async () => {},
		raw: (argv) => remoteClaudeCommand(argv),
		summary: "Claude Code from the in-game dev menu",
		usage: REMOTE_CLAUDE_USAGE,
	},
	dev: {
		flags: {},
		run: async () => {},
		raw: (argv) => remoteClaudeCommand(argv),
		summary: "Claude Code from the in-game dev menu",
		usage: REMOTE_CLAUDE_USAGE.replace("typetorch remote-claude [--users", "typetorch dev (= remote-claude) [--users"),
	},
	migrate: {
		flags: migrateFlags,
		run: (args) => migrateCommand(args),
		summary: "rewrite a Flamework game for TypeTorch (local)",
		usage: MIGRATE_USAGE,
	},
	update: {
		flags: updateFlags,
		run: updateCommandRun,
		summary: "update this CLI from npm",
		usage: UPDATE_USAGE,
	},
	doctor: {
		flags: doctorFlags,
		run: doctorCommand,
		summary: "check tools, typetorch.json, keys and scopes",
		usage: `typetorch doctor [--show-ok] [--json]

  Prints problems (FAIL, warn) and facts (info); --show-ok also lists the checks that passed. "live servers" fails
  when the published place has the kernel, the default branch has no verified head and the place no backup build:
  kernel 0.3.6+ then moves every player out after 15 s and kicks after 3 bounces. Deploy the default branch first.`,
	},
	init: {
		flags: initFlags,
		run: initCommand,
		summary: "guided setup: from an empty folder to a live game",
		usage: INIT_USAGE,
	},
};

function help(): string {
	return renderHelp(pkg.version, Object.fromEntries(Object.entries(COMMANDS).filter(([, c]) => !c.hidden).map(([name, c]) => [name, c.summary])));
}

/** The settings of this run: the game repo's .env (the folder of --config, else the nearest typetorch.json). */
function loadSettings(options: { config?: string; envFile?: string }) {
	const gameDir = options.config ? dirname(resolve(options.config)) : gameDirFor(process.cwd());
	const loaded = new Settings({ gameDir, envFile: options.envFile });
	useSettings(loaded);
	for (const line of loaded.warnings) warn(line);
}

/** After a command worked: the once-a-day update notice (updatecheck.ts). Never fails the command. */
async function updateNotice(name: string) {
	const ask = interaction();
	if (updateCheckSkip({ command: name, interactive: ask.interactive, json: isJson(), env: process.env })) return;
	const exitCode = process.exitCode;
	await afterCommandUpdateCheck({
		current: pkg.version,
		interaction: ask,
		update: (version) => updateCommandRun({ positionals: [version], flags: { yes: true } }),
	});
	process.exitCode = exitCode;
}

const HELP_WORDS = new Set(["help", "--help", "-h", "-H", "-?", "/?"]);

async function main(argv: string[]): Promise<number> {
	const [name, ...rest] = argv;
	if (!name || HELP_WORDS.has(name)) {
		const topic = name === "help" ? rest[0] : undefined;
		if (topic && !COMMANDS[topic]) {
			const guess = closestCommand(topic, Object.keys(COMMANDS));
			console.error(red(`unknown command "${topic}"${guess ? `: did you mean "${guess}"?` : ""}`));
			console.error(help());
			return 2;
		}
		console.log(topic ? COMMANDS[topic].usage : help());
		return 0;
	}
	if (name === "--version" || name === "-v" || name === "-V" || name === "version") {
		console.log(pkg.version);
		return 0;
	}
	const command = COMMANDS[name];
	if (!command) {
		const guess = closestCommand(name, Object.keys(COMMANDS));
		console.error(red(`unknown command "${name}"${guess ? `: did you mean "${guess}"?` : ""}`));
		console.error(help());
		return 2;
	}
	// A coding agent's session (typetorch hotfix draft sets TYPETORCH_AGENT on Claude Code): no publishing, signing,
	// approving or key / access / settings changes from inside it.
	const refused = agentRefusal(name);
	if (refused) {
		console.error(red(`error: ${refused}`));
		return 1;
	}
	if (command.raw) {
		loadSettings({});
		return command.raw(rest);
	}
	let args: ParsedArgs;
	try {
		args = parseArgs(rest, command.flags);
	} catch (error) {
		console.error(red(`error: ${(error as Error).message}`));
		console.error(command.usage);
		return 2;
	}
	if (flagBool(args, "help")) {
		console.log(command.usage);
		return 0;
	}
	setOutputMode({ json: flagBool(args, "json"), verbose: flagBool(args, "verbose") });
	try {
		// Settings stay in this object: nothing from an env file is copied into process.env (S-H2).
		loadSettings({ config: flagString(args, "config"), envFile: flagString(args, "env-file") });
		await command.run(args);
		await updateNotice(name);
		return typeof process.exitCode === "number" ? process.exitCode : 0;
	} catch (error) {
		const err = error as Error;
		progress().stop();
		console.error(red(`error: ${redact(err.message ?? String(error))}`));
		if (error instanceof UsageError) {
			console.error(command.usage);
			return 2;
		}
		if (flagBool(args, "verbose") && err.stack) console.error(redact(err.stack));
		return 1;
	}
}

process.exit(await main(process.argv.slice(2)));
