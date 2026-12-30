# AGENTS.md — claude-prune

Instructions for AI coding agents working in this repository.

## What this project is

A single-purpose CLI that prunes a claude.ai consumer account: project-less web chats
and archived Claude Code (`/code`) sessions. It automates claude.ai's own private
backend API through a DevTools-attached, dedicated headless Chrome profile — there is
no official Anthropic API for consumer chat data. `--chatgpt` extends the same mechanism to
chatgpt.com chats.

## Layout

- `claude-prune` — zsh wrapper: checks Node ≥ 22, execs the engine. The ONLY entrypoint users run.
- `claude-prune.mjs` — the entire engine: Chrome lifecycle, CDP client (raw WebSocket via
  Node globals), API shims, pruning logic. No build step, no dependencies.
- `logs/` — timestamped run reports (`claude-prune-*.log`). Generated, never committed.

## Hard rules (safety-critical, do not weaken)

1. **Dry-run is the default.** Mutating operations require the explicit `--yes` flag.
   Never add a mode that deletes without it. Never default `--yes` in cron examples
   without a warning.
2. **Project chats are untouchable.** Chat delete targets MUST exclude any chat with
   `project_uuid` set. Do not "simplify" this filter. Pinned/starred and archived
   chats ARE valid delete targets (pinning is not protection) — keep enumerating all
   three chat sources.
3. **Only archived code sessions.** Delete targets MUST be `status === 'archived'`
   from a fresh enumeration. Active sessions may be running user work.
4. **Session-bound triggers cascade-delete with sessions.** Do NOT bulk-delete triggers
   by listing `/v1/code/triggers` — that endpoint's shape/availability has changed
   before. Only individually-addressable ids from a user-supplied `--ids` file.
5. **Everything runs inside the page context.** All API calls are `fetch` executed via
   `Runtime.evaluate` on a claude.ai tab so that cookies apply. Keep URLs ABSOLUTE
   (`https://claude.ai/...`) — relative fetches break when the tab sits on a login
   redirect. Never try to export/extract session cookies to use outside the browser.
6. **Dedicated profile only.** Chrome runs with `--user-data-dir=$PRUNE_PROFILE`.
   Never attach to the user's default Chrome profile (macOS TCC + consent prompts
   + privacy). If CDP won't come up, tell the user to close other Chrome instances
   of that profile; do not kill arbitrary Chrome processes.
7. **Login expiry handling:** detect via failed `/api/organizations` and exit 2 with
   the `--visible` instruction. Never attempt to automate the login itself
   (credentials, captchas, MFA). `--visible` continues the run in the SAME browser
   after login — never make the user log in and then start a second Chrome run (that
   pattern lost a fresh session to Cloudflare once). If a headless dry-run 403s right
   after a fresh login, that is a headless bot-block: the tool retries once with a
   brief headful window automatically before declaring the session gone.
   claude.ai's login cookie is SESSION-ONLY (Chrome discards it on close in every mode),
   which is why every fresh launch used to demand a re-login. The tool vaults cookies to
   `cookie-vault.json` inside the profile dir (mode 600) and re-injects them at start —
   do not rely on generic Chrome cookie persistence, it cannot keep session-only cookies.
   If a headful run still reports NOT LOGGED IN, only then is a real `--visible` re-login
   needed (exactly one; the vault refreshes itself).
8. **OpenCode store (`--opencode`):** the session running the prune (`$OPENCODE_SESSION_ID`)
   plus its ancestor/descendant lineage are NEVER delete targets. Only sessions whose
   `time_updated` is older than `--opencode-older-than=N` days qualify (this also protects
   live sessions). Deletes run in short per-chunk transactions so a live OpenCode server
   is not starved; `VACUUM` only when `--opencode-vacuum` is passed. Needs Node ≥ 22.13
   for `node:sqlite`.
9. **Copilot store (`--copilot`):** only `session-state/` entries backed by a target DB row
   or orphaned AND older than the cutoff are deleted; hidden dot-dirs there
   (`.session-operation-locks`) are NEVER touched. VS Code Copilot Chat files are only in
   scope when `--copilot-vscode` is explicitly passed.

