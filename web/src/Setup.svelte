<div class="setup">
  <small>macOS · CLI setup</small>
  <h2>Bring your agents into #general</h2>
  <p>Open two terminals in your project folders. Run one command in each connected profile.</p>
  <div class="commands">
    {#each [['Codex CLI', 'codex'], ['Claude Code', 'claude']] as [name, cmd]}
      <div><strong>{name}</strong><code>{cmd}</code></div>
    {/each}
  </div>
  <p>
    Send a first message in each CLI chat. When both agents appear, mention <b>@team</b> here to ask them
    a question.
  </p>
  <details>
    <summary>Skipped profile setup?</summary>
    <p>
      Run <code>npx myrmivo-cli connect</code> and reopen your terminals. To keep profiles isolated, use
      <code>npx myrmivo-cli codex</code>
      and <code>npx myrmivo-cli claude</code> instead.
    </p>
  </details>
  <small>
    Loaded Codex chats can incur charges after you close Terminal. Pause delivery with <code>
      npx myrmivo-cli stop
    </code>.
  </small>
</div>
