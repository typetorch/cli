/**
 * The experience's Roblox Secrets Store, read-only (`typetorch settings secrets`, doctor). Game servers read a secret
 * with HttpService:GetSecret(name); the settings record only names it (settings.ts `secrets`).
 *
 * Open Cloud (Beta): GET /cloud/v2/universes/{universeId}/secrets lists the secrets' metadata (id, domain, times; never
 * the content), scope `universe.secret:read`. Creating or updating one (POST / PATCH .../secrets) needs the content
 * encrypted to the universe's public key with a libsodium sealed box (X25519 + XSalsa20-Poly1305): Node's crypto has no
 * XSalsa20 and the CLI ships no crypto library, so the CLI never writes secrets: it prints the Creator Hub steps
 * (`creatorHubSteps`) instead.
 *
 * A secret's `domain` limits where HttpService may send it: an exact host ("api.example.com"), "*.example.com" (any
 * subdomain) or "*" (anywhere). An empty domain means it can't go into a header or URL at all.
 */
import type { OpenCloud } from "./opencloud.ts";

export const SECRET_READ_SCOPE = "universe.secret:read";

export interface StoreSecret {
	id: string;
	domain: string;
}

export interface SecretList {
	secrets?: StoreSecret[];
	/** The key lacks universe.secret:read (or isn't the owner's): nothing could be checked. */
	scopeMissing?: boolean;
	error?: string;
}

/** Lists the store's secrets (metadata only). Never throws. */
export async function listSecrets(oc: Pick<OpenCloud, "request">, universeId: number): Promise<SecretList> {
	const secrets: StoreSecret[] = [];
	let cursor: string | undefined;
	try {
		for (let page = 0; page < 10; page++) {
			const query = `limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
			const reply = await oc.request("GET", `/cloud/v2/universes/${universeId}/secrets?${query}`, { label: "Secrets Store list" });
			if (reply.status === 401 || reply.status === 403) return { scopeMissing: true, error: `${reply.status}` };
			if (!reply.ok) return { error: `list secrets: HTTP ${reply.status}` };
			const body = (typeof reply.body === "string" ? safeJson(reply.body) : reply.body) as { secrets?: unknown; nextPageCursor?: unknown } | undefined;
			for (const item of Array.isArray(body?.secrets) ? body.secrets : []) {
				const raw = item as Record<string, unknown>;
				// Only the id and the domain are kept; anything else in the reply is dropped unread.
				if (typeof raw.id === "string") secrets.push({ id: raw.id, domain: typeof raw.domain === "string" ? raw.domain : "" });
			}
			cursor = typeof body?.nextPageCursor === "string" && body.nextPageCursor !== "" ? body.nextPageCursor : undefined;
			if (!cursor) break;
		}
		return { secrets };
	} catch (error) {
		return { error: (error as Error).message };
	}
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Whether a secret's domain lets HttpService send it to `host` ("*.x" covers subdomains of x; assumed not x itself). */
export function domainCovers(domain: string, host: string): boolean {
	const d = domain.trim().toLowerCase();
	const h = host.trim().toLowerCase().replace(/:\d+$/, "");
	if (d === "") return false;
	if (d === "*") return true;
	if (d.startsWith("*.")) return h.endsWith(d.slice(1)) && h.length > d.length - 1;
	return d === h;
}

export interface SecretNeed {
	/** The Secrets Store name. */
	name: string;
	/** The token paths it serves (settings.ts SECRET_PATHS). */
	paths: string[];
	/** Hosts game servers send it to. */
	hosts: string[];
	/** Where its value comes from, in words (never the value). */
	value: string;
}

/** Each named secret checked against the store: [] when all are there and cover their hosts. */
export function storeProblems(needs: SecretNeed[], store: StoreSecret[]): string[] {
	const problems: string[] = [];
	for (const need of needs) {
		const found = store.find((secret) => secret.id === need.name);
		if (!found) {
			problems.push(`secret ${need.name} (${need.paths.join(", ")}) is not in the experience's Secrets Store`);
			continue;
		}
		for (const host of need.hosts) {
			if (!domainCovers(found.domain, host)) problems.push(`secret ${need.name}'s domain "${found.domain || "(none)"}" doesn't cover ${host}: game servers can't send it there`);
		}
	}
	return problems;
}

/** The Creator Hub steps for the named secrets (no values: each says where its value comes from). */
export function creatorHubSteps(universeId: number, needs: SecretNeed[]): string[] {
	const lines = [
		`Create these in Creator Hub (only the experience owner or the group owner can): Creator Dashboard > Creations > the experience (universe ${universeId}) > Secrets > Create Secret`,
	];
	for (const need of needs) {
		const domain = suggestDomain(need.hosts);
		lines.push(`  name ${need.name}  value: ${need.value}  domain: ${domain}  (for ${need.paths.join(", ")})`);
	}
	lines.push("  Studio play tests: File > Experience Settings > Security > Local Secrets (same names), or they keep the inline values.");
	lines.push("  The CLI can't create them itself: Open Cloud needs the value sealed (libsodium) to the universe's key, and the CLI ships no crypto library.");
	return lines;
}

/** One host as is; several under one parent as "*.parent"; else the first host (create one secret per host instead). */
export function suggestDomain(hosts: string[]): string {
	const unique = [...new Set(hosts.map((h) => h.toLowerCase().replace(/:\d+$/, "")))];
	if (unique.length <= 1) return unique[0] ?? "(the backend's host)";
	const parents = unique.map((h) => h.split(".").slice(1).join("."));
	if (parents.every((p) => p === parents[0] && p.includes("."))) return `*.${parents[0]}`;
	return `${unique.join(" and ")} (no shared parent: use one secret per host, or "*")`;
}