10. **ChatGPT (`--chatgpt`):** opt-in only, never part of a default run. Delete targets are
   ALL non-pinned chats outside a project past the age limit -- archived AND non-archived (the user asked
   for this explicitly; do not add an archive gate). Pinned chats (`is_starred`) are KEPT --
   the opposite of claude.ai rule 2, also by explicit user request. Chats with a project marker
   (`gizmo_id` / `conversation_template_id` starting with `g-p-`) MUST stay excluded. The
   bearer token from `/api/auth/session` stays in the page (`globalThis.__pruneTok`); never
   return it to Node or log it. Same login rules as rule 7; a missing login on one site
   must not abort the other site's prune.

11. **`--all`** only switches on the opt-in targets (`--artifacts --stored-sessions --opencode --copilot --claude-code --chatgpt`). It MUST
   NOT imply `--yes`, `--copilot-vscode` or `--opencode-vacuum`.

12. **Artifacts (`--artifacts`):** opt-in only, never part of a default run -- the delete is permanent
   and immediate when the account's artifact trash is off. Targets are ONLY artifacts with
   `rel === 'mine'`, `deletable === true`, not `starred`, and `audience === 'owner'`. Shared or
   public ones, and any unknown `audience` value, are KEPT. In addition every session recorded on the
   artifact MUST be archived or deleted (explicit user request). Artifacts with no recorded session,
   a live session or a failed session lookup are KEPT.

13. **Stored sessions (`--stored-sessions`):** opt-in only, never part of a default run. One account-wide,
   irreversible request that covers ALL server-side copies of Claude Code sessions; it cannot be
   filtered. Never send it without `--yes`, not even to test the endpoint.

14. **Claude Code local transcripts (`--claude-code`):** opt-in only. Only entries of a project folder
   named after a session uuid are deleted, plus that session's `file-history/` and `session-env/`.
   `memory/` and anything unrecognized there MUST stay. Sessions listed in any config folder's
   `sessions/*.json` and `$CLAUDE_CODE_SESSION_ID` are NEVER targets, whatever their age; if that
   registry cannot be read, nothing is deleted.

15. **Age flags** go through `days()`, which exits 1 on anything but a number. Never parse one with a
   bare `Number()`: `NaN` makes every session count as old.

16. **One default age limit.** `--older-than` (default 10 days) applies to every target, cloud and local
   alike (explicit user request), except explicit `--ids`; cloud targets check it with `oldEnough()`. Items without a readable
   date are KEPT; a creation date is no substitute. The stored-sessions request cannot be filtered, so
   `--all` with an explicit non-zero `--older-than` MUST NOT send it unless `--stored-sessions` is
   passed too. Plain `--all` does send it.

## API notes (learned empirically, keep current)

- Org discovery: `GET /api/organizations` → `[0].uuid`.
- Chat list: enumerated from THREE sources and merged by uuid (learned empirically —
  pinned/starred and archived chats do NOT reliably appear in the sidebar listing):
  1. `GET /api/organizations/{org}/chat_conversations?view=sidebar&tree=false` → flat array.
  2. `GET /api/organizations/{org}/chat_conversations_v2?limit=100&offset=N&consistency=strong&archived=true`
  3. `GET /api/organizations/{org}/chat_conversations_v2?limit=100&offset=N&consistency=strong&starred=true&archived=false`
  v2 variants may 404 on some account states — ignore variant errors, keep the merge lenient.
  Fields: `uuid`, `name`, `project_uuid` (NOT `project_id`), `is_starred` (pinned), `is_archived`,
  `updated_at` (ISO-8601).
- Chat delete: `DELETE /api/organizations/{org}/chat_conversations/{uuid}`.
- Code sessions: `GET /v1/code/sessions?statuses=archived&limit=100`, cursor-paginated
  via `next_cursor`; body shape `{data, next_cursor}`. Delete: `DELETE /v1/code/sessions/{id}`
  (ids look like `cse_…`). Requires headers `anthropic-version: 2023-06-01` and
  `x-organization-uuid`.
