/** `typetorch serve --remote` (run.ts) with an in-process serve hub: registration, the project's pairing link, stop. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings, useSettings } from "../src/env";
import { Hub, hostSecret } from "../src/serve/hub";
import type { Hello } from "../src/serve/protocol";
import { startServe } from "../src/serve/run";

describe("serve --remote registers with the hub", () => {
	const game = mkdtempSync(join(tmpdir(), "tt-hubrun-game-"));
	const dir = mkdtempSync(join(tmpdir(), "tt-hubrun-hub-"));
	writeFileSync(join(game, "typetorch.json"), JSON.stringify({ project: "game", universeId: 42, placeId: 7, creator: { groupId: 3 }, channels: { prod: "prod" }, approval: "none" }));
	writeFileSync(join(game, "studio.project.json"), JSON.stringify({ name: "game", tree: { $className: "DataModel" } }));
	useSettings(new Settings({ startDir: game, env: {} }));
	const hub = new Hub({ dir, port: 0, tunnel: { url: "https://serve.example.com" }, idleMinutes: 0, log: () => {}, writeFile: false });
	afterAll(async () => {
		await hub.stop();
		rmSync(game, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	});

	test("a pairing link for this project, routing through the hub, and gone after stop", async () => {
		await hub.start();
		const lines: string[] = [];
		const serve = await startServe({
			cwd: game,
			watch: false,
			extra: [],
			controlPorts: [46990, 46991, 46992],
			rojoPort: 46993,
			rojoCommand: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
			print: (line) => lines.push(line.text),
			remotePort: hub.port,
			ensureHub: async () => ({ info: hub.info(), secret: hostSecret(dir) }),
		});
		try {
			expect(serve.remotePort).toBe(hub.port);
			expect(hub.live().map((s) => ({ project: s.project, controlPort: s.controlPort }))).toEqual([{ project: "game", controlPort: serve.port }]);
			let link: string | undefined;
			for (let i = 0; i < 40 && !link; i++) {
				link = serve.control.status().remote?.link;
				if (!link) await new Promise((done) => setTimeout(done, 50));
			}
			expect(link).toMatch(/^https:\/\/serve\.example\.com#[A-HJKMNP-Z2-9]{8}$/);
			expect(lines.some((l) => l.startsWith("pairing link for game: https://serve.example.com#"))).toBe(true);
			// the printed link pairs a device for this project only
			const code = link!.split("#")[1];
			const paired = (await (await fetch(`http://127.0.0.1:${hub.port}/tt/pair`, { method: "POST", body: JSON.stringify({ code, name: "studio" }) })).json()) as { token: string; grant: unknown };
			expect(paired.grant).toEqual([{ project: "game", universeId: 42, placeId: 7 }]);
			const hello = (await (await fetch(`http://127.0.0.1:${hub.port}/tt/hello`, { headers: { "x-typetorch": "1", authorization: `Bearer ${paired.token}`, "x-typetorch-place": "42/7" } })).json()) as Hello;
			expect(hello).toMatchObject({ app: "typetorch-serve", project: "game", universeId: 42, placeId: 7 });
		} finally {
			await serve.stop();
		}
		expect(hub.live()).toEqual([]);
	});
});
