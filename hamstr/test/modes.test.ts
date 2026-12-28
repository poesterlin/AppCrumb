// Normal and isolated apps: which of two mock celld nodes gets what, and moving
// an app between them without losing anything on the way.
// Run: npm test --prefix hamstr
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createStore } from "../../store/server.ts";
import { bundle, call, manifest } from "../../store/test/helpers.ts";
import { createNodes } from "../lib/nodes.ts";
import { createHamstr } from "../server.ts";
import { Browser, mockCelld, mockIdp } from "./helpers.ts";

const SHELL = "hamstr.test";
const dir = mkdtempSync(join(tmpdir(), "hamstr-modes-"));
const crumbHost = (id: string) => `crumb-${id}.crumbs.test`;
let idp, normal, isolated, store, storeBase, token, hamstr, port, ada, bob;

async function publish(over, version: string) {
	const m = manifest(over);
	const created = await call(storeBase, `/api/v1/apps/pub/${m.slug}/releases`, { method: "POST", token, json: { manifest: m } });
	assert.equal(created.status, 201, created.text);
	const up = await call(storeBase, created.body.upload.url, { method: "PUT", token, body: await bundle({ version, files: { "index.html": version } }), headers: { "content-type": "application/gzip" } });
	assert.equal(up.status, 201, up.text);
}
const settings = (second = true) => ({
	dataDir: join(dir, "hamstr"),
	shellHost: SHELL,
	crumbDomain: "crumbs.test",
	scheme: "http",
	store: storeBase,
	celldApi: normal.api,
	adminToken: normal.adminToken,
	proxyToken: normal.proxyToken,
	...(second && { isolated: { api: isolated.api, adminToken: isolated.adminToken, proxyToken: isolated.proxyToken } }),
	secret: "test-secret",
	oidc: { issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret },
	logging: false,
});
async function boot(second = true) {
	await hamstr?.close();
	hamstr = createHamstr(settings(second));
	port = (await hamstr.listen(0, "127.0.0.1")).port;
	for (const b of [ada, bob]) if (b) b.port = port;
}
async function signIn(user) {
	const b = new Browser(port);
	idp.nextUser = user;
	const start = await b.request("GET", `/auth/login/${hamstr.core.seededProvider}`, { host: SHELL });
	const cb = new URL((await fetch(start.headers.location, { redirect: "manual" })).headers.get("location"));
	await b.request("GET", cb.pathname + cb.search, { host: SHELL });
	return b;
}
const api = (b, method: string, path: string, json?: unknown) => b.request(method, path, { host: SHELL, headers: { origin: `http://${SHELL}` }, ...(json !== undefined && { json }) });
const move = (slug: string, mode: unknown, b = ada) => api(b, "POST", `/api/apps/${slug}/mode`, { mode });
const install = (slug: string, mode?: string) => api(ada, "POST", "/api/apps", { id: `pub/${slug}`, mode });
async function item(b, slug: string, title: string, data?: string) {
	const r = await api(b, "POST", "/api/crumbs", { slug, title });
	assert.equal(r.status, 201, r.text);
	const { id } = r.json.crumb;
	if (data !== undefined) nodeOf(id).data.set(crumbHost(id), data);
	return id;
}
const row = (id: string) => hamstr.core.q.crumb.get(id);
const nodeOf = (id: string) => (row(id).node === "isolated" ? isolated : normal);
const schema = () => Number(hamstr.core.db.prepare("PRAGMA user_version").get().user_version);
async function visit(b, id: string, path = "/") {
	const opened = await api(b, "POST", `/api/crumbs/${id}/open`, { path: "/" });
	assert.equal(opened.status, 200, opened.text);
	const url = new URL(opened.json.url);
	await b.request("GET", url.pathname + url.search, { host: url.hostname });
	return b.request("GET", path, { host: crumbHost(id) });
}
/** Holds the first call to `node` that matches until `release()`. */
function hold(node, match: (path: string, query: Record<string, string>) => boolean) {
	const open = Promise.withResolvers<void>();
	const arrived = Promise.withResolvers<void>();
	node.gate = (path, query) => {
		if (!match(path, query)) return undefined;
		node.gate = null;
		arrived.resolve();
		return open.promise;
	};
	return { arrived: arrived.promise, release: () => open.resolve() };
}

