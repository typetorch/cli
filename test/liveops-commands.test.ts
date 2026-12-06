/**
 * Live ops, whole commands (plans/40): `deploy` through the stale-checkout guard (a real temp git repo), the baseline
 * data floor of a new branch, and the one-way rules of `deploy --reupload` and `upload` + `promote`. The real commands
 * run in this process against a fake apis.roblox.com (fetch); nothing touches Roblox.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args";
import { sha256 } from "../src/build";
import { replacedHead } from "../src/commands/approve";
import { uploadCommand, uploadFlags } from "../src/commands/build";
import { deployCommand, deployFlags } from "../src/commands/deploy";
import { promoteCommand, promoteFlags } from "../src/commands/promote";
import { appendLocalLog, appendUpload, readUploads, type LocalDeployment } from "../src/deployments";
import { kernelHead } from "../src/durablehead";
import { Settings, useSettings } from "../src/env";
import { floorProblem, type DataFloor } from "../src/floor";
import { scriptedInteraction, useInteraction } from "../src/interact";
import { newKeyFile } from "../src/keyfiles";
import { captureJson, setOutputMode } from "../src/log";
import { deployMessage } from "../src/opencloud";
import { keepPayload } from "../src/payloads";
import { writeSingleInstanceRbxm } from "../src/rbxm";
import { parseSigningKey, type DualSigner } from "../src/signing";
import { fakeDataStore } from "./fixtures/fake-datastore-fetch";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
	useSettings(undefined);
	useInteraction(undefined);
	setOutputMode({ json: false, verbose: false });
	process.exitCode = 0;
});

const AT = new Date(Date.UTC(2026, 11, 6, 12));
const NEW_ASSET = 222222222222;
const key = (role: "main" | "fallback") => parseSigningKey(newKeyFile(role, 42).seed);
const signer: DualSigner = { main: key("main"), fallback: key("fallback") };

function game(extra: Record<string, unknown> = {}): string {
	const root = mkdtempSync(join(tmpdir(), "tt-liveops-cmd-"));
	writeFileSync(
		join(root, "typetorch.json"),
		JSON.stringify({ project: "game", universeId: 42, placeId: 2, creator: { groupId: 3 }, channels: { prod: "prod" }, approval: "prod", signingPublicKeys: [signer.main.publicKey], fallbackPublicKey: signer.fallback.publicKey, keyAssetId: 555, ...extra }),
	);
	mkdirSync(join(root, ".typetorch"), { recursive: true });
	useSettings(new Settings({ startDir: root, env: { OPENCLOUD_API_KEY: "test-api-key-not-real-0000" } }));
	useInteraction(scriptedInteraction({ interactive: false }));
	return root;
}

/** A finished build in .typetorch/, for --no-build. */
function built(root: string, options: { channel: "dev" | "prod"; commit?: string; dataVersion?: number; rollback?: boolean; id?: string }): Uint8Array {
	const artifactId = options.id ?? "abc1234-0f0f0f";
	const rollback = options.rollback ?? true;
	const bytes = writeSingleInstanceRbxm({
		className: "Model",
		name: "TypeTorchPayload",
		attributes: { ArtifactId: artifactId, HealthRollback: rollback, ...(options.dataVersion !== undefined ? { DataVersion: options.dataVersion } : {}) },
	});
	const commitHash = options.commit ?? "abc1234".padEnd(40, "0");
	writeFileSync(join(root, ".typetorch", "payload.rbxm"), bytes);
	writeFileSync(
		join(root, ".typetorch", "payload.json"),
		JSON.stringify({
			artifactId,
			project: "game",
			channel: options.channel,
			branch: options.channel,
			gitBranch: options.channel,
			commit: commitHash.slice(0, 7),
			commitHash,
			dirty: false,
			builtAt: "2026-12-06T00:00:00.000Z",
			bytes: bytes.length,
			sha256: sha256(bytes),
			kernelApi: 1,
			file: ".typetorch/payload.rbxm",
			health: { errors: 3, window: 30, rollback, source: "default" },
			...(options.dataVersion !== undefined ? { dataVersion: options.dataVersion } : {}),
		}),
	);
	return bytes;
}

