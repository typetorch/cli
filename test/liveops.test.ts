/**
 * Live ops (plans/40 items 1, 2, 5, 6): save before send, the compare-and-set on the branch head, the prod scope
 * refusal, the live history rollback / promote / auto-rollback choose from, the stale-checkout guard (a real temp git
 * repo), one-way deploys and the data floor, and the pin clock. Fakes only: nothing touches Roblox.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoRollbackHook } from "../src/commands/autorollback";
import { withLocal } from "../src/commands/common";
import { approveProposal, propose } from "../src/commands/approve";
import { clockOffset, pinCommand, pinFlags } from "../src/commands/pin";
import { parseArgs } from "../src/args";
import { scriptedInteraction } from "../src/interact";
import { previousDifferent } from "../src/deployments";
import { historyForRelease } from "../src/livehead";
import { MissingScopesError, release } from "../src/commands/release";
import { validateConfig, type Project } from "../src/config";
import { appendLocalLog, readLocalLog, type LocalDeployment } from "../src/deployments";
import { kernelDeployment, kernelHead } from "../src/durablehead";
import { Settings, useSettings } from "../src/env";
import type { FleetClient } from "../src/fleet";
import { checkFloor, DataFloorError, floorProblem, oneWayPlan, readFloors, type DataFloor, type FloorsRead } from "../src/floor";
import { HeadMovedError, liveHistory } from "../src/livehead";
import { setOutputMode, Stopwatch } from "../src/log";
import { newKeyFile } from "../src/keyfiles";
import { deployMessage, type DeployMessage, type OpenCloud } from "../src/opencloud";
import { parseSigningKey, type DualSigner } from "../src/signing";
import { applyStaleVerdict, gitAncestry, StaleCheckoutError, staleVerdict } from "../src/staleguard";
import { fakeCloud } from "./fixtures/fake-cloud";

afterEach(() => {
	useSettings(undefined);
	setOutputMode({ json: false, verbose: false });
	process.exitCode = 0;
});

const AT = new Date(Date.UTC(2026, 11, 6, 12, 0, 0));
const key = (role: "main" | "fallback") => parseSigningKey(newKeyFile(role, 42).seed);
const signer: DualSigner = { main: key("main"), fallback: key("fallback") };

function project(extra: Record<string, unknown> = {}): Project {
	const root = mkdtempSync(join(tmpdir(), "tt-liveops-"));
	const raw = {
		project: "game",
		universeId: 42,
		placeId: 7,
		creator: { groupId: 3 },
		channels: { prod: "prod" },
		approval: "none",
		signingPublicKeys: [signer.main.publicKey],
		fallbackPublicKey: signer.fallback.publicKey,
		keyAssetId: 555,
		...extra,
	};
	writeFileSync(join(root, "typetorch.json"), JSON.stringify(raw));
	const { config, errors } = validateConfig(raw) as { config?: Project["config"]; errors?: string[] };
	if (!config) throw new Error(`bad config: ${errors?.join("; ")}`);
	useSettings(new Settings({ startDir: root, env: {} }));
	return { root, configPath: join(root, "typetorch.json"), config, warnings: [] };
}

const devMessage = (seq: number, extra: Partial<DeployMessage> = {}): DeployMessage => ({ b: "dev", a: 1000 + seq, i: `dev-${seq}`, s: seq, c: `c${seq}`, ch: "dev", t: 1_790_000_000_000 + seq, ...extra });
const prodMessage = (seq: number, by: DualSigner = signer) => deployMessage({ b: "prod", a: 2000 + seq, i: `prod-${seq}`, s: seq, c: `p${seq}`, ch: "prod" }, by);
const artifact = (n: number, channel: "dev" | "prod" = "dev") => ({ artifactId: `${channel}-${n}`, assetId: (channel === "dev" ? 1000 : 2000) + n, channel, commit: `c${n}`, commitHash: "", dirty: false });
const devHead = (seq: number) => kernelHead(devMessage(seq), AT);
const expected = (seq: number, channel: "dev" | "prod" = "dev") => ({ seq, assetId: (channel === "dev" ? 1000 : 2000) + seq, artifactId: `${channel}-${seq}`, commit: `${channel === "dev" ? "c" : "p"}${seq}` });

const quiet = <T>(fn: () => Promise<T>) => {
	const log = spyOn(console, "log").mockImplementation(() => {});
	const errors = spyOn(console, "error").mockImplementation(() => {});
	const lines: string[] = [];
	errors.mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
	log.mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
	return fn()
		.then((value) => ({ value, lines }))
		.finally(() => {
			log.mockRestore();
			errors.mockRestore();
		});
};
const run = (proj: Project, cloud: ReturnType<typeof fakeCloud>, extra: Partial<Parameters<typeof release>[0]> = {}) =>
	quiet(() =>
		release({
			proj,
			oc: cloud.oc as unknown as OpenCloud,
			history: withLocal(proj),
			action: "deploy",
			branch: "dev",
			artifact: artifact(47),
			by: "me",
			force: false,
			watch: new Stopwatch(),
			branchChannel: "dev",
			marks: null,
			...extra,
		}),
	);
const state = (proj: Project) => join(proj.root, ".typetorch");

describe("save before send (item 1)", () => {
	test("the head is stored, then the local log, then the message", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(44) }, deployments: { list: [kernelDeployment(devMessage(44), AT)] }, seq: 44 });
		let loggedAtPublish = -1;
		const publish = cloud.oc.publishMessage;
		cloud.oc.publishMessage = async (u, t, m) => {
			loggedAtPublish = readLocalLog(state(proj)).length;
			return publish(u, t, m);
		};
		const { value } = await run(proj, cloud, { expected: expected(44) });
		expect(value.entry.seq).toBe(45);
		const headWrite = cloud.calls.indexOf("POST v1 heads");
		expect(headWrite).toBeGreaterThan(-1);
		expect(headWrite).toBeLessThan(cloud.calls.indexOf("PUBLISH"));
		expect(loggedAtPublish).toBe(1);
		expect(cloud.values.heads).toMatchObject({ dev: { seq: 45, assetId: 1047 } });
		expect(value.entry).toMatchObject({ fromAssetId: 1044, fromArtifactId: "dev-44" });
	});
	test("a failed message after the head is stored is a warning: the deploy stands and is logged", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(44) }, seq: 44 }, { publishFails: true });
		const { value, lines } = await run(proj, cloud, { expected: expected(44) });
		expect(value.entry.seq).toBe(45);
		expect(lines.join("\n")).toContain("servers pick it up from there within about 60 s");
		expect(readLocalLog(state(proj)).map((row) => row.seq)).toEqual([45]);
	});
	test("not stored (no scopes, dev): the message is the only way out, and its failure throws", async () => {
		const proj = project();
		const cloud = fakeCloud({}, { v1Status: 403, publishFails: true });
		await expect(run(proj, cloud)).rejects.toThrow("503 messaging unavailable");
		expect(readLocalLog(state(proj))).toEqual([]);
	});
	test("prod without the DataStore scopes: refused with how to add them, nothing published; --force sends the message alone", async () => {
		const proj = project();
		const cloud = fakeCloud({}, { v1Status: 403 });
		const prod = { branch: "prod", branchChannel: "prod" as const, artifact: artifact(5, "prod"), signer };
		const refused = run(proj, cloud, prod);
		await expect(refused).rejects.toBeInstanceOf(MissingScopesError);
		await expect(run(proj, fakeCloud({}, { v1Status: 403 }), prod)).rejects.toThrow("Creator Hub > Open Cloud > API Keys");
		expect(cloud.published).toEqual([]);
		const forced = fakeCloud({}, { v1Status: 403 });
		await run(proj, forced, { ...prod, force: true });
		expect(forced.published).toHaveLength(1);
	});
	test("dev without the scopes: a warning, the message goes out", async () => {
		const proj = project();
		const cloud = fakeCloud({}, { v1Status: 403 });
		await run(proj, cloud);
		expect(cloud.published).toHaveLength(1);
	});
});

describe("compare-and-set on the branch head (item 1)", () => {
	test("another deploy landed since the command read the head: one line naming it, nothing published", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(46) }, seq: 46 });
		const error = await run(proj, cloud, { expected: expected(44) }).catch((e) => e);
		expect(error).toBeInstanceOf(HeadMovedError);
		expect(error.message).toContain("dev moved to #46 dev-46");
		expect(error.message).toContain("since this deploy read it (#44 dev-44");
		expect(cloud.published).toEqual([]);
		expect(readLocalLog(state(proj))).toEqual([]);
	});
	test("a deploy lands between the read and the write (a server's UpdateAsync): stopped too", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(44) }, seq: 44 });
		cloud.serverWrites("heads", (value) => ({ ...value, dev: devHead(50) }));
		await expect(run(proj, cloud, { expected: expected(44) })).rejects.toBeInstanceOf(HeadMovedError);
		expect(cloud.published).toEqual([]);
	});
	test("the branch had no head when read, now has one: stopped", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(44) }, seq: 44 });
		await expect(run(proj, cloud, { expected: null })).rejects.toBeInstanceOf(HeadMovedError);
	});
	test("a forged prod head (not signed by the project's keys) never blocks and is never the expected head", async () => {
		const proj = project();
		const attacker: DualSigner = { main: key("main"), fallback: key("fallback") };
		const cloud = fakeCloud({ heads: { prod: kernelHead(prodMessage(90, attacker), AT) }, seq: 10 });
		const { value } = await run(proj, cloud, { branch: "prod", branchChannel: "prod", artifact: artifact(11, "prod"), signer, expected: null });
		expect(value.entry.seq).toBe(91);
		expect(cloud.published).toHaveLength(1);
	});
});

describe("the live history (item 2)", () => {
	test("rows from heads, prev and deployments join this machine's log; the live head wins when newer", async () => {
		const proj = project();
		appendLocalLog(state(proj), { seq: 40, at: AT.toISOString(), action: "deploy", branch: "dev", channel: "dev", artifactId: "dev-40", assetId: 1040, commit: "c40", commitHash: "full40", dirty: false, by: "me" });
		const head = { ...devHead(44), prev: [devHead(42)] };
		const cloud = fakeCloud({ heads: { dev: head, junk: { seq: "x" } }, deployments: { list: [kernelDeployment(devMessage(43), AT)] } });
		const live = await liveHistory(proj, cloud.oc as unknown as OpenCloud);
		expect(live.live).toBe(true);
		expect(live.history.rows.map((row) => row.seq).sort()).toEqual([40, 42, 43, 44]);
		expect(live.history.heads.get("dev")).toMatchObject({ seq: 44, artifactId: "dev-44" });
		expect(live.history.heads.has("junk")).toBe(false);
	});
	test("prod rows count only when the project's keys signed them", async () => {
		const proj = project();
		const attacker: DualSigner = { main: key("main"), fallback: key("fallback") };
		const cloud = fakeCloud({ heads: { prod: { ...kernelHead(prodMessage(20), AT), prev: [kernelHead(prodMessage(19, attacker), AT)] } } });
		const live = await liveHistory(proj, cloud.oc as unknown as OpenCloud);
		expect(live.history.rows.map((row) => row.seq)).toEqual([20]);
	});
	test("signed prod rows in the deployments list count (the kernel keeps sig, sigF and t there)", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { prod: kernelHead(prodMessage(20), AT) }, deployments: { list: [kernelDeployment(prodMessage(20), AT), kernelDeployment(prodMessage(12), AT)] } });
		const live = await liveHistory(proj, cloud.oc as unknown as OpenCloud);
		expect(live.history.rows.map((row) => row.seq).sort()).toEqual([12, 20]);
	});
	test("unreadable: this machine's log alone, flagged", async () => {
		const proj = project();
		const live = await liveHistory(proj, fakeCloud({}, { v2Status: 503 }).oc as unknown as OpenCloud);
		expect(live.live).toBe(false);
		expect(live.error).toContain("503");
	});
});

describe("approve re-reads the live head", () => {
	test("the branch moved since the proposal: a loud line before the y/N, the compare-and-set on the head as it is now", async () => {
		const proj = project({ approval: "all" });
		const p = propose(proj, { kind: "deploy", branch: "dev", branchChannel: "dev", artifact: artifact(47), force: false, by: "me", expected: expected(44) }, { name: "agent", explicit: false });
		const cloud = fakeCloud({ heads: { dev: devHead(46) }, seq: 46 });
		const { value, lines } = await quiet(() => approveProposal(proj, { proposal: p, status: "pending" }, { io: scriptedInteraction({ answers: ["y"] }), oc: cloud.oc as unknown as OpenCloud }));
		expect(lines.join("\n")).toContain("dev MOVED since this was proposed: proposed against #44 dev-44");
		expect(value?.entry).toMatchObject({ seq: 47, fromArtifactId: "dev-46" });
		// The backup refresh gets the head this replaced, not the one at proposal time.
		expect(value?.replaced).toMatchObject({ seq: 46 });
		expect(cloud.published).toHaveLength(1);
	});
	test("the floor rose since the proposal: a build for older data is refused at approval", async () => {
		const proj = project({ approval: "all" });
		const p = propose(proj, { kind: "deploy", branch: "dev", branchChannel: "dev", artifact: artifact(47), force: false, by: "me", data: { dataVersion: 2, healthRollback: true } }, { name: "agent", explicit: false });
		const floor: DataFloor = { seq: 46, assetId: 1046, artifactId: "dev-46", commit: "c46", dataVersion: 3, at: AT.toISOString(), by: "me", why: "w" };
		const cloud = fakeCloud({ heads: { dev: devHead(46) }, seq: 46, floors: { dev: floor } });
		await expect(quiet(() => approveProposal(proj, { proposal: p, status: "pending" }, { io: scriptedInteraction({ answers: ["y"] }), oc: cloud.oc as unknown as OpenCloud }))).rejects.toThrow("below dev's data floor");
		expect(cloud.published).toEqual([]);
	});
	test("a --one-way deploy since the proposal: the older deploy is refused; proposed after it, it goes through", async () => {
		const proj = project({ approval: "all" });
		const p = propose(proj, { kind: "deploy", branch: "dev", branchChannel: "dev", artifact: artifact(47), force: false, by: "me" }, { name: "agent", explicit: false });
		const approve = (at: number) => {
			const floor: DataFloor = { seq: 46, assetId: 1046, artifactId: "dev-46", commit: "c46", at: new Date(at).toISOString(), by: "me", why: "w" };
			const cloud = fakeCloud({ heads: { dev: devHead(46) }, seq: 46, floors: { dev: floor } });
			return quiet(() => approveProposal(proj, { proposal: p, status: "pending" }, { io: scriptedInteraction({ answers: ["y"] }), oc: cloud.oc as unknown as OpenCloud }));
		};
		await expect(approve(Date.parse(p.at) + 1000)).rejects.toThrow("one-way deploy since this was proposed");
		expect((await approve(Date.parse(p.at) - 1000)).value?.entry).toMatchObject({ assetId: 1047 });
	});
	test("the floor check at approval sees builds known only from the DataStore", async () => {
		const proj = project({ approval: "all" });
		const floor: DataFloor = { seq: 45, assetId: 1045, artifactId: "dev-45", commit: "c45", at: AT.toISOString(), by: "me", why: "w" };
		const p = propose(proj, { kind: "rollback", branch: "dev", branchChannel: "dev", artifact: artifact(46), force: false, by: "me" }, { name: "agent", explicit: false });
		const cloud = fakeCloud({ heads: { dev: { ...devHead(47), prev: [devHead(46), devHead(45)] } }, seq: 47, floors: { dev: floor } });
		const { value } = await quiet(() => approveProposal(proj, { proposal: p, status: "pending" }, { io: scriptedInteraction({ answers: ["y"] }), oc: cloud.oc as unknown as OpenCloud }));
		expect(value?.entry).toMatchObject({ seq: 48, assetId: 1046 });
	});
	test("a proposal below the floor with --force-data says so before the y/N", async () => {
		const proj = project({ approval: "all" });
		const p = propose(proj, { kind: "rollback", branch: "dev", branchChannel: "dev", artifact: artifact(41), force: false, by: "me", forceData: true }, { name: "agent", explicit: false });
		const cloud = fakeCloud({ heads: { dev: devHead(46) }, seq: 46 });
		const { lines } = await quiet(() => approveProposal(proj, { proposal: p, status: "pending" }, { io: scriptedInteraction({ answers: ["n"] }), oc: cloud.oc as unknown as OpenCloud }));
		expect(lines.join("\n")).toContain("--force-data: this rollback may go below dev's data floor");
	});
});

describe("rollback from the live history", () => {
	test("an empty local log: the target comes from the DataStore head's prev", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: { ...devHead(44), prev: [devHead(43), devHead(42)] } } });
		const live = await historyForRelease(proj, cloud.oc as unknown as OpenCloud, "dev", () => {});
		const head = live.history.heads.get("dev")!;
		expect(head).toMatchObject({ seq: 44 });
		expect(previousDifferent(live.history.rows, "dev", head)).toMatchObject({ seq: 43, assetId: 1043, source: "registry" });
		expect(live.expected).toMatchObject({ seq: 44, assetId: 1044 });
	});
	test("unreadable: the local log alone, with a warning", async () => {
		const proj = project();
		const warned: string[] = [];
		const live = await historyForRelease(proj, fakeCloud({}, { v2Status: 403 }).oc as unknown as OpenCloud, "dev", (line) => warned.push(line));
		expect(live.expected).toBeUndefined();
		expect(warned[0]).toContain("choosing from this machine's log only");
	});
});

describe("the automatic rollback re-reads the live head (item 2)", () => {
	const fleet = { postAlert: async () => true } as unknown as FleetClient;
	function deployed(proj: Project): LocalDeployment {
		const base = { at: AT.toISOString(), action: "deploy" as const, branch: "dev", channel: "dev" as const, commitHash: "", dirty: false, by: "me", universeId: 42 };
		appendLocalLog(state(proj), { ...base, seq: 41, artifactId: "dev-41", assetId: 1041, commit: "c41" });
		const entry: LocalDeployment = { ...base, seq: 42, artifactId: "dev-42", assetId: 1042, commit: "c42", fromAssetId: 1041, fromArtifactId: "dev-41" };
		appendLocalLog(state(proj), entry);
		return entry;
	}
	test("superseded during the notice: stops, nothing published", async () => {
		const proj = project();
		const entry = deployed(proj);
		const cloud = fakeCloud({ heads: { dev: devHead(42) }, seq: 42 });
		const hook = autoRollbackHook(
			{ proj, oc: cloud.oc as unknown as OpenCloud, fleet, deployed: entry, branchChannel: "dev", keyPaths: { main: "x", fallback: "y" }, countdown: async () => ((cloud.values.heads = { dev: devHead(43) }), "go") },
			20,
		);
		const { value } = await quiet(() => hook.run({ summary: {} as never, decision: {} as never, reason: "boom" }));
		expect(value).toMatchObject({ rolledBack: false, stopped: expect.stringContaining("dev moved to #43") });
		expect(cloud.published).toEqual([]);
	});
	test("still the failed deploy: rolls back to the build it replaced, compare-and-set on it", async () => {
		const proj = project();
		const entry = deployed(proj);
		const cloud = fakeCloud({ heads: { dev: devHead(42) }, seq: 42 });
		const hook = autoRollbackHook({ proj, oc: cloud.oc as unknown as OpenCloud, fleet, deployed: entry, branchChannel: "dev", keyPaths: { main: "x", fallback: "y" }, countdown: async () => "go" }, 20);
		const { value } = await quiet(() => hook.run({ summary: {} as never, decision: {} as never, reason: "boom" }));
		expect(value).toMatchObject({ rolledBack: true, seq: 43 });
		expect(JSON.parse(cloud.published[0].message)).toMatchObject({ a: 1041, r: 1 });
	});
	test("never below the data floor: stopped with the floor named", async () => {
		const proj = project();
		const entry = deployed(proj);
		const floor: DataFloor = { seq: 42, assetId: 1042, artifactId: "dev-42", commit: "c42", at: AT.toISOString(), by: "me", why: "migrate inventories" };
		const cloud = fakeCloud({ heads: { dev: devHead(42) }, seq: 42, floors: { dev: floor } });
		const hook = autoRollbackHook({ proj, oc: cloud.oc as unknown as OpenCloud, fleet, deployed: entry, branchChannel: "dev", keyPaths: { main: "x", fallback: "y" }, countdown: async () => "go" }, 20);
		const { value } = await quiet(() => hook.run({ summary: {} as never, decision: {} as never, reason: "boom" }));
		expect(value).toMatchObject({ rolledBack: false, stopped: expect.stringContaining("migrate inventories") });
		expect(cloud.published).toEqual([]);
	});
});

describe("the stale-checkout guard (item 2)", () => {
	function repo() {
		const dir = mkdtempSync(join(tmpdir(), "tt-stale-"));
		const git = (...args: string[]) => {
			const out = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
			if (out.exitCode !== 0) throw new Error(out.stderr.toString());
			return out.stdout.toString().trim();
		};
		const commit = (name: string) => {
			writeFileSync(join(dir, name), name);
			git("add", name);
			git("commit", "-qm", name);
			return git("rev-parse", "HEAD");
		};
		git("init", "-q", "-b", "main");
		return { dir, git, commit };
	}
	const live = (hash: string, seq = 9) => ({ commit: hash.slice(0, 7), seq, assetId: 99, artifactId: `${hash.slice(0, 7)}-aaaaaa` });

	test("the build contains the live commit: passes; same commit: passes", () => {
		const r = repo();
		const a = r.commit("a");
		const b = r.commit("b");
		expect(staleVerdict({ live: live(a), build: b, git: gitAncestry(r.dir), localRows: [] }).kind).toBe("pass");
		expect(staleVerdict({ live: live(b), build: b, git: gitAncestry(r.dir), localRows: [] }).kind).toBe("pass");
	});
	test("the build is behind the live commit: refused; --replace-live overrides with a warning", () => {
		const r = repo();
		const a = r.commit("a");
		const b = r.commit("b");
		const verdict = staleVerdict({ live: live(b), build: a, git: gitAncestry(r.dir), localRows: [] });
		expect(verdict.kind).toBe("refuse");
		expect(() => applyStaleVerdict(verdict, false)).toThrow(StaleCheckoutError);
		expect(() => applyStaleVerdict(verdict, false)).toThrow("is behind the live commit");
		expect(applyStaleVerdict(verdict, true)).toContain("--replace-live");
	});
	test("the live commit isn't in this clone: its own message with a git fetch hint", () => {
		const r = repo();
		const a = r.commit("a");
		const verdict = staleVerdict({ live: { commit: "deadbee", seq: 9, assetId: 99, artifactId: "deadbee-aaaaaa" }, build: a, git: gitAncestry(r.dir), localRows: [] });
		expect(verdict.kind).toBe("refuse");
		expect(verdict.why).toContain("is not in this clone");
		expect(verdict.why).toContain("git fetch");
	});
	test("diverged: a warning when the live deploy was made from this machine, else refused", () => {
		const r = repo();
		r.commit("a");
		r.git("checkout", "-qb", "hotfix");
		const hotfix = r.commit("fix");
		r.git("checkout", "-q", "main");
		const main = r.commit("feature");
		const git = gitAncestry(r.dir);
		expect(staleVerdict({ live: live(hotfix), build: main, git, localRows: [{ seq: 9, assetId: 99 }] }).kind).toBe("warn");
		expect(staleVerdict({ live: live(hotfix), build: main, git, localRows: [{ seq: 9, assetId: 12 }] }).kind).toBe("refuse");
	});
	test("no live head, or a head without a commit: passes", () => {
		const r = repo();
		const a = r.commit("a");
		expect(staleVerdict({ live: undefined, build: a, git: gitAncestry(r.dir), localRows: [] }).kind).toBe("pass");
		expect(staleVerdict({ live: { ...live(a), commit: "" }, build: a, git: gitAncestry(r.dir), localRows: [] }).kind).toBe("pass");
	});
});

describe("one-way deploys and the data floor (item 5)", () => {
	const floor: DataFloor = { seq: 50, assetId: 1050, artifactId: "dev-50", commit: "c50", dataVersion: 3, at: "2026-12-06T12:00:00.000Z", by: "me", why: "dataVersion 2 -> 3" };
	const readable = (floors: Record<string, DataFloor> = { dev: floor }): FloorsRead => ({ readable: true, floors });

	test("a one-way release writes the floor before the head and the message", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(44) }, seq: 44 });
		const { value } = await run(proj, cloud, { expected: expected(44), oneWay: { why: "migrate inventories", dataVersion: 4 }, extra: { oneWay: { why: "migrate inventories", dataVersion: 4 } } });
		expect(cloud.calls.indexOf("POST v1 floors")).toBeLessThan(cloud.calls.indexOf("POST v1 heads"));
		expect(cloud.values.floors).toMatchObject({ dev: { seq: 45, assetId: 1047, dataVersion: 4, why: "migrate inventories", by: "me" } });
		expect(value.entry.oneWay).toEqual({ why: "migrate inventories", dataVersion: 4 });
	});
	test("entry.oneWay comes from the input (approve passes no extra): auto-rollback stays off", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(44) }, seq: 44 });
		const { value } = await run(proj, cloud, { expected: expected(44), oneWay: { why: "w" } });
		expect(value.entry.oneWay).toEqual({ why: "w" });
	});
	test("a one-way deploy whose head moved leaves no floor behind", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(46) }, seq: 46 });
		await expect(run(proj, cloud, { expected: expected(44), oneWay: { why: "w", dataVersion: 4 } })).rejects.toBeInstanceOf(HeadMovedError);
		expect(cloud.values.floors).toBeUndefined();
		expect(cloud.calls).not.toContain("POST v1 floors");
	});
	test("a deploy that lands between the floor and the head write: the earlier floor comes back", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(44) }, seq: 44, floors: { dev: { ...floor, seq: 30, assetId: 1030, artifactId: "dev-30" } } });
		cloud.serverWrites("heads", (value) => ({ ...value, dev: devHead(50) }));
		await expect(run(proj, cloud, { expected: expected(44), oneWay: { why: "w", dataVersion: 4 } })).rejects.toBeInstanceOf(HeadMovedError);
		expect(cloud.calls.filter((c) => c === "POST v1 floors")).toHaveLength(2);
		expect((cloud.values.floors as Record<string, DataFloor>).dev).toMatchObject({ seq: 30, assetId: 1030 });
		expect(cloud.published).toEqual([]);
	});
	test("the floor put back is the one this write replaced, not one read earlier", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(44) }, seq: 44, floors: { dev: { ...floor, seq: 30, assetId: 1030, artifactId: "dev-30" } } });
		const other = { ...floor, seq: 40, assetId: 1040, artifactId: "dev-40" };
		// Another machine's one-way deploy, between our read and our write of the floors; then one that moves the head.
		cloud.serverWrites("floors", () => {
			cloud.serverWrites("heads", (value) => ({ ...value, dev: devHead(50) }));
			return { dev: other };
		});
		await expect(run(proj, cloud, { expected: expected(44), oneWay: { why: "w", dataVersion: 4 } })).rejects.toBeInstanceOf(HeadMovedError);
		expect((cloud.values.floors as Record<string, DataFloor>).dev).toMatchObject({ seq: 40, assetId: 1040 });
	});
	test("the floor can't be written: nothing goes live (fails closed)", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(44) }, seq: 44 }, { failKeys: ["floors"] });
		await expect(run(proj, cloud, { expected: expected(44), oneWay: { why: "x" } })).rejects.toBeInstanceOf(DataFloorError);
		expect(cloud.published).toEqual([]);
		expect(cloud.calls).not.toContain("POST v1 heads");
	});
	test("rollback below the floor: refused, --force-data goes through with a warning", async () => {
		const proj = project();
		const cloud = fakeCloud({ heads: { dev: devHead(50) }, seq: 50, floors: { dev: floor } });
		const back = { action: "rollback" as const, artifact: artifact(41), expected: expected(50) };
		await expect(run(proj, cloud, back)).rejects.toThrow("had a one-way deploy");
		expect(cloud.published).toEqual([]);
		const { lines } = await run(proj, cloud, { ...back, forceData: true });
		expect(lines.join("\n")).toContain("below the data floor (--force-data)");
		expect(cloud.published).toHaveLength(1);
	});
	test("floorProblem: the floor's build, later deploys and later uploads are fine; earlier and unknown builds are older", () => {
		const check = (assetId: number, rows: { seq: number; assetId: number }[] = [], uploads: { assetId: number; at?: string }[] = []) =>
			floorProblem({ floor, branch: "dev", target: { assetId, artifactId: `a${assetId}` }, rows, uploads });
		expect(check(1050)).toBeUndefined();
		expect(check(7, [{ seq: 51, assetId: 7 }])).toBeUndefined();
		expect(check(7, [], [{ assetId: 7, at: "2026-12-06T13:00:00.000Z" }])).toBeUndefined();
		expect(check(7, [{ seq: 49, assetId: 7 }, { seq: 52, assetId: 7 }])).toContain("first deployed as #49");
		expect(check(7)).toContain("unknown counts as older");
		expect(floorProblem({ floor: undefined, branch: "dev", target: { assetId: 7, artifactId: "x" }, rows: [] })).toBeUndefined();
	});
	test("checkFloor: an unreadable floor refuses on prod (unless --force-data), not on dev", () => {
		const input = { branch: "prod", target: { assetId: 7, artifactId: "x" }, rows: [], forceData: false, what: "rollback" };
		const down: FloorsRead = { readable: false, floors: {}, error: "503" };
		expect(() => checkFloor({ ...input, read: down, prod: true })).toThrow("couldn't be read (503)");
		expect(() => checkFloor({ ...input, read: down, prod: false })).not.toThrow();
		const log = spyOn(console, "error").mockImplementation(() => {});
		expect(() => checkFloor({ ...input, read: down, prod: true, forceData: true })).not.toThrow();
		log.mockRestore();
	});
	test("dataVersion: a raise is one-way, the same is not, a lower one is refused without --force-data", () => {
		const plan = (dataVersion: number | undefined, extra: Partial<Parameters<typeof oneWayPlan>[0]> = {}) =>
			oneWayPlan({ flag: false, dataVersion, read: readable(), branch: "dev", prod: false, forceData: false, ...extra });
		expect(plan(4).oneWay).toEqual({ why: "dataVersion 3 -> 4", dataVersion: 4 });
		expect(plan(3).oneWay).toBeUndefined();
		expect(() => plan(2)).toThrow("below dev's data floor");
		expect(plan(2, { forceData: true }).notes[0]).toContain("--force-data");
		expect(plan(undefined).oneWay).toBeUndefined();
		expect(plan(undefined, { flag: true, why: "rename coins" }).oneWay).toEqual({ why: "rename coins" });
		// no floor yet: a baseline at the build's dataVersion, two-way unless --one-way
		expect(plan(1, { read: readable({}) })).toEqual({ baseline: { dataVersion: 1 }, notes: [] });
		expect(plan(1, { read: readable({}), flag: true, why: "w" })).toEqual({ oneWay: { why: "w", dataVersion: 1 }, notes: [] });
	});
	test("dataVersion with the floors unreadable: one-way on prod (its floor write then fails closed), a warning on dev", () => {
		const down: FloorsRead = { readable: false, floors: {}, error: "503" };
		const prod = oneWayPlan({ flag: false, dataVersion: 3, read: down, branch: "prod", prod: true, forceData: false });
		expect(prod.oneWay).toMatchObject({ dataVersion: 3 });
		const dev = oneWayPlan({ flag: false, dataVersion: 3, read: down, branch: "dev", prod: false, forceData: false });
		expect(dev.oneWay).toBeUndefined();
		expect(dev.notes[0]).toContain("couldn't be read");
	});
	test("typetorch.json dataVersion: a whole number from 0", () => {
		expect(project({ dataVersion: 2 }).config.dataVersion).toBe(2);
		expect(() => project({ dataVersion: -1 })).toThrow();
		expect(() => project({ dataVersion: 1.5 })).toThrow();
	});
});

describe("pin (items 5 and 6)", () => {
	function setup(cloud: ReturnType<typeof fakeCloud>) {
		const proj = project({ members: { "12345": "owner" } });
		for (const seq of [2, 60]) appendLocalLog(state(proj), { seq, at: AT.toISOString(), action: "deploy", branch: "dev", channel: "dev", artifactId: `dev-${seq}`, assetId: 1000 + seq, commit: `c${seq}`, commitHash: "", dirty: false, by: "me", universeId: 42 });
		const pin = (argv: string[]) => quiet(() => pinCommand(parseArgs([...argv, "--branch", "dev", "--servers", "5f0c1a2b-0000-4000-8000-000000000001", "--config", proj.configPath], pinFlags), { oc: cloud.oc as unknown as OpenCloud, io: scriptedInteraction({ interactive: false }), now: () => Date.UTC(2026, 11, 6, 12, 0, 0) }));
		return { proj, pin };
	}
	test("the PC's clock 60 s behind Roblox's: t from the Date header, the correction logged", async () => {
		const cloud = fakeCloud({}, { date: "Sun, 06 Dec 2026 12:01:00 GMT" });
		const { proj, pin } = setup(cloud);
		const { lines } = await pin(["#60"]);
		expect(lines.join("\n")).toContain("this PC's clock is");
		const t = JSON.parse(cloud.published[0].message).t;
		// the PC says 12:00:00; Roblox (the Date header, read about now) says 12:01:00
		expect(Math.abs(t - Date.UTC(2026, 11, 6, 12, 1, 0))).toBeLessThan(5_000);
		expect(require("node:fs").readFileSync(join(state(proj), "pins.jsonl"), "utf8")).toContain("clockCorrectionMs");
	});
	test("below the data floor: refused without --force-data", async () => {
		const floor: DataFloor = { seq: 50, assetId: 1050, artifactId: "dev-50", commit: "c50", at: AT.toISOString(), by: "me", why: "migrate" };
		const cloud = fakeCloud({ floors: { dev: floor } });
		const { pin } = setup(cloud);
		await expect(pin(["#2"])).rejects.toThrow("had a one-way deploy");
		expect(cloud.published).toEqual([]);
		await pin(["#60"]);
		expect(cloud.published).toHaveLength(1);
	});
});

describe("the pin clock (item 6)", () => {
	test("off by more than 30 s: Roblox's Date header time; within it: this PC's", async () => {
		expect(clockOffset({ serverDate: 100_000, localDate: 40_000 })).toBe(60_000);
		expect(clockOffset({ serverDate: 100_000, localDate: 80_000 })).toBe(0);
		expect(clockOffset({ serverDate: 0, localDate: 45_000 })).toBe(-45_000);
		expect(clockOffset({})).toBe(0);
		expect(clockOffset(undefined)).toBe(0);
		const read = await readFloors(fakeCloud({}, { date: "Sun, 06 Dec 2026 12:00:00 GMT" }).oc as unknown as OpenCloud, 42);
		expect(read.serverDate).toBe(Date.UTC(2026, 11, 6, 12, 0, 0));
		expect(read.localDate).toBeGreaterThan(0);
	});
});
