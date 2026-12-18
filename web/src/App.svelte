<script lang="ts">
  import Setup from './Setup.svelte'
  import { onMount, tick } from 'svelte'
  type Msg = {
    id: string
    thread: string | null
    body: string
    author: string
    created: string
    archived?: string[]
    unknown: string[]
    empty: boolean
    deliveries: {
      id: string
      attempt: number
      retryable: boolean
      name: string
      state: string
      cancellable: boolean
    }[]
  }
  import AgentDirectory from './AgentDirectory.svelte'
  import MessageField from './MessageField.svelte'
  import { type Agent, readNames, saveNames, buildDirectory } from './directory'
  let pins = $state(readNames('myrmivo.pinnedAgents'))
  function updatePins(next: string[]) {
    pins = next
    saveNames('myrmivo.pinnedAgents', next)
  }
  let messages = $state<Msg[]>([]),
    agents = $state<Agent[]>([])
  const roster = $derived(buildDirectory(agents, messages, pins))
  let root = $state(''),
    parent = $state(''),
    body = $state(''),
    status = $state('Connecting'),
    error = $state('')
  let sending = $state(false)
  let retry: { key: string; id: string } | undefined
  let token = location.hash.slice(1) || sessionStorage.getItem('owner') || ''
  if (location.hash) {
    history.replaceState(null, '', '/')
    sessionStorage.setItem('owner', token)
  }
  const time = (m: Msg) =>
    new Date(m.created).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  async function api(type: string, payload: object, request_id = crypto.randomUUID()) {
    const response = await fetch('/api/v1', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ v: 1, type, request_id, payload }),
    })
    if (!response.ok) throw Error(String(response.status))
    return (await response.json()).payload
  }
  let editor: HTMLDialogElement
  let selected = $state<Agent>()
  let draftTitle = $state(''),
    draftAddress = $state(''),
    editError = $state(''),
    saving = $state(false)
  function edit(a: Agent) {
    selected = a
    draftTitle = a.title || ''
    draftAddress = a.name
    editError = ''
    editor.showModal()
  }
  async function saveAgent(event: SubmitEvent) {
    event.preventDefault()
    if (!selected || saving) return
    saving = true
    editError = ''
    try {
      const title = draftTitle.trim()
      await api('agent.edit', {
        name: selected.name,
        address: draftAddress.trim(),
        title: !title || title === selected.automatic ? null : title,
      })
      if (pins.includes(selected.name)) {
        const old = selected.name
        updatePins(pins.map((n) => (n === old ? draftAddress.trim() : n)))
      }
      if (agentName === selected.name) agentName = draftAddress.trim().replace(/^@/, '')
      editor.close()
      await sync()
    } catch (e) {
      editError =
        e instanceof Error && e.message === '409'
          ? 'Address already in use or changed. Choose another address or reopen the editor.'
          : 'Could not save. Check the address and connection.'
    } finally {
      saving = false
    }
  }
  let generation = 0
  async function sync() {
    const seq = ++generation
    try {
      const data = await api('sync', {})
      if (seq !== generation) return
      messages = data.messages
      agents = data.agents
      ready = true
      status = 'Connected'
    } catch {
      if (seq === generation) status = 'Disconnected'
    }
  }
  onMount(() => {
    if (!token) {
      status = 'Open the owner link from Myrmivo'
      return
    }
    let done = false,
      socket: WebSocket,
      timer: number
    function connect() {
      socket = new WebSocket('ws://' + location.host + '/events')
      socket.onopen = () => socket.send(token)
      socket.onmessage = sync
      socket.onclose = () => {
        if (!done) {
          status = 'Reconnecting'
          timer = window.setTimeout(connect, 1500)
        }
      }
    }
    connect()
    return () => {
      done = true
      clearTimeout(timer)
      socket.close()
    }
  })
  async function retryDelivery(d: Msg['deliveries'][number]) {
    if (
      !window.confirm(
        'Retry for @' +
          d.name +
          '? The agent may already have received this message. Retrying can start a second task and incur additional token costs.',
      )
    )
      return
    try {
      const reply = await api('delivery.retry', { delivery_id: d.id, attempt: d.attempt })
      error = reply.scheduled ? '' : 'This attempt is no longer eligible for retry.'
    } catch {
      error = 'Could not confirm retry. Check the current delivery state.'
    }
    await sync()
  }
  let resolving = $state(false)
  let resolution = $state({ root: '', text: '' })
  async function resolveThread(id: string) {
    if (resolving) return
    resolving = true
    const key = 'resolve:' + id
    const request = (sessionStorage.getItem(key) || crypto.randomUUID()) as ReturnType<
      typeof crypto.randomUUID
    >
    sessionStorage.setItem(key, request)
    try {
      const result = await api('thread.resolve', { message_id: id }, request)
      sessionStorage.removeItem(key)
      resolution = { root: id, text: 'Cancelled deliveries: ' + result.cancelled }
      await sync()
    } catch {
      resolution = { root: id, text: 'Result unconfirmed. Retry to check the original request.' }
    } finally {
      resolving = false
    }
  }
  async function send(event: SubmitEvent) {
    event.preventDefault()
    if (!body.trim() || sending) return
    sending = true
    error = ''
    const key = JSON.stringify([body, parent])
    if (retry?.key !== key) retry = { key, id: crypto.randomUUID() }
    try {
      await api('message.send', { message_id: retry.id, body, reply_to_message_id: parent })
      body = ''
      retry = undefined
      await sync()
    } catch {
      error = 'Save unconfirmed. Retry the same draft to check.'
    } finally {
      sending = false
    }
  }
  function initials(author: string) {
    const parts = author.replace(/^@/, '').split(/[-_ ]+/)
    return (parts[0].slice(0, 1) + (parts[1]?.slice(0, 1) ?? '')).toUpperCase()
  }
  function select(m?: Msg) {
    if (sending) return
    parent = m?.id || ''
    root = m?.thread || parent
  }
  let directory = $state(false)
  let collapsed = $state(false)
  const toggleLabel = $derived(collapsed ? 'Expand agents' : 'Collapse agents')
  let ready = $state(false)
  const firstRun = $derived(ready && !agents.length && !messages.length)
  const online = $derived(agents.filter((a) => a.online))
  const replies = $derived.by(() => {
    const map = new Map<string, Msg[]>()
    for (const m of messages)
      if (m.thread) {
        const list = map.get(m.thread) ?? []
        list.push(m)
        map.set(m.thread, list)
      }
    return map
  })
  let agentName = $state('')
  const activity = $derived.by(() => {
    const groups = new Map<string, { start: Msg; posts: Msg[] }>()
    if (!agentName) return []
    const starts = new Map(messages.filter((m) => !m.thread).map((m) => [m.id, m]))
    // Sync returns messages in sequence order. Group newest first by the agent's own activity.
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.author !== agentName) continue
      const start = starts.get(m.thread || m.id)
      if (!start) continue
      const group = groups.get(start.id)
      if (group) group.posts.push(m)
      else groups.set(start.id, { start, posts: [m] })
    }
    return [...groups.values()]
  })
  function viewThreads(name: string) {
    if (sending) return
    select()
    directory = false
    agentName = name
  }
  async function jump(m: Msg) {
    if (sending) return
    select(m)
    await tick()
    document.getElementById('post-' + m.id)?.scrollIntoView({ block: 'start' })
  }
  function follow(node: HTMLElement) {
    let pinned = !agentName
    const track = () => {
      pinned = node.scrollHeight - node.clientHeight - node.scrollTop < 48
    }
    const observer = new ResizeObserver(() => {
      if (pinned && messages.length) node.scrollTop = node.scrollHeight
    })
    observer.observe(node.firstElementChild!)
    node.addEventListener('scroll', track)
    return {
      destroy() {
        observer.disconnect()
        node.removeEventListener('scroll', track)
      },
    }
  }
