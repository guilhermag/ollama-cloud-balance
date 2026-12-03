# Ollama Cloud Balance

Ollama Cloud Balance shows your remaining Ollama Cloud balance in Orca’s bottom status bar, including while you run Claude Code with `ollama launch claude`. The plugin key is `guilhermag.ollama-cloud-balance`. The plugin is [MIT licensed](LICENSE).

Version `0.1.0` queries `GET https://ollama.com/api/balance` on startup and schedules the next poll 60 seconds after each refresh. Requests time out after 15 seconds. Overlapping refreshes share one request, and a `429` response with a valid `Retry-After` can delay the next automatic poll. Configure your API key in the **Ollama Cloud Balance** panel, and click the status bar item or run **Ollama Cloud: Refresh Balance** to refresh manually. Orca’s native **Stats & Usage** panel is outside the scope of this release.

## Status bar preview

The image is an illustrative mockup with synthetic example values.

![Illustrative mockup of Ollama Cloud Balance in the Orca status bar](assets/status-bar-preview.svg)

Status bar labels and tooltips use Portuguese, with `pt-BR` number formatting.

| State | Status bar text |
| --- | --- |
| Initial or loading | `Ollama · ...` |
| Monthly plan | `Ollama · US$ 12,40` or `Ollama · US$ 0,00` |
| Legacy plan | `Ollama · sessão 75% · semana 40%` |
| Purchased credits above zero | Appends ` · extra US$ 25,00` |
| Refresh fails after a successful fetch | Keeps the previous balance and appends ` · desatualizado` with a warning tone |
| Missing key | `Ollama · sem chave` |
| Invalid key (`401`) | `Ollama · chave inválida` |
| Account suspended (`403`) | `Ollama · conta suspensa` |
| Rate limited (`429`) | `Ollama · limite atingido` |
| Service unavailable (`503`) | `Ollama · indisponível` |
| Other first-load errors | `Ollama · erro` |

Hover over the item for the included balance, allowance and billing period on monthly plans, or remaining session and weekly percentages and reset times on legacy plans. The tooltip includes purchased credits, the last successful update in UTC, and the error reason when available. It ends with `Clique para atualizar.`

## Installation

### Orca Plugins Store