before(async () => {
	idp = await mockIdp();
	normal = await mockCelld({ adminToken: "admin-normal", proxyToken: "proxy-normal" });
	isolated = await mockCelld({ adminToken: "admin-isolated", proxyToken: "proxy-isolated" });
	store = createStore({ dataDir: join(dir, "store"), rateLimit: false, logging: false });
	storeBase = `http://127.0.0.1:${(await store.listen(0, "127.0.0.1")).port}`;
	token = (await call(storeBase, "/api/v1/publishers", { method: "POST", json: { name: "pub", password: "correct horse battery", acceptPolicy: true } })).body.token;
	await publish({ slug: "notes", name: "Notes" }, "aaaaaaaaaaaa");
	await publish({ slug: "fetcher", name: "Fetcher", egress: ["api.example.com"] }, "bbbbbbbbbbbb");
	await publish({ slug: "gone", name: "Gone" }, "cccccccccccc");
	// An install from before there was a second node.
	await boot(false);
	ada = await signIn({ sub: "u-ada", email: "ada@example.com", name: "Ada" });
	hamstr.core.accounts.setProvider("test", hamstr.core.seededProvider, { autoApprove: true });
	bob = await signIn({ sub: "u-bob", email: "bob@example.com", name: "Bob" });
});
after(async () => {
	await hamstr.close();
	await Promise.all([store.close(), normal.close(), isolated.close(), idp.close()]);
	rmSync(dir, { recursive: true, force: true });
});

