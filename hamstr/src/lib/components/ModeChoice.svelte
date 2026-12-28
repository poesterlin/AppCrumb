<script>
	// Where an app runs: isolated from the normal apps, or together with them.
	let { mode = $bindable(), modes, disabled = false, legend = "Where it runs" } = $props();

	const TEXT = {
		isolated: { title: "Isolated", text: "In a separate process with its own storage, away from your normal apps. For apps you don't fully trust." },
		normal: { title: "Normal", text: "Together with your other normal apps. For apps you trust." },
	};
	const id = $props.id();
</script>

<fieldset class="mode-choice" {disabled}>
	<legend>{legend}</legend>
	<div class="choices">
		{#each modes as value, i (value)}
			<label class="choice">
				<input type="radio" name="mode-{id}" {value} bind:group={mode} />
				<span>
					<strong>{TEXT[value].title}</strong>
					{#if i === 0 && value === "isolated"}<span class="dim small">· recommended</span>{/if}
					<span class="dim small mode-text">{TEXT[value].text}</span>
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
