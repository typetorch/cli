/**
 * `typetorch settings secrets`: move the settings record's tokens into the experience's Roblox Secrets Store
 * (settings.ts `secrets`, secretstore.ts). The record is signed, not encrypted: anyone who can read the universe's
 * DataStores (a leaked Open Cloud key with datastore read) can read inline tokens. With `secrets` the record only names
 * Secrets Store entries; game servers read them with HttpService:GetSecret, which keeps the value out of Luau memory.
 *
 * Rollout (each step is safe on its own; servers on mixed versions keep working):
 *   1. kernel + framework releases that read `secrets` (they prefer a named secret, fall back to the inline value);
 *   2. create the secrets in Creator Hub (the CLI can't: Open Cloud needs a libsodium sealed box);
 *   3. `settings secrets set backend.key <name>`: the map is written, inline values stay (old servers use them);
 *   4. once every live server runs (1) and every dev's CLI reads `secrets`: `settings secrets inline off`.
 * Nothing here prints a token.
 */
import { flagBool, UsageError, type ParsedArgs } from "../args.ts";
import { bold, dim, emitJson, info, isJson, warn } from "../log.ts";
import type { OpenCloud } from "../opencloud.ts";
import { creatorHubSteps, listSecrets, SECRET_READ_SCOPE, storeProblems, type SecretList, type SecretNeed } from "../secretstore.ts";
import {
	copiesOfBackendKey,
	inlineDropped,
	inlineSecret,
	isSecretPath,
	readSettings,
	SECRET_NAME_PATTERN,
	SECRET_PATHS,
	withoutInline,
	type SecretPath,
	type SettingsBody,
} from "../settings.ts";
import { DS_READ_SCOPE } from "../seqstore.ts";
import type { DualSigner } from "../signing.ts";
import { openCloud, project } from "./common.ts";
import { changeSettings, ENDPOINT_SECTIONS, reportChange, settingsSigner } from "./settings.ts";

export const SECRETS_USAGE = `typetorch settings secrets [status]
typetorch settings secrets set <path> <name>       path: ${SECRET_PATHS.join(" | ")}
typetorch settings secrets unset <path>
typetorch settings secrets inline off [--force]
  [--no-ping] [--key-file <path>] [--fallback-key-file <path>]

  Moves the settings record's tokens into the experience's Roblox Secrets Store, so a DataStore reader (a leaked Open
  Cloud key with datastore read) no longer gets them. The record then only names each secret (signed as before).
  status     the named secrets, which still have an inline copy, and (with ${SECRET_READ_SCOPE} on the deploy key)
             whether each is in the Secrets Store with a domain that covers the hosts servers send it to
  set        name a secret for a token (backend.key also covers the old copies fleet.token and a DuckDB analytics.token
             on a record backend setup hasn't rewritten yet);
             the inline value stays, and the Creator Hub steps are printed (the CLI can't create secrets: Open Cloud
             wants the value sealed with libsodium, and the CLI ships no crypto library)
  unset      forget a secret name (refused while no inline value is left: typetorch backend setup --inline-secrets
             writes the backend key inline again first)
  inline off drop the inline values of every named token; later writes (backend setup) keep them out. Refused unless
             every named secret is in the store with the right domain (--force skips that check). Only after every
             live server runs a kernel and framework that read \`secrets\`, and every dev's CLI does.
  The notify HMAC keys (backend.notify) stay inline: a Secret can't feed an HMAC.`;

export interface SecretsDeps {
	oc?: Pick<OpenCloud, "request" | "publishMessage">;
	signer?: DualSigner;
	now?: () => Date;
	fetch?: typeof fetch;
}

const hostOf = (url: unknown): string | undefined => {
	try {
		return typeof url === "string" ? new URL(url).host : undefined;
	} catch {
		return undefined;
	}
};

const VALUE_OF: Record<SecretPath, string> = {
	"backend.key": "the backend's game key (TYPETORCH_API_KEY in the game repo's .env; the record's backend.key)",
	"fleet.token": "the record's fleet.token (the backend key for kernels before 0.4)",
	"analytics.token": "the analytics sink's token (a Basin sink: BASIN_SEND_TOKEN; DuckDB: the backend key)",
	"analytics.identityToken": "the record's analytics.identityToken",
};

/** The hosts game servers send the token at `path` to. */
export function hostsFor(body: SettingsBody, path: SecretPath): string[] {
	const analytics = (body.analytics ?? {}) as Record<string, unknown>;
	const hosts =
		path === "backend.key"
			? [hostOf(body.backend?.url), hostOf(body.backend?.ingest)]
			: path === "fleet.token"
				? [hostOf(body.fleet?.url)]
				: path === "analytics.token"
					? [hostOf(analytics.events), hostOf(analytics.recordings)]
					: [hostOf(analytics.identity ?? (body.backend?.url ?? body.fleet?.url))];
	return [...new Set(hosts.filter((host): host is string => host !== undefined))];
}

