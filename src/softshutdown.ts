/**
 * Soft shutdown after a kernel deploy (kernel 0.5.14+, plans/01 "Soft shutdown"). A kernel change needs new servers:
 * old servers keep the old kernel until they close. With the OWNER'S explicit permission, one signed order on
 * `TypeTorch/deploy` makes every public server below a place version move its players through a reserved lobby into new
 * PUBLIC servers (friends can join them), with each player's session state (the game's api:onSoftShutdown handlers).
 *
 * Permission, never by default (user decision 2026-12-24: "by default it should happen only with user permission"):
 *   - `kernel deploy` asks y/N at a terminal after the publish succeeded (default no), or sends it with
 *     `--soft-shutdown`. `--yes` never answers this question; without a terminal and without the flag: no order.
 *   - `typetorch kernel soft-shutdown` sends it later (servers still on an older version): y/N at a terminal, or `--yes`.
 *   - Never from the dev-server, never in a dry run (a dry run shows the order with placeholder signatures).
 *
 * Message: { k = "ss", pl, pv, by, t, n, sig, sigF }, signed with both keys over tt1ss \n pl \n pv \n by \n t \n n (signing.ts)
 * on every channel (public servers verify everything). Kernels before 0.5.14 drop it (no numeric `a`): their servers run
 * until they close, and the summary counts them. Private (VIP) and reserved servers are skipped by the kernel.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FleetClient, ServerRow } from "./fleet.ts";
import { DEPLOY_TOPIC } from "./opencloud.ts";
import { canonicalSoftString, signSoftDual, SOFT_NONCE_PATTERN, type DualSigner, type SoftFields } from "./signing.ts";
import type { Interaction } from "./interact.ts";

/** The first kernel that obeys the order (and runs the lobby and the restore). */
export const SOFT_SHUTDOWN_KERNEL = "0.5.14";
export const SOFT_LOG = "soft-shutdowns.jsonl";
/** The kernel drops orders more than this far from its clock (Constants.SS_ORDER_MAX_AGE). */
export const SOFT_MAX_AGE_MS = 120_000;

export interface SoftOrder extends SoftFields {
	k: "ss";
	sig?: string;
	sigF?: string;
}

/** a < b for dotted versions ("0.5.10" < "0.5.14"); prerelease tags are ignored. */
export function versionBelow(a: string, b: string): boolean {
	const parse = (v: string) => v.split("-")[0].split(".").map((part) => Number(part) || 0);
	const x = parse(a);
	const y = parse(b);
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0);
		if (d !== 0) return d < 0;
	}
	return false;
}

export function newNonce(): string {
	return randomBytes(12).toString("hex"); // 24 hex characters
}

/** The order, signed when a signer is given (always, for a real send). */
export function softOrder(fields: SoftFields, signer?: DualSigner): SoftOrder {
	if (!Number.isSafeInteger(fields.pv) || fields.pv < 1) throw new Error(`the place version must be a whole number >= 1, got ${fields.pv}`);
	if (!SOFT_NONCE_PATTERN.test(fields.n)) throw new Error("the nonce must be 8-32 letters and digits");
	canonicalSoftString(fields); // throws on a bad field
	if (!Number.isSafeInteger(fields.pl) || fields.pl < 1) throw new Error(`the place id must be a whole number >= 1, got ${fields.pl}`);
	const order: SoftOrder = { k: "ss", pl: fields.pl, pv: fields.pv, by: fields.by, t: fields.t, n: fields.n };
	if (signer) Object.assign(order, signSoftDual(signer, fields));
	return order;
}

export type SoftDecision = { send: true; why: string } | { send: false; why: string };

/**
 * `kernel deploy`: whether to send the order after the publish. `flag` = --soft-shutdown. Only the flag or a typed y
 * counts (never --yes, never a non-interactive run).
 */
export async function deploySoftDecision(input: { flag: boolean; dryRun: boolean; kernelVersion: string; published: boolean; io: Pick<Interaction, "interactive" | "confirm">; json: boolean; devServer: boolean }): Promise<SoftDecision> {
	if (input.dryRun) return { send: false, why: input.flag ? "dry run (the order would go out after the publish)" : "dry run" };
	if (!input.published) return { send: false, why: "the publish didn't report a new place version" };
	if (versionBelow(input.kernelVersion, SOFT_SHUTDOWN_KERNEL)) {
		return { send: false, why: `kernel ${input.kernelVersion} has no soft shutdown (kernel ${SOFT_SHUTDOWN_KERNEL}+)` };
	}
	if (input.devServer) return { send: false, why: "the dev-server never sends a soft shutdown" };
	if (input.flag) return { send: true, why: "--soft-shutdown" };
	if (!input.io.interactive || input.json) return { send: false, why: "not asked (no terminal); old servers run until they close. Send it later: typetorch kernel soft-shutdown" };
	const yes = await input.io.confirm("Soft shutdown: move the players of old servers into new public servers now (they keep their session; a short notice first)?");
	return yes ? { send: true, why: "you answered y" } : { send: false, why: "you answered no; old servers run until they close (typetorch kernel soft-shutdown sends it later)" };
}

