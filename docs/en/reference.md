**English** | [简体中文](../zh-CN/reference.md)

# Reference

This page lists the configuration, chat commands, message handling rules, notifications, state file, and known limits of paseo-feishu. For installation and first use, see [Setup](./setup.md).

Feishu and Lark are the same product under two names. This page writes "Feishu/Lark" for the product and uses `feishu` in names that appear in code, such as environment variables.

The bot's replies and card labels are Chinese strings in version 0.2. This page quotes them verbatim and gives their meaning.

## Configuration

The plugin reads its configuration only from environment variables. It has no configuration file and no plugin settings. The daemon inherits its environment at startup; the plugin inherits that environment and reads its configuration once when it starts. Later terminal exports or shell configuration edits do not update the running daemon's environment. Neither `paseo plugin reload paseo-feishu` nor `paseo reload` imports your terminal's new environment variables. After changing a variable, start the daemon again from the updated environment. A daemon restart interrupts running tasks, so wait for those tasks to finish.

After changing `PASEO_FEISHU_OWNER_OPEN_ID`, check the last 6 characters of `ownerId` in the new `startup.config.loaded` entry to verify the value in use. `sender_not_allowed` means the SDK received the message, but its sender does not match the plugin's configured authorized user. The daemon can still hold an old value even when your terminal shows the correct one. Note that **`open_id` is scoped strictly per Feishu/Lark app** (the same user has a different `open_id` in different Feishu/Lark apps running on the same host).

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PASEO_FEISHU_APP_ID` | Yes | none | App ID of the Feishu/Lark app. Starts with `cli_`. |
| `PASEO_FEISHU_APP_SECRET` | Yes | none | App Secret of the Feishu/Lark app. |
| `PASEO_FEISHU_OWNER_OPEN_ID` | Yes | none | open_id of the one authorized user in this app. Starts with `ou_` (app-scoped). |
| `FEISHU_DOMAIN` | No | `feishu` | `feishu` or empty: Feishu in China (`https://open.feishu.cn`). `lark`: Lark international (`https://open.larksuite.com`). Any other value is used as a full URL, for a private deployment. The value is case-insensitive for `feishu` and `lark`. |
| `PASEO_URL` | No | `ws://127.0.0.1:6767/ws` | WebSocket address of the Paseo daemon. |
| `PASEO_PASSWORD` | No | none | Plaintext daemon password. Not needed when the daemon has no password. |
| `STATE_FILE` | No | `$PASEO_HOME/plugins-data/paseo-feishu/state.json` | Path of the state file. |
| `PASEO_HOME` | No | `~/.paseo` | Used only to derive the default `STATE_FILE`. |

Those three Feishu variables were renamed from `FEISHU_APP_ID`, `FEISHU_APP_SECRET`, and `FEISHU_OWNER_OPEN_ID` to the `PASEO_FEISHU_*` prefix with no legacy compatibility fallback. If startup detects a non-empty legacy name whose new `PASEO_FEISHU_*` name is unset, it throws an error listing the required rename and stays idle; all other variable names are unchanged. If any required variable is missing or empty, the plugin logs the missing names and stays idle (neither Paseo nor Feishu/Lark connects, while `paseo plugin ls` still shows `running`).

`PASEO_URL` accepts only a TCP WebSocket address. Unix sockets are not supported. `paseo-plugin.json` requires Paseo **`>= 0.8.0`** (which provides disk-persisted `MessageReceipts` deduplication); restart idempotency relies on `MessageReceipts` with no separate runtime capability probe, so do not point `PASEO_URL` at an older daemon below `0.8.0`.

## Chat commands

Any text outside this table is not a command. While a session is bound, the plugin sends it to the agent as a prompt.

| Input | Effect |
| --- | --- |
| `/sessions` | Sends the session picker card. |
| `/overview` | Shows one status card for the Paseo daemon, the host machine, and every session. Read-only: it never changes the binding. |
| `/status` | Shows the bound session title, short directory and current state. |
| `/behavior` | Shows how a message is handled while the agent is busy; `/behavior queue\|steer\|interrupt` switches it. |
| `/queue` | Lists queued messages; `/queue clear` empties the queue. |
| `/shell <command>` | Runs a command on the host machine and returns the result as a card. |
| `/shell` | Lists the five most recent jobs and their states. |
| `/shell log <id>` | Shows the current output of one job. |
| `/shell kill <id>` | Verifies target PID identity (`liveChildren` in-process or Linux `/proc/<pid>/environ` `PASEO_FEISHU_JOB`) and ends its process group |
| `/help` | Opens local navigation, including when unbound or Paseo is offline. |
| `/history` | Shows the latest ten user/assistant excerpts and resets the paging position. |
| `/history more` | Shows earlier excerpts; first run `/history`. |