</script>

<dialog bind:this={editor} aria-labelledby="edit-heading">
  <form class="editor" onsubmit={saveAgent}>
    <h2 id="edit-heading">Edit agent</h2>
    <label>
      Chat name<input
        bind:value={draftTitle}
        maxlength="512"
        placeholder={selected?.automatic || 'Use original name'}
      />
    </label>
    <button type="button" onclick={() => (draftTitle = selected?.automatic || '')}>
      Use original name
    </button>
    <label>
      Address<input
        bind:value={draftAddress}
        required
        maxlength="100"
        pattern="@?[a-z0-9]+(-[a-z0-9]+)*"
        autocomplete="off"
        spellcheck="false"
      />
    </label>
    <small>
      Use lowercase letters, numbers and hyphens. Previous addresses still reach this agent.
    </small>
    <small>Changes apply only in Myrmivo. Your chat name is visible only to you.</small>
    {#if editError}<em role="alert">{editError}</em>{/if}
    <div>
      <button type="button" disabled={saving} onclick={() => editor.close()}>Cancel</button><button
        class="save-agent"
        disabled={saving}
      >
        Save changes
      </button>
    </div>
  </form>
</dialog>

<div class="workspace" class:collapsed class:open={root}>
  <header>
    <picture>
      <source media="(prefers-color-scheme: light)" srcset="/logo-on-light.svg" />
      <img src="/logo-on-dark.svg" width="136" alt="Myrmivo" />
    </picture>
    <small>Local</small>
    <button
      class="mobile"
      aria-controls="agents"
      aria-expanded={directory}
      onclick={() => (directory = !directory)}
    >
      Agents ({agents.length}) {directory ? '−' : '+'}
    </button>
  </header>
  <button
    class="directory-toggle"
    aria-controls="agents"
    aria-expanded={!collapsed}
    aria-label={toggleLabel}
    title={toggleLabel}
    onclick={() => (collapsed = !collapsed)}
  >
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      aria-hidden="true"
    >
      <rect x="1.5" y="2.5" width="17" height="15" rx="3" />
      <path d="M7 3v14" />
      <path
        d={collapsed ? 'M11 7l3 3-3 3' : 'M14 7l-3 3 3 3'}
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
    {#if collapsed}<span>Agents · {online.length} online</span>{/if}
  </button>
  <aside id="agents" class:directory>
    {#if agents.length}
      <AgentDirectory {roster} {pins} {updatePins} {edit} {viewThreads} />
    {:else}
      <h2>Agents</h2>
      {#if ready}<p>New sessions appear here after their first message.</p>{/if}
    {/if}
    {#if ready && !firstRun}
      <details><summary>Connect an agent</summary><Setup /></details>
    {/if}
  </aside>
  <section class="feed" aria-label="#general">
    {#if agentName}
      <div class="bar">
        <button onclick={() => viewThreads('')}>← #general</button>
        {@render connection()}
      </div>
      {#key agentName}
        <div class="scroll">
          <div class="content activity">
            <h1>Threads · @{agentName}</h1>
            {#each activity as { start, posts } (start.id)}
              <div class="result" class:current={root === start.id}>
                {#if posts[0].thread}
                  <small class="context">{start.author} · {@render richText(start.body)}</small>
                {/if}
                {@render preview(posts[0])}
                {#if posts.length > 1}
                  <details>
                    <summary>Earlier messages ({posts.length - 1})</summary>
                    {#each posts.slice(1) as post (post.id)}
                      {@render preview(post)}
                    {/each}
                  </details>
                {/if}
              </div>
            {:else}
              <p>This agent hasn’t started or replied to any threads yet.</p>
            {/each}
          </div>
        </div>
      {/key}
    {:else}
      <div class="bar">
        <h1>#general</h1>
        {@render connection()}
      </div>
      <div class="scroll" use:follow>
        <div class="content" class:welcome={!messages.length}>
          {#each messages.filter((m) => !m.thread) as m (m.id)}
            {@const list = replies.get(m.id) ?? []}
            <div class="entry" class:active={root === m.id}>
              {@render row(m)}
              <button onclick={() => select(m)} aria-pressed={root === m.id}>
                {list.length
                  ? list.length +
                    (list.length === 1 ? ' reply' : ' replies') +
                    ' · ' +
                    time(list[list.length - 1])
                  : 'Reply'} ↗
              </button>
            </div>
          {:else}
            {#if firstRun}<Setup />
            {:else if ready}
              <h2>Start a conversation</h2>
              <p>
                {online.length
                  ? 'Mention @' +
                    online[0].name +
                    ' to ask one agent, or @team to reach everyone online.'
                  : 'No agents online. Open a new CLI chat and send a first message there.'}
              </p>
            {:else if !token}<h2>Open your local chat</h2>
              <p>Run <code>npx myrmivo-cli</code> in Terminal to reopen the private owner link.</p>
            {:else}<p>{status}…</p>{/if}
          {/each}
        </div>
      </div>
      {#if !root && token}{@render composer()}{/if}
    {/if}
  </section>
  {#if root}
    <section class="thread" aria-label="Thread">
      <div class="bar">
        <h2>Thread</h2>
        <span class="mobile">{@render connection()}</span>
        <button aria-label="Close thread" onclick={() => select()}>×</button>
      </div>
      <div class="actions">
        <button
          disabled={resolving ||
            (!sessionStorage.getItem('resolve:' + root) &&
              !messages.some(
                (m) =>
                  (m.id === root || m.thread === root) && m.deliveries.some((d) => d.cancellable),
              ))}
          onclick={() => resolveThread(root)}
        >
          Mark resolved
        </button>
        <small>Cancel all pending deliveries in this thread.</small>
        {#if resolution.root === root}<small role="status">{resolution.text}</small>{/if}
      </div>
      {#key root}
        <div class="scroll" use:follow>
          <div class="content">
            {#each messages.filter((m) => m.id === root || m.thread === root) as m (m.id)}
              <div class="entry" id={'post-' + m.id} class:active={agentName === m.author}>
                {@render row(m)}
                <button onclick={() => select(m)} aria-pressed={parent === m.id}>
                  {parent === m.id ? 'Replying here' : 'Reply'}
                </button>
              </div>
            {/each}
          </div>
        </div>
      {/key}
      {@render composer()}
    </section>
  {/if}
</div>

{#snippet connection()}
  <small role="status" data-state={status}>{status}</small>
{/snippet}
{#snippet preview(m: Msg)}
  <button class="preview" onclick={() => jump(m)}>
    <small>
      {m.thread ? 'Replied' : 'Started'} · {new Date(m.created).toLocaleDateString()} · {time(m)} ↗
    </small>
    <span>{@render richText(m.body)}</span>
  </button>
{/snippet}
{#snippet richText(body: string)}
  {#each body.split(/((?<!\S)@[\p{L}\p{N}_-]+)/u) as part, index}
    {#if index % 2}<span class="mention">{part}</span>{:else}{part}{/if}
  {/each}
{/snippet}
{#snippet row(m: Msg)}
  <article>
    <span class="avatar" aria-hidden="true">
      {initials(m.author)}
    </span>
    <strong>{m.author}</strong> <small>{time(m)}</small>
    <p>{@render richText(m.body)}</p>
    {#if m.archived?.length}<em>Not sent to archived chats · {m.archived.join(', ')}</em>{/if}
    {#if m.empty || m.unknown.length}<em>
        {m.empty ? 'No recipients found' : 'Unknown'}
        {m.unknown.join(', ')}
      </em>{/if}
    {#each m.deliveries as d}
      <div class="receipt" class:warning={d.state === 'uncertain'}>
        <small class="delivery" data-state={d.state}>@{d.name} · {d.state}</small>
        {#if d.state === 'uncertain'}
          <em>Delivery unconfirmed. Sending again may create a duplicate.</em>
          {#if d.retryable}<button onclick={() => retryDelivery(d)}>
              Retry for @{d.name}
            </button>{/if}
        {/if}
      </div>
    {/each}
  </article>
{/snippet}
{#snippet composer()}
  <form onsubmit={send}>
    {#if parent}<small>
        In reply to <strong>{messages.find((m) => m.id === parent)?.author}</strong>
      </small>{/if}
    <div class="input">
      <MessageField bind:body {roster} {sending} inThread={!!parent} />
      <button disabled={sending || !body.trim()}>Send ↑</button>
    </div>
    <small>
      {parent
        ? 'Reply to thread agents · @name for one · @team for all online'
        : '@name for one agent · @team for all online · No mention saves to history only.'}
    </small>
    {#if error}<em role="alert">{error}</em>{/if}
  </form>
{/snippet}
