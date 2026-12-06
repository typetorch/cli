/**
 * The private record key (kernel audit 2026-12-05 S2.1; privatekey.ts): made once per universe, reused by every kernel
 * deploy, rotated only on request, baked as ServerStorage.TypeTorchKernelSecrets.PrivateRecordKey only for a kernel that
 * reads it, and never printed, logged or sent anywhere except into the place (the luau engine's slots input).
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/args";
import { kernelFlags, preparePrivateKey } from "../src/commands/kernel";
import type { Project } from "../src/config";
import { luauDeploy, type DeployInput } from "../src/kernel-luau";
import { kernelLayout } from "../src/kernelpatch";
import { readSlotsRbxm, slotsProject } from "../src/kernelpatch-task";
import { setOutputMode } from "../src/log";
import {
	addPrivateKeyToProject,
	ensurePrivateRecordKey,
	isPrivateKey,
	kernelReadsPrivateKey,
	loosePrivateKeyWarning,
	PRIVATE_KEY_ATTRIBUTE,
	PRIVATE_SLOT,
	privateKeyFingerprint,
	readPrivateKeyFile,
} from "../src/privatekey";
import { dir, fakeCloud, hasLune, kernelSecretsSlotsFile, lune, makeDeps, place, quiet } from "./fixtures/kernel-luau/lune-cloud";
import { runLunePatch, runLuneVerify, summaryLines, writeLuneScript } from "../src/kernelpatch";
import { patchPlace, PlaceFile, summarizePlace, verifyPatch, type SlotRef } from "../src/placepatch";
import { readRbxm } from "../src/rbxm";
import { resolve } from "node:path";

afterEach(() => setOutputMode({ json: false, verbose: false }));

const keysDir = () => join(mkdtempSync(join(tmpdir(), "tt-privkey-")), "keys");
const gameRoot = () => mkdtempSync(join(tmpdir(), "tt-game-"));

function kernelDir(readsKey: boolean): string {
	const kernel = mkdtempSync(join(tmpdir(), "tt-kernel-"));
	mkdirSync(join(kernel, "src", "server"), { recursive: true });
	writeFileSync(join(kernel, "src", "server", "Kernel.server.luau"), readsKey ? 'local secrets = ServerStorage:FindFirstChild("TypeTorchKernelSecrets")\n' : "print('kernel')\n");
	return kernel;
}

/** Runs fn with console.log / console.error captured; returns everything printed. */
function printed(fn: () => void): string {
	const lines: string[] = [];
	const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
	const err = spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
	try {
		fn();
	} finally {
		log.mockRestore();
		err.mockRestore();
	}
	return lines.join("\n");
}

