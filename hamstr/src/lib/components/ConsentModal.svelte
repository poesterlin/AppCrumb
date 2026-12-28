<script>
	// Before an app is added or updated: consent to new hosts on the internet and
	// devices, and where a new app runs.
	import Modal from "@hamstr/ui/components/Modal.svelte";
	import AppIcon from "@hamstr/ui/components/AppIcon.svelte";
	import DeviceConsent from "./DeviceConsent.svelte";
	import ModeChoice from "./ModeChoice.svelte";

	let { consent, busy = false, onallow, onclose } = $props();

	const hosts = $derived(consent.egress ?? []);
	const devices = $derived(consent.devices ?? []);
	const modes = $derived(consent.modes ?? []);
	const asks = $derived(hosts.length > 0 || devices.length > 0);
	const title = $derived(
		!asks
			? `Get ${consent.name}`
			: `${consent.name} ${hosts.length && devices.length ? "wants internet and device access" : devices.length ? "wants to use your microphone" : "wants internet access"}`,
	);
	// svelte-ignore state_referenced_locally
	let mode = $state(consent.modes?.[0]);
</script>

<Modal {title} sub="v{consent.version}" {onclose}>
	<div class="card-head gap-bottom">
		<AppIcon app={consent.app} />
		<p class="dim flush">{consent.app.summary}</p>
	</div>
	{#if hosts.length}
		<div class="callout">
			<strong>It will be able to connect to</strong>
			<ul class="perm-list">
				{#each hosts as host (host)}
					<li>{host}{consent.update && consent.added.includes(host) ? " (new)" : ""}</li>
				{/each}
			</ul>
		</div>
		<p class="dim small">Nothing else leaves this Hamstr. Each item made with it keeps its own data.</p>
	{/if}
	{#if devices.length}
		<DeviceConsent {consent} />
	{/if}
	{#if modes.length}
		<ModeChoice bind:mode {modes} disabled={busy} />
		<p class="dim small">You can change this later from the app's menu.</p>
	{/if}
	<div class="sheet-foot">
		<button type="button" class="button ghost" onclick={onclose}>Cancel</button>
		<button type="button" class="button" disabled={busy} onclick={() => onallow(mode)}>
			{#if busy}<span class="spinner"></span> Working…{:else}{asks ? `Allow and ${consent.update ? "update" : "get"}` : "Get"}{/if}
		</button>
	</div>
</Modal>
