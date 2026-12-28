// Getting and updating apps from the store, shared by the store pages. "Get"
// goes straight through, unless there is something to decide: hosts on the
// internet or devices the app did not have before need the admin's consent, and
// with a second node (extra secure) the admin picks where a new app runs.
import { api } from "./api.ts";
import { toast } from "./ui.svelte.ts";

export const latestRelease = (detail) => (detail?.releases ?? []).find((r) => r.status === "published") ?? null;

/** Hosts in `release` that the installed version (if any) could not reach. */
export function newHosts(release, installed) {
	const before = installed?.egress ?? [];
	return (release?.manifest?.egress ?? []).filter((h) => !before.includes(h));
}

/** Devices (microphone, ...) in `release` that the installed version (if any) did not have. */
export function newDevices(release, installed) {
	const before = installed?.devices ?? [];
	return (release?.manifest?.devices ?? []).filter((d) => !before.includes(d));
}

export const DEVICE_LABEL = { microphone: "Microphone" };

/** What people see for where an app runs. */
export const MODE_LABEL = { normal: "Normal", isolated: "Extra secure" };

/** Browsers only hand out the microphone on https (and localhost). */
export const secureHere = () => typeof window === "undefined" || window.isSecureContext;

/** What the install dialog has to ask, or null when nothing needs asking. `modes`
 *  are where a new app can run here, the default first. */
export function questions({ release, app, installed, update, modes }) {
	const added = newHosts(release, installed);
	const addedDevices = newDevices(release, installed);
	const choose = installed || modes.length < 2 ? [] : modes;
	if (!added.length && !addedDevices.length && !choose.length) return null;
	// The hosts and devices are listed only when some are new.
	const list = added.length || addedDevices.length;
	return {
		release,
		update,
		app,
		name: app.name,
		version: release.version,
		egress: list ? (release.manifest?.egress ?? []) : [],
		added,
		devices: list ? (release.manifest?.devices ?? []) : [],
		addedDevices,
		modes: choose,
	};
}

/** `id` is the store's <publisher>/<app>; `mode` only counts for a new app. */
export async function install({ id, version, name, update = false, allowEgress = false, mode = undefined }) {
	const result = await api("/api/apps", { method: "POST", body: { id, version, allowEgress, mode } });
	const failed = result.failedCrumbs?.length ?? 0;
	toast(
		failed ? `${name} updated, but ${failed} of its items failed to move` : update ? `${name} is now v${version}` : `${name} is on your Home`,
		failed > 0,
	);
	return result;
}