/** The named secrets, one entry per name (the paths it serves, their hosts, where the value comes from). */
export function secretNeeds(body: SettingsBody): SecretNeed[] {
	const byName = new Map<string, SecretNeed>();
	for (const [path, name] of Object.entries(body.secrets ?? {})) {
		if (!isSecretPath(path) || typeof name !== "string") continue;
		const need = byName.get(name) ?? { name, paths: [], hosts: [], value: VALUE_OF[path] };
		need.paths.push(path);
		for (const host of hostsFor(body, path)) if (!need.hosts.includes(host)) need.hosts.push(host);
		byName.set(name, need);
	}
	return [...byName.values()];
}

/** The paths `set backend.key` also names (the CLI's copies of the same value). */
function pathsFor(body: SettingsBody, path: SecretPath): SecretPath[] {
	return path === "backend.key" ? ["backend.key", ...copiesOfBackendKey(body)] : [path];
}

function sectionOf(path: SecretPath): keyof SettingsBody {
	return path.split(".")[0] as keyof SettingsBody;
}

export async function secretsCommand(args: ParsedArgs, deps: SecretsDeps = {}) {
	// positionals: ["secrets", sub, ...]
	const [, sub = "status", first, second, extra] = args.positionals;
	if (extra !== undefined) throw new UsageError(`unexpected argument "${extra}"`);
	const proj = project(args);
	const universeId = proj.config.universeId;
	const force = flagBool(args, "force");
	const noPing = flagBool(args, "no-ping");
	let cloud = deps.oc;
	const client = () => (cloud ??= openCloud("deploy")!);
	const read = async () => {
		const result = await readSettings(client(), universeId);
		if (result.scopeMissing) throw new Error(`can't read the settings record: the deploy key needs ${DS_READ_SCOPE} (${result.error})`);
		if (result.error) throw new Error(`reading the settings record failed: ${result.error}`);
		return result.body ?? {};
	};
	const store = (): Promise<SecretList> => listSecrets(client(), universeId);
	const write = async (what: string, mutate: (body: SettingsBody) => SettingsBody | undefined, checked: readonly (typeof ENDPOINT_SECTIONS)[number][] = []) => {
		const signer = deps.signer ?? settingsSigner(proj, args);
		const result = await changeSettings({ proj, oc: client(), signer, mutate, what, checked, noPing, now: deps.now, fetch: deps.fetch });
		if (!isJson()) reportChange(result, what);
		return result;
	};

	if (sub === "status") {
		if (first !== undefined) throw new UsageError(`unexpected argument "${first}"`);
		const body = await read();
		const needs = secretNeeds(body);
		const dropped = new Set(inlineDropped(body));
		const list = needs.length ? await store() : undefined;
		const problems = list?.secrets ? storeProblems(needs, list.secrets) : [];
		const inline = SECRET_PATHS.filter((path) => typeof inlineSecret(body, path) === "string");
		if (isJson()) {
			return emitJson({
				secrets: body.secrets ?? {},
				secretOnly: [...dropped],
				inline,
				store: list ? (list.secrets ? { checked: true, problems } : { checked: false, reason: list.scopeMissing ? `needs ${SECRET_READ_SCOPE}` : list.error }) : null,
			});
		}
		if (!needs.length) {
			if (inline.length) warn(`no secrets named: ${inline.join(", ")} sit in the DataStore record in plain text (readable with datastore read). Start with: typetorch settings secrets set backend.key <name>`);
			else info("no secrets named and no inline tokens");
			return;
		}
		info(bold("secrets"));
		for (const need of needs) {
			const where = need.paths.map((path) => `${path}${dropped.has(path as SecretPath) ? "" : " (+ inline)"}`).join(", ");
			info(`  ${need.name}: ${where}; sent to ${need.hosts.join(", ") || "?"}`);
		}
		if (!list?.secrets) info(dim(`  Secrets Store not checked: ${list?.scopeMissing ? `the deploy key needs ${SECRET_READ_SCOPE}` : list?.error}`));
		else if (problems.length) for (const problem of problems) warn(`  ${problem}`);
		else info("  every named secret is in the Secrets Store with a domain that covers its hosts");
		const left = inline.filter((path) => body.secrets?.[path] !== undefined);
		if (left.length) info(dim(`  inline copies kept for older servers: ${left.join(", ")} (typetorch settings secrets inline off once every server reads secrets)`));
		return;
	}

	if (sub === "set" || sub === "unset") {
		if (first === undefined || !isSecretPath(first)) throw new UsageError(`typetorch settings secrets ${sub} <${SECRET_PATHS.join(" | ")}>${sub === "set" ? " <name>" : ""}`);
		const path = first;
		if (sub === "set") {
			if (second === undefined || !SECRET_NAME_PATTERN.test(second)) throw new UsageError("the secret name must be letters, digits and _, 1-64 characters, not starting with a digit (what Roblox accepts)");
			const name = second;
			if ((await read())[sectionOf(path)] === undefined) throw new UsageError(`the record has no ${sectionOf(path)} section: nothing to name a secret for`);
			let needs: SecretNeed[] = [];
			const result = await write(`settings secrets set ${path}`, (body) => {
				if (body[sectionOf(path)] === undefined) return undefined;
				const secrets = { ...(body.secrets ?? {}) };
				for (const each of pathsFor(body, path)) secrets[each] = name;
				const next = { ...body, secrets };
				needs = secretNeeds(next).filter((need) => need.name === name);
				return next;
			});
			if (isJson()) return emitJson({ outcome: result.outcome ?? null, seq: result.seq ?? null, secrets: result.after?.secrets ?? {} });
			for (const line of creatorHubSteps(universeId, needs)) info(line);
			info(dim("Servers on a kernel / framework that read `secrets` use the secret once it exists (else the inline value). Within a minute check typetorch doctor (live servers) or the heartbeats: a 401 means the pasted value is wrong (the kernel then falls back to the inline key and warns)."));
			const list = await store();
			if (list.secrets) {
				const problems = storeProblems(needs, list.secrets);
				if (problems.length) for (const problem of problems) warn(problem);
				else info(`secret ${name} is in the Secrets Store and covers ${needs[0]?.hosts.join(", ") || "its hosts"}`);
			} else info(dim(`Secrets Store not checked: ${list.scopeMissing ? `the deploy key needs ${SECRET_READ_SCOPE}` : list.error}`));
			return;
		}
		if (second !== undefined) throw new UsageError(`unexpected argument "${second}"`);
		const unsetPaths = (body: SettingsBody): SecretPath[] => {
			const name = body.secrets?.[path];
			if (name === undefined) return [];
			return path === "backend.key" ? pathsFor(body, path).filter((each) => body.secrets?.[each] === name) : [path];
		};
		const now = await read();
		const orphaned = unsetPaths(now).filter((each) => inlineSecret(now, each) === undefined && now[sectionOf(each)] !== undefined);
		if (orphaned.length) {
			throw new UsageError(`${orphaned.join(", ")} has no inline value: without the secret, servers have no token. Run typetorch backend setup --inline-secrets first (it writes the key inline again), then unset`);
		}
		const result = await write(`settings secrets unset ${path}`, (body) => {
			const paths = unsetPaths(body);
			if (!paths.length) return undefined;
			const secrets = { ...(body.secrets ?? {}) };
			for (const each of paths) delete secrets[each];
			const next: SettingsBody = { ...body, secrets };
			if (!Object.keys(secrets).length) delete next.secrets;
			return next;
		});
		if (isJson()) return emitJson({ outcome: result.outcome ?? null, seq: result.seq ?? null });
		return;
	}

	if (sub === "inline") {
		if (first !== "off") throw new UsageError("typetorch settings secrets inline off [--force] (inline values back: typetorch backend setup --inline-secrets)");
		if (second !== undefined) throw new UsageError(`unexpected argument "${second}"`);
		const body = await read();
		const needs = secretNeeds(body);
		if (!needs.length) throw new UsageError("no secrets named yet: typetorch settings secrets set backend.key <name> first");
		if (!force) {
			const list = await store();
			if (!list.secrets) {
				throw new Error(`can't check the Secrets Store (${list.scopeMissing ? `the deploy key needs ${SECRET_READ_SCOPE}` : list.error}): add the scope, or check Creator Hub yourself and pass --force`);
			}
			const problems = storeProblems(needs, list.secrets);
			if (problems.length) throw new Error(`not dropping the inline values: ${problems.join("; ")}`);
		}
		const result = await write(
			"settings secrets inline off",
			(current) => {
				const paths = SECRET_PATHS.filter((path) => typeof current.secrets?.[path] === "string" && inlineSecret(current, path) !== undefined);
				return paths.length ? withoutInline(current, paths) : undefined;
			},
			// Only token values are removed (no address or key is added): nothing to probe.
			ENDPOINT_SECTIONS,
		);
		if (isJson()) return emitJson({ outcome: result.outcome ?? null, seq: result.seq ?? null, secretOnly: result.after ? inlineDropped(result.after) : [] });
		warn("servers on a kernel or framework that doesn't read `secrets` now have no token (heartbeats, errors and analytics stop there); devs on an older CLI can't write the settings until they update");
		return;
	}

	throw new UsageError(`unknown settings secrets subcommand "${sub}" (status, set, unset, inline off)`);
}