After the `v0.1.0` release, use the install action on the [Orca Plugins Store listing](https://orca.dev/plugins/guilhermag/ollama-cloud-balance) or run one of these commands.

```shell
orca plugin install guilhermag/ollama-cloud-balance
orca plugin install guilhermag/ollama-cloud-balance@v0.1.0
```

Approve the requested **Full access** (`trusted-worker`) and **`secrets:own`** permissions when prompted or rerun the install command with `--approve <fingerprint>`. The catalog-ID command, `orca plugin install guilhermag.ollama-cloud-balance`, works only once an Orca catalog lists the plugin.

### Local development folder

Clone the repository and enter its directory.

```shell
git clone https://github.com/guilhermag/ollama-cloud-balance.git
cd ollama-cloud-balance
```

In Orca, open **Settings → Plugins → Development folders…** and add the cloned folder. From the command line, run `orca plugin dev load .` and then `orca plugin dev load . --approve <fingerprint>` with the fingerprint from the first command.

Run the offline checks from the repository folder.

```shell
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

## Configure your Ollama API key

### Primary method: Orca configuration panel (`secrets:own`)

1. Open the **Ollama Cloud Balance** panel in Orca’s right sidebar (or run `orca plugin open guilhermag.ollama-cloud-balance`).
2. Paste your Ollama Cloud API key into the masked input field and select **Save** (or press Enter).
3. Orca encrypts and stores the key in your OS keyring via `secrets:own`, clears the input field, and immediately refreshes the worker so the status bar updates without restarting Orca.
4. Use **Refresh** to trigger an immediate poll or **Clear** to remove the saved key from the OS keyring.

### Fallback: `OLLAMA_API_KEY` environment variable

If no key is stored in `secrets:own` (or if the `secrets:own` permission has not been granted), the worker falls back to `process.env.OLLAMA_API_KEY`. When a key is saved in the Orca panel, `secrets:own` always takes precedence over `OLLAMA_API_KEY`.

In Orca Desktop, `trusted-worker` processes run with a filtered environment allowlist that excludes `OLLAMA_API_KEY`, so setting `OLLAMA_API_KEY` in Windows Environment Variables alone leaves the status bar at `Ollama · sem chave`. Use the **Ollama Cloud Balance** panel in Orca Desktop; the `process.env.OLLAMA_API_KEY` fallback remains supported for non-filtered hosts and automated tests.

### Troubleshooting when OS keyring is unavailable

If the panel reports **OS keyring unavailable** (`secrets.protection` returns `'unavailable'`, such as on Linux systems without a keyring service or using `basic_text`), **Save** is disabled so your API key is not persisted in plaintext. Enable a supported OS keyring backend or launch Orca in an environment where `OLLAMA_API_KEY` is inherited by the worker.

## Security and permissions

Orca requests **Full access** (`execution: "trusted-worker"`) and **`secrets:own`** (`Store and read secrets in the plugin's own encrypted file`):

- The plugin runs in a separate Node.js process on the Orca host with your user account’s access to that machine to query Ollama and call `statusBar.update`.
- API keys saved in the **Ollama Cloud Balance** panel are stored via Orca’s `secrets:own` API, encrypted at rest using the OS keyring, and read by both the panel and worker without passing the raw key over `plugin.request` or `balance.updated` panel events. When OS keyring protection is unavailable, the panel disables saving rather than storing plaintext.
- When no `secrets:own` key is configured, the worker falls back to `process.env.OLLAMA_API_KEY`. The plugin never writes your key to `orca.storage`, `orca.settings`, `orca.log`, or the UI tree, and clears the input field immediately after saving.
- It sends the `Authorization: Bearer` header only to `https://ollama.com/api/balance`. It sets `redirect: 'error'` and rejects redirected or cross-origin responses before reading their bodies.
- The balance client calls `redactSecret(text, apiKey)` to remove bearer tokens and literal key strings from error messages and parsed metadata before they reach tooltips, panel feedback, or logs. The worker applies key-aware redaction across keys resolved from both `secrets:own` and `process.env.OLLAMA_API_KEY`, and `formatBalanceTooltip` redacts bearer token patterns.

## Platform support and compatibility

The manifest requires Orca `>=1.4.248`. Offline manifest validation, panel checking, and tests were verified on Windows with Orca `1.4.287`. Live Orca Desktop keyring persistence and macOS/Linux runtime behavior are pending manual verification. On hosts without an OS keyring or outside Orca’s filtered worker environment, `process.env.OLLAMA_API_KEY` can be used as a fallback.

## Publishing and release checklist

Follow these manual steps to release `v0.1.0` from `guilhermag/ollama-cloud-balance`.

1. Run `orca plugin validate . --json`, `orca plugin check . --json`, and `orca plugin test . --json`. Verify that `LICENSE` is present and the working tree contains no secrets.
2. Confirm that `orca-plugin.json` has `"version": "0.1.0"`. Stage all plugin files with `git add` and commit them with `git commit`. Verify that `git status` reports a clean working tree, then run `git push origin main`.
3. Tag that committed `HEAD` with `git tag -a v0.1.0 -m "Initial release"`, then run `git push origin v0.1.0`.
4. Authenticate GitHub CLI with `gh auth login` if needed, then run `gh repo edit guilhermag/ollama-cloud-balance --add-topic orca-plugin`.
5. Submit or verify the repository at [Add a plugin](https://orca.dev/plugins/add) and use **Check status** to verify the [plugin listing](https://orca.dev/plugins/guilhermag/ollama-cloud-balance). Community plugins display as **Community · unreviewed**. Store listing acceptance remains unverified until **Check status** passes.