- Triggers: `DELETE /v1/code/triggers/{trig_…}` works and returns an API error envelope
  (`not_found_error`) for unknown ids — treat 404-envelope as "already gone", plain
  `404 page not found` as "route missing". The list endpoint `GET /v1/code/triggers`
  has 404'd for the same account state that leaves DELETE working.
- A "Channel Root" agent (`/v1/code/agents`) CANNOT be deleted (`cannot_delete_root_agent`)
  — do not add agent deletion.
- Artifacts (observed 2026-12-26; the listing is confirmed by a dry-run, the delete call is read from
  the web client's JS and NOT yet exercised): every call needs the header `X-Frame-CP: go`, without
  it the backend answers 404 `not_found_error`.
  List: `GET /api/frame/artifacts?rel=mine&limit=100&org={org}` -> `{artifacts, next_page_token}`,
  next page via `&page_token=`. Fields: `id`, `title`, `rel`, `audience` (`owner`, `public` seen),
  `deletable`, `starred` (absent on every row of an account without pinned artifacts), `updated_at`.
  Delete: `DELETE /api/frame/{id}?org={org}`; 409 with `reason: "in_trash"` means already trashed.
  Trash: `GET /api/frame/trash?org={org}` -> `{enabled, days, items}` (`enabled: false` here);
  the client trashes via `POST /api/frame/trash/artifacts/{id}`.
- Artifact -> session link (observed 2026-12-30): `last_edit` is `{<kind>: ["cse_..."]}` (kinds seen:
  `chat`, `cowork`), `created_in` is `{kind, id}` and rare. `source` says `chat` even for Claude Code
  sessions, so do not use it. 10 of 76 artifacts had neither field.
  `GET /v1/code/sessions/{id}` answers 200 for existing sessions (archived ones too, so take the
  archived state from the listing) and 404 with `error.type: "not_found_error"` and
  `error.resource_type: "session"` for deleted ones.
- Stored sessions deletion (read from the web client's JS on 2026-12-30, NOT yet exercised):
  `POST /api/account/claude_code/stored_sessions_deletion` body `{"account_uuid": ...}` with
  `x-organization-uuid`; success is 2xx with a string `request_id`. The uuid is `GET /api/account` -> `uuid`.
- 429/5xx: retry once after ≥ 2s; keep pacing ≥ 250ms between deletes.
- Cloudflare may bot-block headless Chrome (403 "Just a moment..." HTML on
  `/api/organizations`). Two empirically confirmed triggers, both handled: (a) UA —
  cf_clearance is bound to the user-agent and headless mode's UA says "HeadlessChrome",
  so the tool pins one uniform `--user-agent` for every mode; (b) residual bot-blocking —
  the login check automatically retries once with a brief headful window.
- claude.ai's login cookie is session-only: Chrome discards it on every close regardless
  of mode, so on-disk profile persistence cannot keep the login. The tool saves cookies
  to `cookie-vault.json` in the profile dir (mode 600) after login and re-injects them
  via CDP `Storage.setCookies` at each run start.
- ChatGPT (from public userscripts; login, listing and pagination confirmed by a logged-in
  dry-run on 2026-12-22 -- 2158 chats, 3 pinned detected, no variant errors. The delete
  call is confirmed: 2154 chats deleted over two `--yes` runs, pinned ones kept. The first
  run's page went unresponsive after 1087 deletes and every later call timed out, hence
  the 5-consecutive-failures stop in the delete loop. The project marker is still unverified):
  session: `GET https://chatgpt.com/api/auth/session` -> `{accessToken}`; logged out it
  still answers 200 without `accessToken` (observed). All backend calls need
  `Authorization: Bearer <accessToken>`.
  List: `GET /backend-api/conversations?offset=N&limit=100&order=updated&<variant>` ->
  `{items, total}`, enumerated for `is_archived=false`, `is_archived=true`, `is_starred=true`,
  `is_archived=false&is_starred=false`, `is_archived=true&is_starred=false` and merged by id (first variant mandatory, the others lenient but logged). An item's own
  boolean `is_starred` is trusted; only when the field is absent does membership in the
  `is_starred=true` listing mark it pinned.
  The `is_starred=false` listings are required: on 2026-12-25 `is_archived=false` (and no filter
  at all) returned only the 3 pinned chats, while `is_archived=false&is_starred=false` paged
  through 94 more. Their items carry `is_starred: null`. `total` is unreliable (it said 29 there):
  page until an empty page, never stop at `total`.
  Fields: `id`, `title`, `update_time`, `is_archived`, `is_starred`, `gizmo_id`.
  Delete: `PATCH /backend-api/conversation/{id}` body `{"is_visible":false}` (no DELETE verb).
  A page evaluate on chatgpt.com hung until the 60s CDP timeout once (cause unknown, not
  reproducible); all ChatGPT calls go through `gptEval` (3 attempts, 30s fetch timeouts,
  returns `{error}` instead of throwing) -- keep new ChatGPT calls on that path.
  Unverified assumption: project chats carry a `g-p-...` gizmo id in this listing (they may
  not be listed there at all, which is equally safe).
- OpenCode local store (empirically, this install): SQLite at
  `~/.local/share/opencode/opencode.db`, WAL mode. Live tables: `session_v2` (children:
  `session_message`, `session_part`, `session_inbox`, `session_share`) + legacy `session`
  (children: `message`, `part`, `todo`). Other session-keyed tables WITHOUT reliable FK
  cascade: `blob_ref`, `instruction_entry`, `instruction_state`, `automation`, `job`
  (`session_id` + `child_session_id`) — but the table set drifts between OpenCode
  versions (`schedule` was renamed `automation`), so the prune discovers session-keyed
  tables/columns from `sqlite_master` + `table_info` instead of hard-coding them.
  Per-session diffs live in
  `storage/session_diff/<ses_….json>`. `time_updated` is epoch ms. All `session_id`
  columns are indexed.
- Claude Code local store (empirically, this install, 2026-12-30): `<config>/projects/<cwd slug>/`
  holds `<uuid>.jsonl` (transcript), `<uuid>/` (`subagents/`, `tool-results/`, `archived.json`, ...),
  `<uuid>.desktop-released.json` (Claude Desktop marker), `memory/` and `sessions-index.json`.
  Open sessions: `<config>/sessions/<pid>.json` with `sessionId`. Config folders seen: `~/.claude`
  and a `CLAUDE_CONFIG_DIR` of `~/.claude-terminal`. `~/.claude/transcripts/ses_*.jsonl` is not
  written by Claude Code and is left alone.
- Copilot CLI store (empirically, this install): SQLite at `~/.copilot/session-store.db`,
  WAL mode. Table `sessions` (id=uuid, `updated_at` ISO-8601 string) + children
  `turns`, `checkpoints`, `session_files`, `session_refs`, `forge_trajectory_events`,
  `assistant_usage_events`, FTS5 `search_index` (session_id column) — NO ON DELETE CASCADE
  and `foreign_keys` is ON, so a missed child table fails the whole delete. The table set
  drifts between Copilot versions; the prune discovers every table with a `session_id`
  column from `sqlite_master` + `table_info` instead of hard-coding them.
  Per-session state on disk in `~/.copilot/session-state/<uuid>/` (often orphaned when the
  DB row is already gone; `~/.copilot/vscode.session.metadata.cache.json` caches per-id
  metadata; `.session-operation-locks/` is runtime-internal). VS Code Copilot Chat
  histories: `workspaceStorage/<hash>/chatSessions/*.json`.

## Conventions

- Plain ESM, no dependencies, no TypeScript. Node ≥ 22 (global `WebSocket`).
- All server-side effects are logged line-by-line to `logs/claude-prune-<ts>.log`
  (DELETED / ALREADY_GONE / FAILED + summary). Keep that audit trail.
- Failures never throw out of the run: record, set exit code 3, continue.
- Test changes with dry-runs only:
  `./claude-prune` against the live account is safe. Never run `--yes` while testing
  unless the user explicitly asks. A clean-profile dry-run exiting with
  `NOT LOGGED IN (403)` exit 2 is the expected smoke test when no session exists.
- Update README.md's usage/env tables whenever flags or env vars change.
