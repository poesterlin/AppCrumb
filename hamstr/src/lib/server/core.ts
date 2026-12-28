// Hamstr's core: configuration, the SQLite store, the access model, the Hamstr
// Store client, tickets and crumb sessions. The SvelteKit routes and hooks are
// thin layers over this module; it has no SvelteKit imports, so the test
// harness (and any plain Node script) can drive it directly.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BundleError } from "../../../../packages/app-format/bundle.ts";
import { ManifestError, validateManifest } from "../../../../packages/app-format/manifest.ts";
import { CelldError, downloadBundle } from "../../../lib/celld.ts";
import { AuthError, createCore as createAccounts } from "../../../lib/auth/core.ts";
import { createInflight, createNodes, type NodeSettings } from "../../../lib/nodes.ts";
import { safePath } from "../../../lib/path.ts";
import { siteOf } from "../../../lib/site.ts";
import { createStores, ensureStores } from "../../../lib/stores.ts";
import { createMoves, createPlacement } from "./moves.ts";
import { createTailnet, type TailnetOptions } from "./tailnet.ts";

export { AuthError, CelldError, ManifestError, BundleError, safePath };

const NAME = "Hamstr";
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const CRUMB_SESSION_MS = 12 * 60 * 60 * 1000;
const TICKET_MS = 60 * 1000;
const TRASH_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CRUMBS_PER_USER = 500;
/** Largest backup Hamstr accepts for a restore or an import. */
const MAX_BACKUP_BYTES = 1024 * 1024 * 1024;
const BACKUP_EXTENSION = "hamstr-backup";
/** The newest `user_version` this build knows. Bump it with every schema change:
 *  an older build must refuse data a newer one wrote. 3 is only written while
 *  something is on the isolated node (see moves.ts); otherwise it stays at 2. */
const SCHEMA_VERSION = 3;

/** -1, 0 or 1 as semver a is older, the same or newer than b (pre-releases
 *  sort before their release). */
function compareVersions(a, b) {
	const parse = (v) => {
		const [core, pre = ""] = String(v).split("+")[0].split(/-(.*)/s);
		return { nums: core.split(".").map((n) => Number(n) || 0), pre };
	};
	const x = parse(a);
	const y = parse(b);
	for (let i = 0; i < 3; i++) if ((x.nums[i] ?? 0) !== (y.nums[i] ?? 0)) return (x.nums[i] ?? 0) < (y.nums[i] ?? 0) ? -1 : 1;
	if (x.pre === y.pre) return 0;
	if (!x.pre) return 1;
	if (!y.pre) return -1;
	return x.pre < y.pre ? -1 : 1;
}

export class HttpError extends Error {
	status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const token = (bytes = 24): string => randomBytes(bytes).toString("base64url");
const now = () => new Date().toISOString();
const strip = (value: unknown): string => String(value ?? "").replace(/\/+$/, "");
const list = (value) =>
	String(value ?? "")
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);

function randomId(length = 12) {
	const bytes = randomBytes(length * 2);
	let out = "";
	for (const byte of bytes) {
		if (byte >= 252) continue; // 252 = 7 * 36: keep the alphabet unbiased
		out += ID_ALPHABET[byte % 36];
		if (out.length === length) return out;
	}
	return out + randomId(length - out.length);
}

function parseCookies(header) {
	const out = {};
	for (const part of String(header ?? "").split(";")) {
		const i = part.indexOf("=");
		if (i <= 0) continue;
		const key = part.slice(0, i).trim();
		if (key && !(key in out)) out[key] = part.slice(i + 1).trim();
	}
	return out;
}

/** Everything createCore reads from the environment or from tests. */
export interface CoreOptions {
	port?: number | string;
	listenHost?: string;
	dataDir?: string;
	shellHost?: string;
	crumbDomain?: string;
	crumbPrefix?: string;
	scheme?: string;
	publicPort?: string | number;
	store?: string;
	storePublic?: string;
	celldApi?: string;
	adminHost?: string;
	adminToken?: string;
	proxyToken?: string;
	/** A second node, for apps that run isolated (lib/nodes.ts). */
	isolated?: NodeSettings;
	isolationGap?: string;
	secret?: string;
	/** Seeds the first sign-in provider on a fresh install; later the Settings page manages providers. */
	oidc?: { issuer: string; clientId: string; clientSecret: string; name?: string };
	/** HMAC key shared with the celld router, so celld sites can sign people in here. */
	authKey?: string;
	/** Before accounts: who was an admin (HAMSTR_ADMINS). Only read to import existing people. */
	admins?: string[];
	crumbCookieMode?: string;
	/** "none": home mode. No sign-in: every request is the owner, and each crumb
	 *  gets its own port (crumbPorts) instead of its own hostname. */
	auth?: string;
	/** Home mode: the port range for crumbs, e.g. "20000-20999". */
	crumbPorts?: string;
	/** Home mode: "sslip.io" or "nip.io" gives each crumb a hostname
	 *  (crumb-<id>.192-168-1-5.sslip.io) instead of a port; "off" (default) keeps ports. */
	homeNames?: string;
	/** Home mode, names on: the box's IPv4 address, for when the browser reached
	 *  the shell by a name (homeassistant.local) and not an address. */
	homeAddress?: string;
	/** Home mode: a tailnet's MagicDNS name (siren-macaroni.ts.net). Crumbs also
	 *  answer on crumb-<id>.<this>, served by Tailscale Services (docs/tailnet-services.md). */
	tailnetDomain?: string;
	/** Home mode: the shell's own HTTPS name on that tailnet (hamstr.siren-macaroni.ts.net,
	 *  served by `tailscale serve --https=443`). Crumbs link back to it, so nobody sees a port. */
	tailnetShell?: string;
	/** Home mode: tailscaled's socket (HAMSTR_TAILSCALE_SOCKET). Set, Settings → Addresses offers
	 *  Tailscale: Hamstr joins the tailnet with an OAuth client and makes the services itself. */
	tailscaleSocket?: string;
	/** Tests: replaces parts of the tailnet manager (its CLI runner, fetch). */
	tailnet?: Partial<TailnetOptions>;
	sitesApi?: string;
	logging?: boolean;
}

/** A unicast dotted IPv4 address, or null: each part 0-255 without leading zeros
 *  (010 would be a second spelling of the same host), and not 0.0.0.0 or the broadcast address. */
function ipv4(text) {
	const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(String(text));
	if (!m || !m.slice(1).every((n) => Number(n) <= 255)) return null;
	return text === "0.0.0.0" || text === "255.255.255.255" ? null : text;
}
/** Hosts a rebinding page cannot make the browser use: an address, localhost, mDNS (.local) and tailnet names. */
const trustedHost = (host) => !!ipv4(host) || host === "localhost" || host.endsWith(".local") || host.endsWith(".ts.net") || host.startsWith("[");

