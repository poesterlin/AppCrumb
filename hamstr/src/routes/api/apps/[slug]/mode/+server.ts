import { guard, json, readJson, requireAdmin } from "#lib/server/http.ts";

/** Where the app runs: { mode: "normal" | "isolated" }. Moves its items along; ones
 *  that could not be moved keep working where they are and are listed as failed. */
export const POST = guard(async (event) => {
	const c = event.locals.core;
	const me = requireAdmin(event, "change where apps run");
	const { mode } = await readJson(event.request);
	if (typeof mode !== "string") return json(c, 400, { error: "say which mode: normal or isolated" });
	const { moved, failed } = await c.moveApp(event.params.slug, mode);
	const app = c.q.app.get(event.params.slug);
	c.accounts.audit(me.id, "app.mode", app.slug, { mode, moved, failed: failed.length });
	return json(c, 200, { app: c.appJson(app), moved, failed });
});
