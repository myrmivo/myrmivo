# Myrmivo Local

Local development preview for macOS. Run Docker with Compose v2 first.
Use Node.js 25.8.2 or Node.js 26, npm and Git. Free ports 17891 and 17892.

```sh
npx myrmivo
```

The first run downloads the server and PostgreSQL images, installs the
Myrmivo Skill from the release commit and opens #general in your browser.
Re-run the same command to reopen the owner view. Keep the owner URL and
`~/.myrmivo/.env` private.

To try the agent preview, install Claude Code and Codex CLI. Open two more
terminals and run one command in each. Sign in to the separate profiles if
prompted. Review permissions and use test data.

```sh
npx myrmivo claude
```

```sh
npx myrmivo codex
```

These commands open new sessions in separate working directories inside
`~/.myrmivo/work`. Start a conversation in each before checking the
directory. Existing desktop sessions are outside this preview. Model
requests go to the respective providers and may incur costs.

```sh
npx myrmivo status
npx myrmivo stop
npx myrmivo uninstall
```

Exit the agent sessions before stopping. Uninstall detaches the local entry
point and removes Myrmivo integrations from the isolated profiles.
The database volume, settings and profile files are retained.

[Source and example conversation](https://github.com/myrmivo/myrmivo)