function cloud(values: Record<string, unknown> = {}) {
	const store = fakeDataStore(values);
	const calls: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		const method = init?.method ?? "GET";
		const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
		const handled = store.handle(url, method, typeof init?.body === "string" ? init.body : undefined);
		if (handled) return handled;
		if (method === "POST" && url.pathname === "/assets/v1/assets") {
			calls.push("upload");
			return json({ operationId: "op" });
		}
		if (url.pathname === "/assets/v1/operations/op") return json({ done: true, response: { assetId: String(NEW_ASSET), displayName: "tt", moderationResult: { moderationState: "Approved" } } });
		if (url.pathname === `/assets/v1/assets/${NEW_ASSET}`) return json({ displayName: "tt", description: "artifact=x" });
		if (url.pathname.endsWith(":publishMessage")) {
			calls.push("publish");
			return json({});
		}
		return json({ message: `not faked: ${method} ${url.pathname}` }, 404);
	}) as unknown as typeof fetch;
	return { ...store, store, calls };
}

async function run(command: typeof deployCommand, flags: Parameters<typeof parseArgs>[1], root: string, argv: string[]) {
	setOutputMode({ json: true, verbose: false });
	let error: Error | undefined;
	const lines: string[] = [];
	const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
	const json = await captureJson(async () => {
		try {
			await command(parseArgs([...argv, "--config", join(root, "typetorch.json")], flags));
		} catch (e) {
			error = e as Error;
		}
	}).finally(() => spy.mockRestore());
	return { json: json as any, error, output: lines.join("\n") };
}
const deploy = (root: string, ...argv: string[]) => run(deployCommand, deployFlags, root, argv);
const prodHead = (seq: number, commit: string) => kernelHead(deployMessage({ b: "prod", a: 2000 + seq, i: `${commit}-00000${seq % 10}`, s: seq, c: commit, ch: "prod" }, signer), AT);
const devHead = (seq: number) => kernelHead({ b: "dev", a: 1000 + seq, i: `dev-${seq}`, s: seq, c: `c${seq}`, ch: "dev", t: 1_790_000_000_000 + seq }, AT);
const floor = (extra: Partial<DataFloor> = {}): DataFloor => ({ seq: 40, assetId: 1040, artifactId: "dev-40", commit: "c40", dataVersion: 3, at: "2026-12-01T00:00:00.000Z", by: "me", why: "w", ...extra });

// deploy through the stale-checkout guard -----------------------------------------------------------------------------

function git(root: string, ...args: string[]): string {
	const out = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdout: "pipe", stderr: "pipe", timeout: 10_000 });
	if (out.exitCode !== 0) throw new Error(out.stderr.toString());
	return out.stdout.toString().trim();
}

function repo() {
	const root = game();
	git(root, "init", "-q", "-b", "prod");
	const commit = (message: string) => {
		git(root, "commit", "-q", "--allow-empty", "-m", message);
		return git(root, "rev-parse", "HEAD");
	};
	return { root, older: commit("one"), newer: commit("two") };
}
const prodDeploy = (root: string, ...extra: string[]) => deploy(root, "--branch", "prod", "--no-build", "--skip-test", "a test of the guard", ...extra);

test("deploy: a checkout behind the live commit is refused before the upload; --replace-live goes on", async () => {
	const { root, older, newer } = repo();
	built(root, { channel: "prod", commit: older });
	const fake = cloud({ heads: { prod: prodHead(7, newer.slice(0, 7)) } });
	const refused = await prodDeploy(root);
	expect(refused.error?.name).toBe("StaleCheckoutError");
	expect(refused.error?.message).toContain(`is behind the live commit ${newer.slice(0, 7)}`);
	expect(fake.calls).toEqual([]);
	const forced = await prodDeploy(root, "--replace-live");
	expect(forced.error).toBeUndefined();
	expect(forced.output).toContain("replacing the live build anyway (--replace-live)");
	expect(forced.json.proposal).toMatchObject({ branch: "prod", expected: { seq: 7 } });
	expect(fake.calls).toEqual(["upload"]);
});

test("deploy: a live commit this clone doesn't have is refused with the git fetch hint; a build on top of it passes", async () => {
	const { root, older, newer } = repo();
	built(root, { channel: "prod", commit: newer });
	const fake = cloud({ heads: { prod: prodHead(7, "0badc0d") } });
	expect((await prodDeploy(root)).error?.message).toContain("git fetch");
	expect(fake.calls).toEqual([]);
	fake.store.values.heads = { prod: prodHead(7, older.slice(0, 7)) };
	const passed = await prodDeploy(root);
	expect(passed.error).toBeUndefined();
	// What it replaces comes from the live head: this machine's log is empty.
	expect(passed.json.proposal).toMatchObject({ from: { seq: 7, assetId: 2007 } });
});

// the baseline floor --------------------------------------------------------------------------------------------------

