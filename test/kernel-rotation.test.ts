/**
 * Cross-repo: `keys rotate`'s key-asset shapes, heads and settings records (made here with the CLI's own code) against
 * the REAL kernel's Signing.luau and Settings.luau under Lune (test/fixtures/kernel-rotation/rotation.luau). Like the
 * remote-exec signing vector, nothing touches Roblox. Kernel checkouts: TYPETORCH_KERNEL_DIRS (comma-separated, e.g.
 * read-only worktrees of origin/main and a PR branch), else ../kernel next to this repo; skipped without Lune or a
 * kernel. Lune: TYPETORCH_LUNE, else rokit's lune 0.10.5, else `lune` on PATH.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync, copyFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { kernelHead } from "../src/durablehead";
import { formatKeyList, keyAssetRbxm, readKeyAssetRbxm, type KeyAssetContent } from "../src/keyasset";
import { newKeyFile } from "../src/keyfiles";
import { deployMessage } from "../src/opencloud";
import { signSettings } from "../src/settings";
import { parseSigningKey, type DualSigner } from "../src/signing";

function findLune(): string | undefined {
	if (process.env.TYPETORCH_LUNE) return process.env.TYPETORCH_LUNE;
	const store = join(homedir(), ".rokit", "tool-storage", "lune-org", "lune");
	const pinned = join(store, "0.10.5", "lune");
	if (existsSync(pinned)) return pinned;
	if (existsSync(store)) {
		const version = readdirSync(store).sort().at(-1);
		if (version && existsSync(join(store, version, "lune"))) return join(store, version, "lune");
	}
	return Bun.which("lune") ?? undefined;
}

function kernelDirs(): string[] {
	const listed = process.env.TYPETORCH_KERNEL_DIRS?.split(",").map((dir) => dir.trim()).filter(Boolean);
	const dirs = listed?.length ? listed : [resolve(import.meta.dir, "..", "..", "kernel")];
	return dirs.filter((dir) => existsSync(join(dir, "src", "server", "Signing.luau")));
}

/** A key asset version as the kernel reads it: the attributes of the .rbxm the CLI uploads. */
function assetShape(content: KeyAssetContent, version: number) {
	const read = readKeyAssetRbxm(keyAssetRbxm(content));
	return { publicKeys: formatKeyList(read.publicKeys), revokedKeys: formatKeyList(read.revokedKeys), version };
}

function fixtures() {
	const key = (role: "main" | "fallback") => parseSigningKey(newKeyFile(role, 42).seed);
	const old = key("main");
	const fresh = key("main");
	const fallback = key("fallback");
	const attacker = key("main");
	const signer = (main: typeof old): DualSigner => ({ main, fallback });
	const head = (s: number, by: DualSigner, resign = false) => kernelHead(deployMessage({ b: "prod", a: 138576381221184, i: "12b63b9-8be210", s, c: "12b63b9", ch: "prod", ...(resign ? { resign: true } : {}) }, by));
	const at = "2026-12-06T12:00:00.000Z";
	return {
		fallback: fallback.publicKey,
		phases: {
			before: assetShape({ publicKeys: [old.publicKey], revokedKeys: [] }, 1),
			overlap: assetShape({ publicKeys: [old.publicKey, fresh.publicKey], revokedKeys: [] }, 2),
			finished: assetShape({ publicKeys: [fresh.publicKey], revokedKeys: [old.publicKey] }, 3),
		},
		heads: { old: head(19, signer(old)), new: head(20, signer(fresh), true), forged: head(21, { main: attacker, fallback: attacker }) },
		settings: { old: signSettings(signer(old), 3, at, { defaultBranch: "prod" }), new: signSettings(signer(fresh), 4, at, { defaultBranch: "prod" }) },
	};
}

const lune = findLune();
const kernels = kernelDirs();

describe("keys rotate against the real kernel (Lune)", () => {
	test.skipIf(!lune || kernels.length === 0)("every phase's key asset: the right heads and settings verify, on each kernel checkout", () => {
		for (const kernel of kernels) {
			const dir = mkdtempSync(join(tmpdir(), "tt-rotation-"));
			writeFileSync(join(dir, "fixtures.json"), JSON.stringify(fixtures()));
			copyFileSync(join(import.meta.dir, "fixtures", "kernel-rotation", "rotation.luau"), join(dir, "rotation.luau"));
			symlinkSync(kernel, join(dir, "kernel"), "dir");
			const run = Bun.spawnSync([lune!, "run", "rotation.luau", dir], { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
			const out = run.stdout.toString();
			if (run.exitCode !== 0) throw new Error(`lune failed on ${kernel}: ${run.stderr.toString()}${out}`);
			const result = JSON.parse(out.trim().split("\n").at(-1)!) as { checks: { name: string; ok: boolean }[]; recheck: boolean };
			const sha = Bun.spawnSync(["git", "-C", kernel, "rev-parse", "--short", "HEAD"], { stdout: "pipe" }).stdout.toString().trim();
			console.log(`kernel ${kernel} (${sha}): ${result.checks.filter((c) => c.ok).length}/${result.checks.length} checks, Settings.recheck ${result.recheck ? "present" : "absent"}`);
			expect(result.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual([]);
			expect(result.checks.length).toBeGreaterThan(20);
		}
	});
});
