/**
 * A fake Open Cloud for the live-ops tests (save before send, the compare-and-set, floors, the live history): the
 * DataStores v1 Get/Set Entry (versions, matchVersion, exclusiveCreate) and the v2 entries read and `:increment` on
 * DataStore TypeTorch, plus publishMessage. Every request and the publish land in `calls` in order.
 *
 *   - `v1Status` / `v2Status`: every v1 (writes) / v2 (reads) request answers with that status (missing scopes, outages);
 *   - `failKeys`: v1 requests on these keys answer 403 (e.g. only `floors` can't be written);
 *   - `date`: the Date header every response carries (the pin clock check);
 *   - `publishFails`: publishMessage throws;
 *   - `serverWrites(key, change)`: a game server writes `key` between our read and our write, once.
 */
import { createHash } from "node:crypto";

export function fakeCloud(
	initial: Record<string, unknown> = {},
	options: { v1Status?: number; v2Status?: number; failKeys?: string[]; date?: string; publishFails?: boolean } = {},
) {
	const values: Record<string, unknown> = structuredClone(initial);
	const versions: Record<string, number> = Object.fromEntries(Object.keys(initial).map((key) => [key, 1]));
	const calls: string[] = [];
	const published: { topic: string; message: string }[] = [];
	let beforeWrite: (() => void) | undefined;
	const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
		status,
		ok: status >= 200 && status < 300,
		body,
		text: body === undefined ? "" : JSON.stringify(body),
		headers: new Headers({ ...headers, ...(options.date ? { date: options.date } : {}) }),
	});
	const oc = {
		async request(method: string, path: string, opts: { json?: { amount: number }; body?: string; headers?: Record<string, string> } = {}) {
			const url = new URL(`https://apis.roblox.com${path}`);
			if (url.pathname.includes("/datastores/v1/")) {
				const key = url.searchParams.get("entryKey")!;
				calls.push(`${method} v1 ${key}`);
				if (options.v1Status) return reply(options.v1Status, { message: "Insufficient scope" });
				if (options.failKeys?.includes(key)) return reply(403, { message: "Insufficient scope" });
				if (url.searchParams.get("datastoreName") !== "TypeTorch") throw new Error("unexpected DataStore");
				if (method === "GET") {
					if (!(key in values)) return reply(404, { error: "NOT_FOUND" });
					return reply(200, values[key], { "roblox-entry-version": `v${versions[key]}` });
				}
				if (opts.headers?.["content-md5"] !== createHash("md5").update(opts.body!, "utf8").digest("base64")) throw new Error("bad content-md5");
				if (beforeWrite) {
					const run = beforeWrite;
					beforeWrite = undefined;
					run();
				}
				const match = url.searchParams.get("matchVersion");
				if (url.searchParams.get("exclusiveCreate") === "true" && key in values) return reply(412, { error: "PRECONDITION_FAILED" });
				if (match !== null && match !== `v${versions[key]}`) return reply(412, { error: "PRECONDITION_FAILED" });
				values[key] = JSON.parse(opts.body!);
				versions[key] = (versions[key] ?? 0) + 1;
				return reply(200, { version: `v${versions[key]}`, deleted: false, contentLength: opts.body!.length });
			}
			const key = decodeURIComponent(url.pathname.split("/entries/")[1]);
			calls.push(`${method} v2 ${key}`);
			if (options.v2Status) return reply(options.v2Status, { message: "scope missing" });
			if (method === "POST" && key.endsWith(":increment")) {
				const name = key.replace(":increment", "");
				values[name] = ((values[name] as number | undefined) ?? 0) + opts.json!.amount;
				return reply(200, { value: values[name] });
			}
			return key in values ? reply(200, { id: key, value: values[key], etag: "e" }) : reply(404, { code: 5 });
		},
		async publishMessage(_universeId: number, topic: string, message: string) {
			calls.push("PUBLISH");
			if (options.publishFails) throw new Error("503 messaging unavailable");
			published.push({ topic, message });
		},
	};
	const serverWrites = (key: string, change: (value: any) => unknown) => {
		beforeWrite = () => {
			const changed = change(values[key]);
			if (changed !== undefined) values[key] = changed;
			versions[key] = (versions[key] ?? 0) + 1;
		};
	};
	return { oc, values, versions, calls, published, serverWrites };
}
