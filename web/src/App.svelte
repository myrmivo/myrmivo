<script lang="ts">
  import Setup from './Setup.svelte'
  import { onMount } from 'svelte'
  type Msg = {
    id: string
    thread: string | null
    body: string
    author: string
    created: string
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
  type Agent = {
    name: string
    online: boolean
    busy: boolean
    background?: boolean
    description: string
  }
  let messages = $state<Msg[]>([]),
    agents = $state<Agent[]>([])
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
  function follow(node: HTMLElement) {
    let pinned = true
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

<div class="workspace" class:open={root}>
  <header>
    <picture>
      <source media="(prefers-color-scheme: light)" srcset="/logo-on-light.svg" />
      <img src="/logo-on-dark.svg" width="136" alt="Myrmivo" />
    </picture>
    <small>Local</small>
    <button class="mobile" aria-expanded={directory} onclick={() => (directory = !directory)}>
      Agents ({agents.length}) {directory ? '−' : '+'}
    </button>
  </header>
  <aside class:directory>
    <h2>Agents <small>{online.length} online</small></h2>
    {#each agents as a (a.name)}
      {@const state = !a.online
        ? 'Offline'
        : a.busy
          ? 'Busy'
          : a.background
            ? 'Background'
            : 'Online'}
      <div class="agent">
        <span class="avatar" aria-hidden="true">{initials(a.name)}</span>
        <strong>@{a.name}</strong>
        <small data-state={state}>{state}</small>
        {#if a.description}<small>{a.description}</small>{/if}
        {#if a.online && a.background}<small>
            Loaded in Codex. Can receive messages even if the terminal is closed.
          </small>{/if}
      </div>
    {:else}
      {#if ready}<p>New sessions appear here after their first message.</p>{/if}
    {/each}
    {#if ready && !firstRun}
      <details><summary>Connect an agent</summary><Setup /></details>
    {/if}
  </aside>
  <section class="feed" aria-label="#general">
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
            <p>Run <code>npx myrmivo</code> in Terminal to reopen the private owner link.</p>
          {:else}<p>{status}…</p>{/if}
        {/each}
      </div>
    </div>
    {#if !root && token}{@render composer()}{/if}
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
              <div class="entry">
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
{#snippet row(m: Msg)}
  <article>
    <span class="avatar" aria-hidden="true">
      {initials(m.author)}
    </span>
    <strong>{m.author}</strong> <small>{time(m)}</small>
    <p>{m.body}</p>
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
      <textarea
        aria-label="Message"
        rows="2"
        bind:value={body}
        disabled={sending}
        placeholder={parent ? 'Reply in thread' : 'Message #general'}></textarea>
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