describe("the key file", () => {
	test("made once (0600 in a 0700 folder, 64 hex digits), then reused unchanged", () => {
		const path = join(keysDir(), "9.private-record.key");
		const first = ensurePrivateRecordKey({ universeId: 9, path, projectRoot: gameRoot() });
		expect(first.info.state).toBe("new");
		expect(isPrivateKey(first.key)).toBe(true);
		expect(first.info.fingerprint).toBe(privateKeyFingerprint(first.key));
		if (process.platform !== "win32") {
			expect(statSync(path).mode & 0o777).toBe(0o600);
			expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
		}
		const again = ensurePrivateRecordKey({ universeId: 9, path, projectRoot: gameRoot() });
		expect(again.info.state).toBe("reused");
		expect(again.key).toBe(first.key);
		expect(readPrivateKeyFile(path, 9).key).toBe(first.key);
	});

	test("--rotate-private-key: a new key; the old file is kept beside it", () => {
		const path = join(keysDir(), "9.private-record.key");
		const first = ensurePrivateRecordKey({ universeId: 9, path, projectRoot: gameRoot() });
		const rotated = ensurePrivateRecordKey({ universeId: 9, path, projectRoot: gameRoot(), rotate: true });
		expect(rotated.info.state).toBe("rotated");
		expect(rotated.key).not.toBe(first.key);
		// Not before the publish: a deploy that stops here leaves the key the live place has, and the next try reuses the new one.
		expect(readPrivateKeyFile(path, 9).key).toBe(first.key);
		const again = ensurePrivateRecordKey({ universeId: 9, path, projectRoot: gameRoot(), rotate: true });
		expect(again.key).toBe(rotated.key);
		again.commit!();
		expect(readPrivateKeyFile(path, 9).key).toBe(rotated.key);
		expect(existsSync(`${path}.new`)).toBe(false);
		const old = readdirSync(join(path, "..")).filter((name) => name.startsWith("9.private-record.key.old-"));
		expect(old).toHaveLength(1);
		expect(JSON.parse(readFileSync(join(path, "..", old[0]), "utf8")).key).toBe(first.key);
	});

	test("a dry run never writes: no file means a throwaway key", () => {
		const path = join(keysDir(), "9.private-record.key");
		const dry = ensurePrivateRecordKey({ universeId: 9, path, projectRoot: gameRoot(), dryRun: true });
		expect(dry.info.state).toBe("ephemeral");
		expect(existsSync(path)).toBe(false);
	});

	test("refused: another universe's file, a broken file (the error never holds the key), a path inside the repo", () => {
		const path = join(keysDir(), "9.private-record.key");
		const { key } = ensurePrivateRecordKey({ universeId: 9, path, projectRoot: gameRoot() });
		expect(() => readPrivateKeyFile(path, 10)).toThrow("is for universe 9, not 10");
		const broken = join(keysDir(), "broken.key");
		mkdirSync(join(broken, ".."), { recursive: true });
		writeFileSync(broken, JSON.stringify({ v: 1, kind: "typetorch-private-record-key", universeId: 9, key: key.toUpperCase() }));
		let message = "";
		try {
			readPrivateKeyFile(broken, 9);
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain("holds no valid key");
		expect(message.toLowerCase()).not.toContain(key);
		const root = gameRoot();
		expect(() => ensurePrivateRecordKey({ universeId: 9, path: join(root, "keys", "x.key"), projectRoot: root })).toThrow("outside the repo");
	});

	test.skipIf(process.platform === "win32")("a key file other users can read: a warning with the fix", () => {
		const path = join(keysDir(), "9.private-record.key");
		ensurePrivateRecordKey({ universeId: 9, path, projectRoot: gameRoot() });
		expect(loosePrivateKeyWarning(path)).toBeUndefined();
		chmodSync(path, 0o644);
		expect(loosePrivateKeyWarning(path)).toContain("chmod 600");
		expect(ensurePrivateRecordKey({ universeId: 9, path, projectRoot: gameRoot() }).warnings[0]).toContain("chmod 600");
	});
});

describe("baking it (kernel deploy)", () => {
	const proj = (root = gameRoot()) => ({ root, config: { universeId: 9 } }) as unknown as Pick<Project, "root" | "config">;
	const args = (...extra: string[]) => parseArgs(["kernel", "deploy", ...extra], kernelFlags);

	test("only for a kernel that reads it (an older one would leave it where game code can read it)", () => {
		expect(kernelReadsPrivateKey(kernelDir(true))).toBe(true);
		expect(kernelReadsPrivateKey(kernelDir(false))).toBe(false);
		const path = join(keysDir(), "9.private-record.key");
		let result: ReturnType<typeof preparePrivateKey> | undefined;
		const out = printed(() => (result = preparePrivateKey(args("--private-record-key-file", path), proj(), kernelDir(false))));
		expect(result!.key).toBeUndefined();
		expect(result!.info).toEqual({ skipped: expect.stringContaining("doesn't read PrivateRecordKey") });
		expect(out).toContain("not baked");
		expect(existsSync(path)).toBe(false);
		expect(() => preparePrivateKey(args("--rotate-private-key", "--private-record-key-file", path), proj(), kernelDir(false))).toThrow("--rotate-private-key");
	});

	test("made, then reused across deploys; the output shows the fingerprint, never the key", () => {
		const path = join(keysDir(), "9.private-record.key");
		const kernel = kernelDir(true);
		let first: ReturnType<typeof preparePrivateKey> | undefined;
		let second: ReturnType<typeof preparePrivateKey> | undefined;
		const out1 = printed(() => (first = preparePrivateKey(args("--private-record-key-file", path), proj(), kernel)));
		const out2 = printed(() => (second = preparePrivateKey(args("--private-record-key-file", path), proj(), kernel)));
		expect(first!.key).toBe(second!.key!);
		expect(first!.info).toMatchObject({ state: "new", fingerprint: privateKeyFingerprint(first!.key!) });
		expect(second!.info).toMatchObject({ state: "reused" });
		expect(out1).toContain("a NEW private record key was made");
		expect(out2).toContain(privateKeyFingerprint(first!.key!));
		for (const out of [out1, out2, JSON.stringify(first!.info), JSON.stringify(second!.info)]) expect(out).not.toContain(first!.key!);
	});

	test("a dry run with --rotate-private-key keeps the file", () => {
		const path = join(keysDir(), "9.private-record.key");
		const kernel = kernelDir(true);
		let first: ReturnType<typeof preparePrivateKey> | undefined;
		printed(() => (first = preparePrivateKey(args("--private-record-key-file", path), proj(), kernel)));
		let dry: ReturnType<typeof preparePrivateKey> | undefined;
		const out = printed(() => (dry = preparePrivateKey(args("--dry-run", "--rotate-private-key", "--private-record-key-file", path), proj(), kernel)));
		expect(dry!.key).toBe(first!.key!);
		expect(out).toContain("a real deploy makes a new key");
		expect(readPrivateKeyFile(path, 9).key).toBe(first!.key!);
		let rotated: ReturnType<typeof preparePrivateKey> | undefined;
		printed(() => (rotated = preparePrivateKey(args("--rotate-private-key", "--private-record-key-file", path), proj(), kernel)));
		expect(rotated!.info).toMatchObject({ state: "rotated" });
		expect(rotated!.key).not.toBe(first!.key!);
	});

	test("the folder is a kernel slot of the stamped project (every engine replaces it), next to the backup", () => {
		const key = "ab".repeat(32);
		const project = { name: "P", tree: { $className: "DataModel", ServerStorage: { $className: "ServerStorage", TypeTorchBackup: { $path: "backup.rbxm" } }, ServerScriptService: { $className: "ServerScriptService", TypeTorchKernel: { $className: "Folder" } } } };
		const stamped = addPrivateKeyToProject(project, key) as any;
		expect(stamped.tree.ServerStorage[PRIVATE_SLOT.name]).toEqual({ $className: "Folder", $attributes: { [PRIVATE_KEY_ATTRIBUTE]: key } });
		expect(stamped.tree.ServerStorage.TypeTorchBackup).toEqual({ $path: "backup.rbxm" });
		expect(kernelLayout(stamped).slots).toContainEqual({ service: "ServerStorage", name: PRIVATE_SLOT.name });
		const noStorage = addPrivateKeyToProject({ name: "P", tree: { $className: "DataModel" } }, key) as any;
		expect(noStorage.tree.ServerStorage[PRIVATE_SLOT.name].$attributes[PRIVATE_KEY_ATTRIBUTE]).toBe(key);
		expect(JSON.stringify(slotsProject(stamped, kernelLayout(stamped).slots))).toContain(PRIVATE_SLOT.name);
		expect(() => addPrivateKeyToProject(project, "nothex")).toThrow("64 lowercase hex");
	});
});

const SLOTS = [
	{ service: "ServerScriptService", name: "TypeTorchKernel" },
	{ service: "ReplicatedStorage", name: "TypeTorchKernelShared" },
	{ service: "ReplicatedFirst", name: "TypeTorchKernelClient" },
];
const IDENTITY = SLOTS[0];

describe.skipIf(!hasLune)("the luau engine with the secrets slot (fake Open Cloud, tasks in Lune)", () => {
	test("saved into the place; no task script, task result, record or JSON output carries the key", async () => {
		const key = "4f1c0e2d3b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff0";
		const slots = [...SLOTS, { service: PRIVATE_SLOT.service, name: PRIVATE_SLOT.name }];
		const slotsBytes = new Uint8Array(readFileSync(kernelSecretsSlotsFile("kernel-v2", key)));
		let committed = 0;
		const input: DeployInput = {
			universeId: 1,
			placeId: 2,
			where: "universe 1, place 2",
			kernel: { version: "1.1.0", hash: "1".repeat(64), commit: "abc1234" },
			slots,
			settings: [{ service: "HttpService", prop: "HttpEnabled", value: true }],
			identitySlot: IDENTITY,
			slotsBytes,
			slotsFile: ".typetorch/kernel-slots.rbxm",
			cliSlots: readSlotsRbxm(slotsBytes, slots, IDENTITY).slots,
			install: false,
			dryRun: false,
			yes: true,
			timeoutSeconds: 300,
			blockers: [],
			reportPath: join(dir, "report-privkey.json"),
			reportDisplay: "report.json",
			beforeSave: () => void (committed += 1),
			logFields: { by: "test", privateRecordKey: { fingerprint: privateKeyFingerprint(key), state: "reused" } },
		};
		const cloud = fakeCloud(place("game-installed.rbxl"));
		const results: unknown[] = [];
		const runLuau = cloud.oc.runLuau.bind(cloud.oc);
		cloud.oc.runLuau = async (...a: Parameters<typeof runLuau>) => {
			const result = await runLuau(...a);
			results.push(result);
			return result;
		};
		const d = makeDeps(cloud.oc);
		const { json, error } = await quiet(() => luauDeploy(input, d));
		expect(error).toBeUndefined();
		expect(committed).toBe(1);
		expect((await quiet(() => luauDeploy({ ...input, dryRun: true }, d))).error).toBeUndefined();
		expect(committed).toBe(1); // a run that doesn't save keeps the old key
		expect(json).toMatchObject({ placeVersionAfter: 58, verify: { ok: true, problems: [] } });
		// The saved place holds the key on ServerStorage.TypeTorchKernelSecrets.
		const reader = join(dir, "read-secret.luau");
		writeFileSync(
			reader,
			`local roblox = require("@lune/roblox")\nlocal fs = require("@lune/fs")\nlocal process = require("@lune/process")\nlocal game = roblox.deserializePlace(fs.readFile(process.args[1]))\nlocal folder = game:GetService("ServerStorage"):FindFirstChild("TypeTorchKernelSecrets")\nprint(if folder then folder:GetAttribute("PrivateRecordKey") else "none")\n`,
		);
		const read = Bun.spawnSync([lune, "run", reader, cloud.places.get(58)!], { cwd: dir, stdout: "pipe", stderr: "pipe" });
		expect(read.stdout.toString().trim()).toBe(key);
		// Nothing that leaves the place carries it: the task scripts, their results, the records, the JSON document.
		const report = existsSync(input.reportPath) ? readFileSync(input.reportPath, "utf8") : "";
		const everything = [JSON.stringify(json), JSON.stringify(d.records), JSON.stringify(results), report, ...cloud.tasks.map((t) => t.script)].join("\n");
		expect(results.length).toBeGreaterThanOrEqual(3); // check, save, verify
		expect(everything).not.toContain(key);
		expect(everything.toUpperCase()).not.toContain(key.toUpperCase());
	});
});

// The splice and lune engines (--place-file): a kernel place built with Rojo from the stamped project, as kernel deploy
// builds it, patched into a game place. The key lands in the patched place and in nothing printed or recorded.
const rojo = process.env.TYPETORCH_ROJO || "rojo";
const placeDir = mkdtempSync(join(tmpdir(), "tt-privkey-place-"));
writeFileSync(join(placeDir, "rokit.toml"), '[tools]\nlune = "lune-org/lune@0.10.5"\nrojo = "rojo-rbx/rojo@7.6.1"\n');
const madeFixtures = Bun.spawnSync([lune, "run", resolve(import.meta.dir, "fixtures", "kernel-patch", "make-fixtures.luau"), placeDir], { cwd: placeDir, stdout: "pipe", stderr: "pipe" });
const canBuild = madeFixtures.exitCode === 0 && Bun.spawnSync([rojo, "--version"], { cwd: placeDir, stdout: "pipe", stderr: "pipe" }).exitCode === 0;
if (!canBuild) console.warn("private key place tests skipped: Lune or Rojo didn't run");

describe.skipIf(!canBuild)("the splice and lune engines with the secrets slot (Rojo build, --place-file)", () => {
	const key = "0123456789abcdef".repeat(4);
	const SECRETS: SlotRef = { service: PRIVATE_SLOT.service, name: PRIVATE_SLOT.name };
	const slots: SlotRef[] = [{ service: "ServerScriptService", name: "TypeTorchKernel" }, SECRETS];
	const settings = [{ service: "HttpService", prop: "HttpEnabled" }];

	function kernelPlace(): Uint8Array {
		const project = addPrivateKeyToProject(
			{ name: "Kernel", tree: { $className: "DataModel", HttpService: { $className: "HttpService", $properties: { HttpEnabled: true } }, ServerScriptService: { $className: "ServerScriptService", TypeTorchKernel: { $className: "Folder", $attributes: { KernelVersion: "0.5.10" } } } } },
			key,
		);
		writeFileSync(join(placeDir, "k.project.json"), JSON.stringify(project));
		const built = Bun.spawnSync([rojo, "build", "k.project.json", "-o", "k.rbxl"], { cwd: placeDir, stdout: "pipe", stderr: "pipe" });
		if (built.exitCode !== 0) throw new Error(`rojo build failed: ${built.stderr.toString()}`);
		return new Uint8Array(readFileSync(join(placeDir, "k.rbxl")));
	}
	const secretsIn = (bytes: Uint8Array) => {
		const list = readRbxm(bytes);
		const byReferent = new Map(list.map((i) => [i.referent, i]));
		return list.filter((i) => i.name === PRIVATE_SLOT.name && byReferent.get(i.parent)?.className === "ServerStorage").map((i) => i.attributes?.[PRIVATE_KEY_ATTRIBUTE]);
	};

	test("Rojo bakes the attribute; the patched place holds exactly one copy; no report, summary or verifier output carries it", async () => {
		const kernel = kernelPlace();
		expect(secretsIn(kernel)).toEqual([key]);
		const original = new Uint8Array(readFileSync(join(placeDir, "game.rbxl")));
		const { bytes, report } = patchPlace({ original, kernel, slots, serviceProps: settings, seed: "seed" });
		expect(secretsIn(bytes)).toEqual([key]);
		// A second deploy (the key reused) replaces the slot: still one copy.
		const again = patchPlace({ original: bytes, kernel, slots, serviceProps: settings, seed: "seed" });
		expect(secretsIn(again.bytes)).toEqual([key]);
		const ts = verifyPatch(original, bytes, kernel, slots);
		expect(ts.problems).toEqual([]);
		writeFileSync(join(placeDir, "patched.rbxl"), bytes);
		const script = writeLuneScript(placeDir);
		writeFileSync(join(placeDir, "spec.json"), JSON.stringify({ slots, settings }));
		const luneCheck = await runLuneVerify(lune, placeDir, script, { original: join(placeDir, "game.rbxl"), patched: join(placeDir, "patched.rbxl"), kernel: join(placeDir, "k.rbxl"), spec: join(placeDir, "spec.json"), out: join(placeDir, "verify.json") });
		expect(luneCheck.ok).toBe(true);
		const lunePatch = await runLunePatch(lune, placeDir, script, { original: join(placeDir, "game.rbxl"), kernel: join(placeDir, "k.rbxl"), spec: join(placeDir, "spec.json"), out: join(placeDir, "lune.rbxl") });
		expect(secretsIn(new Uint8Array(readFileSync(join(placeDir, "lune.rbxl"))))).toEqual([key]);
		const lines = summaryLines({
			where: "universe 1, place 2",
			base: { version: 15, published: true, skipped: [], source: "downloaded", bytes: original.length, seconds: 0.4 },
			before: summarizePlace(new PlaceFile(original), slots),
			engine: "splice",
			report,
			newKernel: report.newKernel,
			ts,
			lune: luneCheck,
			output: { path: "out.rbxl", bytes: bytes.length },
		});
		const everything = [JSON.stringify(report), JSON.stringify(again.report), JSON.stringify(ts), JSON.stringify(luneCheck), JSON.stringify(lunePatch), readFileSync(join(placeDir, "verify.json"), "utf8"), lines.join("\n"), JSON.stringify(summarizePlace(new PlaceFile(bytes), slots))].join("\n");
		expect(everything).not.toContain(key);
	});

	test("the real kernel reads the slot by the name the CLI bakes (no drift between the repos)", () => {
		// The kernel checkout beside the CLI (the TypeTorch root layout), or TYPETORCH_KERNEL_DIR.
		const kernelCheckout = resolve(import.meta.dir, "..", "..", "kernel");
		const candidates = [process.env.TYPETORCH_KERNEL_DIR, kernelCheckout].filter((p): p is string => !!p && existsSync(join(p, "src", "server", "Kernel.server.luau")));
		const reads = candidates.filter((p) => kernelReadsPrivateKey(p));
		if (reads.length === 0) {
			console.warn("no kernel checkout with PrivateRecordKey support next to the CLI: the name check is skipped");
			return;
		}
		const source = readFileSync(join(reads[0], "src", "server", "Kernel.server.luau"), "utf8");
		expect(source).toContain(`FindFirstChild("${PRIVATE_SLOT.name}")`);
		expect(source).toContain(`GetAttribute("${PRIVATE_KEY_ATTRIBUTE}")`);
	});
});
