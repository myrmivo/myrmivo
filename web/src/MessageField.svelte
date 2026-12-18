<script lang="ts">
  import { tick } from 'svelte'
  import type { Roster } from './directory'
  let {
    body = $bindable(),
    roster,
    sending,
    inThread,
  }: { body: string; roster: Roster; sending: boolean; inThread: boolean } = $props()
  let field: HTMLTextAreaElement
  let start = $state(-1),
    end = $state(0),
    index = $state(0)
  const query = $derived(body.slice(start + 1, end).toLowerCase())
  const options = $derived.by(() => {
    if (start < 0 || body[start] !== '@') return []
    const matches = roster
      .filter((a) => !a.archived && a.search.includes(query))
      .sort((a, b) => Number(b.name.startsWith(query)) - Number(a.name.startsWith(query)))
      .slice(0, 7)
    const result = matches.map((a) => ({
      name: a.name,
      label: [a.title, a.state].filter(Boolean).join(' · '),
    }))
    if ('team'.startsWith(query)) result.push({ name: 'team', label: 'Everyone online' })
    return result
  })
  function detect() {
    const pos = field.selectionStart
    const match = field.value.slice(0, pos).match(/(?:^|\s)@([\p{L}\p{N}_-]*)$/u)
    start = match && pos === field.selectionEnd ? pos - match[1].length - 1 : -1
    end = pos
    index = 0
  }
  async function choose(name: string) {
    const rest = body.slice(end).replace(/^[\p{L}\p{N}_-]*/u, '')
    const prefix = body.slice(0, start) + '@' + name + (/^\s/.test(rest) ? '' : ' ')
    body = prefix + rest
    start = -1
    await tick()
    field.focus()
    field.setSelectionRange(prefix.length, prefix.length)
  }
  async function key(event: KeyboardEvent) {
    if (event.isComposing || !options.length) return
    if (event.key === 'Escape') {
      start = -1
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && options[index]) {
      event.preventDefault()
      await choose(options[index].name)
      return
    }
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    index = (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
    await tick()
    document.getElementById('recipient-' + index)?.scrollIntoView({ block: 'nearest' })
  }
</script>

<div class="field">
  {#if options.length}
    <div class="suggestions" role="listbox" id="recipients" aria-label="Mention suggestions">
      {#each options as option, i (option.name)}
        <button
          type="button"
          tabindex="-1"
          role="option"
          id={'recipient-' + i}
          aria-selected={index === i}
          onmousedown={(e) => e.preventDefault()}
          onclick={() => choose(option.name)}
        >
          @{option.name}<small>{option.label}</small>
        </button>
      {/each}
    </div>
  {/if}
  <textarea
    bind:this={field}
    aria-label="Message"
    aria-autocomplete="list"
    aria-controls={options.length ? 'recipients' : undefined}
    aria-activedescendant={options[index] ? 'recipient-' + index : undefined}
    rows="2"
    bind:value={body}
    disabled={sending}
    placeholder={inThread ? 'Reply in thread' : 'Message #general'}
    oninput={detect}
    onclick={detect}
    onblur={() => (start = -1)}
    onkeydown={key}
    onkeyup={(event) => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) detect()
    }}></textarea>
</div>

<style>
  .field {
    flex: 1;
    min-width: 0;
    position: relative;
  }
  textarea {
    width: 100%;
    display: block;
  }
  .suggestions {
    position: absolute;
    bottom: calc(100% + 15px);
    left: -10px;
    width: calc(100% + 20px);
    z-index: 3;
    max-height: min(34dvh, 310px);
    overflow: auto;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 12px;
    box-shadow: 0 6px 24px #0002;
  }
  .suggestions button {
    display: block;
    text-align: left;
    width: 100%;
    padding: 8px 12px;
    overflow-wrap: anywhere;
    color: var(--text);
  }
  .suggestions small {
    display: block;
  }
  .suggestions button[aria-selected='true'],
  .suggestions button:hover {
    background: var(--side);
    box-shadow: inset 3px 0 var(--orange);
  }
</style>