export function createCore(options: CoreOptions = {}) {
	const env = process.env;
	const config = {
		port: Number(options.port ?? env.PORT ?? 3000),
		host: options.listenHost ?? env.HOST ?? "0.0.0.0",
		dataDir: resolve(options.dataDir ?? env.HAMSTR_DATA ?? "/data"),
		shellHost: String(options.shellHost ?? env.HAMSTR_HOST ?? "hamstr.localhost").toLowerCase(),
		crumbDomain: String(options.crumbDomain ?? env.HAMSTR_CRUMB_DOMAIN ?? "localhost").toLowerCase().replace(/^\.+/, ""),
		crumbPrefix: options.crumbPrefix ?? env.HAMSTR_CRUMB_PREFIX ?? "crumb-",
		scheme: options.scheme ?? env.HAMSTR_SCHEME ?? "https",
		publicPort: String(options.publicPort ?? env.HAMSTR_PUBLIC_PORT ?? ""),
		store: strip(options.store ?? env.HAMSTR_STORE ?? "https://appcrumb.store"),
		storePublic: strip(options.storePublic ?? env.HAMSTR_STORE_PUBLIC ?? env.HAMSTR_STORE ?? "https://appcrumb.store"),
		celldApi: strip(options.celldApi ?? env.CELLD_ADMIN_API ?? "http://admin.internal:8080"),
		adminHost: options.adminHost ?? env.ADMIN_HOST ?? "admin.internal",
		adminToken: options.adminToken ?? env.ADMIN_TOKEN ?? "",
		proxyToken: options.proxyToken ?? env.PROXY_TOKEN ?? "",
		// The second node, for apps that run isolated. Optional: without it every app is normal.
		// What keeps the two nodes less apart than they should be, as the appliance found it:
		// "network" (an escaped app reaches the other node's ports), "user" (its files too), or nothing.
		isolationGap: ["network", "user"].find((gap) => gap === (options.isolationGap ?? env.HAMSTR_ISOLATION_GAP)) ?? null,
		isolated: {
			api: strip(options.isolated?.api ?? env.CELLD_ISOLATED_API ?? ""),
			sites: strip(options.isolated?.sites ?? env.CELLD_ISOLATED_SITES_API ?? ""),
			adminToken: options.isolated?.adminToken ?? env.ISOLATED_ADMIN_TOKEN ?? "",
			proxyToken: options.isolated?.proxyToken ?? env.ISOLATED_PROXY_TOKEN ?? "",
		},
		secret: options.secret ?? env.HAMSTR_SECRET ?? "",
		oidc: options.oidc ?? {
			issuer: env.OIDC_ISSUER ?? "",
			clientId: env.OIDC_CLIENT_ID ?? "",
			clientSecret: env.OIDC_CLIENT_SECRET ?? "",
			name: env.OIDC_NAME ?? "",
		},
		authKey: options.authKey ?? env.AUTH_KEY ?? "",
		admins: options.admins ?? list(env.HAMSTR_ADMINS),
		auth: String(options.auth ?? env.HAMSTR_AUTH ?? "required"),
		crumbPorts: String(options.crumbPorts ?? env.HAMSTR_CRUMB_PORTS ?? "20000-20999"),
		homeNames: String(options.homeNames ?? env.HAMSTR_HOME_NAMES ?? "off").toLowerCase(),
		homeAddress: String(options.homeAddress ?? env.HAMSTR_HOME_ADDRESS ?? ""),
		tailnetDomain: String(options.tailnetDomain ?? env.HAMSTR_TAILNET_DOMAIN ?? "").toLowerCase().replace(/^\.+|\.+$/g, ""),
		tailnetShell: String(options.tailnetShell ?? env.HAMSTR_TAILNET_SHELL ?? "").toLowerCase().replace(/^\.+|\.+$/g, ""),
		tailscaleSocket: String(options.tailscaleSocket ?? env.HAMSTR_TAILSCALE_SOCKET ?? ""),
		tailscaleCli: env.HAMSTR_TAILSCALE_CLI || "tailscale",
		tailnetHostname: env.HAMSTR_TAILNET_HOSTNAME || "hamstr",
		tailnetUpstream: env.HAMSTR_TAILNET_UPSTREAM || "",
		logging: options.logging !== false,
	};
	if (!["required", "none"].includes(config.auth)) throw new Error('HAMSTR_AUTH must be "required" or "none"');
	const home = config.auth === "none";
	if (!["off", "sslip.io", "nip.io"].includes(config.homeNames)) throw new Error('HAMSTR_HOME_NAMES must be "off", "sslip.io" or "nip.io"');
	if (config.tailnetDomain && !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(config.tailnetDomain)) throw new Error("HAMSTR_TAILNET_DOMAIN must be a tailnet name like siren-macaroni.ts.net");
	if (config.tailnetShell && !(config.tailnetDomain && /^[a-z0-9-]+$/.test(config.tailnetShell.slice(0, -(config.tailnetDomain.length + 1))) && config.tailnetShell.endsWith(`.${config.tailnetDomain}`))) {
		throw new Error("HAMSTR_TAILNET_SHELL must be a name under HAMSTR_TAILNET_DOMAIN, like hamstr.siren-macaroni.ts.net");
	}
	if (config.homeAddress && !ipv4(config.homeAddress)) throw new Error("HAMSTR_HOME_ADDRESS must be an IPv4 address like 192.168.1.5");
	const portRange = /^(\d+)-(\d+)$/.exec(config.crumbPorts);
	if (!portRange || Number(portRange[1]) < 1024 || Number(portRange[2]) > 65535 || Number(portRange[1]) > Number(portRange[2])) {
		throw new Error('HAMSTR_CRUMB_PORTS must be a range like "20000-20999"');
	}
	const [firstPort, lastPort] = [Number(portRange[1]), Number(portRange[2])];
	for (const [key, value] of [
		["ADMIN_TOKEN", config.adminToken],
		["PROXY_TOKEN", config.proxyToken],
		["HAMSTR_SECRET", config.secret],
	]) {
		if (!value) throw new Error(`${key} is required`);
	}
	if (config.authKey && config.authKey.length < 32) throw new Error("AUTH_KEY must be at least 32 characters");
	if (!/^[a-z0-9-]+$/.test(config.crumbPrefix)) throw new Error("HAMSTR_CRUMB_PREFIX must be lowercase letters, digits and dashes");

	const secure = config.scheme === "https";
	const portSuffix = config.publicPort ? `:${config.publicPort}` : "";
	const shellOrigin = `${config.scheme}://${config.shellHost}${portSuffix}`;
	const crumbHost = (id) => `${config.crumbPrefix}${id}.${config.crumbDomain}`;
	const crumbOrigin = (id) => `${config.scheme}://${crumbHost(id)}${portSuffix}`;
	const crumbPattern = new RegExp(`^${config.crumbPrefix}([a-z0-9]{12})\\.${config.crumbDomain.replace(/[.]/g, "\\.")}$`);
	// Home mode with names: crumb-<id>.<a-b-c-d>.<sslip.io|nip.io>. The wildcard
	// DNS service answers with a.b.c.d, so each crumb is an origin of its own
	// without any DNS or certificate of ours.
	// Chosen in Settings → Addresses (stored in the database); the environment is the default.
	let homeNet = { names: config.homeNames, address: config.homeAddress };
	let homePatternFor = "";
	let homePattern = null;
	// The tailnet: the machine Hamstr runs itself (Settings → Addresses → Tailscale),
	// else HAMSTR_TAILNET_DOMAIN / _SHELL for a tailscaled someone else runs.
	let tailnet: ReturnType<typeof createTailnet> | null = null;
	const tailnetDomain = () => tailnet?.domain || config.tailnetDomain;
	const tailnetShell = () => (tailnet?.domain ? tailnet.shell : config.tailnetShell);
	let tailnetPatternFor = "";
	let tailnetPatternCache = null;
	const tailnetPattern = () => {
		const domain = tailnetDomain();
		if (domain !== tailnetPatternFor) {
			tailnetPatternFor = domain;
			tailnetPatternCache = domain ? new RegExp(`^${config.crumbPrefix}([a-z0-9]{12})\\.${domain.replace(/[.]/g, "\\.")}$`) : null;
		}
		return tailnetPatternCache;
	};
	/** The crumb id in a home-mode name, or null. */
	const homeCrumbId = (host) => {
		const viaTailnet = home ? tailnetPattern()?.exec(host) : null;
		if (viaTailnet) return viaTailnet[1];
		if (!home || homeNet.names === "off") return null;
		if (homePatternFor !== homeNet.names) {
			homePatternFor = homeNet.names;
			homePattern = new RegExp(`^${config.crumbPrefix}([a-z0-9]{12})\\.(\\d{1,3}-\\d{1,3}-\\d{1,3}-\\d{1,3})\\.${homeNet.names.replace(/[.]/g, "\\.")}$`);
		}
		const m = homePattern.exec(host);
		return m && ipv4(m[2].replace(/-/g, ".")) ? m[1] : null;
	};
	/** Whether the browser reached the shell over the configured tailnet: one of its
	 *  MagicDNS names, or a Tailscale address (100.64.0.0/10). */
	const onTailnet = (hostname) => {
		const domain = tailnetDomain();
		if (!domain) return false;
		const host = String(hostname).toLowerCase();
		if (host.endsWith(`.${domain}`)) return true;
		const octets = ipv4(host) ? host.split(".").map(Number) : null;
		return !!octets && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
	};
	/** The host of the shell, for a browser that reached a crumb by one of the home-mode names:
	 *  the address inside an sslip.io/nip.io name, else the configured address, else the host itself. */
	const homeShellHost = (hostWithPort) => {
		const host = String(hostWithPort ?? "").toLowerCase().replace(/:\d+$/, "");
		const named = /^[a-z0-9-]+\.(\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3})\.(?:sslip|nip)\.io$/.exec(host);
		if (named && ipv4(named[1].replace(/-/g, "."))) return named[1].replace(/-/g, ".");
		if (tailnetPattern()?.test(host)) return tailnetShell() || homeNet.address || config.homeAddress || host;
		return host;
	};
	const SHELL_COOKIE = secure ? "__Host-hamstr" : "hamstr";
	const CRUMB_COOKIE = secure ? "__Host-hamstr_crumb" : "hamstr_crumb";
	const cookieAttrs = `Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
	// The crumb cookie is set and sent inside the shell's iframe. When the shell
	// and the crumbs share a site (hamstr.example.com, crumb-x.example.com) a Lax
	// cookie works. On another site (a separate crumb domain, or *.localhost,
	// where every name is its own site) it is a third-party cookie, so it is
	// partitioned to the shell instead (CHIPS: Chrome, Edge, Firefox).
	const sameSite = siteOf(config.shellHost) === siteOf(`${config.crumbPrefix}x.${config.crumbDomain}`);
	const crumbCookieMode = options.crumbCookieMode ?? env.HAMSTR_CRUMB_COOKIE ?? (sameSite ? "lax" : "partitioned");
	const crumbCookieAttrs = crumbCookieMode === "lax" ? cookieAttrs : "Path=/; HttpOnly; SameSite=None; Secure; Partitioned";

	mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
	const tmpDir = join(config.dataDir, "tmp");
	rmSync(tmpDir, { recursive: true, force: true });
	mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

	const nodes = createNodes({
		normal: { api: config.celldApi, sites: options.sitesApi ?? env.CELLD_SITES_API, adminToken: config.adminToken, proxyToken: config.proxyToken },
		isolated: config.isolated.api ? config.isolated : null,
		adminHost: config.adminHost,
		tmpDir,
	});
	const inflight = createInflight();

	// --- database ----------------------------------------------------------------
	const db = new DatabaseSync(join(config.dataDir, "hamstr.db"));
	db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
	// A newer Hamstr may have added columns this build does not know. Starting
	// would run queries against them, so refuse to boot until it is upgraded.
	{
		const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
		if (version > SCHEMA_VERSION) throw new Error(`hamstr.db is at schema ${version}, this build knows ${SCHEMA_VERSION}: refusing to start on newer data`);
	}
	// Grains → crumbs (tables/columns). Before CREATE, so we do not end up with
	// an empty crumbs table beside a leftover grains one.
	{
		const hasTable = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
		const hasColumn = (table: string, column: string) =>
			Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column));
		const renameColumn = (table: string, from: string, to: string) => {
			if (hasTable(table) && hasColumn(table, from) && !hasColumn(table, to)) db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
		};
		if (hasTable("grains") && !hasTable("crumbs")) db.exec("ALTER TABLE grains RENAME TO crumbs");
		if (hasTable("grain_ports") && !hasTable("crumb_ports")) db.exec("ALTER TABLE grain_ports RENAME TO crumb_ports");
		if (hasTable("grain_sessions") && !hasTable("crumb_sessions")) db.exec("ALTER TABLE grain_sessions RENAME TO crumb_sessions");
		for (const table of ["tickets", "crumb_ports", "crumb_sessions"]) renameColumn(table, "grain_id", "crumb_id");
		db.exec("DROP INDEX IF EXISTS grains_owner");
	}
	db.exec(`
		CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY, sub TEXT UNIQUE NOT NULL, name TEXT NOT NULL, email TEXT, login TEXT,
			created_at TEXT NOT NULL, seen_at TEXT NOT NULL);
		CREATE TABLE IF NOT EXISTS sessions (
			hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
		CREATE TABLE IF NOT EXISTS logins (
			state TEXT PRIMARY KEY, nonce TEXT NOT NULL, verifier TEXT NOT NULL, next TEXT NOT NULL, created_at INTEGER NOT NULL);
		CREATE TABLE IF NOT EXISTS apps (
			slug TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL, summary TEXT NOT NULL, version TEXT NOT NULL,
			code_version TEXT NOT NULL, bundle_sha TEXT NOT NULL, manifest TEXT NOT NULL, installed_by TEXT,
			installed_at TEXT NOT NULL, updated_at TEXT NOT NULL);
		CREATE TABLE IF NOT EXISTS crumbs (
			id TEXT PRIMARY KEY, slug TEXT NOT NULL REFERENCES apps(slug), title TEXT NOT NULL,
			owner_id TEXT NOT NULL REFERENCES users(id), code_version TEXT NOT NULL,
			created_at TEXT NOT NULL, opened_at TEXT, trashed_at TEXT);
		CREATE INDEX IF NOT EXISTS crumbs_owner ON crumbs(owner_id);
		CREATE TABLE IF NOT EXISTS tickets (
			hash TEXT PRIMARY KEY, crumb_id TEXT NOT NULL, user_id TEXT, parent TEXT,
			path TEXT NOT NULL, expires_at INTEGER NOT NULL);
		CREATE TABLE IF NOT EXISTS crumb_ports (
			crumb_id TEXT PRIMARY KEY REFERENCES crumbs(id) ON DELETE CASCADE, port INTEGER UNIQUE NOT NULL);
		CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE IF NOT EXISTS crumb_sessions (
			hash TEXT PRIMARY KEY, crumb_id TEXT NOT NULL REFERENCES crumbs(id) ON DELETE CASCADE,
			user_id TEXT, parent TEXT, public_id TEXT NOT NULL,
			created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
	`);
	try {
		const saved = db.prepare("SELECT value FROM settings WHERE key = 'home_network'").get();
		if (saved) {
			const value = JSON.parse(String(saved.value));
			// Checked again: the table is data, not code.
			if (["off", "sslip.io", "nip.io"].includes(value?.names) && (!value.address || ipv4(value.address))) homeNet = { names: value.names, address: String(value.address ?? "") };
		}
	} catch {
		// A damaged value falls back to the environment's.
	}
	/** Home mode: how crumbs are addressed (Settings → Addresses). */
	const homeNetwork = () => ({ home, names: homeNet.names, address: homeNet.address });
	/** `host` is the Host header of the request: a page the browser reached through a name an
	 *  attacker controls (DNS rebinding) must not change where every crumb opens. */
	function setHomeNetwork(input, host = "") {
		requireHomeSettingsHost(host);
		const names = String(input?.names ?? "off").toLowerCase();
		const address = String(input?.address ?? "").trim();
		if (!["off", "sslip.io", "nip.io"].includes(names)) throw new HttpError(400, "Pick ports, sslip.io or nip.io.");
		if (address && !ipv4(address)) throw new HttpError(400, "The address must be an IPv4 address like 192.168.1.5.");
		homeNet = { names, address };
		db.prepare("INSERT INTO settings (key, value) VALUES ('home_network', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(homeNet));
		return homeNetwork();
	}
	/** Settings that change where every crumb opens: not from a page reached through a
	 *  name someone else controls (DNS rebinding), and only in home mode. */
	function requireHomeSettingsHost(host = "") {
		const hostname = String(host).toLowerCase().replace(/:\d+$/, "");
		if (host && !trustedHost(hostname)) throw new HttpError(403, "Open Hamstr by its IP address (or a .local or tailnet name) to change this.");
		if (!home) throw new HttpError(409, "Crumbs are addressed by hostname when sign-in is on; this is for home mode.");
	}
	if (home) {
		tailnet = createTailnet({
			db,
			socket: config.tailscaleSocket,
			cli: config.tailscaleCli,
			upstream: config.tailnetUpstream || `http://127.0.0.1:${config.port}`,
			hostname: config.tailnetHostname,
			tmpDir,
			crumbs: () => db.prepare("SELECT id FROM crumbs WHERE trashed_at IS NULL").all() as { id: string }[],
			error: (status, message) => new HttpError(status, message),
			...options.tailnet,
		});
	}
	/** A crumb was made, trashed, restored or deleted. */
	const crumbsChanged = () => tailnet?.poke();
	// Share links were removed: drop their tables and columns from databases that
	// still have them (new databases never create them). Tickets are short-lived,
	// so dropping share_id from them and from crumb_sessions loses nothing.
	if (Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0) < 1) {
		db.exec("BEGIN IMMEDIATE");
		try {
			db.exec("DROP TABLE IF EXISTS members; DROP TABLE IF EXISTS shares;");
			for (const table of ["tickets", "crumb_sessions"]) {
				if (db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'share_id'`).get()) db.exec(`ALTER TABLE ${table} DROP COLUMN share_id`);
			}
			db.exec("PRAGMA user_version = 1");
			db.exec("COMMIT");
		} catch (err) {
			db.exec("ROLLBACK");
			throw err;
		}
	}
	// Store apps are <publisher>/<app>: remember which one each installed app
	// is, so an update can never swap in someone else's app of the same name.
	if (!db.prepare("SELECT 1 FROM pragma_table_info('apps') WHERE name = 'store_id'").get()) db.exec("ALTER TABLE apps ADD COLUMN store_id TEXT");
	// Which registered store an app was Got from; updates keep using that origin
	// even when Settings has another store active.
	if (!db.prepare("SELECT 1 FROM pragma_table_info('apps') WHERE name = 'source_store'").get()) db.exec("ALTER TABLE apps ADD COLUMN source_store TEXT");
	const placement = createPlacement(db, SCHEMA_VERSION);
	// Registered AppCrumb URLs. One is active; browse and new Get use that one.
	// HAMSTR_STORE seeds the first row on a fresh data directory; Settings owns the list after that.
	ensureStores(db, { url: config.store, publicUrl: config.storePublic || config.store }, randomId, now);
	// --- accounts ---------------------------------------------------------------------
	// People, groups, sign-in providers, invites and sessions live in their own
	// database (lib/auth); this one keeps a users row per person for the crumbs.
	const accounts = createAccounts({
		origin: shellOrigin,
		base: "/auth",
		secret: config.secret,
		key: config.authKey || undefined,
		dbPath: join(config.dataDir, "auth.db"),
		// Plain sites with sign-in are on the normal node; the isolated one has crumbs only.
		celld: { call: (method, path, body) => nodes.normal.celld.call(method, path, body) },
		hideSite: (site) => site.startsWith(config.crumbPrefix),
	});
	const seeded = seedAccounts();
	const stores = createStores({ db, randomId, now, audit: accounts.audit, HttpError });
	// Apps installed before source_store: pin them to the store that is active
	// now, so a later switch still updates them from the right catalog.
	{
		const active = stores.active();
		if (active) db.prepare("UPDATE apps SET source_store = ? WHERE source_store IS NULL").run(active.id);
	}

	/** A fresh install gets the OIDC provider from the environment, and everyone
	 *  who signed in before accounts existed is brought over (see importLegacyPeople).
	 *  Returns the id of the provider the environment describes, if any. */
	function seedAccounts() {
		const issuer = config.oidc.issuer.replace(/\/$/, "");
		const known = accounts.providersList().find((p) => p.kind === "oidc" && p.issuer === issuer)?.id;
		const pid = known ?? seedProvider();
		if (pid && placement.base() < 2) importLegacyPeople(pid);
		return pid ?? null;
	}
	function seedProvider() {
		const { issuer, clientId, clientSecret } = config.oidc;
		if (!issuer || !clientId || !clientSecret) return undefined;
		if (accounts.providersList().some((p) => p.kind !== "passkey")) return undefined;
		const name = config.oidc.name || (/\.ts\.net\/?$/.test(issuer) ? "Tailscale" : new URL(issuer).hostname);
		return accounts.saveProvider("setup", { kind: "oidc", name, issuer, clientId, clientSecret });
	}
	/** Same ids (their crumbs stay theirs), their identity at `pid`; the earliest
	 *  becomes the owner, HAMSTR_ADMINS decides who else is an admin. */
	function importLegacyPeople(pid: string) {
		const hasOwner = () => accounts.people().some((p) => p.role === "owner");
		for (const u of db.prepare("SELECT * FROM users ORDER BY created_at").all() as any[]) {
			const role = !hasOwner() ? "owner" : matchesLegacyAdmin(u) ? "admin" : "member";
			accounts.importPerson({ id: u.id, name: u.name, email: u.email, pid, subject: u.sub, label: u.login ?? u.email, role });
		}
		// Shell sessions and pending logins now live with the accounts.
		db.exec("DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS logins;");
		placement.setBase(2);
	}
	function matchesLegacyAdmin(user) {
		const names = [user.email, user.login, user.sub].filter(Boolean).map((s) => String(s).toLowerCase());
		return config.admins.some((entry) => entry === "*" || names.includes(entry));
	}

	const tx = (fn) => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			db.exec("COMMIT");
			return result;
		} catch (err) {
			db.exec("ROLLBACK");
			throw err;
		}
	};
	const q = {
		user: db.prepare("SELECT * FROM users WHERE id = ?"),
		userBySub: db.prepare("SELECT * FROM users WHERE sub = ?"),
		app: db.prepare("SELECT * FROM apps WHERE slug = ?"),
		appByStoreId: db.prepare("SELECT * FROM apps WHERE store_id = ?"),
		crumb: db.prepare("SELECT * FROM crumbs WHERE id = ?"),
	};

	// --- identity --------------------------------------------------------------------
	const isAdmin = (user) => user?.role === "owner" || user?.role === "admin";
	/** What apps see as the user id: stable, but not the IdP's subject or email. */
	const publicUserId = (userId) => createHmac("sha256", config.secret).update(`user:${userId}`).digest("hex").slice(0, 32);

	/** The signed-in person for a shell request. The session is an accounts
	 *  session; the users row here follows the account (name, email). */
	function sessionFor(request) {
		if (home) return homeSession();
		const value = parseCookies(request.headers.get("cookie"))[SHELL_COOKIE];
		if (!value || value.length > 200) return null;
		const found = accounts.sessionUser(value);
		if (!found) return null;
		return sessionOf(found.user, found.sessionId, value);
	}
	/** Home mode: every request is the owner, with no cookie and no session row. */
	function homeSession() {
		return sessionOf(accounts.homeOwner(), "home", "");
	}
	function sessionOf(a, sessionId, value) {
		const login = accounts.person(a.id).identities[0]?.label ?? null;
		const row = q.user.get(a.id);
		if (!row) {
			db.prepare("INSERT INTO users (id, sub, name, email, login, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(a.id, `account:${a.id}`, a.name, a.email, login, now(), now());
		} else if (row.name !== a.name || row.email !== a.email || Date.parse(String(row.seen_at)) < Date.now() - 60_000) {
			db.prepare("UPDATE users SET name = ?, email = ?, seen_at = ? WHERE id = ?").run(a.name, a.email, now(), a.id);
		}
		return { hash: sessionId, token: value, user: { id: a.id, name: a.name, email: a.email, login, role: a.role } };
	}
	const sessionCookie = (value: string, maxAge: number) => `${SHELL_COOKIE}=${value}; ${cookieAttrs}; Max-Age=${maxAge}`;

	// --- apps and the access model ---------------------------------------------------
	const manifestOf = (app) => (app ? JSON.parse(app.manifest) : null);
	/** A crumb belongs to its owner alone: they hold every permission the app
	 *  declares, and nobody else gets in. */
	function accessFor(crumb, { userId = null } = {}) {
		if (!crumb || crumb.trashed_at || !userId || crumb.owner_id !== userId) return null;
		const manifest = manifestOf(q.app.get(crumb.slug));
		return { role: "owner", permissions: (manifest?.permissions ?? []).map((p) => p.id), owner: true };
	}

	function appJson(app, extra = {}) {
		const m = manifestOf(app);
		return {
			slug: app.slug,
			storeId: app.store_id ?? null,
			sourceStore: app.source_store ?? null,
			name: app.name,
			icon: app.icon,
			summary: app.summary,
			description: m.description ?? "",
			license: m.license ?? "",
			homepage: m.homepage ?? null,
			source: m.source ?? null,
			version: app.version,
			canExport: Boolean(m.export),
			egress: m.egress ?? [],
			devices: m.devices ?? [],
			instances: m.instances ?? "many",
			installedAt: app.installed_at,
			updatedAt: app.updated_at,
			...moves.modeJson(app),
			...extra,
		};
	}
	// Renamed from grainJson; complexity unchanged.
	// fallow-ignore-next-line complexity
	function crumbJson(crumb, access, extra = {}) {
		const app = q.app.get(crumb.slug);
		const owner = q.user.get(crumb.owner_id);
		return {
			id: crumb.id,
			title: crumb.title,
			app: app ? { slug: app.slug, name: app.name, icon: app.icon } : { slug: crumb.slug, name: crumb.slug, icon: "" },
			owner: { name: owner?.name ?? "someone" },
			createdAt: crumb.created_at,
			openedAt: crumb.opened_at,
			trashedAt: crumb.trashed_at,
			// Home mode: the crumb's port on whatever host the browser uses, so no fixed origin.
			origin: home ? null : crumbOrigin(crumb.id),
			...(access && { role: access.role, permissions: access.permissions, isOwner: access.owner }),
			...extra,
		};
	}

	// --- store ---------------------------------------------------------------------
	const storesList = () => stores.list();
	const activeStore = () => stores.active();
	const activateStore = (actor: string, id: string) => stores.activate(actor, id);
	const saveStore = (actor: string, input: Parameters<typeof stores.save>[1]) => stores.save(actor, input);
	const deleteStore = (actor: string, id: string) => {
		stores.remove(actor, id);
		db.prepare("UPDATE apps SET source_store = NULL WHERE source_store = ?").run(id);
	};

	/** Store to use for an installed app's catalog/detail/update. Falls back to
	 *  the active store when the app has none recorded or that store was removed. */
	function storeForApp(app: { source_store?: string | null } | null | undefined) {
		if (app?.source_store) {
			const source = stores.get(app.source_store);
			if (source) return source;
		}
		return activeStore();
	}

	async function storeJson(path, store = activeStore()) {
		if (!store) throw new HttpError(503, "no app store is set up: an admin can add one under Settings → Stores");
		let res;
		try {
			res = await fetch(`${store.url}${path}`, { signal: AbortSignal.timeout(30_000) });
		} catch {
			throw new HttpError(502, "the app store is unreachable");
		}
		const text = await res.text();
		let body: any = {};
		try {
			body = JSON.parse(text);
		} catch {}
		if (!res.ok) throw new HttpError(res.status === 404 ? 404 : 502, body.error || `the store answered ${res.status}`);
		return body;
	}

	const storePath = (id) => String(id).split("/").map(encodeURIComponent).join("/");

	/** Which store app an installed app from before namespaces is. The store
	 *  answers bare names only for apps that existed then, so a new
	 *  "someone/<name>" can never claim it. */
	async function legacyStoreId(slug) {
		try {
			return (await storeJson(`/api/v1/apps/${encodeURIComponent(slug)}`)).app?.id ?? null;
		} catch {
			return null;
		}
	}
	async function backfillStoreIds() {
		for (const row of db.prepare("SELECT slug FROM apps WHERE store_id IS NULL").all()) {
			const id = await legacyStoreId(row.slug);
			if (id && id.split("/").pop() === row.slug) db.prepare("UPDATE apps SET store_id = ? WHERE slug = ? AND store_id IS NULL").run(id, row.slug);
		}
	}

	/** Install or update an app (`id` is the store's <publisher>/<app>); updates
	 *  move every crumb of it to the new code. Locally an app goes by its own
	 *  name, so one Hamstr holds one app of each name. Updates use the store the
	 *  app was installed from when that store is still registered. */
	const installing = new Map();
	/** Local app names being installed or updated right now. `installing` is keyed
	 *  by the store's id, but the local name is what rows, crumbs and uninstall
	 *  go by: two ids can map to one name, and uninstall only knows the name. */
	const installingSlugs = new Set<string>();
	async function install(id, { version = undefined, allowEgress = false, mode = undefined, user }) {
		moves.wanted(mode); // refuse a bad one before any download
		if (installing.has(id)) throw new HttpError(409, `${id} is already being installed`);
		const job = (async () => {
			const hinted = id.includes("/") ? q.appByStoreId.get(id) : q.app.get(id);
			const origin = storeForApp(hinted);
			if (!origin) throw new HttpError(503, "no app store is set up: an admin can add one under Settings → Stores");
			const detail: any = await storeJson(`/api/v1/apps/${storePath(id)}`, origin);
			// The store's name for it (an old bare name redirects to it).
			const storeId = String(detail.app?.id ?? id);
			const releases = (detail.releases ?? []).filter((r) => r.status === "published");
			const release = version ? releases.find((r) => r.version === version) : releases[0];
			if (!release) throw new HttpError(404, version ? `${storeId}@${version} is not published` : `${storeId} has no published release`);
			let manifest;
			try {
				manifest = validateManifest(release.manifest);
			} catch (err) {
				throw new HttpError(422, `the store's manifest is invalid: ${err.message}`);
			}
			if (manifest.slug !== storeId.split("/").pop()) throw new HttpError(422, "the release manifest is for another app");
			const slug = manifest.slug;
			if (installingSlugs.has(slug)) throw new HttpError(409, `an app called ${slug} is already being installed, updated or moved; wait for it to finish`);
			installingSlugs.add(slug);
			try {
				return await installRelease(origin, storeId, release, manifest, { allowEgress, mode, user });
			} finally {
				installingSlugs.delete(slug);
			}
		})();
		installing.set(id, job);
		try {
			return await job;
		} finally {
			installing.delete(id);
		}
	}
	/** `mode` is where a new app runs; an update stays where the app is. */
	async function installRelease(origin, storeId, release, manifest, { allowEgress, mode, user }) {
		const slug = manifest.slug;
		const existing = q.app.get(slug);
		await checkInstallAllowed(existing, storeId, manifest, allowEgress);
		const newEgress = manifest.egress ?? [];
		const { file, sha } = await downloadBundle(origin.url, storeId, release.version, release.bundleSha256, tmpDir);
		const node = existing ? String(existing.node) : moves.wanted(mode);
		let codeVersion;
		try {
			codeVersion = await moves.upload(file, { slug, node }, newEgress);
		} finally {
			rmSync(file, { force: true });
		}
		saveApp(existing, origin, storeId, manifest, { codeVersion, sha, user, node });
		const { moved, failed } = await updateCrumbs(slug, codeVersion, newEgress);
		return { app: appJson(q.app.get(slug)), updatedCrumbs: moved, failedCrumbs: failed };
	}
	/** What an installed app already declares (hosts, devices), so only additions need consent. */
	const declared = (app, key: "egress" | "devices"): string[] => (app ? manifestOf(app)[key] : null) ?? [];
	/** Refuses an install that would replace another store's app of the same name,
	 *  or grant network hosts or devices the admin did not consent to. */
	async function checkInstallAllowed(existing, storeId, manifest, allowEgress) {
		await checkOwner(existing, storeId);
		// `allowEgress` is the admin's consent to everything the install dialog listed: hosts and devices.
		if (allowEgress) return;
		const hosts = (manifest.egress ?? []).filter((h) => !declared(existing, "egress").includes(h));
		if (hosts.length) throw new HttpError(403, `${manifest.name} wants network access to ${(manifest.egress ?? []).join(", ")}; review and allow it first`);
		const devices = (manifest.devices ?? []).filter((d) => !declared(existing, "devices").includes(d));
		if (devices.length) throw new HttpError(403, `${manifest.name} wants to use the ${devices.join(", ")}; review and allow it first`);
	}
	async function checkOwner(existing, storeId) {
		if (!existing) return;
		const owner = existing.store_id ?? (await legacyStoreId(existing.slug));
		if (owner === storeId) return;
		throw new HttpError(409, `this Hamstr already has an app called ${existing.name}${owner ? ` (${owner})` : ""}; remove it before getting ${storeId}`);
	}
	function saveApp(existing, origin, storeId, manifest, { codeVersion, sha, user, node }) {
		const stamp = now();
		const manifestJson = JSON.stringify(manifest);
		if (existing) {
			db.prepare(
				"UPDATE apps SET name = ?, icon = ?, summary = ?, version = ?, code_version = ?, bundle_sha = ?, manifest = ?, updated_at = ?, store_id = ?, source_store = ? WHERE slug = ?",
			).run(manifest.name, manifest.icon, manifest.summary, manifest.version, codeVersion, sha, manifestJson, stamp, storeId, origin.id, manifest.slug);
			return;
		}
		tx(() => {
			db.prepare(
				"INSERT INTO apps (slug, store_id, source_store, name, icon, summary, version, code_version, bundle_sha, manifest, installed_by, installed_at, updated_at, node) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			).run(manifest.slug, storeId, origin.id, manifest.name, manifest.icon, manifest.summary, manifest.version, codeVersion, sha, manifestJson, user.id, stamp, stamp, node);
			placement.mark();
		});
	}
	/** Move existing crumbs to the new code. Their Durable Objects keep their data; migrations run on first use. */
	async function updateCrumbs(slug, codeVersion, egress) {
		const failed = [];
		let moved = 0;
		for (const crumb of db.prepare("SELECT * FROM crumbs WHERE slug = ?").all(slug)) {
			if (crumb.code_version === codeVersion) continue;
			try {
				await moves.nodeOf(crumb).celld.deployCrumb(crumbHost(crumb.id), codeVersion, egress);
				db.prepare("UPDATE crumbs SET code_version = ? WHERE id = ?").run(codeVersion, crumb.id);
				moved++;
			} catch (err) {
				failed.push({ id: crumb.id, error: err.message });
			}
		}
		return { moved, failed };
	}

	/** A new crumb of an installed app, as its own celld site. */
	// Renamed from createGrain; complexity unchanged.
	// fallow-ignore-next-line complexity
	async function createCrumb(user: any, app: any, title = ""): Promise<any> {
		if (Number(db.prepare("SELECT COUNT(*) AS n FROM crumbs WHERE owner_id = ?").get(user.id)?.n ?? 0) >= MAX_CRUMBS_PER_USER) {
			throw new HttpError(403, `you can have at most ${MAX_CRUMBS_PER_USER} crumbs`);
		}
		const id = randomId(12);
		const host = crumbHost(id);
		const single = (a) => manifestOf(a)?.instances === "single";
		const taken = (a) => Boolean(db.prepare("SELECT 1 FROM crumbs WHERE owner_id = ? AND slug = ? AND trashed_at IS NULL").get(user.id, a.slug));
		if (single(app) && taken(app)) throw new HttpError(409, `${app.name} is one per person, and you already have yours`);
		// The app can change while the site is being made (an update moves every
		// crumb it knows of to new code, and a change of mode to another node, but
		// not one that is not saved yet; an uninstall may remove the app). The row is only saved, in the same
		// synchronous step, once the app is still the one the site was made from.
		let current = app;
		let version = String(app.code_version);
		let node = moves.nodeOf(app);
		let settled = false;
		const made = new Set([node]);
		try {
			for (let attempt = 0; attempt < 5 && !settled; attempt++) {
				made.add(node);
				await node.celld.deployCrumb(host, version, manifestOf(current).egress ?? []);
				const latest = q.app.get(app.slug);
				if (!latest) throw new HttpError(409, `${app.name} was uninstalled while the item was being made`);
				current = latest;
				if (single(latest) && taken(latest)) throw new HttpError(409, `${app.name} is one per person, and you already have yours`);
				if (String(latest.code_version) === version && latest.node === node.mode) {
					// The limit was checked before the awaits above; check it again where it counts.
					if (Number(db.prepare("SELECT COUNT(*) AS n FROM crumbs WHERE owner_id = ?").get(user.id)?.n ?? 0) >= MAX_CRUMBS_PER_USER) {
						throw new HttpError(403, `you can have at most ${MAX_CRUMBS_PER_USER} crumbs`);
					}
					const name = String(title).trim().slice(0, 80) || (single(latest) ? latest.name : `Untitled ${latest.name}`);
					tx(() => {
						db.prepare("INSERT INTO crumbs (id, slug, title, owner_id, code_version, created_at, node) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, latest.slug, name, user.id, version, now(), node.mode);
						placement.mark();
					});
					settled = true;
				} else {
					version = String(latest.code_version);
					node = moves.nodeOf(latest);
				}
			}
			if (!settled) throw new HttpError(409, `${app.name} kept changing while the item was being made; try again`);
		} finally {
			for (const other of made) if (!settled || other !== node) await other.celld.deleteSite(host).catch(() => {});
		}
		crumbsChanged();
		return q.crumb.get(id);
	}

	/** Open an app from the home screen. A single-instance app has one crumb per
	 *  person: the newest one that is not in the trash, made on first open. */
	const opening = new Map();
	async function openApp(user, app) {
		const find = () =>
			db.prepare("SELECT * FROM crumbs WHERE owner_id = ? AND slug = ? AND trashed_at IS NULL ORDER BY created_at DESC LIMIT 1").get(user.id, app.slug);
		const existing = find();
		if (existing) return { crumb: existing, created: false };
		// Two taps (or two tabs) at once must not make two crumbs.
		const key = `${user.id}/${app.slug}`;
		if (!opening.has(key)) opening.set(key, createCrumb(user, app).finally(() => opening.delete(key)));
		const crumb = await opening.get(key);
		return { crumb, created: true };
	}

	// --- backups ---------------------------------------------------------------------
	// A backup file is one header line (what it is a backup of) followed by celld's
	// dump of the crumb's objects: every table, row and stored key, so it works for
	// every app, whether or not the app has an export of its own.
	const tempFiles = new Set(); // in use: housekeeping leaves them alone
	const restoring = new Set<string>(); // crumb ids (restored, reset or moved): the proxy holds their traffic meanwhile
	const isRestoring = (id) => restoring.has(id);

	function tempFile(kind) {
		const file = join(tmpDir, `${kind}-${randomId(12)}.${BACKUP_EXTENSION}`);
		tempFiles.add(file);
		return file;
	}
	function releaseTemp(file) {
		tempFiles.delete(file);
		rmSync(file, { force: true });
	}

	/** Back a crumb up into a temp file; the caller sends it and releases it. */
	// Renamed from backupGrain; complexity unchanged.
	// fallow-ignore-next-line complexity
	async function backupCrumb(crumb) {
		const app = q.app.get(crumb.slug);
		const file = tempFile("backup");
		try {
			const header = {
				type: "hamstr-backup",
				format: 1,
				app: crumb.slug,
				appName: app?.name ?? crumb.slug,
				appVersion: app?.version ?? null,
				title: crumb.title,
				at: now(),
			};
			writeFileSync(file, `${JSON.stringify(header)}\n`, { mode: 0o600 });
			const totals = await moves.nodeOf(crumb).celld.dumpTo(crumbHost(crumb.id), file);
			return { file, header, totals };
		} catch (err) {
			releaseTemp(file);
			throw err;
		}
	}

	/** The header of a backup file and where celld's part starts. */
	function readBackupHeader(file) {
		const buf = Buffer.alloc(16 * 1024);
		const fd = openSync(file, "r");
		let n;
		try {
			n = readSync(fd, buf, 0, buf.length, 0);
		} finally {
			closeSync(fd);
		}
		const nl = buf.subarray(0, n).indexOf(10);
		let header = null;
		try {
			header = nl > 0 ? JSON.parse(buf.subarray(0, nl).toString("utf8")) : null;
		} catch {}
		if (header?.type !== "hamstr-backup" || header.format !== 1 || typeof header.app !== "string") {
			throw new HttpError(422, `that is not a ${NAME} backup (a .${BACKUP_EXTENSION} file)`);
		}
		return { header, offset: nl + 1 };
	}

	/** Why a backup can't go into an item of `app`, or nothing. */
	function checkBackupFor(header, app) {
		if (header.app !== app.slug) throw new HttpError(422, `that is a backup of ${String(header.appName ?? header.app).slice(0, 80)}, not ${app.name}`);
		if (header.appVersion && compareVersions(header.appVersion, app.version) > 0) {
			throw new HttpError(409, `that backup was made with ${app.name} ${header.appVersion}, newer than this Hamstr's ${app.version}; update the app first`);
		}
	}

	/** Replace a crumb's data with a backup file. A copy of its current data is
	 *  taken first and put back if the restore fails half-way. */
	// Renamed from restoreGrain; complexity unchanged.
	// fallow-ignore-next-line complexity
	async function restoreCrumb(crumb, file) {
		const app = q.app.get(crumb.slug);
		if (!app) throw new HttpError(409, "the app of this item is not installed");
		const { header, offset } = readBackupHeader(file);
		checkBackupFor(header, app);
		if (restoring.has(crumb.id)) throw new HttpError(409, "this item is already being restored or moved");
		const { celld } = moves.nodeOf(crumb);
		const host = crumbHost(crumb.id);
		restoring.add(crumb.id);
		const safety = tempFile("before-restore");
		try {
			try {
				await celld.dumpTo(host, safety);
			} catch (err) {
				throw new HttpError(502, `could not take a safety copy of the current data first, so nothing was changed (${err.message})`);
			}
			const r = await celld.restoreFrom(host, file, offset);
			if (r.status === 200) return { header, ...r.json };
			const why = String(r.json?.error ?? `status ${r.status}`).replace(/^restore failed: /, "");
			if (r.json?.changed) {
				const back = await celld.restoreFrom(host, safety).catch((err) => ({ status: 0, json: { error: err.message } }));
				if (back.status !== 200) {
					throw new HttpError(502, `the restore failed (${why}), and putting the previous data back failed too (${back.json?.error}); the item may be incomplete`);
				}
				throw new HttpError(422, `the restore failed (${why}); the item was put back as it was`);
			}
			throw new HttpError(r.status === 429 ? 429 : 422, `the restore failed (${why}); nothing was changed`);
		} finally {
			releaseTemp(safety);
			restoring.delete(crumb.id);
		}
	}

	/** Wipe a crumb's data and start it empty again, on the app's current code.
	 *  The item keeps its id, title and place; everything it stored is gone. Like
	 *  a restore it takes a safety copy first and puts the data back if it fails. */
	// Renamed from resetGrain; complexity unchanged.
	// fallow-ignore-next-line complexity
	async function resetCrumb(crumb) {
		const app = q.app.get(crumb.slug);
		if (!app) throw new HttpError(409, "the app of this item is not installed");
		if (restoring.has(crumb.id)) throw new HttpError(409, "this item is already being restored, reset or moved");
		const { celld } = moves.nodeOf(crumb);
		const host = crumbHost(crumb.id);
		const egress = manifestOf(app).egress ?? [];
		restoring.add(crumb.id);
		const safety = tempFile("before-reset");
		try {
			try {
				await celld.dumpTo(host, safety);
			} catch (err) {
				throw new HttpError(502, `could not take a safety copy of the current data first, so nothing was changed (${err.message})`);
			}
			try {
				await celld.deleteSite(host);
				await celld.deployCrumb(host, String(app.code_version), egress);
			} catch (err) {
				try {
					await celld.deployCrumb(host, crumb.code_version, egress);
					const back = await celld.restoreFrom(host, safety);
					if (back.status !== 200) throw new Error(back.json?.error ?? `status ${back.status}`);
				} catch (backErr) {
					throw new HttpError(502, `the reset failed (${err.message}), and putting the previous data back failed too (${backErr.message}); the item may be incomplete`);
				}
				throw new HttpError(502, `the reset failed (${err.message}); the item was put back as it was`);
			}
			db.prepare("UPDATE crumbs SET code_version = ? WHERE id = ?").run(app.code_version, crumb.id);
		} finally {
			releaseTemp(safety);
			restoring.delete(crumb.id);
		}
	}

	/** A new crumb of `app` made from a backup file. */
	async function importBackup(user, app, file) {
		const { header } = readBackupHeader(file);
		checkBackupFor(header, app);
		const crumb = await createCrumb(user, app, typeof header.title === "string" ? header.title : "");
		try {
			const result = await restoreCrumb(crumb, file);
			return { crumb: q.crumb.get(crumb.id), ...result };
		} catch (err) {
			await purgeCrumb(crumb).catch(() => {});
			throw err;
		}
	}

	/** Brings a crumb back from the trash. An app that is one per person keeps to
	 *  that: it does not come back beside the one made since. */
	function untrashCrumb(crumb) {
		const app = q.app.get(crumb.slug);
		if (app && manifestOf(app).instances === "single") {
			const other = db.prepare("SELECT 1 FROM crumbs WHERE owner_id = ? AND slug = ? AND trashed_at IS NULL AND id != ?").get(crumb.owner_id, crumb.slug, crumb.id);
			if (other) throw new HttpError(409, `${app.name} is one per person, and you already have a live one; delete or trash that one first`);
		}
		db.prepare("UPDATE crumbs SET trashed_at = NULL WHERE id = ?").run(crumb.id);
		crumbsChanged();
	}

	async function purgeCrumb(crumb) {
		// A restore, reset or move is rewriting this item's site: deleting it now would
		// leave the operation to recreate a site nothing points at.
		if (restoring.has(crumb.id)) throw new HttpError(409, "this item is being restored, reset or moved right now; try again in a moment");
		await moves.nodeOf(crumb).celld.deleteSite(crumbHost(crumb.id));
		tx(() => {
			db.prepare("DELETE FROM crumbs WHERE id = ?").run(crumb.id);
			placement.mark();
		});
		portHooks.close(crumb.id);
		crumbsChanged();
	}

	/** What uninstalling an app would delete, as seen by `user`. */
	function usage(slug, user) {
		const row = db
			.prepare("SELECT COUNT(*) AS total, COALESCE(SUM(owner_id = ?), 0) AS mine, COUNT(DISTINCT owner_id) AS owners FROM crumbs WHERE slug = ?")
			.get(user.id, slug);
		const total = Number(row.total);
		const mine = Number(row.mine);
		return { items: total, mine, others: total - mine, people: Number(row.owners) };
	}

	/** Remove an app for everyone. Its crumbs (with their data, trash included)
	 *  go too, but only when `deleteItems` says so; a failed delete keeps the app. */
	async function uninstall(slug, { deleteItems = false } = {}) {
		const app = q.app.get(slug);
		if (!app) throw new HttpError(404, "that app is not installed");
		if (installing.has(slug) || installingSlugs.has(slug)) throw new HttpError(409, `${app.name} is being installed, updated or moved right now`);
		const crumbs = db.prepare("SELECT * FROM crumbs WHERE slug = ?").all(slug);
		if (crumbs.length && !deleteItems) {
			throw new HttpError(409, `${app.name} still has ${crumbs.length} item${crumbs.length === 1 ? "" : "s"} (including the trash)`);
		}
		const failed = [];
		for (const crumb of crumbs) {
			try {
				await purgeCrumb(crumb);
			} catch (err) {
				failed.push(crumb.id);
				console.error(`hamstr: deleting crumb ${crumb.id} failed`, err.message);
			}
		}
		if (failed.length) throw new HttpError(502, `${failed.length} item${failed.length === 1 ? "" : "s"} could not be deleted; ${app.name} stays installed, try again`);
		tx(() => {
			db.prepare("DELETE FROM apps WHERE slug = ?").run(slug);
			placement.mark();
		});
		return { deleted: crumbs.length };
	}

	// --- where apps run ---------------------------------------------------------------
	const moves = createMoves({
		db,
		tx,
		q,
		nodes,
		inflight,
		placement,
		held: restoring,
		busyApps: installingSlugs,
		crumbHost,
		probeHost: () => `${config.crumbPrefix}probe-${randomId(8)}.${config.crumbDomain}`,
		egressOf: (app) => manifestOf(app).egress ?? [],
		storeForApp,
		storeIdOf: async (app) => app.store_id ?? (await legacyStoreId(app.slug)),
		tempFile,
		releaseTemp,
		tmpDir,
		HttpError,
	});

	// --- tickets and crumb sessions ----------------------------------------------------
	/** Home mode: the crumb's port, given out on first use and kept. */
	function crumbPort(id) {
		const row = db.prepare("SELECT port FROM crumb_ports WHERE crumb_id = ?").get(id);
		if (row) return Number(row.port);
		const taken = new Set(db.prepare("SELECT port FROM crumb_ports").all().map((r) => Number(r.port)));
		let port = firstPort;
		while (taken.has(port)) port++;
		if (port > lastPort) throw new HttpError(503, `all ${lastPort - firstPort + 1} crumb ports (${config.crumbPorts}) are in use`);
		db.prepare("INSERT INTO crumb_ports (crumb_id, port) VALUES (?, ?)").run(id, port);
		portHooks.open(id, port);
		return port;
	}
	/** server.ts listens on crumb ports; it sets these once it runs. */
	const portHooks = { open: (_id: string, _port: number) => {}, close: (_id: string) => {} };
	const crumbPorts = () => db.prepare("SELECT crumb_id AS id, port FROM crumb_ports").all().map((r) => ({ id: String(r.id), port: Number(r.port) }));

	/** Where the browser opens a crumb. Normally a one-time ticket on the crumb's
	 *  hostname; in home mode the crumb's port on the hostname the browser used
	 *  for the shell (`host`), with no handshake: nobody signs in. */
	function issueTicket(crumb, { userId, parent = null, path = "/", host = "" }) {
		if (home) {
			db.prepare("UPDATE crumbs SET opened_at = ? WHERE id = ?").run(now(), crumb.id);
			const hostname = String(host).replace(/:\d+$/, "") || "localhost";
			// Reached over the tailnet: the crumb's own Tailscale Service name, with
			// Tailscale's certificate. LAN visitors keep ports or names (they cannot
			// resolve *.ts.net); the reconciler (tools/tailnet-sync.ts) makes the service.
			if (onTailnet(hostname)) return `https://${config.crumbPrefix}${crumb.id}.${tailnetDomain()}${safePath(path)}`;
			const address = ipv4(hostname) ? hostname : homeNet.address;
			if (homeNet.names !== "off" && address) {
				const port = /:\d+$/.exec(String(host))?.[0] ?? "";
				return `http://${config.crumbPrefix}${crumb.id}.${address.replace(/\./g, "-")}.${homeNet.names}${port}${safePath(path)}`;
			}
			return `http://${hostname}:${crumbPort(crumb.id)}${safePath(path)}`;
		}
		const value = token();
		db.prepare("INSERT INTO tickets (hash, crumb_id, user_id, parent, path, expires_at) VALUES (?, ?, ?, ?, ?, ?)").run(
			sha256(value),
			crumb.id,
			userId,
			parent,
			safePath(path),
			Date.now() + TICKET_MS,
		);
		db.prepare("UPDATE crumbs SET opened_at = ? WHERE id = ?").run(now(), crumb.id);
		return `${crumbOrigin(crumb.id)}/.hamstr/enter?ticket=${encodeURIComponent(value)}`;
	}

	/** The visitor behind a crumb request, or null. Re-checked on every request,
	 *  so revoking a link, trashing a crumb or signing out takes effect at once. */
	// Renamed from grainVisitor; complexity unchanged.
	// fallow-ignore-next-line complexity
	function crumbVisitor(request, crumb) {
		if (home) {
			// Everyone who reaches the crumb's port is its owner.
			const access = accessFor(crumb, { userId: crumb.owner_id });
			if (!access) return null;
			return { gs: { public_id: createHmac("sha256", config.secret).update(`home:${crumb.id}`).digest("hex").slice(0, 16) }, access, user: q.user.get(crumb.owner_id) };
		}
		const value = parseCookies(request.headers.get("cookie"))[CRUMB_COOKIE];
		if (!value || value.length > 200) return null;
		const gs = db.prepare("SELECT * FROM crumb_sessions WHERE hash = ? AND expires_at > ?").get(sha256(value), Date.now());
		if (!gs || gs.crumb_id !== crumb.id) return null;
		if (gs.parent && !accounts.sessionAlive(String(gs.parent))) return null;
		const access = accessFor(crumb, { userId: gs.user_id });
		if (!access) return null;
		return { gs, access, user: gs.user_id ? q.user.get(gs.user_id) : null };
	}

	// --- housekeeping ------------------------------------------------------------------
	async function housekeeping() {
		const t = Date.now();
		accounts.sweep();
		db.prepare("DELETE FROM crumb_sessions WHERE expires_at < ?").run(t);
		db.prepare("DELETE FROM tickets WHERE expires_at < ?").run(t);
		const cutoff = new Date(t - TRASH_MS).toISOString();
		for (const crumb of db.prepare("SELECT * FROM crumbs WHERE trashed_at IS NOT NULL AND trashed_at < ?").all(cutoff)) {
			try {
				await purgeCrumb(crumb);
			} catch (err) {
				console.error(`hamstr: purging crumb ${crumb.id} failed`, err.message);
			}
		}
		await moves.cleanStale();
		for (const name of readdirSync(tmpDir)) {
			if (!installing.size && !installingSlugs.size && !tempFiles.has(join(tmpDir, name))) rmSync(join(tmpDir, name), { recursive: true, force: true });
		}
	}

	/** Redeploy every live crumb under the current crumbHost. After the grains→crumbs
	 *  rename (and any host/prefix change), SQLite still has the crumbs but celld's
	 *  sites stay under the old names; without this the port proxy 404s. */
	async function ensureCrumbSites() {
		const rows = db.prepare("SELECT * FROM crumbs WHERE trashed_at IS NULL").all();
		for (const crumb of rows) {
			const app = q.app.get(crumb.slug);
			if (!app) continue;
			try {
				await moves.nodeOf(crumb).celld.deployCrumb(crumbHost(crumb.id), String(crumb.code_version), manifestOf(app).egress ?? []);
			} catch (err) {
				console.error(`hamstr: ensuring site for crumb ${crumb.id} failed`, err.message);
			}
		}
	}

	const timer = setInterval(() => housekeeping().catch((err) => console.error("hamstr: housekeeping failed", err)), 10 * 60 * 1000);
	timer.unref();
	const deferred: ReturnType<typeof setTimeout>[] = [];
	const later = (ms: number, work: () => Promise<unknown>, label: string) => {
		const t = setTimeout(() => work().catch((err) => console.error(`hamstr: ${label} failed`, err)), ms);
		t.unref();
		deferred.push(t);
	};
	// Apps installed before namespaces learn their <publisher>/<app> from the store.
	if (activeStore()) later(2000, () => backfillStoreIds(), "backfilling store ids");
	// Covers restarts and the grains→crumbs host rename. Idempotent when already current.
	later(1500, () => ensureCrumbSites().then(() => moves.resume()), "ensuring crumb sites");

	return {
		NAME,
		config,
		db,
		nodeOf: moves.nodeOf,
		moveApp: moves.moveApp,
		resumeMoves: moves.resume,
		/** The modes a new app can be installed in; the first is the default. */
		modes: nodes.isolated ? ["isolated", "normal"] : ["normal"],
		isolationGap: nodes.isolated ? config.isolationGap : null,
		trackRequest: inflight.track,
		accounts,
		seededProvider: seeded,
		tmpDir,
		shellOrigin,
		crumbHost,
		crumbOrigin,
		crumbPattern,
		homeCrumbId,
		homeShellHost,
		get tailnetDomain() {
			return tailnetDomain();
		},
		get tailnetShell() {
			return tailnetShell();
		},
		/** Home mode: Settings → Addresses → Tailscale; null otherwise. */
		tailnet,
		crumbsChanged,
		requireHomeSettingsHost,
		onTailnet,
		homeNetwork,
		setHomeNetwork,
		// Home mode: crumbs are other ports of whatever host the browser uses.
		crumbSources: home ? "http:" : `${config.scheme}://*.${config.crumbDomain}${portSuffix}`,
		home,
		crumbPorts,
		portHooks,
		SHELL_COOKIE,
		CRUMB_COOKIE,
		cookieAttrs,
		crumbCookieAttrs,
		sessionCookie,
		CRUMB_SESSION_MS,
		TICKET_MS,
		TRASH_MS,
		MAX_CRUMBS_PER_USER,
		MAX_BACKUP_BYTES,
		BACKUP_EXTENSION,
		tempFile,
		releaseTemp,
		backupCrumb,
		restoreCrumb,
		resetCrumb,
		importBackup,
		isRestoring,
		sha256,
		token,
		now,
		randomId,
		tx,
		q,
		isAdmin,
		publicUserId,
		sessionFor,
		manifestOf,
		accessFor,
		appJson,
		crumbJson,
		storesList,
		activeStore,
		storeForApp,
		saveStore,
		activateStore,
		deleteStore,
		storeJson,
		storePath,
		install,
		createCrumb,
		openApp,
		purgeCrumb,
		untrashCrumb,
		usage,
		uninstall,
		issueTicket,
		crumbVisitor,
		housekeeping,
		ensureCrumbSites,
		close() {
			clearInterval(timer);
			tailnet?.close();
			for (const t of deferred) clearTimeout(t);
			db.close();
			accounts.db.close();
		},
	};
}