test("deploy: a new branch with dataVersion 3 records a baseline floor and stays two-way; the next raise is one-way", async () => {
	const root = game({ dataVersion: 3 });
	built(root, { channel: "dev", dataVersion: 3 });
	const fake = cloud();
	const first = await deploy(root, "--branch", "dev", "--no-build");
	expect(first.error).toBeUndefined();
	expect(first.json.deployment.oneWay).toBeUndefined();
	expect(first.json.deployment).toMatchObject({ dataVersion: 3, healthRollback: true });
	expect(fake.store.values.floors).toMatchObject({ dev: { dataVersion: 3, baseline: true } });
	// It blocks nothing: an older, unknown build is fine.
	const dev = (fake.store.values.floors as Record<string, DataFloor>).dev;
	expect(floorProblem({ floor: dev, branch: "dev", target: { assetId: 7, artifactId: "x" }, rows: [] })).toBeUndefined();
	// Raised to 4: a build with HealthRollback on is refused, one with it off is one-way.
	built(root, { channel: "dev", dataVersion: 4, id: "abc1234-1a1a1a" });
	expect((await deploy(root, "--branch", "dev", "--no-build")).error?.message).toContain("built with HealthRollback on");
	built(root, { channel: "dev", dataVersion: 4, rollback: false, id: "abc1234-1a1a1a" });
	const second = await deploy(root, "--branch", "dev", "--no-build");
	expect(second.json.deployment.oneWay).toMatchObject({ dataVersion: 4 });
	expect((fake.store.values.floors as Record<string, DataFloor>).dev).toMatchObject({ dataVersion: 4 });
	expect((fake.store.values.floors as Record<string, DataFloor>).dev.baseline).toBeUndefined();
});

test("deploy --no-build: a payload from before typetorch.json had a dataVersion is below the floor", async () => {
	const root = game({ dataVersion: 3 });
	built(root, { channel: "dev" });
	const fake = cloud({ floors: { dev: floor() } });
	expect((await deploy(root, "--branch", "dev", "--no-build")).error?.message).toContain("below dev's data floor");
	expect(fake.calls).toEqual([]);
});

test("deploy: the live head can't be read: what it replaces comes from this machine's log, with a warning", async () => {
	const root = game();
	built(root, { channel: "dev" });
	const fake = cloud();
	fake.store.fail = { heads: 503, deployments: 503 };
	const row = { seq: 5, at: AT.toISOString(), action: "deploy", branch: "dev", channel: "dev", artifactId: "dev-5", assetId: 1005, commit: "c5", commitHash: "", dirty: false, by: "me", universeId: 42 } as LocalDeployment;
	appendLocalLog(join(root, ".typetorch"), row);
	const result = await deploy(root, "--branch", "dev", "--no-build", "--propose");
	expect(result.error).toBeUndefined();
	expect(result.output).toContain("the build notes and the backup use this machine's log");
	expect(result.json.proposal.from).toMatchObject({ seq: 5, artifactId: "dev-5" });
}, 30_000);

test("the backup refresh takes the live head a release replaced; the log's only when it wasn't read", () => {
	const live = { seq: 9, assetId: 9, artifactId: "live", commit: "c" };
	const logged = { seq: 5, assetId: 5, artifactId: "logged" };
	expect(replacedHead({ replaced: live }, logged)).toEqual(live);
	expect(replacedHead({ replaced: null }, logged)).toBeUndefined();
	expect(replacedHead({}, logged)).toEqual(logged);
});

// deploy --reupload ---------------------------------------------------------------------------------------------------

function kept(root: string, options: { dataVersion?: number; rollback?: boolean }) {
	const bytes = built(root, { channel: "dev", ...options });
	const stateDir = join(root, ".typetorch");
	keepPayload(stateDir, "abc1234-0f0f0f", bytes);
	appendUpload(stateDir, { artifactId: "abc1234-0f0f0f", assetId: 111111111111, moderation: "Approved", branch: "dev", channel: "dev", commit: "abc1234", commitHash: "abc1234".padEnd(40, "0"), dirty: false, sha256: sha256(bytes), universeId: 42 });
	return stateDir;
}
const reupload = (root: string, ...extra: string[]) => deploy(root, "--reupload", "111111111111", "--branch", "dev", ...extra);

