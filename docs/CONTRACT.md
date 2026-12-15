# What the CLI relies on

The roor CLI is an ordinary MCP client. This is the part of roor's MCP server and sign-in that it uses: the same surface Claude, ChatGPT, Cursor and other MCP clients see. Nothing here is private to the CLI except the device flow, which only the CLI's own client id may use.

## Addresses

| | Production |
| --- | --- |
| MCP | `https://mcp.roor.ai/mcp` (POST, Streamable HTTP, JSON answers, protocol `2026-07-28`) |
| Protected resource metadata | `https://mcp.roor.ai/.well-known/oauth-protected-resource` (also under `/mcp`) |
| Sign-in server (issuer) | `https://studio.roor.ai` |
| Sign-in server metadata | `https://studio.roor.ai/.well-known/oauth-authorization-server` |

The CLI starts from the MCP address only (`ROOR_MCP_URL`), reads the protected resource metadata, checks its `resource` equals that address, takes the issuer from `authorization_servers[0]`, reads the issuer's metadata and checks its `issuer` matches. Every endpoint must be `https`.

## Sign-in

All clients are public (no client secret); the CLI's client id is `roor-cli`. Scopes: `roor:read roor:generate roor:assets`.

**Authorization code with PKCE.** `GET /oauth/authorize` with `response_type=code`, `client_id`, `redirect_uri` (`http://127.0.0.1:<port>/callback`; any port), `code_challenge` (S256), `state`, `scope`, `resource` (the MCP address). The person approves on roor's consent page. roor redirects back with `code`, `state` and `iss`; the CLI checks `state` and `iss`. `POST /oauth/token` (form-encoded) with `grant_type=authorization_code`, `code`, `client_id`, `redirect_uri`, `code_verifier`, `resource`. A code lives 60 seconds and works once.

**Device flow** (RFC 8628, client `roor-cli` only). `POST /oauth/device` with `client_id`, `scope` answers `device_code`, `user_code` (8 letters, shown `XXXX-XXXX`), `verification_uri` (`/device`), `verification_uri_complete`, `expires_in` (600) and `interval` (5). The person opens the address while signed in to roor, enters or checks the code and chooses Connect; the page shows where the request came from and how long ago. The CLI polls `POST /oauth/token` with `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `device_code`, `client_id` and gets `authorization_pending`, `slow_down` (wait 5 s longer from then on), `expired_token`, `access_denied`, or the tokens once.

**Tokens.** `{ access_token, token_type: "Bearer", expires_in: 3600, refresh_token, scope }`. Access tokens last an hour; refresh tokens 60 days from last use. `grant_type=refresh_token` with `refresh_token`, `client_id`, `resource` returns a new pair and retires the old refresh token (a retired one presented again after 60 seconds ends the connection). A refresh token that no longer works answers `invalid_grant`.

**Sign-out.** `POST /oauth/revoke` (RFC 7009) with `token` and `client_id` ends the whole connection: both tokens stop working at once. It always answers 200.

**The MCP endpoint** answers 401 with a `WWW-Authenticate: Bearer resource_metadata="…"` challenge when the token is missing or no longer valid, and 403 `insufficient_scope` when the token lacks a scope a tool needs.

## Tools

| Tool | Inputs | Returns |
| --- | --- | --- |
| `get_account` | | display name, email, balance (credits and money value), workspaces count, top-up address |
| `list_workspaces` | | id, name, role, balance where the member may see it |
| `list_models` | `kind?` (image, video, audio, 3d, upscale) | id, name, kind, recommended, one line, limits, a "from" price |
| `get_model` | `id` | sizes or resolutions, lengths, shapes, references, options, prices, notes |
| `list_voices` | | voices for speech: id, name, description, kind |
| `estimate_cost` | `kind` (image, video, audio, 3d, upscale, final) + the matching tool's fields | credits, breakdown, balance, `enough` |
| `generate_image` | `prompt`, `model?`, `size?`, `aspect_ratio?` or `width`+`height`, `count?` (1 to 4), `references?`, `transparent_background?`, `image_set?`, `seed?`, `workspace_id?`, `project_id?`, `request_id?` | `{ takes, notes }`; waits up to 40 s for the pictures |
| `generate_video` | `prompt`, `model?`, `resolution?`, `duration_seconds?` or `"auto"`, `aspect_ratio?`, `start_frame?`, `end_frame?`, `references?`, `audio?`, `negative_prompt?`, `seed?`, `camera_fixed?`, `output_format?`, `mode?` (new, extend, edit) + `source_generation_id?`, `draft?`, `workspace_id?`, `project_id?`, `request_id?` | the take, at once |
| `generate_audio` | `task` (speak, reference, dub, split) + that task's fields | the take |
| `generate_3d` | `model`, `prompt?`, `images?`, the model's options | the take |
| `upscale` | `source`, `target?`, `version?`, `fps?`, `model?`, `request_id?` | the take |
| `finalize_draft` | `draft_id`, `resolution?` (1080p, 4K), `output_format?`, `request_id?` | the take |
| `get_generation` | `id`, `wait_seconds?` (0 to 50) | the take; with a wait, returns as soon as it finishes |
| `list_generations` | `kind?`, `status?`, `limit?` (up to 50), `cursor?` | takes, newest first, `next_cursor` |
| `cancel_generation` | `id` | the take after cancelling |
| `list_assets` | `kind?`, `limit?`, `cursor?` | library files, `next_cursor` |
| `import_asset` | `url`, `name?` | `{ asset }` |
| `create_upload` | `filename`, `mime`, `bytes` | roor's `upload_url` (valid 5 minutes), `headers`, `part_size`, `part_count`, `key` (opaque). PUT part n of `part_count` to `upload_url/n`, each `part_size` bytes but the last; with one part, PUT the file to `upload_url`. A part of the wrong size or type aborts the upload. Older servers name no parts: one PUT. |
| `complete_upload` | `key` | `{ asset }` (completing twice gives one file) |

A reference, frame or source is `{ asset_id }` or `{ generation_id, index? }` and must be the caller's. The take object is in the README.

**Errors.** Sign-in problems are HTTP statuses. Everything else is a tool result with `isError: true` and `structuredContent: { code, message, … }`: `insufficient_credits` (`needed`, `balance`, `top_up_url`), `invalid_params` (`field`, `allowed`), `model_unavailable` (`available`), `refused_by_policy`, `rate_limited` (`retry_after_seconds`), `not_found`, `account_locked`, `request_conflict`, `allowance_exhausted`, `storage_full`, `not_cancellable`, `unavailable`.

**Never twice.** A spending call with `request_id` (up to 64 characters) is recorded before anything is charged, per connection. The same id with the same arguments answers with the takes the first call started and charges nothing; with other arguments it is `request_conflict`. A call refused before anything started leaves no record.
