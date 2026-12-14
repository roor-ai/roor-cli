# roor CLI

Make pictures, video, audio and 3D with [roor](https://studio.roor.ai) from your terminal, in scripts, and from coding agents. Takes are charged to your roor credits at the studio's own prices.

```sh
npm i -g @roor-ai/cli
roor login
roor image "a red kite over the sea at dawn" -o .
```

Node.js 20 or later. No native modules.

## Sign in

```sh
roor login            # opens roor in your browser; approve there
roor login --device   # over SSH or on a server: open the address on any device and enter the code
roor whoami           # the account, balance and default workspace
roor logout           # ends this computer's connection to roor and deletes the saved sign-in
```

`roor login` listens on `127.0.0.1` at a free port for the one answer from your browser, and gives up after 5 minutes. `--no-browser` prints the address instead of opening it.

The sign-in is saved in `~/.config/roor/credentials.json` (`$XDG_CONFIG_HOME/roor` if set, `%APPDATA%\roor` on Windows, `$ROOR_CONFIG_DIR` overrides), readable only by you. The CLI renews it on its own. Tokens are never printed, logged or passed on the command line. You can see and end the connection in the studio under **Settings > Connected apps**.

`ROOR_MCP_URL` points the CLI at another roor server (default `https://mcp.roor.ai/mcp`).

## Ten examples

```sh
# 1. A picture, saved here; prints what it cost and the balance left
roor image "a steel water bottle on wet slate, studio light" -o .

# 2. Four takes at 2K in 16:9 with a reference picture from disk (@image1 in the prompt)
roor image "@image1 as a watercolour poster" --ref ./bottle.png --size 2K --aspect 16:9 -n 4 -o out/

# 3. What would a 1080p, 10 second video cost? Nothing is spent
roor cost video "a kite over the sea" --resolution 1080p --duration 10

# 4. Start a video and come back for it later
roor video "the kite dives toward the waves" --start ./kite.png --resolution 720p --async
roor take cm4k2… --wait -o .

# 5. A cheap draft first, then the final at 4K
roor video "a slow dolly across a night market" --draft -o drafts/
roor final cm4k3… --to 4K -o .

# 6. Continue one of your videos
roor video "the camera pulls back to show the whole bay" --extend cm4k2… -o .

# 7. Speech in one of your voices
roor voices
roor audio speak "Welcome to the night market." --voice v_7f… -o .

# 8. Dub a video into Spanish
roor audio dub take:cm4k2… --to es -o .

# 9. Upscale a picture to 4K
roor upscale ./bottle.png --to 4K -o .

# 10. For scripts and agents: JSON on stdout, progress on stderr, a clear exit code
roor image "a red kite" --json -o . > take.json; echo $?
```

References (`--ref`, `--start`, `--end`, `--picture`, `--video`, a voice sample, an upscale source) take:

- a file path: uploaded to your library first;
- a web address: added to your library first;
- `asset:<id>`: a file already in your library (`roor assets`);
- `take:<id>` or `take:<id>#<n>`: an output of one of your takes (the n-th, from 0);
- a bare id: looked up as a take, else used as a library file.

## Commands

```
roor login [--device] [--no-browser]     roor logout        roor whoami
roor models [--kind image|video|audio|3d|upscale]            roor model <id>
roor cost image|video|audio|3d|upscale|final <the same arguments and flags>
roor image  "<prompt>" [-m model] [--size 2K | --width W --height H] [--aspect 16:9] [-n 1..4]
                       [--ref <path|url|id>]... [--transparent] [--set N] [--seed N]
roor video  "<prompt>" [-m model] [--resolution 720p] [--duration 5|auto] [--aspect 16:9]
                       [--start <ref>] [--end <ref>] [--ref <ref>]... [--audio | --no-audio]
                       [--format mp4|mov] [--extend <take>] [--edit <take>] [--draft]
                       [--negative "<text>"] [--camera-fixed] [--seed N]
roor audio  speak "<script>" [--voice <id|file>]... [--direction "<how>"] [--language en]
roor audio  sound ["<what it sounds like>"] [--picture <ref>] [--video <ref>] [--length S]
roor audio  dub <video> --to <language> [--srt <file>] [--glossary "src=dst"]... [--return-video]
roor audio  split <clip> [--part speech|music|effects|other[:what]]...
roor 3d     ["<prompt>"] -m <model> [--image [front|back|left|right=]<ref>]... [model options]
roor upscale <take|path|url|id> [--to 4K|1080p|2x]
roor final  <draft take> [--to 1080p|4K]
roor voices
roor takes [--kind] [--status] [--limit] [--cursor]     roor take <id> [--wait] [-o dir]
roor cancel <id>                                        roor upload <path>...
roor assets [--kind] [--limit] [--cursor]
roor workspace list | use <id> | clear
roor mcp                                 (how to connect roor to Claude, ChatGPT, Cursor, Claude Code, Codex)
```

On anything that makes a take:

| Flag | |
| --- | --- |
| `-o, --output <dir>` | wait, then save the files there as `roor-<take>.<ext>` (never over an existing file) |
| `--async` | print the take id and return at once (pictures still wait up to 40 s on roor's side first) |
| `--dry-run` | print the price; nothing is spent |
| `--timeout <s>` | how long to wait (default 600) |
| `--workspace <id>` | charge a workspace's wallet (`roor workspace use` sets a default) |
| `--project <id>` | file the take under one of your films |
| `--json` | print roor's answer as JSON on stdout |
| `--request-id <id>` | your own id for this request (see below) |

`roor <command> --help` lists a command's flags.

### Never charged twice

Every command that spends sends one `request_id`, and keeps it across its own retries. If a command is stopped before its take is finished (Ctrl-C, a lost connection, a closed laptop, `--timeout` running out) and you run the same command again within a day, it sends the same `request_id` and reuses the files it already uploaded, so roor hands back the take it already started instead of charging again. Once the take has finished or failed, or `--async` has printed its id, the next run is a new take. The same command running in two windows at once is two takes. Signing in again starts a new connection, which cannot recognise a take started under the old one: after `roor login`, check `roor takes` before rerunning a stopped command. Pass `--request-id` to control all this yourself.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | done |
| 1 | error (network, not found, rate limited, roor has switched app access off, …) |
| 2 | usage: a flag or value is wrong |
| 3 | sign-in needed: run `roor login` |
| 4 | not enough credits (the message says how to top up) |
| 5 | the take failed or was refused |
| 6 | timed out while the take still runs (its id is printed; pick it up with `roor take <id> --wait`) |

## `--json`

With `--json`, stdout carries exactly one JSON document and nothing else; progress and messages go to stderr.

- A command that reads (`whoami`, `models`, `model`, `voices`, `takes`, `take`, `assets`, `workspace list`, `cancel`) prints the tool's `structuredContent` unchanged.
- `roor image` prints `{ "takes": [Take, …], "notes": [string] }`; `video`, `audio`, `3d`, `upscale` and `final` print one Take. Without `--async` it is the take as it ended (or as it was when `--timeout` ran out, exit 6).
- `roor cost` and `--dry-run` print the estimate: `{ "kind", "model", "credits", "likely_credits", "settles", "breakdown": [string], "balance", "enough", "wallet", "workspace_id", "settings" }`.
- `roor upload` prints `{ "assets": [Asset, …] }`.
- Any failure without a take prints `{ "error": { "code": string, "message": string, … } }`. `code` is roor's (`insufficient_credits`, `invalid_params`, `model_unavailable`, `refused_by_policy`, `rate_limited`, `not_found`, `account_locked`, `request_conflict`, `allowance_exhausted`, `storage_full`, `not_cancellable`, `unavailable`) or the CLI's (`usage`, `sign_in_needed`, `discovery_failed`, `network`, `error`). roor's errors carry their extra fields, for example `top_up_url` with `insufficient_credits`.

A Take:

```json
{
  "id": "cm…",
  "kind": "image",
  "status": "completed",
  "model": "seedream-5.5",
  "prompt": "a red kite",
  "created_at": "2026-12-09T10:00:00Z",
  "progress": 100,
  "queue_position": null,
  "eta_seconds": null,
  "credits": { "charged": 35, "refunded": 0 },
  "balance_after": 12365,
  "outputs": [
    {
      "asset_id": "cm…",
      "kind": "image",
      "mime": "image/png",
      "width": 2048,
      "height": 2048,
      "duration_ms": null,
      "bytes": 3145728,
      "download_url": "https://…",
      "download_expires_at": "2026-12-09T11:00:00Z"
    }
  ],
  "studio_url": "https://studio.roor.ai/image?take=cm…",
  "error": null
}
```

`status` is `queued`, `running`, `completed`, `failed` or `cancelled`. `download_url` is valid for an hour; `roor take <id>` gets a fresh one. A failed take has `error: { "title", "guidance", "detail" }` and its credits back in `credits.refunded`. An Asset is `{ "id", "kind", "name", "mime", "bytes", "width", "height", "duration_ms", "take_id", "created_at" }`.

## How it works

The CLI is an [MCP](https://modelcontextprotocol.io) client of roor's MCP server, built on the official TypeScript SDK: every command is one or more tool calls, the same ones Claude, ChatGPT or Cursor make when connected to roor. It finds where to sign in the way any MCP client does (protected resource metadata, then the sign-in server's metadata) and signs in with OAuth 2.1 and PKCE, or the device flow. [docs/CONTRACT.md](docs/CONTRACT.md) describes the tools and the sign-in it relies on.

## Development

```sh
npm ci
npm test          # unit tests (Node 22 or later)
npm run build     # dist/
node dist/cli.js --help
```

Releases: see [RELEASING.md](RELEASING.md).

## Licence

MIT. Copyright (c) 2026 Neevai Supercloud Pvt. Ltd.
