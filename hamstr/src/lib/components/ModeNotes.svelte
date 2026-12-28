<script>
	// What to know before moving an app, under the choice in ModeModal.
	import { page } from "$app/state";
	import { MODE_LABEL } from "#lib/client/install.ts";
	import { plural } from "@hamstr/ui/format.ts";

	let { app, items, retry, pending } = $props();
</script>

{#if page.data.isolationGap}
	<div class="callout">
		<strong>Extra secure is weaker on this system.</strong>
		{page.data.isolationGap === "user"
			? "Both run as the same user here, so an app that breaks out could still read everything."
			: "Its Linux kernel can't keep the two apart on the network, so an app that breaks out could still get to the normal apps that way."}
	</div>
{/if}
{#if retry}
	<div class="callout warn">{plural(app.unmoved, "item")} could not be moved before. They work, but still run in {MODE_LABEL[app.mode === "isolated" ? "normal" : "isolated"]} mode.</div>
{/if}
{#if pending && items}
	<p class="dim small">{plural(items, "item")} will move with all data, everyone's and the trash included. Each one is unavailable while it is copied; nothing is deleted until its copy is complete.</p>
{/if}
