<script>
	// Where an app runs: together with the other normal apps, or extra secure.
	import { MODE_LABEL } from "#lib/client/install.ts";

	let { mode = $bindable(), modes, disabled = false, legend = "Where it runs" } = $props();

	const TEXT = {
		normal: "Together with your other apps. Right for most of them.",
		isolated: "In a separate process with its own storage, away from your normal apps. For apps you don't fully trust.",
	};
	const id = $props.id();
</script>

<fieldset class="mode-choice" {disabled}>
	<legend>{legend}</legend>
	<div class="choices">
		{#each modes as value (value)}
			<label class="choice">
				<input type="radio" name="mode-{id}" {value} bind:group={mode} />
				<span>
					<strong>{MODE_LABEL[value]}</strong>
					{#if value === "normal"}<span class="dim small">· recommended</span>{/if}
					<span class="dim small mode-text">{TEXT[value]}</span>
				</span>
			</label>
		{/each}
	</div>
</fieldset>

<style>
	.mode-choice { border: 0; padding: 0; margin: 0 0 14px; min-width: 0; }
	legend { font-weight: 560; font-size: 0.86rem; padding: 0; margin-bottom: 6px; }
	.mode-text { display: block; }
</style>
