<script lang="ts">
  import { onMount } from 'svelte'
  import { type Agent, type Roster, readNames, saveNames } from './directory'
  let {
    roster,
    pins,
    updatePins,
    edit,
    viewThreads,
  }: {
    roster: Roster
    pins: string[]
    updatePins: (names: string[]) => void
    edit: (agent: Agent) => void
    viewThreads: (name: string) => void
  } = $props()
  let filter = $state('Online'),
    query = $state(''),
    expanded = $state(''),
    closed = $state(readNames('myrmivo.collapsedProjects')),
    now = $state(Date.now())
  const term = $derived(query.trim().toLowerCase())
  const count = $derived(roster.filter((a) => a.online).length)
  const groups = $derived.by(() => {
    const map = new Map<string, Roster>()
    for (const a of roster) {
      if (
        term
          ? !a.search.includes(term)
          : filter !== 'All' &&
            (filter === 'Archived' ? !a.archived : a.archived || a.online !== (filter === 'Online'))
      )
        continue
      const key = a.pinned ? '' : a.project
      const rows = map.get(key) ?? []
      rows.push(a)
      map.set(key, rows)
    }
    return [...map].sort(([a], [b]) => a.localeCompare(b))
  })
  onMount(() => {
    const timer = setInterval(() => (now = Date.now()), 60000)
    return () => clearInterval(timer)
  })
  function age(ms: number) {
    const min = Math.floor(ms / 60000)
    return min < 1
      ? 'now'
      : min < 60
        ? min + 'm'
        : min < 1440
          ? Math.floor(min / 60) + 'h'
          : Math.floor(min / 1440) + 'd'
  }
  let catalog: HTMLDivElement
  let copied = $state('')
  let failed = $state('')
  async function copy(name: string) {
    copied = failed = ''
    try {
      await navigator.clipboard.writeText('@' + name)
      copied = name
    } catch {
      failed = name
    }
  }
  function toggleProject(group: string) {
    closed = toggle(closed, group)
    saveNames('myrmivo.collapsedProjects', closed)
  }
  function toggle(list: string[], name: string) {
    return list.includes(name) ? list.filter((n) => n !== name) : [...list, name]
  }
</script>

<div class="catalog" bind:this={catalog}>
  <h2>Agents <small>{count} online · {roster.length} total</small></h2>
  <input
    type="search"
    aria-label="Search all agents"
    placeholder="Search name, @handle, project"
    oninput={() => catalog.parentElement?.scrollTo(0, 0)}
    bind:value={query}
  />
  <nav aria-label="Agent status">
    {#each ['All', 'Online', 'Offline', 'Archived'] as label}
      <button
        aria-pressed={!term && filter === label}
        onclick={() => {
          catalog.parentElement?.scrollTo(0, 0)
          filter = label
          query = ''
          expanded = ''
        }}
      >
        {label}
      </button>
    {/each}
  </nav>
</div>
{#if term}<small>Searching all agents</small>{/if}
{#each groups as [group, rows] (group)}
  {@const visible = !!term || !closed.includes(group)}
  <button
    class="group"
    disabled={!!term}
    aria-expanded={visible}
    onclick={() => toggleProject(group)}
  >
    <span aria-hidden="true">{visible ? '▾' : '▸'}</span>
    {group || '★ Pinned'} <small>{rows.length}</small>
  </button>
  {#if visible}
    {#each rows as a (a.name)}
      <button
        class="agentRow"
        aria-expanded={expanded === a.name}
        title={'@' + a.name}
        onclick={() => (expanded = expanded === a.name ? '' : a.name)}
      >
        <span data-state={a.state}></span>
        <span class="label">
          {a.title || '@' + a.name}<small>{a.state} · {a.pinned ? a.description : a.client}</small>
        </span>
        {#if a.last}<small title={'Last message: ' + new Date(a.last).toLocaleString()}>
            {age(now - a.last)}
          </small>{/if}
      </button>
      {#if expanded === a.name}
        <div class="info">
          <strong>{a.title}</strong>
          <code>@{a.name}</code>
          <button onclick={() => viewThreads(a.name)}>View threads</button>
          <button disabled={a.archived} onclick={() => copy(a.name)}>
            {copied === a.name ? 'Copied' : 'Copy mention'}
          </button>
          {#if failed === a.name}<small>Select the address above to copy it.</small>{/if}
          <small>{a.description}</small>
          {#if a.last}<small>Last message · {new Date(a.last).toLocaleString()}</small>{/if}
          {#if a.online && a.background}<small>
              Loaded in Codex. Can receive messages even if the terminal is closed.
            </small>{/if}
          <div>
            <button onclick={() => updatePins(toggle(pins, a.name))}>
              {a.pinned ? 'Unpin' : 'Pin'}
            </button>
            <button aria-label={'Edit @' + a.name} onclick={() => edit(a)}>Edit</button>
          </div>
        </div>
      {/if}
    {/each}
  {/if}
{:else}<p>{term ? 'No matching agents.' : 'No ' + filter.toLowerCase() + ' agents.'}</p>{/each}

<style>
  .catalog {
    background: var(--side);
    padding: 16px 2px 8px;
    position: sticky;
    top: 0;
    z-index: 1;
  }
  h2,
  .group,
  .agentRow,
  nav {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  h2 {
    justify-content: space-between;
  }
  input {
    display: block;
    width: 100%;
    margin: 12px 0 8px;
    font: inherit;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 8px;
  }
  nav button,
  .agentRow,
  .group {
    color: var(--text);
    border-radius: 7px;
  }
  nav {
    flex-wrap: wrap;
  }
  nav button {
    flex: 1;
    font-size: 13px;
  }
  nav button[aria-pressed='true'] {
    color: var(--bg);
    background: var(--text);
  }
  .group,
  .agentRow {
    width: 100%;
    padding: 7px;
    text-align: left;
  }
  .group {
    margin: 4px 0;
    border-bottom: 1px solid var(--line);
    border-radius: 0;
  }
  .group:disabled {
    opacity: 1;
  }
  .group small {
    margin-left: auto;
  }
  .agentRow:hover,
  .agentRow[aria-expanded='true'],
  .info {
    background: var(--panel);
    text-decoration: none;
  }
  .agentRow[aria-expanded='true'] {
    box-shadow: inset 3px 0 var(--orange);
  }
  .label {
    min-width: 0;
    flex: 1;
  }
  .label,
  .label small {
    display: block;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .info {
    padding: 10px;
    border-radius: 8px;
  }
  .info > * {
    display: block;
  }
  .info button {
    margin-right: 18px;
  }
  .info code {
    user-select: all;
    color: var(--accent);
  }
  @media (max-height: 600px) {
    .catalog {
      position: static;
    }
  }
</style>
