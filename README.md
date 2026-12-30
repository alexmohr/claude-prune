# claude-prune

Recurring privacy cleanup for a **claude.ai consumer account** plus the local agent
session stores on your machine (**OpenCode**, **Copilot CLI**, **Claude Code**), and optionally a
**chatgpt.com account** (`--chatgpt`). Cloud targets are driven
through each site's own web API via a dedicated, headless Chrome profile; local stores are
pruned directly (no browser). No npm dependencies, Node ≥ 22 (`--opencode` needs ≥ 22.13
for `node:sqlite`).

**Repo:** <https://github.com/alexmohr/claude-prune>

> **Unofficial tool.** Anthropic provides no public API for consumer chat data, so this
> drives claude.ai's private web API and DevTools. Endpoints can change or break without
> notice — expect breakage over time and check the issues. Use at your own risk; deletions
> are final in the app (server-side purge takes up to 30 days). The `AGENTS.md` documents
> the discovered API shape to make repairs straightforward.

## Prune all the things

```sh
./claude-prune --all --copilot-vscode --opencode-vacuum         # dry-run first: see what would go
./claude-prune --all --copilot-vscode --opencode-vacuum --yes   # delete it all, no undo
```

Every target below in one run: claude.ai chats, archived code sessions and artifacts, **all**
server-side copies of your Claude Code sessions, ChatGPT chats, and the local OpenCode, Copilot
CLI, VS Code Copilot Chat and Claude Code stores. Anything updated in the last 10 days is kept,
cloud and local alike; add `--older-than=N` to change that. The one exception is the server-side
copies: they can only be deleted all at once, recent ones included, so `--all` skips them when you
pass `--older-than=N`. The keep rules below still apply. Needs the one-time
[setup](#setup-one-time-login--the-only-interactive-step), including the ChatGPT login.

## What it cleans

Every target except `--stored-sessions` and `--ids` only deletes items last updated at least 10 days
ago (`--older-than=N`). Items without a readable date are kept.

| Target | Rule |
|---|---|
| Web chats | every chat **not attached to a project** is deleted — regardless of whether it is normal, **archived, or pinned/starred** (project chats are never in scope; add `--keep="name"` for exceptions). Pinned chats live in a separate UI/API grouping, so they are enumerated from three sources (sidebar, archived, starred) and merged |
| Claude Code sessions (`/code`) | every **archived** session is deleted; active sessions are never touched. `--sessions-older-than=N` sets a different age limit for them |
| Routines/triggers | session-bound one-shots cascade-delete with their sessions automatically; optionally pass `--ids=<ids.json>` to verify/delete a known id list directly |
| Published artifacts (`--artifacts`) | your own claude.ai artifacts are **permanently** deleted once every Claude Code session recorded on them is **archived or deleted**. Artifacts of active sessions, artifacts with **no recorded session**, **pinned** artifacts and artifacts **shared** with anyone (people, organization, public link) are kept; `--keep="title"` applies here too |
| Stored Claude Code sessions (`--stored-sessions`) | requests "Delete sessions stored by Anthropic" (Settings > Privacy): **all** server-side copies of your Claude Code sessions, not only archived ones, **whatever their age**. Cannot be undone. Sessions on your computer and cloud sessions (`/code`) are not affected |
| ChatGPT chats (`--chatgpt`) | every chat **outside a project** is deleted -- **non-archived and archived alike** (unlike Claude Code sessions there is no archive gate). **Pinned chats** and chats inside a ChatGPT project are kept; custom-GPT chats are deleted; `--keep="title"` applies here too. Needs its own one-time login to chatgpt.com in the same dedicated profile |
| OpenCode local store (`--opencode`) | sessions in `~/.local/share/opencode/opencode.db` (legacy + `session_v2` tables) whose `time_updated` is ≥ `--opencode-older-than=N` days ago (default 10) are deleted with all their messages/parts/todos/blobs and `storage/session_diff` files; descendant sessions cascade; **the session running the prune (and its whole lineage) is never touched**, and sessions updated < N days ago (which covers live ones) are protected. `--opencode-vacuum` reclaims DB file space afterwards |
| Copilot CLI local store (`--copilot`) | sessions in `~/.copilot/session-store.db` older than `--copilot-older-than=N` days (default 10), with their turns/checkpoints/files/refs/trajectory/search-index rows, plus `session-state/<id>/` dirs, plus orphaned (no-DB-row) `session-state/` dirs older than N days, plus their metadata-cache entries. Hidden dot-dirs (`.session-operation-locks`) are never touched. `--copilot-vscode` additionally deletes Copilot Chat `chatSessions/*.json` files older than N days in VS Code `workspaceStorage` |
| Claude Code local transcripts (`--claude-code`) | sessions under `projects/` in `~/.claude` and every `~/.claude-*` config folder, last updated at least `--claude-code-older-than=N` days ago (default 10), with their subagent logs, tool results, `file-history/` and `session-env/`. **Open sessions, including the one running the prune, are never touched**, nor are `memory/`, settings, skills or the prompt history. Deleted sessions can no longer be resumed or rewound |

Important distinctions:
- **Pinning a claude.ai chat does NOT protect it** from pruning — use `--keep="exact title"`. On ChatGPT, pinned chats ARE kept.
- Chats are pruned by **project attachment** and age; code sessions by **archive state** and age.
- `--chatgpt` is opt-in and deletes **all** non-project, non-pinned ChatGPT chats past the age limit, non-archived ones included.

## Setup (one-time login — the ONLY interactive step)

```sh
cd path/to/claude-prune        # your checkout location
./claude-prune --visible       # Chrome window opens -> log in -> the SAME run continues with the cleanup
```

`--visible` logs in once and then keeps using that same Chrome window for the rest of the
run (dry-run or `--yes`). Your login is kept in a local cookie vault
(`~/.claude-prune-profile/cookie-vault.json`, mode 600, never leaves the profile) because
claude.ai's session cookie is session-only and Chrome would otherwise discard it at every
close — so later runs work fully headless with no login at all. If a headless run gets a
Cloudflare bot-block, the tool automatically retries once with a brief visible window;
you only ever need `--visible` again when the vault itself has expired.

ChatGPT needs a separate one-time login in the same window:
`./claude-prune --chatgpt --visible` (add `--no-chats --no-sessions` to skip the claude.ai
part). A missing login on one site does not stop the other site's prune; the run then
exits `2`.

The Chrome profile lives at `~/.claude-prune-profile` (separate from your everyday Chrome).
Never open that profile folder in another Chrome while the tool runs (one Chrome per
profile dir).

## Usage

```sh
./claude-prune                       # DRY-RUN: prints counts + sample titles, deletes nothing
./claude-prune --yes                 # actually deletes
./claude-prune --yes --keep="Chat A,Chat B"   # extra protected chat names (exact match)
./claude-prune --yes --no-chats      # sessions only
./claude-prune --yes --no-sessions   # chats only
./claude-prune --yes --ids=routines_export.json   # trigger ids: ["id",...] or [{id,name},...]
./claude-prune --headful --yes --sessions-older-than=30   # archived code sessions: 30 days instead of 10, run in a visible window
./claude-prune --opencode --no-chats --no-sessions        # dry-run the LOCAL OpenCode store only (no browser at all)
./claude-prune --opencode --no-chats --no-sessions --yes --opencode-older-than=10 --opencode-vacuum
./claude-prune --copilot --copilot-vscode --no-chats --no-sessions   # dry-run the LOCAL Copilot CLI + VS Code chat stores
./claude-prune --claude-code --no-chats --no-sessions     # dry-run the LOCAL Claude Code transcripts only
./claude-prune --all --older-than=30                      # keep the last 30 days everywhere instead of 10 (skips the stored sessions request)
./claude-prune --artifacts --no-chats --no-sessions       # dry-run: list the published artifacts that would be deleted
./claude-prune --stored-sessions --no-chats --no-sessions --yes   # only request deletion of the server-side Claude Code session copies
./claude-prune --chatgpt                                  # dry-run claude.ai AND chatgpt.com
./claude-prune --chatgpt --no-chats --no-sessions --yes   # delete ChatGPT chats only (archived and non-archived)
./claude-prune --all                                      # dry-run EVERYTHING: claude.ai + artifacts + stored sessions + chatgpt.com + OpenCode + Copilot CLI + Claude Code
./claude-prune --all --yes                                # delete everything in one run
```

`--all` is shorthand for `--artifacts --stored-sessions --opencode --copilot --claude-code --chatgpt` on top of the default claude.ai
prune. It does not imply `--yes`, `--copilot-vscode` or `--opencode-vacuum` -- pass those
explicitly.

`--older-than=N` sets the age limit in days for every target, cloud and local (default 10; `0` turns
it off). `--sessions-older-than`, `--opencode-older-than`, `--copilot-older-than` and
`--claude-code-older-than` override it for one target. The stored sessions request cannot be limited
by age: `--all --older-than=N` skips it (except with `0`) unless you add `--stored-sessions` yourself.

`--headful` runs the whole flow with a visible Chrome window. The tool already falls back
to this automatically when a headless login check hits a Cloudflare bot-block, so use the
flag only to force a visible run (e.g. for debugging).

Convert an Anthropic data export's routines file to the `--ids` format:

```sh
python3 -c "import json;d=json.load(open('claude_code_cloud/routines.json'))['claude_code_cloud'];json.dump([{'id':x['routine_id'],'name':x.get('name')} for x in d],open('routines_export.json','w'))"
```

## Scheduling

```sh
# crontab -e — monthly on the 1st at 09:00 (replace <checkout> with your absolute checkout path)
0 9 1 * * <checkout>/claude-prune --yes >> <checkout>/logs/cron.log 2>&1
```

Prefer running the dry-run once first; `--yes` is irreversible in the app
(server-side purge takes up to 30 days).

## Login expiry

Claude sessions last weeks to months. On expiry the tool exits `2` with:
`NOT LOGGED IN -- run: ./claude-prune --visible` — do that once, log in, done.
For ChatGPT the line is prefixed `CHATGPT:` and asks for `--chatgpt --visible`.

## Environment overrides

| Var | Default | Meaning |
|---|---|---|
| `PRUNE_PORT` | `9333` | CDP port of the automation Chrome |
| `PRUNE_PROFILE` | `~/.claude-prune-profile` | dedicated Chrome profile dir |
| `PRUNE_CHROME` | `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` | Chrome binary |
| `PRUNE_NODE` | `node` | node binary (must be ≥ 22) |
| `PRUNE_LOG_DIR` | `./logs` | report output dir |
| `PRUNE_OPENCODE_DB` | `$XDG_DATA_HOME/opencode/opencode.db` (else `~/.local/share/opencode/opencode.db`) | OpenCode SQLite database for `--opencode` |
| `PRUNE_COPILOT_DB` | `~/.copilot/session-store.db` | Copilot CLI SQLite database for `--copilot` (`session-state/` is taken from its dir) |
| `PRUNE_CLAUDE_DIRS` | `$CLAUDE_CONFIG_DIR`, `~/.claude` and `~/.claude-*` | colon-separated Claude Code config folders for `--claude-code` |
| `PRUNE_VSCODE_WS` | `~/Library/Application Support/Code/User/workspaceStorage` | VS Code workspaceStorage scanned by `--copilot-vscode` |

## Exit codes

`0` ok · `1` bad usage (e.g. an age that is not a number) · `2` not logged in (run `--visible`) · `3` Chrome/CDP/API failure (see report)

## Safety notes

- Chats attached to a project are structurally excluded from the delete targets.
- Only sessions with `status=archived` are deleted.
- `--artifacts` deletes only artifacts you own that are private to you, not pinned, and whose
  recorded sessions are all archived or deleted. There is
  no undo unless your account has the artifact trash enabled.
- ChatGPT: chats whose `gizmo_id` marks a project (`g-p-...`) are excluded from the delete
  targets, as are pinned chats (`is_starred`). Check the first `--chatgpt` dry-run's
  `keep(project)` and `keep(pinned)` counts against your
  account before using `--yes`.
- Anthropic retention carve-outs outlive this tool: flagged content (up to 2y),
  trust & safety scores (up to 7y), training-pipeline data (up to 5y if model
  improvement was enabled). For account-level records consult Anthropic's privacy
  center and, if applicable, file a GDPR Art. 17 request with Anthropic support.
- Deleted content does NOT disappear from previously downloaded **data-export
  copies** — delete those yourself.
- Credentials pasted into chats can't be un-leaked by deletion: rotate anything
  that was ever posted (WiFi/MQTT/API keys).
- `logs/` contains YOUR chat/session titles and ids from your account — keep it
  out of version control (gitignored by default).

## License

MIT — see [LICENSE](LICENSE).