/** The last place version a kernel deploy published, from kernel-deploys.jsonl (with its kernel version). */
export function lastKernelPublish(stateDir: string, logName = "kernel-deploys.jsonl"): { placeVersion: number; kernelVersion?: string; at?: string } | undefined {
	const path = join(stateDir, logName);
	if (!existsSync(path)) return undefined;
	const lines = readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).reverse();
	for (const line of lines) {
		try {
			const record = JSON.parse(line) as Record<string, unknown>;
			if ((record.event === "kernel-published" || record.event === "kernel-restored") && typeof record.placeVersionAfter === "number") {
				return { placeVersion: record.placeVersionAfter, kernelVersion: typeof record.kernelVersion === "string" ? record.kernelVersion : undefined, at: typeof record.at === "string" ? record.at : undefined };
			}
		} catch {
			// a torn line: skip
		}
	}
	return undefined;
}

export interface FleetPicture {
	/** Public servers on an older kernel that obey the order. */
	willMove: number;
	/** Public servers whose kernel predates soft shutdown: they run until they close. */
	cannot: number;
	/** Private (VIP) and reserved servers: skipped by the kernel. */
	skipped: number;
	/** Servers already on the new kernel. */
	current: number;
	players: { willMove: number; cannot: number; skipped: number };
}

/** What the order will do, from the fleet API's live servers (kernel versions; the place version isn't in the rows). */
export function fleetPicture(servers: ServerRow[], newKernel: string): FleetPicture {
	const picture: FleetPicture = { willMove: 0, cannot: 0, skipped: 0, current: 0, players: { willMove: 0, cannot: 0, skipped: 0 } };
	for (const server of servers) {
		const version = server.kernelVersion ?? "0";
		const players = server.players ?? 0;
		if (!versionBelow(version, newKernel)) {
			picture.current += 1;
		} else if (server.serverType && server.serverType !== "public") {
			picture.skipped += 1;
			picture.players.skipped += players;
		} else if (versionBelow(version, SOFT_SHUTDOWN_KERNEL)) {
			picture.cannot += 1;
			picture.players.cannot += players;
		} else {
			picture.willMove += 1;
			picture.players.willMove += players;
		}
	}
	return picture;
}

export function describePicture(p: FleetPicture): string[] {
	return [
		`${p.willMove} public server(s) on an older kernel move their players (${p.players.willMove} players)`,
		...(p.cannot ? [`${p.cannot} server(s) run a kernel before ${SOFT_SHUTDOWN_KERNEL}: they can't obey; they run until they close (${p.players.cannot} players)`] : []),
		...(p.skipped ? [`${p.skipped} private/reserved server(s) are skipped (${p.players.skipped} players stay)`] : []),
		`${p.current} server(s) already run the new kernel`,
	];
}

/** Reads the fleet picture when a fleet client is configured; undefined (never an error) otherwise. */
export async function readFleetPicture(client: FleetClient | undefined, newKernel: string): Promise<FleetPicture | undefined> {
	if (!client) return undefined;
	try {
		return fleetPicture(await client.servers({}), newKernel);
	} catch {
		return undefined;
	}
}

export interface SendDeps {
	publish(universeId: number, topic: string, message: string): Promise<void>;
	now?: () => number;
	nonce?: () => string;
}

/** Signs and publishes the order on TypeTorch/deploy, logs it. Returns the order sent. */
export async function sendSoftShutdown(input: { universeId: number; placeId: number; placeVersion: number; by: number; signer: DualSigner; stateDir: string; reason: string; kernelVersion?: string }, deps: SendDeps): Promise<SoftOrder> {
	const order = softOrder({ pl: input.placeId, pv: input.placeVersion, by: input.by, t: (deps.now ?? Date.now)(), n: (deps.nonce ?? newNonce)() }, input.signer);
	const text = JSON.stringify(order);
	if (Buffer.byteLength(text, "utf8") > 1024) throw new Error(`the soft shutdown order is ${Buffer.byteLength(text, "utf8")} bytes, over MessagingService's 1 KiB`);
	await deps.publish(input.universeId, DEPLOY_TOPIC, text);
	mkdirSync(input.stateDir, { recursive: true });
	appendFileSync(join(input.stateDir, SOFT_LOG), JSON.stringify({ at: new Date().toISOString(), event: "soft-shutdown-sent", universeId: input.universeId, placeId: input.placeId, placeVersion: input.placeVersion, by: input.by, n: order.n, t: order.t, reason: input.reason, kernelVersion: input.kernelVersion }) + "\n");
	return order;
}