describe("normal and isolated apps", () => {
	let first: string;

	it("knows only normal apps without a second node", async () => {
		assert.equal((await install("notes", "isolated")).status, 409);
		assert.equal((await install("notes", "sideways")).status, 400);
		const r = await install("notes");
		assert.equal(r.status, 200, r.text);
		assert.deepEqual([r.json.app.mode, r.json.app.modes], ["normal", ["normal"]]);
		assert.equal((await move("notes", "isolated")).status, 409);
		first = await item(ada, "notes", "First", "from before");
		assert.equal(schema(), 2);
	});

	it("keeps every app normal when the second node appears, unless the admin picks isolated", async () => {
		await boot();
		assert.equal((await api(ada, "GET", "/api/apps/notes")).json.app.mode, "normal");
		assert.equal((await visit(ada, first)).json.headers["x-celld-proxy-token"], "proxy-normal");
		const before = normal.calls.length;
		const r = await api(ada, "POST", "/api/apps", { id: "pub/fetcher", allowEgress: true, mode: "isolated" });
		assert.equal(r.status, 200, r.text);
		assert.equal(r.json.app.mode, "isolated");
		const id = await item(bob, "fetcher", "Feeds");
		assert.equal(normal.calls.length, before, "the normal node never hears of it");
		assert.ok(isolated.sites.has(crumbHost(id)));
		assert.deepEqual(JSON.parse(isolated.calls.findLast((c) => c.path === "/egress" && c.method === "PUT").body), ["api.example.com"]);
		const page = await visit(bob, id);
		assert.equal(page.json.headers["x-celld-proxy-token"], "proxy-isolated");
		// Every node only ever sees its own keys (a wrong one gets a 401 or 404 from the mock).
		const plain = (await install("gone")).json.app;
		assert.deepEqual([plain.mode, plain.modes], ["normal", ["normal", "isolated"]], "normal unless the admin picks otherwise");
		await api(ada, "DELETE", "/api/apps/gone");
	});

	it("moves an app with everyone's items, the trash included", async () => {
		const bobs = await item(bob, "notes", "Bob's", "bob's data");
		const trashed = await item(bob, "notes", "Old", "trashed data");
		await api(bob, "POST", `/api/crumbs/${trashed}/trash`, {});
		assert.equal((await move("notes", "isolated", bob)).status, 403, "admins only");
		assert.equal((await ada.request("POST", "/api/apps/notes/mode", { host: SHELL, headers: { origin: "http://evil.test" }, json: { mode: "isolated" } })).status, 403);
		assert.equal((await move("notes", 7)).status, 400);
		assert.equal((await move("nothing", "isolated")).status, 404);
		const r = await move("notes", "isolated");
		assert.equal(r.status, 200, r.text);
		assert.deepEqual([r.json.moved, r.json.failed, r.json.app.mode, r.json.app.unmoved], [3, [], "isolated", 0]);
		for (const [id, data] of [[first, "from before"], [bobs, "bob's data"], [trashed, "trashed data"]]) {
			assert.equal(isolated.data.get(crumbHost(id)), data);
			assert.equal(normal.sites.has(crumbHost(id)), false, "the old copy is gone");
		}
		// The open session carries on, on the other node.
		assert.equal((await ada.request("GET", "/", { host: crumbHost(first) })).json.headers["x-celld-proxy-token"], "proxy-isolated");
		assert.equal((await move("notes", "isolated")).json.moved, 0, "nothing left to do");
		// Backups, resets and deletes go to where the item is.
		assert.match((await bob.request("GET", `/api/crumbs/${bobs}/backup`, { host: SHELL })).text, /bob's data/);
		assert.equal((await api(bob, "POST", `/api/crumbs/${bobs}/reset`, { confirm: bobs })).status, 200);
		assert.equal(isolated.data.has(crumbHost(bobs)), false);
		assert.equal((await api(bob, "DELETE", `/api/crumbs/${trashed}`)).status, 200);
		assert.equal(isolated.sites.has(crumbHost(trashed)), false);
	});

	it("updates an app where it runs", async () => {
		await publish({ slug: "notes", name: "Notes", version: "1.1.0" }, "a11111111111");
		const before = normal.calls.length;
		const r = await install("notes", "normal");
		assert.equal(r.status, 200, r.text);
		assert.equal(r.json.app.mode, "isolated", "an update does not move it");
		assert.equal(isolated.sites.get(crumbHost(first)), "a11111111111");
		assert.equal(normal.calls.length, before);
	});

	it("refuses to start an older build only while something is isolated", async () => {
		assert.equal(schema(), 3);
		assert.equal((await move("notes", "normal")).status, 200);
		assert.equal(schema(), 3, "Fetcher is still isolated");
		assert.equal((await api(ada, "DELETE", "/api/apps/fetcher?items=delete")).status, 200);
		assert.equal(schema(), 2);
		await boot();
		assert.equal(schema(), 2);
	});

	it("leaves an item where it is, whole, when moving it fails, and finishes later", async () => {
		const second = await item(ada, "notes", "Second", "second data");
		isolated.failRestore = crumbHost(first);
		const r = await move("notes", "isolated");
		assert.equal(r.status, 200, r.text);
		assert.deepEqual([r.json.moved, r.json.failed.map((f) => f.id), r.json.app.unmoved], [2, [first], 1]);
		assert.equal(normal.data.get(crumbHost(first)), "from before");
		assert.equal((await visit(ada, first)).json.headers["x-celld-proxy-token"], "proxy-normal", "it works from the old node");
		assert.equal((await visit(ada, second)).json.headers["x-celld-proxy-token"], "proxy-isolated");
		assert.equal(isolated.sites.has(crumbHost(first)), false, "the broken copy is gone");
		// An update reaches items on both nodes.
		await publish({ slug: "notes", name: "Notes", version: "1.2.0" }, "a22222222222");
		assert.deepEqual((await install("notes")).json.failedCrumbs, []);
		assert.equal(normal.sites.get(crumbHost(first)), "a22222222222");
		assert.equal(isolated.sites.get(crumbHost(second)), "a22222222222");
		// The next start finishes it.
		await boot();
		await hamstr.core.resumeMoves();
		assert.equal(isolated.data.get(crumbHost(first)), "from before");
		assert.equal(normal.sites.has(crumbHost(first)), false);
		assert.equal((await api(ada, "GET", "/api/apps/notes")).json.app.unmoved, 0);
	});

	it("changes nothing when the code can't be had or does not start", async () => {
		isolated.failCheck = normal.failCheck = true;
		const r = await move("notes", "normal");
		normal.failCheck = isolated.failCheck = false;
		assert.ok(r.status >= 400, r.text);
		assert.equal((await api(ada, "GET", "/api/apps/notes")).json.app.mode, "isolated");
		hamstr.core.db.prepare("UPDATE apps SET bundle_sha = 'x' WHERE slug = 'notes'").run();
		const other = await move("notes", "normal");
		assert.equal(other.status, 502, other.text);
		assert.match(other.json.error, /nothing was moved/);
		assert.equal(row(first).node, "isolated");
		await install("notes");
	});

	it("cleans up an old copy later when its node was down", async () => {
		isolated.failDelete = crumbHost(first);
		assert.equal((await move("notes", "normal")).status, 200);
		assert.ok(isolated.sites.has(crumbHost(first)), "the node did not delete it");
		await hamstr.core.housekeeping();
		assert.equal(isolated.sites.has(crumbHost(first)), false);
		assert.equal(normal.data.get(crumbHost(first)), "from before", "the live copy is untouched");
		assert.equal(hamstr.core.db.prepare("SELECT COUNT(*) AS n FROM stale_copies").get().n, 0);
	});

	it("holds an item's traffic while it moves, and waits for what is running", async () => {
		await visit(ada, first);
		const write = ada.request("GET", "/slow", { host: crumbHost(first) });
		await new Promise((r) => setTimeout(r, 100));
		const moving = move("notes", "isolated");
		assert.equal((await write).text, "slow", "a running request finishes first");
		const gate = hold(isolated, (path, q) => path === "/restore" && q.host === crumbHost(first));
		await gate.arrived;
		assert.equal((await ada.request("GET", "/", { host: crumbHost(first) })).status, 503);
		assert.equal((await move("notes", "normal")).status, 409, "one move at a time");
		assert.equal((await install("notes")).status, 409);
		assert.equal((await api(ada, "DELETE", "/api/apps/notes?items=delete")).status, 409);
		gate.release();
		assert.equal((await moving).status, 200);
		assert.equal((await ada.request("GET", "/", { host: crumbHost(first) })).status, 200);
	});

	it("makes an item on the new node when its app moves meanwhile", async () => {
		const gate = hold(isolated, (path, q) => path === "/activate" && !q.host.includes("probe"));
		const making = api(ada, "POST", "/api/crumbs", { slug: "notes", title: "Racing" });
		await gate.arrived;
		assert.equal((await move("notes", "normal")).status, 200);
		gate.release();
		const { id } = (await making).json.crumb;
		assert.equal(row(id).node, "normal");
		assert.ok(normal.sites.has(crumbHost(id)));
		assert.equal(isolated.sites.has(crumbHost(id)), false);
	});

	it("says so when the second node is switched off, and keeps the data", async () => {
		assert.equal((await move("notes", "isolated")).status, 200);
		await boot(false);
		const app = (await api(ada, "GET", "/api/apps/notes")).json.app;
		assert.deepEqual([app.mode, app.modes], ["isolated", ["normal"]]);
		const page = await visit(ada, first);
		assert.equal(page.status, 503);
		assert.match(page.text, /switched off/);
		assert.equal((await api(ada, "DELETE", "/api/apps/notes?items=delete")).status, 502, "nothing is forgotten");
		await boot();
		assert.equal((await visit(ada, first)).status, 200);
		assert.equal(isolated.data.get(crumbHost(first)), "from before");
	});

	it("insists on separate keys for the second node", () => {
		const one = { api: normal.api, adminToken: normal.adminToken, proxyToken: normal.proxyToken };
		const bad = (over) => () => createNodes({ normal: one, isolated: { api: isolated.api, adminToken: "a", proxyToken: "b", ...over }, adminHost: "admin.internal", tmpDir: dir });
		assert.ok(bad({})().isolated);
		assert.throws(bad({ adminToken: normal.adminToken }), /tokens of its own/);
		assert.throws(bad({ proxyToken: "" }), /required/);
		assert.throws(bad({ api: normal.api }), /another node/);
	});
});