Commands are case-sensitive; surrounding whitespace is ignored. `/sessions`, `/overview` and `/status` must be the whole message. The exact first word `/help`, `/history`, `/behavior`, `/queue` or `/shell` is always handled locally, including invalid arguments (which return usage). `/helpful`, other provider commands such as `/compact`, and ordinary Chinese text keep the normal forwarding behavior.

History uses projected SDK pages, filtering out reasoning and tools. Each command scans at most five pages of 50 entries, displays up to ten messages in sequence order, and buffers undisplayed excerpts in memory. Each excerpt is at most 1,000 characters; card text is limited to 12,000 with explicit truncation guidance to Paseo. A successful card send advances the position; failed reads or sends leave it unchanged. Switching, restarting or an invalid timeline cursor resets it. Read errors and gaps are reported separately from empty history. The menu configuration is described in [Setup](./setup.md#optional-bot-menu).

## Message handling

For each incoming message, the plugin applies the following rules in order and stops at the first match.

| Condition | Behavior |
| --- | --- |
| The sender is not `PASEO_FEISHU_OWNER_OPEN_ID`, the chat is not private, or the sender is a bot | Dropped without a reply. |
| The message is not text | Dropped without a reply. |
| The message is a local command listed above (including invalid `/help` or `/history` arguments) | Runs local navigation or replies with usage, without an agent turn. |
| A session switch is in progress | Replies "切换中：此消息未发送，请切换后重发。" (switching; message not sent). |
| No session is bound | Sends the picker card. The message is not forwarded. |
| Paseo is not connected | Replies "Paseo 未连接，消息未发送" (Paseo not connected; message not sent). The message is not queued. |
| A session is bound and Paseo is connected | Sends the message to the bound agent. |

The plugin deduplicates messages by Feishu/Lark `message_id`. If Feishu/Lark redelivers a message, the agent does not receive it a second time. Messages that pass the channel checks are recorded before local routing or forwarding.

After a message is sent to the agent, the bot replies with one of four results:

| Reply | Meaning |
| --- | --- |
| Paseo 已受理（非任务完成），进展将在回复卡显示。 | Paseo accepted the message. This is not the agent's answer. A notification follows when the turn ends. |
| 发送结果不确定，请到 Paseo 核对，未自动重发 | The request was sent but no confirmation came back. The plugin does not resend, to avoid running the prompt twice. |
| 当前会话不可用（不存在或已归档），消息未发送，请重新选择会话。 | The bound agent no longer exists or is archived. |
| Paseo 拒绝了这条消息，消息未发送。 | Paseo rejected the message. |

## Cards

| Card | Title | Buttons |
| --- | --- | --- |
| Session picker | Paseo · 选择会话 | One **切换** (switch) per unbound agent, a **当前** (current) label in that place for the bound agent; **上一页** (previous) and **下一页** (next); **刷新** (refresh). |
| Current session | Paseo · 当前会话 | **选择会话** (choose session), **历史** (history), **命令说明** (commands). |
| Help | Paseo · 帮助 | The local navigation buttons. |
| Commands | Paseo · 命令说明 | The command list, plus **帮助** (help) and the other local navigation buttons. |
| Status | Paseo · 状态 | **刷新** (refresh), **选择会话** (session picker), and local navigation. |
| History | Paseo · 会话历史（摘录） | **更早** (earlier, when available), **回到最新** (latest), and local navigation. |
| Approval / Plan / Mode | Paseo · 审批请求 / Paseo · 计划审阅 / Paseo · 模式切换 | Action buttons (synthesizes default allow/deny when omitted, or renders 3+ actions; plan cards include a truncated plan excerpt). |
| Question | Paseo · 提问 | Single-select option buttons (plus inline custom-answer `form` when `allowOther` is true) + skip/cancel; multi-select, free text, or multi-question render a Card 2.0 `form` with submit + an external skip/cancel button. |
| Handled / Expired | Paseo · 已处理 / Paseo · 请求已过期 | None. |

Buttons use at most two equal-width columns per row. A single button fills its row, with the native centered label. Deny is a plain button, not a red one: declining is the safe exit, so emphasis stays on the action that actually runs something. Local navigation never points back at the card it is on: the current-session card has no **状态** (status) button, and the commands card returns to the help card with **帮助**.

Session selection takes two levels: pick a workspace, then a session inside it. A single flat list grows harder to search as sessions accumulate, and Paseo itself is project → workspace → agent, so the Feishu side keeps the same shape.

The first level shows one row per workspace: name, project name, session count, and how many are running or waiting. The row holding the bound session is marked 当前 (current). Five rows per page, ordered by most recent activity. The second level shows one row per session: a bold title, then provider, status, directory, and relative activity time on the next line, with the **切换** (switch) button in the same column. In that right-hand slot the bound session shows `当前` (current) instead of a button, because switching to it would only send the same card again; the placeholder keeps every title on the same left edge. Activity times are relative ("2 分钟前") rather than clock times, because the question a picker answers is how recent a session is, not what time it was. The full clock format is still used in history excerpts, where each message needs an absolute time.

The second level offers **返回 workspace** (back to workspaces). Refresh stays on the level you are on, so refreshing a session list does not bounce you back to the workspace list. Expanding a workspace uses the most recent listing (up to 60 s old), because a card callback has only 3 seconds.

The reply card leads with the session title and the assistant text, and closes with the last-event time. Header colour marks only states that need you: 处理中 and 正在使用工具 (working) are blue, 等待授权 and 等待回答 (needs approval or an answer) are orange, 已完成 is green, 失败 is red, and 已取消 is grey. While a turn is running with no public assistant text yet, the body reads 等待公开进展… (waiting for visible progress); a finished turn with no text reads 暂无公开助手内容 (no public assistant content).

The channel checks callback structure and identity once. Picker and permission/question cards check `chatId === binding.chatId` (rejecting cards forwarded into group chats), and approval/question callbacks authenticate against process-local 16-hex short tokens bound to the active session generation. History paging uses the latest history card's message ID.

**Status card.** `/overview` answers "is Paseo healthy and what needs me" without touching the binding. It has three parts.

- **Paseo daemon**, read through `daemon.get_status`: version, pid, uptime, listen address, relay endpoint, and provider availability. Providers are listed only when unavailable, each with its error; a healthy set is summarized as one line. The plugin's own connection state is shown separately, because "daemon alive" and "this plugin can send" are different facts.
- **Host**, read from the machine the plugin runs on: hostname, platform, core count, 1/5/15-minute load, used and total memory, uptime, and the plugin process's own RSS.
- **Sessions**, split into waiting for you, running, and idle. Sessions with pending approvals are always listed; idle ones stop at eight with a count for the rest.

The card header turns orange when any part is degraded: unreadable daemon state, a disconnected plugin, an unavailable provider, or a session waiting on you. When the daemon cannot be reached, the card says so and shows the reason instead of silently omitting the section. The daemon read has a 5-second ceiling, and the request opens its own short-lived connection so status checks never disturb the live session.

`daemon.get_status` exists only on the lower-level client, not on the public `PaseoApi`, so the plugin imports `@getpaseo/client/internal/daemon-client` for this one read. That path is documented upstream as an unsupported implementation detail; if it disappears, the status card loses the daemon section and the rest keeps working.

**When the agent is already running.** `/behavior` decides what happens to a new message; the default is `queue`:

| Mode | Behavior |
| --- | --- |
| `queue` | Store it and send it after the current turn ends. Default. |
| `steer` | Insert it into the current turn. |
| `interrupt` | Interrupt the current turn, then send it. |

`queue` is not part of the upstream protocol: `activeTurnBehavior` only has `interrupt` and `steer`, and the desktop app's queue is its own in-memory frontend state. So the plugin owns this queue and persists it per agent in the state file, surviving a restart.

One message leaves the queue per turn: each queued message gets its own turn, and the agent is never flooded. Queue flushes (`precheck` -> persist `inFlight` with `origin: "queue"` and stable `clientMessageId` -> `dispatchSend`) and idle `queue` direct sends (`deliveries="claimed"` + `inFlight` with `origin: "queue"` and stable `clientMessageId`) share the same durable `inFlight` + Paseo `MessageReceipts` idempotency path, so closing or crashing during a save or dispatch window restores them to `queue[0]` on restart and replays them idempotently without silent loss. By contrast, `steer` and `interrupt` direct sends persist `inFlight` with `origin: "direct_immediate"`: if the plugin closes or crashes before dispatch settles, startup never claims they were unsent and never queues them onto a later turn; instead it first sends a prompt asking the user to check Paseo before deciding whether to resend, and deletes `inFlight` (marking `deliveries="unknown"`) once that notice completes — whether it succeeds or fails (logging only `messageId`, `agentId`, and text length — no raw message text — on failure so the session is never blocked, while keeping it on disk to prompt again on the next restart only if shutdown interrupts delivery). Read-only precheck failures never dequeue or write `inFlight`; `not_connected` clears `inFlight` back to the queue head (and even if rollback save fails, `clientMessageId` enables safe idempotent recovery on restart); `unknown` clears `inFlight` without blind retry (prompting the user to check Paseo); and `rejected` / `archived` / `not_found` clears `inFlight` with a user notice. Each agent is capped at 20 queued messages; a full queue is refused with a message rather than growing without bound.

Queue insertion, `/queue clear`, `/behavior` switches, and session switches report success only after durable disk persistence succeeds; if `save()` fails, in-memory state rolls back and the bot explicitly reports failure rather than falsely confirming.

Any open pending permission or question on the bound agent (even when no turn is active, such as Codex plan approvals or async questions), as well as a short bounded `followUpWait` window after approving a plan or answering a question, counts as busy: in `queue` mode new text is enqueued, and the queue never flushes while a pending request remains open (because sending normal text to the daemon sets `clearPendingPermissions: true`). When the last pending request settles, the turn is idle, and the hold window clears, the queue advances automatically. `steer` merges into the active turn; `interrupt` uses Paseo's native `activeTurnBehavior: "interrupt"`. On turn end, the queue advances only after deduplicating `turn_ended`.

**Running commands on the host.** `/shell` spawns its own process from the plugin. It does not go through Paseo and produces no agent turn. It exists for updating a plugin, upgrading the system, or restarting Paseo — none of which should require picking a session first.

It uses the `$SHELL` the daemon inherited (falling back to `/bin/sh`), not a hard-coded `/bin/sh`. The command runs in a subshell, so a command's own `exit` cannot end the shell before the exit code is written, and each command stays independent of the next. stdin is `/dev/null`: commands that want input — `sudo` asking for a password, an editor — get EOF and fail immediately instead of hanging on input that will never come.

The default working directory is the bound session's workspace directory; with no binding, or when the daemon does not report a directory, it falls back to the plugin's process directory. The command itself is not confined to that directory — `cd` anywhere the daemon's user can reach.

**Persisted before start, result later.** Before spawning a child process, the plugin atomically persists a `status: "starting"` record containing `jobId`, `cwd`, `command`, and `logPath` (if saving fails, it rolls back and never spawns). The command then detaches into its own process group with `PASEO_FEISHU_JOB=<id>` in its environment, the subshell atomically writes `${id}.pid` on its first line (with an atomic host fallback write after `spawn`), and both the log and exit code are written to files (in a `jobs/` directory next to `$STATE_FILE`). Exit/close listeners are attached synchronously on `spawn`, and same-process `liveChildren` entries require the child to still be live (not exited) so kills remain reliable across platforms. On restart, startup probes lingering `starting` records against `.exit` -> `.pid` -> `.log` to recover running/finished jobs or warn the user, and `/shell kill <id>` verifies `PASEO_FEISHU_JOB=<id>` in Linux `/proc/<pid>/environ` to prevent signaling an unrelated PID after PID reuse (refusing kill with host-verification instructions on mismatch, unreadable `/proc`, or non-Linux platforms). In the tiny window between OS `exec` and the subshell's first line writing `.pid`, a restart that finds only `.log` recovers log viewing via `/shell log <id>` and fills `pid` on subsequent polls, while `/shell kill <id>` refuses without falsely reporting success. When recovery discovers an already-finished job, the plugin delivers the result card (or text fallback) first and persists `notified: true` only after delivery succeeds (reducing dropped cards during recovery save shutdown, while rare edge cases may still drop or duplicate a card; `/shell log <id>` remains available). This is deliberate: `/shell systemctl restart paseo` takes the plugin down with it, and the result can only arrive after the restart.

Polling runs only while a job is unfinished, once every two seconds; with nothing running it holds no timer.

**Dangerous commands need one confirmation.** When a command matches the list (`rm`, partitioning and disk tools, shutdown or reboot, stopping a service, killing processes, system package installs, dependency installs, anything touching Paseo itself, `git reset --hard` or forced pushes, recursive permission changes, `sudo`, overwriting system files), the plugin sends a confirmation card first and only runs it after you press 执行 (run). This is a **confirmation** list, not a deny list: one `sudo` rephrases the same action, and the list neither stops that nor tries to. Its job is catching a slip of the hand, so it asks once too often rather than too seldom.

Only the last 3,000 characters of output come back; the full log stays in its file and the card shows the path. A non-zero exit code turns the card header red, and a missing exit code (killed by a signal) turns it orange.

**Old cards expire.** Each new picker card increments the picker revision and records the new card's message ID. If a clicked card's message ID or revision does not match the record, the plugin answers "卡片已过期，请重新打开" (card expired; reopen it). Send `/sessions` to get a current card.

**Callback time limit.** Feishu/Lark requires a response to a card click within 3 seconds. If the handler has not answered after 2.5 seconds, the plugin returns a loading toast, so the response stays inside the limit. Other toasts are info, warning, and error. Switching, refreshing, and approving continue in the background, and the plugin updates the card or sends a text reply when they finish.

**No indefinite waiting.** Every wait on a network call has a ceiling, because one hung call used to silence the chat permanently:

| Wait | Ceiling | What recovers |
| --- | --- | --- |
| Live observation becomes ready | 10 s | The submission is refused and says so |
| One card write (progress, picker, final) | 10–15 s | The next frame writes; a hung create is retried instead of abandoned; a stale progress frame cannot repaint a sealed card |
| One timeline page for `/history` | 10 s | The next `/history` runs instead of queueing forever |
| Outbound Feishu/Lark REST call | 20 s | SDK-level; without it a hung API blocks the bot |
| One timeline read for the live card | 20 s | The read slot is released and the card marks its state as unverified; the next frame reads again |

The final-answer read-back has the same 15 s ceiling. When it times out, fails, or only reaches the tail of a long turn, the card says the result is incomplete rather than showing 「暂无公开助手内容」 for a read that merely failed.

A text message whose routing throws still gets a reply saying it was not sent. The history and card limits exist because both run inside a serialized chain: without them, one hung call queued every later request behind it, and the bot answered nothing at all.

Card clicks use their own queue, separate from messages. A message handler that is still waiting therefore cannot block an approval or a picker click.

**Card format.** Cards use card JSON 2.0, which needs Feishu/Lark client version 7.20 or later. Older clients show the card title and an upgrade prompt.

**Update limits.** Feishu/Lark allows a card update only within 14 days of sending the message, and at most 5 updates per second for one message.

## Notifications

Notifications go only to the currently bound agent. With no bound session, the plugin sends none.

| Event | Condition | What you receive |
| --- | --- | --- |
| An agent turn ends | The agent is currently bound and the turn has an ID | The current turn updates its reply card and sends a short notification; a late older turn sends a separate text result. |
| An agent requests permission or asks a question | The agent is the bound agent | An interactive approval/plan/mode/question card, or a notice card telling you to handle it in Paseo. |
| A permission request is resolved elsewhere | A card for it exists (or is being sent) | The card updates to "已在 Paseo 处理" (handled in Paseo), including immediately after an in-flight `sendCard` resolves. |
| An agent is archived | The agent is the bound agent | Open request cards are marked expired, any queued messages are cleared and listed to the user, and a text notice reports the binding is unavailable (without auto-unbinding). |

`<title>` is the agent's title. If the agent has none, it is the first 8 characters of the agent ID.

**Live replies.** The plugin updates one card from public assistant messages, at most once per second. The final card shows up to 12,000 characters. If the card fails, a text notification carries the result. A late end event from the currently bound agent gets a separate text result with its turn ID, once; it does not change the current reply card. Retired cards are not cached. If an end event arrives with `turnId: null` while an active unsealed turn is running, it seals that turn and finalizes its reply card; otherwise it is ignored.

The end-event payload no longer carries the conversation (Paseo 0.13 sends an empty `timeline`). The final answer is read back by `turnId` through `context.paseo.agents.ref(...).timeline.refetch`, paging backwards at most 10 pages of 100 entries. A turn longer than that yields only the tail of its answer. If the read fails, the notification is sent without body text.

**Approval, question, and notice cards.** Requests map by Paseo `kind`:

- `tool`, `mode`: renders all provided actions (including 3+ actions such as `Allow once` / `Allow always` / `Deny`), or default Allow/Deny buttons when `actions` is omitted.
- `plan`: renders action buttons together with a safely truncated plan excerpt (up to 3,000 characters).
- `question`: parses `input.questions` via a strict allowlist. Single-question single-select prompts render option buttons (plus an inline custom-text `form` when `allowOther` is set); multi-select, free-text (`options: []`), and multi-question prompts use a Card 2.0 `form` (`multi_select_static` / `select_static` / `input`), with an external cancel/skip button. On validation failure, the plugin returns a toast and rotates the card's short token via `updateCard` so retries are not swallowed by SDK deduplication.
- `other` with valid `actions`: renders buttons; `other` without `actions` or malformed `question` payloads fall back to a read-only notice card pointing back to Paseo.

**No retry.** If sending a notification fails, the plugin logs the failure and does not retry. It records each notification's idempotency key before sending, so the same turn of the same agent, or the same permission request, never notifies twice. The cost is that a notification whose sending failed is not resent.

**Card lifecycle & expiry.** Open request cards issued during the current run expire and revoke their tokens when resolved elsewhere ("已在 Paseo 处理"), when switching sessions ("会话已切换"), or when archived ("会话已归档"). If a state change happens while `sendCard` is still in flight, the plugin immediately sends `updateCard` once `messageId` arrives. After a restart, clicks on older request cards receive "卡片已过期".

## Approvals and questions

When you click an action button, option button, or submit a Card 2.0 question form, the plugin:

1. Checks that the card `chatId` matches the active binding and validates the short token and (for forms) submitted `formValue` fields (rotating the token via `updateCard` on validation error).
2. Reads the agent's pending list once; if already absent, marks the request `resolved_elsewhere` and reports "该请求已处理".
3. On modern daemons advertising `features.ownedSubscriptions`, calls `DaemonClient.respondToPermissionAndWait` with the full `AgentPermissionResponse` (`selectedActionId` or `updatedInput.answers` keyed by `q.header`) and waits up to 5 seconds for the directed `agent_permission_resolved` ack; only that directed ack produces a definite terminal card ("已允许", "已拒绝", or "已回答：…").
4. If `respondToPermissionAndWait` times out/errors or on older daemons without `ownedSubscriptions` (falling back to short-backoff `refresh()` checks), when the request leaves `pendingPermissions` without a directed ack—including partial domain events such as OpenCode emitting only `{ behavior: "allow" }`—the plugin never guesses the answer and records the neutral `unconfirmed` state ("请求已处理，结果待核对").
5. Persists `decidedPermissions`, arms a short `followUpWait` on non-deny plan or question resolutions so queued messages do not race ahead of the follow-up turn launch, and advances the queue once the turn is idle and unblocked.

Repeated clicks on the same request submit once. If step 4 still sees the request pending, the bot replies "审批未成功（failed）…" without recording it as decided, so you can verify in Paseo before retrying.

## State file

The default path is `~/.paseo/plugins-data/paseo-feishu/state.json`, with mode `0600`. The plugin writes a temporary file, calls `fsync`, and then atomically replaces the state file.

| Field | Contents | Limit |
| --- | --- | --- |
| `binding` | Bound agent ID, chat ID, user open_id, binding revision, picker card message ID/revision, and expanded workspace ID | 1 entry |
| `deliveries` | Handled message IDs with a state: `claimed`, `accepted`, `rejected`, or `unknown` | Last 500 inserted |
| `notified` | Idempotency keys of sent notifications | Last 500 inserted |
| `decidedPermissions` | Handled permission/question request IDs with a result: `allow`, `deny`, `answered`, `resolved_elsewhere`, or `unconfirmed` | Last 500 inserted |
| `queue` | Per-agent FIFO queue of messages waiting for turn completion | 20 per agent |
| `inFlight` | Per-agent currently dispatching send (covers queue flushes, idle `queue` direct sends, and `steer`/`interrupt` direct sends, with stable `clientMessageId` and `origin` for restart policy) | At most 1 per agent |
| `sendBehavior` | Busy-time dispatch behavior (`queue`, `steer`, or `interrupt`) | 1 value |
| `shellJobs` | Persisted detached `/shell` background job records (`starting` pre-persisted before `spawn`, backfilled with `pid`/`running` after `spawn`; recovered finished jobs persist `notified` after result delivery) | Active/recent job records |
| `shellPending` | Pending dangerous `/shell` confirmation (locking creation-time `cwd` and expiration) | At most 1 entry |

The file does not store conversation content, passwords, or the App Secret.

The plugin drops records beyond each limit. After a restart, if Feishu/Lark redelivers an old message whose ID has fallen out of the newest 500, the plugin can forward it again.

**A corrupt state file.** If the file is not valid JSON or does not match the expected structure, the Feishu/Lark connection does not start, the log reports the file path, and the plugin does not overwrite the file. Repair or delete the file, then reload the plugin with `paseo plugin reload paseo-feishu`. Deleting the file loses the binding, so you must select a session again.

## Logs

Read the log with `paseo plugin logs paseo-feishu`. Common entries:

| Entry | Meaning |
| --- | --- |
| `Plugin ready` | The plugin loaded. It does not mean Feishu/Lark or Paseo is connected. |
| `missing required env: …` | The listed required variables are missing. The plugin stays idle. |
| `could not resolve bot identity …` | Feishu/Lark rejected the App ID or App Secret, the Bot capability is off, or the domain does not match the account. |
| `startup.session.loading` / `startup.session.ready` | State loading started / the session is ready. |
| `feishu.connected` / `paseo.connected` | The corresponding connection is established. `startup.ready` includes the current `paseoConnected` state. |
| `feishu.event.observed` | The SDK observed a message event, with its ID and type. This observer runs after the SDK's built-in handler. |
| `feishu.policy.rejected` / `feishu.message.rejected` | SDK policy / plugin filtering rejected a message. `reason` explains why; user IDs show only their last 6 characters. |
| `session.routed` | The message entered a command or forwarding branch. `/status` produces `action=status`. |
| `session.consume.started` / `session.consume.succeeded` | Saving the message deduplication state started / finished. A lone started entry can indicate a stalled state write. |
| `feishu.send.started` / `feishu.send.succeeded` / `feishu.send.failed` | A reply send started / succeeded / failed; failures log elapsed time, error type, HTTP status, Feishu `apiCode`, and `requestId` only (no `data.msg` or response body; check `apiCode` to diagnose permissions). |
| `feishu.channel.error` / `session.failed` / `startup.failed` | An SDK, session, or asynchronous startup failure. |
| `feishu.reconnecting` / `feishu.reconnected` | The Feishu/Lark connection is reconnecting / restored. |

New entries use a `[paseo-feishu]` prefix followed by one line of JSON. During message handling, `sourceMessageId` links routing and reply sends to the same input message. Generic error entries extract the error type, code, reason, HTTP status, Feishu/Lark `apiCode`, and request ID when the SDK supplies them without serializing complete requests, responses, or raw events; all outbound Feishu/Lark text and card send/update failure paths (`feishu.send.failed`, `feishu.card.update.failed`, and `session.failed` outbound branches) deliberately omit `errorMessage`, `causeMessage`, and `apiMessage` (`data.msg`) to prevent echoed user text or tokens from appearing in logs—diagnose permission or delivery failures by `apiCode` and `httpStatus`. Known App Secrets, Paseo passwords, Bearer tokens, and URL query parameters are redacted.

To investigate a missing reply, send `/status` in private chat, then rerun `paseo plugin logs paseo-feishu`. The command returns a snapshot rather than following live output. For rejection entries, inspect `reason`. After `session.routed`, use the same `sourceMessageId` to follow state saving and reply delivery. Error messages come from underlying libraries; review the log for sensitive content before sharing it.

## Lifecycle

- At startup, the plugin initiates the Paseo connection without waiting for it, loads the state file, and boots the serial executor with `startup` placed at the head of its event queue. Under the `startupDone` gate (blocking inbound handling and queue advances until startup finishes), any persisted `inFlight` entry with `origin: "direct_immediate"` (`steer`/`interrupt` direct sends) first triggers a verification notice (warning that the message may or may not have been sent and asking the user to check Paseo before resending), deleting `inFlight` and marking `deliveries="unknown"` after the notice either succeeds or fails (logging only `messageId`, `agentId`, and text length — no raw message text — on failure so it never stalls the session, while keeping it on disk to re-prompt on the next restart only when closed before completion), while `origin !== "direct_immediate"` entries carrying a stable `clientMessageId` are safely restored to `queue[0]` to replay idempotently against Paseo `MessageReceipts` (completed receipts short-circuit without re-execution, pending receipts return `agent_request_outcome_unknown` -> `unknown` notice, and unreceived messages send normally), legacy/unmarked `inFlight` entries without `clientMessageId` are cleared without resending alongside a notice asking the user to check Paseo, and finished unnotified `/shell` jobs are re-emitted; only then does `channel.start` open the Feishu/Lark long connection. A Paseo connection failure is only logged and still allows the Feishu/Lark connection to start; the SDK reconnects automatically, and messages arriving before connection receive "Paseo 未连接，消息未发送".
- If loading the state file fails, including when the file is corrupt, the Feishu/Lark connection does not start and the plugin stays idle.
- When stopping, `index.server.ts` returns an async `PluginCleanup` (`() => Promise<void>`) awaited by the Paseo host (`plugin-process.ts` within the host shutdown timeout), running `channel.stop()` in parallel with ordered backend teardown: even if cleanup runs during initial startup, it awaits `sessionReady` before running `session.close()` and then `paseo.close()` (`api.dispose()` then `daemonClient.close()`). `session.close()` itself never awaits external I/O (including `shell.start`), immediately clearing timers and settling pending text/card callbacks with shutdown feedback.
- The plugin never creates, archives, detaches, or stops an agent. Stopping the plugin does not affect running agents.

## Known limits

- Requires Paseo daemon **`>= 0.8.0`** (declared in `paseo-plugin.json`) for durable disk-backed `MessageReceipts` deduplication; because `ServerInfo.features` does not expose a separate capability flag, the plugin performs no runtime version probe and must not be pointed via `PASEO_URL` at a daemon older than `0.8.0` (where restart replay could re-execute an in-flight prompt).
- One daemon, one bot, one authorized user, private chat only.
- Text input only.
- Messages sent while Paseo is disconnected are neither queued nor resent (existing persisted `queue` / `inFlight` items stay intact and resume after reconnect).
- Although `/shell` pre-persists a `starting` record before `spawn` and atomically writes `${id}.pid` on the subshell's first line, a crash/shutdown right between OS `exec` and the `.pid` write can leave only `.log` briefly on restart; furthermore, restarted jobs verify `PASEO_FEISHU_JOB=<id>` in Linux `/proc/<pid>/environ` to prevent PID-reuse kills, so `/shell kill` refuses with host-verification instructions when `.pid` is missing, PID identity mismatches, `/proc` is unreadable, or the host is not Linux; in addition, for restart-recovered jobs, a very narrow TOCTOU window remains between verifying `/proc/<pid>/environ` and calling `kill(-pid)` (Node.js has no atomic `pidfd` signal API).
- In rare cases (such as shutdown while polling saves `notified`, or concurrency between automatic result notifications and `/shell log` / `/shell kill`), a `/shell` result card may be missed or sent twice; you can always inspect job output with `/shell log <id>`.
- Failed notifications are not retried.
- Deduplication and idempotency records keep the newest 500 entries each.
- Upstream limit 1 (no cross-client atomic send-if-idle): Paseo provides no atomic "send only if idle" operation; between read-only `precheck` seeing idle and `handle.send()` reaching the daemon, another client (such as Paseo Desktop) can start a turn concurrently.
- Upstream limit 2 (unresolvable transport `unknown` outcomes): if `handle.send()` or permission submission hits `unknown` on disconnect or timeout after dispatch may have occurred, the plugin cannot tell whether the daemon received it, so it clears `inFlight` without resending (or settles permissions as `unconfirmed`) and asks the user to verify in Paseo rather than risking duplicates.
- Upstream limit 3 (slow or absent follow-up launch after plan/question approval): Paseo gives no atomic promise of whether/when a follow-up turn starts after approving a plan or answering a question, and desktop approvals only broadcast domain events with no directed ack; the plugin uses a bounded `followUpWait` hold window, so an unusually slow launch beyond that window can still overlap with queued auto-advance.
- Upstream limit 4 (ambiguous domain events and `pending` daemon receipts): providers such as OpenCode may emit domain resolution events with only `{ behavior: "allow" }` and no action ID or answers, forcing neutral `unconfirmed` without a directed ack; likewise, if a message with `clientMessageId` stays in a daemon `pending` receipt across restart, `MessageReceipts` returns `agent_request_outcome_unknown` and the plugin clears `inFlight` with a verification prompt rather than overriding server idempotency.
- Dependency versions are not pinned. An upstream breaking change can make the plugin fail to load or run, and the plugin then needs an update.
- Not yet verified against a real Feishu/Lark app: the long connection, card rendering (including Card 2.0 `form` / `select_static` / `multi_select_static` / `input`), button/form callbacks, the 3-second callback limit, and real message delivery. Not yet verified on a real daemon: `turn_ended`, permission/question, and archive hooks firing, sending messages to an agent, `respondToPermissionAndWait` directed acks and form answer submission, and connecting with a password.