test("deploy --reupload of a build with a higher dataVersion: the floor goes up before the head, and it is one-way", async () => {
	const root = game();
	const stateDir = kept(root, { dataVersion: 4, rollback: false });
	const fake = cloud({ heads: { dev: devHead(44) }, floors: { dev: floor() }, seq: 44 });
	const { json, error } = await reupload(root);
	expect(error).toBeUndefined();
	expect(json.deployment).toMatchObject({ assetId: NEW_ASSET, fromArtifactId: "dev-44", oneWay: { dataVersion: 4 } });
	const order = fake.store.writes.map((write) => write.key);
	expect(order.indexOf("floors")).toBeGreaterThan(-1);
	expect(order.indexOf("floors")).toBeLessThan(order.indexOf("heads"));
	expect(fake.store.values.floors).toMatchObject({ dev: { dataVersion: 4, assetId: NEW_ASSET } });
	expect(readUploads(stateDir).at(-1)).toMatchObject({ dataVersion: 4, healthRollback: false, reuploadOf: 111111111111 });
});

test("deploy --reupload refuses before the upload: HealthRollback on, a lower dataVersion, a build older than the floor", async () => {
	const refusal = async (options: { dataVersion?: number; rollback?: boolean }, expected: string) => {
		const root = game();
		kept(root, options);
		const fake = cloud({ heads: { dev: devHead(44) }, floors: { dev: floor({ at: "2099-01-01T00:00:00.000Z" }) }, seq: 44 });
		expect((await reupload(root)).error?.message).toContain(expected);
		expect(fake.calls).toEqual([]);
		expect((await reupload(root, "--force-data")).error).toBeUndefined();
		expect(fake.calls).toEqual(["upload", "publish"]);
	};
	await refusal({ dataVersion: 4, rollback: true }, "was built with HealthRollback on");
	await refusal({ dataVersion: 2 }, "below dev's data floor");
	await refusal({}, "had a one-way deploy");
});

test("re-uploaded bytes are as old as their first upload: a later promote can't slip below the floor", () => {
	const uploads = [
		{ assetId: 1, at: "2026-11-01T00:00:00.000Z" },
		{ assetId: 2, at: "2026-12-05T00:00:00.000Z", reuploadOf: 1 },
	];
	expect(floorProblem({ floor: floor(), branch: "dev", target: { assetId: 2, artifactId: "x" }, rows: [], uploads })).toContain("had a one-way deploy");
	expect(floorProblem({ floor: floor({ assetId: 1 }), branch: "dev", target: { assetId: 2, artifactId: "x" }, rows: [], uploads })).toBeUndefined();
});

// upload + promote ----------------------------------------------------------------------------------------------------

test("upload, then promote a build with a higher dataVersion: the floor goes up first, automatic rollback off", async () => {
	const root = game({ dataVersion: 4 });
	built(root, { channel: "dev", dataVersion: 4, rollback: false });
	const fake = cloud({ heads: { dev: devHead(44) }, floors: { dev: floor() }, seq: 44 });
	expect((await run(uploadCommand, uploadFlags, root, ["--no-build", "--branch", "dev"])).error).toBeUndefined();
	expect(readUploads(join(root, ".typetorch")).at(-1)).toMatchObject({ assetId: NEW_ASSET, dataVersion: 4, healthRollback: false });
	const { json, error } = await run(promoteCommand, promoteFlags, root, ["dev", String(NEW_ASSET)]);
	expect(error).toBeUndefined();
	// entry.oneWay is what turns --wait's automatic rollback off (approve.ts waitAfterRelease).
	expect(json.deployment).toMatchObject({ action: "promote", oneWay: { dataVersion: 4 }, dataVersion: 4, healthRollback: false });
	const order = fake.store.writes.map((write) => write.key);
	expect(order.indexOf("floors")).toBeGreaterThan(-1);
	expect(order.indexOf("floors")).toBeLessThan(order.indexOf("heads"));
	expect(fake.store.values.floors).toMatchObject({ dev: { dataVersion: 4, assetId: NEW_ASSET } });
});

test("promote: a one-way build uploaded with HealthRollback on is refused; on a branch without a floor it only records a baseline", async () => {
	const root = game({ dataVersion: 4 });
	built(root, { channel: "dev", dataVersion: 4 });
	const fake = cloud({ heads: { dev: devHead(44) }, floors: { dev: floor() }, seq: 44 });
	await run(uploadCommand, uploadFlags, root, ["--no-build", "--branch", "dev"]);
	const refused = await run(promoteCommand, promoteFlags, root, ["dev", String(NEW_ASSET)]);
	expect(refused.error?.message).toContain("was built with HealthRollback on");
	expect(fake.calls).toEqual(["upload"]);
	fake.store.values.floors = {};
	const ok = await run(promoteCommand, promoteFlags, root, ["dev", String(NEW_ASSET)]);
	expect(ok.error).toBeUndefined();
	expect(ok.json.deployment.oneWay).toBeUndefined();
	expect(fake.store.values.floors).toMatchObject({ dev: { dataVersion: 4, baseline: true } });
});
