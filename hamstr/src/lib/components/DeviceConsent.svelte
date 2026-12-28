<script>
	// The devices an app may ask for, in the dialog before it is added or updated.
	import { DEVICE_LABEL, secureHere } from "#lib/client/install.ts";

	let { consent } = $props();
</script>

<div class="callout">
	<strong>It will be able to ask to use your</strong>
	<ul class="perm-list">
		{#each consent.devices as d (d)}
			<li>{DEVICE_LABEL[d] ?? d}{consent.update && consent.addedDevices.includes(d) ? " (new)" : ""}</li>
		{/each}
	</ul>
</div>
<p class="dim small">Your browser still asks you each time before anything is recorded. The app only listens while you use it, and sound is not saved or sent anywhere unless the app also has internet access.</p>
{#if !secureHere()}
	<div class="callout warn">
		<strong>Your browser will block this on this address</strong>
		<p class="small flush">Browsers only allow the microphone on secure (https) addresses. You are on a plain http address, so the app can be added but won't be able to listen. Open Hamstr over https (for example through a Tailscale or Cloudflare link, or a reverse proxy with a certificate) and it will work.</p>
	</div>
{/if}
