// Which node an app and each of its crumbs is on, and moving them.
//
// apps.node says where an app's new crumbs are made, crumbs.node where a crumb's
// data is. A move switches the app first and then its crumbs one at a time, each
// in one step after its copy is complete. So whatever interrupts a move, every
// crumb works from where it is; the rest is moved at the next start, or when the
// admin tries again.
import { rmSync } from "node:fs";
import { downloadBundle } from "../../../lib/celld.ts";
import { MODES, type CelldNode, type Mode, type createInflight, type createNodes } from "../../../lib/nodes.ts";

/** How long a move waits for a crumb's running requests before it cuts them off. */
const SETTLE_MS = 10_000;

/** The columns and the bookkeeping of what is on the isolated node. `newest` is
 *  the schema an older build must refuse: it knows one node only, and would show
 *  isolated crumbs as empty or missing. Without any, the database stays as an
 *  older build expects it, so going back a version works. */
export function createPlacement(db: any, newest: number) {
	for (const table of ["apps", "crumbs"]) {
		if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'node'`).get()) db.exec(`ALTER TABLE ${table} ADD COLUMN node TEXT NOT NULL DEFAULT 'normal'`);
	}
	// Copies on a node the crumb is not on (any more): deleted when possible.
	db.exec("CREATE TABLE IF NOT EXISTS stale_copies (crumb_id TEXT NOT NULL, node TEXT NOT NULL, PRIMARY KEY (crumb_id, node))");
	const version = () => Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
	const saved = () => Number(db.prepare("SELECT value FROM settings WHERE key = 'schema_base'").get()?.value ?? 0);
	/** The schema apart from the isolated node. */
	const base = () => (version() === newest ? saved() : version());
	/** Call in the transaction that changed an app's or a crumb's node. */
	function mark(): void {
		const isolated = Boolean(db.prepare("SELECT 1 FROM apps WHERE node = 'isolated' UNION ALL SELECT 1 FROM crumbs WHERE node = 'isolated' LIMIT 1").get());
		if (isolated === (version() === newest)) return;
		if (isolated) db.prepare("INSERT INTO settings (key, value) VALUES ('schema_base', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(version()));
		db.exec(`PRAGMA user_version = ${isolated ? newest : saved()}`);
	}
	function setBase(value: number): void {
		if (version() === newest) db.prepare("UPDATE settings SET value = ? WHERE key = 'schema_base'").run(String(value));
		else db.exec(`PRAGMA user_version = ${value}`);
	}
	return { base, setBase, mark };
}

export interface MovesDeps {
	db: any;
	tx: <T>(fn: () => T) => T;
	q: any;
	nodes: ReturnType<typeof createNodes>;
	inflight: ReturnType<typeof createInflight>;
	placement: ReturnType<typeof createPlacement>;
	/** Crumbs the proxy holds the traffic of. */
	held: Set<string>;
	/** Apps being installed, updated or moved. */
	busyApps: Set<string>;
	crumbHost: (id: string) => string;
	probeHost: () => string;
	egressOf: (app: any) => string[];
	storeForApp: (app: any) => { url: string } | null | undefined;
	storeIdOf: (app: any) => Promise<string | null>;
	tempFile: (kind: string) => string;
	releaseTemp: (file: string) => void;
	tmpDir: string;
	HttpError: new (status: number, message: string) => Error;
}

export function createMoves(d: MovesDeps) {
	const { db, tx, q, nodes, held, crumbHost, HttpError } = d;
	const fallback: Mode = nodes.isolated ? "isolated" : "normal";

	/** The node an app or a crumb is on. */
	function nodeOf(row: { node?: string } | null | undefined): CelldNode {
		if ((row?.node ?? "normal") === "normal") return nodes.normal;
		if (nodes.isolated) return nodes.isolated;
		throw new HttpError(503, "this app runs isolated, and the node for isolated apps is switched off here");
	}
	/** The mode an install or a move asks for; without one, the default. */
	function wanted(mode: unknown): Mode {
		if (mode === undefined) return fallback;
		if (!MODES.includes(mode as Mode)) throw new HttpError(400, "the mode is normal or isolated");
		if (mode === "isolated" && !nodes.isolated) throw new HttpError(409, "this Hamstr has no node for isolated apps");
		return mode as Mode;
	}
	const elsewhere = (app: any): any[] => db.prepare("SELECT * FROM crumbs WHERE slug = ? AND node != ?").all(app.slug, app.node);

	/** What the UI needs to know about an app's mode. */
	const modeJson = (app: any) => ({
		mode: app.node as Mode,
		modes: nodes.isolated ? MODES : MODES.slice(0, 1),
		// Items a move has not brought along yet.
		unmoved: elsewhere(app).length,
	});

	/** Put an app's code on every node that needs it: its own, and those of crumbs
	 *  that are still elsewhere. Returns the code's version, the same everywhere. */
	async function upload(file: string, app: { slug: string; node: string }, egress: string[]): Promise<string> {
		const { version } = await nodeOf(app).celld.upload(file, { egress, probeHost: d.probeHost() });
		for (const node of new Set(elsewhere(app).map((c) => c.node))) {
			try {
				await nodeOf({ node }).celld.upload(file, { egress, probeHost: d.probeHost() });
			} catch (err) {
				// Those crumbs keep their code; the update reports them.
				console.error(`hamstr: putting ${app.slug} on the ${node} node failed`, err.message);
			}
		}
		return version;
	}

	const remember = db.prepare("INSERT OR IGNORE INTO stale_copies (crumb_id, node) VALUES (?, ?)");
	const forget = db.prepare("DELETE FROM stale_copies WHERE crumb_id = ? AND node = ?");
	/** Delete copies that a move left behind, now or (a node was down) later. */
	async function cleanStale(): Promise<void> {
		for (const row of db.prepare("SELECT * FROM stale_copies").all()) {
			if (held.has(row.crumb_id) || (row.node === "isolated" && !nodes.isolated)) continue;
			try {
				if (q.crumb.get(row.crumb_id)?.node !== row.node) await nodeOf(row).celld.deleteSite(crumbHost(row.crumb_id));
				forget.run(row.crumb_id, row.node);
			} catch (err) {
				console.error(`hamstr: deleting the old copy of crumb ${row.crumb_id} failed`, err.message);
			}
		}
	}

	/** Move one crumb with its data to the node its app is on. */
	async function moveCrumb(crumb: any, app: any): Promise<void> {
		if (held.has(crumb.id)) throw new HttpError(409, "this item is being restored or reset right now");
		const from = nodeOf(crumb);
		const to = nodeOf(app);
		const host = crumbHost(crumb.id);
		held.add(crumb.id);
		const file = d.tempFile("move");
		try {
			await d.inflight.settle(crumb.id, SETTLE_MS);
			await from.celld.dumpTo(host, file);
			// From here on the target may hold a copy nothing points at.
			remember.run(crumb.id, to.mode);
			await to.celld.deleteSite(host);
			await to.celld.deployCrumb(host, String(app.code_version), d.egressOf(app));
			const r = await to.celld.restoreFrom(host, file);
			if (r.status !== 200) throw new Error(String(r.json?.error ?? `status ${r.status}`));
			tx(() => {
				const { changes } = db.prepare("UPDATE crumbs SET node = ?, code_version = ? WHERE id = ?").run(to.mode, app.code_version, crumb.id);
				if (!Number(changes)) throw new Error("the item was deleted meanwhile");
				forget.run(crumb.id, to.mode);
				remember.run(crumb.id, from.mode);
				d.placement.mark();
			});
		} finally {
			d.releaseTemp(file);
			held.delete(crumb.id);
		}
	}

	/** Change an app's mode: its code, then every crumb of it (the trash too). */
	async function moveApp(slug: string, mode: unknown) {
		const node = wanted(mode);
		const found = q.app.get(slug);
		if (!found) throw new HttpError(404, "that app is not installed");
		if (d.busyApps.has(slug)) throw new HttpError(409, `${found.name} is being installed, updated or moved right now`);
		if (found.node === node && !elsewhere(found).length) return { moved: 0, failed: [] };
		d.busyApps.add(slug);
		try {
			await uploadFromStore(found, node);
			tx(() => {
				db.prepare("UPDATE apps SET node = ? WHERE slug = ?").run(node, slug);
				d.placement.mark();
			});
			const app = q.app.get(slug);
			if (!app) throw new HttpError(409, `${found.name} was uninstalled meanwhile`);
			const failed = [];
			let moved = 0;
			for (const crumb of elsewhere(app)) {
				try {
					await moveCrumb(crumb, app);
					moved++;
				} catch (err) {
					failed.push({ id: crumb.id, error: err.message });
					console.error(`hamstr: moving crumb ${crumb.id} to the ${node} node failed`, err.message);
				}
			}
			await cleanStale();
			return { moved, failed };
		} finally {
			d.busyApps.delete(slug);
		}
	}

	/** The installed version's code, from the store: what a node says its code is
	 *  would not be worth trusting on the other one. */
	async function uploadFromStore(app: any, mode: Mode): Promise<void> {
		const origin = d.storeForApp(app);
		const storeId = await d.storeIdOf(app);
		if (!origin || !storeId) throw new HttpError(503, `${app.name} is not in a store this Hamstr knows, so its code can't be fetched for the move`);
		let file;
		try {
			({ file } = await downloadBundle(origin.url, storeId, app.version, app.bundle_sha, d.tmpDir));
		} catch (err) {
			throw new HttpError(502, `could not get ${app.name} ${app.version} from the store, so nothing was moved (${err.message}); if there is a newer version, update first`);
		}
		try {
			const { version } = await nodeOf({ node: mode }).celld.upload(file, { egress: d.egressOf(app), probeHost: d.probeHost() });
			if (version !== app.code_version) throw new HttpError(502, `the store's ${app.name} ${app.version} is not the code that is installed; update it first`);
		} finally {
			rmSync(file, { force: true });
		}
	}

	/** Finish moves that a stop or a failure interrupted. */
	async function resume(): Promise<void> {
		for (const app of db.prepare("SELECT * FROM apps WHERE EXISTS (SELECT 1 FROM crumbs WHERE crumbs.slug = apps.slug AND crumbs.node != apps.node)").all()) {
			if (d.busyApps.has(app.slug) || !nodes.isolated) continue;
			await moveApp(app.slug, app.node).catch((err) => console.error(`hamstr: finishing the move of ${app.slug} failed`, err.message));
		}
		await cleanStale();
	}

	return { nodeOf, wanted, modeJson, upload, moveApp, cleanStale, resume };
}
