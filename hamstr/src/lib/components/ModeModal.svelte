<script>
	// The shell's "Where it runs" dialog: any page calls askMode(app). It moves an
	// app, with all of its items, between the normal and the isolated node.
	import { invalidateAll } from "$app/navigation";
	import { page } from "$app/state";
	import { api } from "#lib/client/api.ts";
	import { modeState, oops, toast } from "#lib/client/ui.svelte.ts";
	import { plural } from "@hamstr/ui/format.ts";
	import Modal from "@hamstr/ui/components/Modal.svelte";
	import AppIcon from "@hamstr/ui/components/AppIcon.svelte";
	import ModeChoice from "./ModeChoice.svelte";
	import ModeNotes from "./ModeNotes.svelte";

	const app = $derived(modeState.app);

	let mode = $state("normal");
	let items = $state(null);
	let busy = $state(false);

	$effect(() => {
		if (!app) return;
		mode = app.mode;
		items = null;
		busy = false;
		const slug = app.slug;
		api(`/api/apps/${slug}`)
			.then((res) => {
				if (modeState.app?.slug === slug) items = res.usage.items;
			})
			.catch(oops);
	});

	// The same mode again finishes a move that left items behind.
	const retry = $derived(app && mode === app.mode && app.unmoved > 0);
	const pending = $derived(app && (mode !== app.mode || retry));

	function close() {
		if (!busy) modeState.app = null;
	}

	async function move() {
		const { slug, name } = app;
		busy = true;
		try {
			const { failed } = await api(`/api/apps/${slug}/mode`, { method: "POST", body: { mode } });
			toast(failed.length ? `${name} now runs ${mode}, but ${plural(failed.length, "item")} could not be moved and stayed where they were` : `${name} now runs ${mode}`, failed.length > 0);
			busy = false;
			modeState.app = null;
			// An open item reloads: its frame may show the notice from during the move.
			if (page.url.pathname.startsWith("/c/")) location.reload();
			else await invalidateAll();
		} catch (err) {
			busy = false;
			oops(err);
		}
	}
</script>

{#if app}
	<Modal title="Where {app.name} runs" onclose={close}>
		<div class="card-head gap-bottom">
			<AppIcon {app} />
			<p class="dim flush">Isolated apps share a separate process and storage, so one that breaks out of its sandbox can't read your normal apps' data. It could still reach the other isolated apps.</p>
		</div>
		<ModeChoice bind:mode modes={["isolated", "normal"]} disabled={busy} legend="Mode" />
		<ModeNotes {app} {items} {retry} {pending} />
		<div class="sheet-foot">
			<button type="button" class="button ghost" onclick={close} disabled={busy}>Cancel</button>
			<button type="button" class="button" disabled={!pending || busy} onclick={move}>
				{#if busy}<span class="spinner"></span> Moving…{:else if retry}Try again{:else}Move{/if}
			</button>
		</div>
	</Modal>
{/if}
