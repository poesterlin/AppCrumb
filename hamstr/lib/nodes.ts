// Where apps run. People see the modes as "Normal" and "Extra secure"; here the
// second is called isolated, after what it does. There is always the normal celld node; a second, isolated one
// is optional: a process of its own, with its own storage, keys and tokens. An
// app that breaks out of its isolate there finds none of the normal node's data.
// The apps on one node share it, so the isolated apps are not walled off from
// each other by more than celld's isolates.
import { createCelld } from "./celld.ts";

export type Mode = "normal" | "isolated";
export const MODES: Mode[] = ["normal", "isolated"];

export interface NodeSettings {
	/** Admin API. */
	api: string;
	/** Where crumb requests go; the same address unless they are split. */
	sites?: string;
	adminToken: string;
	proxyToken: string;
}

export interface CelldNode {
	mode: Mode;
	celld: ReturnType<typeof createCelld>;
	sites: URL;
	proxyToken: string;
}

export function createNodes({ normal, isolated, adminHost, tmpDir }: { normal: NodeSettings; isolated: NodeSettings | null; adminHost: string; tmpDir: string }) {
	const make = (mode: Mode, s: NodeSettings): CelldNode => ({
		mode,
		celld: createCelld({ api: s.api, adminHost, adminToken: s.adminToken, tmpDir }),
		sites: new URL(s.sites || s.api),
		proxyToken: s.proxyToken,
	});
	if (isolated) {
		if (!isolated.adminToken || !isolated.proxyToken) throw new Error("ISOLATED_ADMIN_TOKEN and ISOLATED_PROXY_TOKEN are required with CELLD_ISOLATED_API");
		// With shared keys the second node would only look separate.
		if (isolated.adminToken === normal.adminToken || isolated.proxyToken === normal.proxyToken) throw new Error("the isolated node needs tokens of its own, not ADMIN_TOKEN or PROXY_TOKEN");
		if (new URL(isolated.api).host === new URL(normal.api).host) throw new Error("CELLD_ISOLATED_API must be another node than CELLD_ADMIN_API");
	}
	return { normal: make("normal", normal), isolated: isolated ? make("isolated", isolated) : null };
}

/** The requests each crumb has running, so a move can wait for them: a write that
 *  finishes after its data was copied would be lost. */
export function createInflight() {
	const running = new Map<string, Set<() => void>>();
	return {
		/** `abort` ends the request; call the returned function when it is over. */
		track(id: string, abort: () => void): () => void {
			const set = running.get(id) ?? new Set();
			running.set(id, set.add(abort));
			return () => {
				set.delete(abort);
				if (!set.size && running.get(id) === set) running.delete(id);
			};
		},
		/** Resolves once nothing runs for `id`; what still does after `ms` is cut off. */
		async settle(id: string, ms: number): Promise<void> {
			const until = Date.now() + ms;
			while (running.has(id) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
			const left = running.get(id);
			if (!left) return;
			for (const abort of [...left]) abort();
			// The node may still be finishing what the request started.
			await new Promise((r) => setTimeout(r, 1000));
		},
	};
}
