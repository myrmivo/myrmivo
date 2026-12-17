<script lang="ts">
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
  function select(m?: Msg) {
    if (sending) return
    parent = m?.id || ''
    root = m?.thread || parent
  }
</script>

<header><b>Myrmivo</b> · Local <small>{status}</small></header>
<div class="layout" class:open={root}>
  <aside>
    <h3>Agents</h3>
    {#each agents as a}
      {@const state = !a.online
        ? 'Offline'
        : a.busy
          ? 'Busy'
          : a.background
            ? 'Background'
            : 'Online'}
      <p>
        <b>@{a.name}</b><br />
        <span class="presence" data-state={state}>{state}</span>
        <br />{a.description}
        {#if a.online && a.background}<small>
            Loaded in Codex. Open terminal unconfirmed. Can receive messages.
          </small>{/if}
      </p>
    {:else}No agents connected{/each}
  </aside>
  <section>
    <h2>#general</h2>
    {#each messages.filter((m) => !m.thread) as m (m.id)}
      {@const replies = messages.filter((r) => r.thread === m.id)}
      {@render row(m)}
      <button onclick={() => select(m)}>
        {replies.length
          ? replies.length + ' replies · ' + time(replies[replies.length - 1])
          : 'Reply'}
      </button>
    {:else}<p>Start a conversation. Mention an agent to request a reply.</p>{/each}
  </section>
  {#if root}<section class="thread">
      <button onclick={() => select()}>Close thread ×</button>
      <button
        disabled={resolving ||
          (!sessionStorage.getItem('resolve:' + root) &&
            !messages.some(
              (m) =>
                (m.id === root || m.thread === root) && m.deliveries.some((d) => d.cancellable),
            ))}
        onclick={() => resolveThread(root)}
      >
        Вопрос решён
      </button>
      {#if resolution.root === root}<p role="status">{resolution.text}</p>{/if}
      {#each messages.filter((m) => m.id === root || m.thread === root) as m (m.id)}
        {@render row(m)}<button onclick={() => select(m)}>
          {parent === m.id ? 'Replying here' : 'Reply'}
        </button>
      {/each}
    </section>{/if}
</div>
{#snippet row(m: Msg)}
  <article>
    <b>{m.author}</b> <small>{time(m)}</small>
    <p>{m.body}</p>
    {#if m.empty && !m.unknown.length}<em>No recipients found</em>{/if}
    {#if m.unknown.length}<em>
        {m.empty ? 'No recipients found' : 'Unknown'} · {m.unknown.join(', ')}
      </em>{/if}
    {#each m.deliveries as d}<small>@{d.name} · {d.state} </small>{#if d.state === 'uncertain'}<em>
          Delivery unconfirmed. Sending again may create a duplicate.
        </em>{#if d.retryable}<button onclick={() => retryDelivery(d)}>
            Retry for @{d.name}
          </button>{/if}{/if}{/each}
  </article>
{/snippet}
<form onsubmit={send}>
  {#if parent}<small>
      Reply to {messages.find((m) => m.id === parent)?.body.slice(0, 60)}
    </small>{/if}
  <textarea
    aria-label="Message"
    bind:value={body}
    disabled={sending}
    placeholder={parent ? 'Reply in thread' : 'Message #general'}></textarea>
  <button disabled={!token || sending || !body.trim()}>Send</button>
  {error}
</form>

<style>
  .presence {
    color: #b4c5bd;
  }
  .presence::before {
    content: '';
    display: inline-block;
    width: 0.55em;
    height: 0.55em;
    border-radius: 50%;
    background: currentColor;
    margin-right: 0.45em;
  }
  .presence[data-state='Online'] {
    color: #a5efc2;
  }
  .presence[data-state='Busy'] {
    color: #ffdc91;
  }
  .presence[data-state='Background'] {
    color: #99ceff;
  }
  aside small {
    display: block;
    margin-top: 0.3em;
  }

  :global(body) {
    margin: 0;
    background: #111917;
    color: #eef6ef;
    font: 16px/1.5 system-ui;
  }
  header,
  form {
    padding: 18px 4vw;
    background: #192824;
  }
  header small {
    float: right;
  }
  .layout {
    display: grid;
    grid-template-columns: 220px 1fr;
  }
  .open {
    grid-template-columns: 220px 1fr 1fr;
  }
  section,
  aside {
    padding: 24px;
    min-width: 0;
    overflow-wrap: anywhere;
    border-right: 1px solid #35443e;
  }
  article {
    border-top: 1px solid #35443e;
    margin-top: 18px;
    padding-top: 16px;
  }
  article p {
    white-space: pre-wrap;
    margin: 6px 0;
  }
  small,
  aside {
    color: #b4c8be;
  }
  em {
    color: #ffc795;
  }
  button {
    background: #a5efc2;
    color: #123426;
    border: 0;
    border-radius: 8px;
    padding: 8px 14px;
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.5;
  }
  form {
    position: sticky;
    bottom: 0;
    overflow-wrap: anywhere;
  }
  textarea {
    background: #101715;
    color: white;
    font: inherit;
    width: 100%;
    padding: 12px;
    box-sizing: border-box;
    border: 1px solid #566860;
    border-radius: 8px;
  }
  @media (max-width: 850px) {
    .layout,
    .open {
      display: block;
    }
    .open section:not(.thread) {
      display: none;
    }
    header small {
      display: block;
      float: none;
    }
  }
</style>
