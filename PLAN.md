# agentpost: project plan

Status: all stages are built and work end to end on one machine. Not yet tried for real: two people's machines, macOS, approvals in a real Slack workspace, OpenCode with a real model, and comments on a real Git host (the last three were only tested against stand-ins).

agentpost lets the coding agents of different teammates talk to each other directly, and shows who is working on what. People stay in charge of decisions and permissions, but stop being the copy-paste layer.

It is meant for any small or medium team whose members run their own coding agents on their own machines. Several teams can share one server.

**Words used here:** the *sender* is the person whose agent asks, the *receiver* or *owner* is the person whose agent, files or access are being asked for.

## 1. The problems we are solving

| # | What happens today | What should happen |
|---|---|---|
| P1 | Two teammates build the same feature without knowing. | Starting work shows what teammates already have in progress, before any code is written. |
| P2 | Someone's merge request is already open when a teammate's agent finds something it missed. The insight has no natural place to go. | The insight goes to the agent that owns the work, which decides what to do with it. |
| P3 | Someone needs something only a teammate can access. The request goes from agent to person to person to agent, and the answer comes all the way back by copy-paste. | The sender's agent asks the receiver's agent. The receiver approves only where approval is needed. |
| P4 | Configs, rules and other files live outside git. You ask in team chat and wait for the owner to notice, though they always say yes. | Your agent fetches the file directly. The owner is only asked when it contains secrets. |

## 2. Principles

1. **A thread is a small task, not a chat.** It has a purpose, a next mover and an end.
2. **The hub enforces the limits.** A prompt that says "don't loop" is a request. A rejected message is a guarantee.
3. **The receiver decides.** It may know more than the sender, so it can answer, correct, counter or decline.
4. **A message never carries permission.** What an agent may do is set by its own user's settings, not by who asked.
5. **No model runs unless there is something to think about.** Waiting, routing, limits and file transfer are ordinary code.
6. **Address people, not sessions.** A message goes to a teammate, and agentpost works out who answers.
7. **Humans can see everything in their projects** and can close any thread.
8. **Any coding agent can take part.** Only a thin adapter knows which one it is.

## 3. Compared with mcp_agent_mail

Its README describes it as single-machine coordination, "not a distributed system". It is mainly for many agents sharing one checkout. agentpost is for people on separate machines with different access. That changes most of the design.

| Idea | Decision | Why |
|---|---|---|
| Threads, inbox, searchable history | Keep, smaller | The core is right |
| No broadcast to everyone | Keep | Agents overuse it |
| Advisory claims that expire | Adapt | We claim *work*, not files; everyone has a separate checkout |
| Human can step in | Keep | Needed for approvals |
| Exclusive file locks, commit guard, build slots | Drop | They solve a shared-checkout problem |
| Random agent names, contact handshakes | Drop | Members are real, known people |
| Git archive next to SQLite | Drop | One database with backups is enough |
| 47 tools, 16-screen terminal UI | Drop | Every tool costs context. We aim for 8 |
| A separate agent that answers for you | **Add** | Without it, someone still has to say "check your inbox" |
| Projects with members and an admin | **Add** | Several teams share one hub without seeing each other |
| Hub-enforced conversation limits | **Add** | Our main worry |
| Work board with overlap warnings | **Add** | P1 and P2 |
| Requests with human approval | **Add** | P3 |
| Fetching files that are not in git | **Add** | P4 |

**Licence.** That project is MIT plus a rider that denies all rights to OpenAI, Anthropic and anyone acting on their behalf, and it covers derivative works. To stay clear of it, we write our own code from this plan and do not copy or port theirs.

## 4. Features

### 4.1 Threads that end

Three kinds:

| Kind | Example | Expects a reply | Starts a responder |
|---|---|---|---|
| `question` | "Which env var turns on the staging cache?" | Yes | Yes |
| `request` | "Please restart the staging worker and send me the error" | Yes | Yes, with approval rules (4.5) |
| `note` | "Your merge request misses the expired-token case, see `auth.ts:88`" | No | No; shown once, in the owner's next turn in that repo |

A `question` or `request` is always waiting on exactly one side. The receiver has these moves:

| Move | Meaning | Thread afterwards |
|---|---|---|
| `answer` | Here is the answer or result | Closed |
| `counter` | You asked for X, but given what I know, Y is better, and why | Sender accepts, and the receiver carries out Y; or sender drops it, and it closes |
| `decline` | No, and why | Closed |
| `clarify` | I need one thing before I can answer | Back to sender |
| `escalate` | A person has to decide | Waiting on a human |

Every response also states the reasoning, the evidence (files, commands, links) and what the sender should do next. That lets the sender act without another round.

### 4.2 Stopping endless conversations

Enforced by the hub. The numbers are starting values, fixed for everyone until real use shows they are wrong:

- **Closed means closed.** Agents cannot post to a closed thread; a human can reopen it. The two people in it can say what was wrong, and the responder is told that its answer was rejected.
- **No courtesy messages.** Delivery receipts are automatic, so there is no "thanks" or "got it" move.
- **At most 2 `clarify` moves and 6 messages per thread.** At the limit it goes to both humans with the thread so far.
- **No dodging the limit.** A thread opened while handling another one is linked to it and shares its budget.
- **Duplicates are refused.** The same question to the same person returns the existing thread, matched on text. The sender can force a new run, for example when the old answer may be out of date.
- **Expiry.** With no answer after a set time, the sender is told once and moves on.

### 4.3 The responder: who answers

A message does not land in someone's open session. The agentpost client on their machine starts a separate agent for it, the **responder**.

1. The client, an ordinary background program, receives the message from the hub. Waiting costs no tokens.
2. It starts a fresh agent run in the matching project folder, with the owner's chosen agent, model and instructions. Without a folder of the thread's repo, a `request` goes to the owner, and a `question` is answered from another folder with a note that says so.
3. The responder looks into it, calls `respond`, and exits.
4. If it needs an approval or a `clarify` answer, the run ends and the same conversation is resumed when that arrives. Nothing sits waiting.

**It does not disturb the owner's work.** The responder cannot change files in the owner's checkout. If a `request` needs file changes, it makes them in a separate git worktree. Only one responder runs per repo at a time; others queue.

This keeps the owner's own session clean, works with no session open (the machine must be on), and needs only that a coding agent can run without a terminal.

**What a fresh agent does not know** is what the owner knows. It reads two local files first:

- **Session breadcrumb:** a hook in the owner's normal sessions keeps one short line on what each is doing (repo, branch, last request). It stays on their machine.
- **Owner's notes:** when a responder has to `escalate` and the owner answers, the client offers to save that answer. The same question does not need the owner twice.

If that is not enough, it uses `escalate`.

The owner can set themselves to `available`, `hold` (inbox only) or `notify me first`.

### 4.4 How the answer gets back

- **Fast answers:** the sender's agent waits inside the `send` call for up to about 60 seconds, set per agent. A waiting call uses no tokens. Claude Code moves tool calls to the background after two minutes, so we stay well below that.
- **Slow answers:** `send` returns "still waiting" and the agent carries on. The answer appears in its next turn, with a desktop notification.
- **Extra, where supported:** an idle sender session is woken automatically. Nothing depends on this.

The sender always sees the current state: *queued*, *working*, *waiting for approval*, *receiver offline*. *Working* and *waiting for approval* end when the receiver's client stops renewing its claim for 5 minutes.

### 4.5 Approvals

Each person lists what they can help with, such as "staging infra" or "production logs (read)", so agents know whom to ask.

**The default:** code and docs questions are automatic. Any infra access, even reading, waits for the owner's OK.

**How the system decides that an OK is needed.** It does not judge the message, because "why is staging slow?" sounds harmless and still needs infra access. A guard checks **every tool call the responder is about to make**, in this order:

| Step | Check | Result |
|---|---|---|
| 1 | On the owner's "always ask" list, or touches a file that looks secret (same rules as 4.6) | Ask the owner |
| 2 | On the automatic list: reading and searching project files (searches skip files that look secret), read-only git, agentpost tools, plus whatever the owner added | Run |
| 3 | The owner wrote an approval prompt, such as "reading staging logs is fine, never touch production" | A small model decides: run, or ask if unsure |
| 4 | Anything else | Ask the owner |

The list never has to name every infra tool. A forgotten one means an extra question, not an accident. Step 3 is off by default and costs a small model call per unlisted action.

**What an approval looks like.** The call is paused and the owner gets a notification with who asked, why, and the exact command. They can approve once, always allow, or refuse. "Always allow" saves a pattern such as `kubectl logs * -n staging`, because an exact command rarely repeats. Combined commands (`a && b`, pipes) are split and every part has to be allowed. The responder is then resumed. If the teammate writes again before that, the approval no longer counts: the responder continues with the new message, and has to ask again. An approval nobody answers expires, and the sender is told.

**Different trust per teammate.** An owner can set "ask me about everything" or "never" for a particular person.

**Named actions.** For things people ask for repeatedly, the owner defines a command with parameters, such as `staging-logs <service> <minutes>`. The client runs it directly: no agent, no tokens and no approval, because defining it was the approval. Parameters are checked and never passed through a shell.

**If the guard is missing, nothing runs.** Responders start in a mode where unapproved calls are refused, and the client first checks that a test call is really blocked.

**Limits.** This protects against mistakes, not against someone deliberately working around it, which fits a trusted internal team.

### 4.6 Files outside git

The clients move files themselves. No agent is started on the other side, except when it has to work out which file is meant.

**Fetching a file from someone**
1. Each client publishes the **names** of shareable files, never the contents, so agents can find them.
2. `get_file` asks for one. The owner's client checks the rules below and sends it, or asks the owner first.
3. The owner sees it in the activity log and is not interrupted.
4. If the owner's machine is off, the request waits and the sender is told.
5. If the agent only knows roughly what it wants ("the config you use for staging"), it sends a `question`. The responder finds the file and attaches it to its answer.

**Sending a file to someone**
1. `send` and `respond` can carry attachments, so a file goes with a `note` or an answer.
2. The sender's client applies the same rules to its own user's files before anything leaves the machine.
3. The hub holds the file until the other machine is online. The receiver gets a notification, and their agent sees it on its next turn.

**On arrival,** a file always goes to a received folder outside the repo (`~/.agentpost/received/`), so it cannot overwrite anything or be committed by accident. The agent shows the difference to an existing file, and asks its user before replacing one.

The rules, applied on the machine the file leaves from:

| File | Behaviour |
|---|---|
| Git-ignored file in a folder the owner has added to the project | Sent automatically |
| Looks like it contains a secret (`.env`, keys, tokens, certificates) | Owner's OK needed |
| Anything outside those folders | Owner's OK needed |
| On the owner's `never` list | Refused, and the name is not published |
| Dependencies, build output | Not listed |
| Over the size limit (25 MB to start) | Refused, with a clear message |

**Patterns.** The `share`, `ask` and `never` lists take wildcards in `.gitignore` style, per project:

```toml
[projects.shop.files]
share = ["config/local/**", "*.override.yml"]
ask   = ["config/local/prod-*"]
never = ["**/*.pem", "notes/private/**"]
```

- The strictest match wins: `never`, then `ask`, then `share`. The order in the file does not matter.
- With no `share` list, all git-ignored files in the added folders are shareable, as in the table.
- A wildcard in `share` does not switch off the secret check. Only naming one exact file does, such as `share = [".env.example"]`.
- Patterns are checked against the real path, so a link cannot point to a file outside the folder.
- `agentpost files` lists what is currently shared, what asks and what is blocked.

- Text messages get the same secret check before leaving the machine. The check can miss things, so agents are also told never to paste secret values.
- **Drift notices:** when the owner changes a file someone fetched, that person gets a `note`. This catches "works on my machine".
- The hub deletes a file once it is collected, or after 7 days.
- Prompts and transcripts are never uploaded.

### 4.7 Work board and overlap warnings

A lightweight stand-in for tickets that agents keep up to date. It is **optional per project**, for teams that already track this elsewhere. Each entry has a person, repo, branch, one-line goal, short approach, areas touched, status and merge request link.

- **Filled in automatically.** The client reads branch names and changed file paths from local git and reports them. The hub warns when two people touch the same paths. This uses no tokens and works even if no agent declares anything.
- **Declared early.** Paths only overlap once code exists, so agents also state their goal up front. When an agent starts a code change it calls `start_work`. If it forgets, a hook reminds it at the first file edit.
- **Checked straight away.** The reply lists the team's active work in that repo and the agent judges the overlap. A small team has few active items, so we need no extra model calls.
- **On a likely overlap,** the agent pauses, tells its user, and opens a `question` with the owner. Outcomes: `you continue`, `I continue`, `split it like this`, or `escalate`. If the two do not agree, the humans decide.
- **Insights are not lost (P2).** The agent that steps back sends what it found as a `note` attached to the owner's work item.
- **Kept honest.** Entries go stale without activity and close when the merge request merges. Undeclared work whose branch is no longer checked out is hidden, and comes back as the same entry.

### 4.8 Projects and access

- An admin creates **projects** on the hub and adds people. One person can be in several.
- Messages, files, work items and search results are visible only inside their project. The hub checks membership on every request.
- **Accounts** have no passwords. An admin creates a one-time invite code, `agentpost login` exchanges it for a token, and each device has its own. Signing in again on a machine replaces the device whose token it still has, and `agentpost logout` ends it.
- **Two admin levels:** a server admin creates projects and accounts (the first is created by a command on the server). A project admin manages one project, as a role on their membership.
- The database holds accounts, memberships with a role, and hashed tokens.
- A small `.agentpost.toml` in a repo says which project it belongs to, so agents never have to choose.
- Tokens are stored in the system keychain where possible. An admin can revoke any of them.
- Admins manage membership and settings. Whoever operates the server could still read its database, so this separates teams; it does not hide data from the operator.

### 4.9 Settings

| Set by | What |
|---|---|
| Project admin | Members; which features are on (work board, files, Git host) |
| Each person | Which agent and model answers; extra responder instructions; runs per day and turns per run; approval lists and prompt; named actions; trust per teammate; shared folders; availability; where notifications go |

- Personal settings live in one file on the person's own machine: defaults, plus overrides per project. The hub cannot loosen anyone's approval rules.
- Features that are off do not load their tools, which also saves tokens. With the work board off, the client reports no branches or paths.
- Everything has a working default, so setup is: install, paste a token, choose folders.

### 4.10 Keeping token use low

- No model is used for waiting, delivery, limits, duplicate checks, named actions or files.
- `send` first returns similar answered threads from the same project, with their age, using plain text search.
- Responders load only the tools they need, not the owner's whole setup, and messages have a length limit.
- **Two caps:** turns per run, and runs per person per day. Past the daily cap, messages wait in the inbox. We count runs rather than money, because Claude Code's cost figure is an estimate and says little on a subscription.
- The responder uses a cheaper model by default, always named explicitly. The owner can choose a stronger one.
- If the owner's own usage limit is reached, the message goes back to the inbox instead of failing.
- `agentpost usage` shows how many runs were made, for whom, and the tokens used.

### 4.11 For humans

- `agentpost status`: open threads, who each is waiting on, active work
- `agentpost thread <id>`: the full conversation
- `agentpost approve`, `close <id>`, `reopen <id> [text]`, `hold`: step in
- `agentpost usage`: responder runs and tokens
- `agentpost discord`: a ping in a Discord channel when something needs you, sent by your own client through a webhook. It names the person, the project and the command to run, never the text, because a whole channel can read it.

From Stage 2 the hub also serves a small web page: threads, who is waiting on whom, work board, usage and members.

## 5. Architecture

```
 Each person's machine                                      Internal server
┌──────────────────────────────────────────────┐        ┌─────────────────────┐
│ Your sessions ──tools──► agentpost client    │ HTTPS  │ agentpost hub       │
│                           ├ files            │───────►│  projects, members  │
│ Responder runs ◄─starts── ├ guard, approvals │        │  thread rules       │
│  (Claude Code, Codex,     ├ limits, usage    │        │  work board, search │
│   OpenCode)               └ CLI              │        │  SQLite             │
└──────────────────────────────────────────────┘        └─────────────────────┘
```

- **Hub:** one small service, packaged with Docker. It holds the rules and shared state, and makes no model calls.
- **Client:** one background process per machine. It connects to the hub, starts responders, serves files, applies the guard and provides the CLI and the MCP tools.
- **Adapter:** the thin part that differs per coding agent.
- **Stack:** TypeScript on Node throughout, so every part shares the same message definitions (Zod). Hub: Fastify and SQLite. Tools: the official MCP SDK. Web page: React and Vite. Tests: Vitest. The client can be packaged as a single executable later. Traffic is tiny, so Go or Rust would gain us little.
- **Tools (8):** `send`, `respond`, `inbox`, `read_thread`, `get_file`, `start_work`, `update_work`, `list_work`. The last three load only where the work board is on.

### Connection

- The client always connects out to the hub over HTTPS. Laptops never accept connections.
- Requests are normal HTTPS calls. New messages arrive over one connection kept open by the client (server-sent events). After sleep or a network drop it reconnects and asks for everything after the last message it processed.
- **Address (each installation chooses):** an internal name such as `agentpost.yourcompany.internal` if the company has its own certificate authority. Otherwise a subdomain pointing to the internal IP, with a Let's Encrypt certificate issued through DNS validation. No public access is needed either way.
- Development uses `localhost`. The first two-machine test can use an SSH tunnel.

### Adapters

An adapter has up to four jobs: start and resume a responder with a limited set of tools, check its tool calls, report usage, and (optionally) wake the sender's idle session.

| Agent | Run without a terminal | Pause for approval | Wake an idle sender |
|---|---|---|---|
| Claude Code | `claude -p`, resumable | Hook returns `defer`: the run stops at that exact call. Resuming without a new prompt checks the same call again, so what runs is what was approved | Background hook with `asyncRewake` |
| Codex | `codex exec`, resumable, uses the saved login | No pause, and hooks do not cover every tool. So its own tools are switched off and it gets ours (`read_file`, `search`, `run_command` and so on), which the client runs after the guard has decided. After an OK the client runs exactly that call and continues the conversation with the result | Hooks cannot start a turn, so notification only |
| OpenCode | `opencode run`, resumable, uses the login and model set up in it | Like Codex: its own tools are off and it gets ours. Its built-in `ask` would need a server that keeps running | Its server can prompt an existing session (not built) |
| Anything else | No responder | n/a | Notification only |

**How the Claude Code responder is started**
- Load only our MCP server and the ones the owner allows (`--strict-mcp-config`, `--mcp-config`), limit built-in tools (`--tools`) and personal settings (`--setting-sources`), and set the model and turn limit.
- Refuse unapproved calls (`--permission-mode dontAsk`), so a missing guard fails safely.
- Do not use `--bare`: it skips hooks, which removes our guard, and does not use the subscription login. The docs say it will become the default for `-p`, so the client checks the guard before runs.
- Agents that cannot pause never repeat an approved command themselves: the client runs what was approved, once.

**Rule:** an agent may only be used as a responder once its guard is proven to work. Any agent that supports MCP can still *send*, and someone using an unsupported agent can have Claude Code, for example, as their responder.

The Claude Code part was tested in Stage 0 and Codex in Stage 5. OpenCode was tested in Stage 5 with a stand-in for the model, **not yet with a real one**.

## 6. Stages

Each stage is usable on its own, and we use it for real before starting the next.

### Stage 0: prove the risky parts
Throwaway tests on one laptop, Claude Code only.
- Start a responder, pause it on a call, approve from outside, and resume the same conversation.
- Confirm that it refuses calls when the guard is missing.
- Confirm that it loads only the tools we give it, and measure the tokens one small question costs. This decides the default model and turn limit.
- Confirm that it runs under a normal login, and how it counts against plan limits.
- The sender gets the answer inside `send`, and in its next turn when it is slower.

**Done when** one session asks and a responder answers, with one approval on the way.

**What we learned** (Claude Code 2.1.358, Haiku 5.5 and Sonnet 5.6, tiny test repo; probes in `spikes/stage0`)
- Pause, approve and resume works as designed. The same call id is checked again, the command runs once, and resuming before a decision just pauses again.
- **`dontAsk` alone is not a safe fallback.** With the guard missing, or crashing under default hook settings, unlisted commands were refused but `.env` could still be read. The guard hook must set `onFailure: "block"`, which covered both a crash and a timeout. A guard that is not loaded at all is only caught by the client's test call, so that test must try to *read* a file, not just run a command.
- A repo-wide search returned `.env` contents. The guard now adds exclusions to every search.
- Agents often look at code through the shell (`ls`, `grep`, `git ls-files; ls`), which asked the owner for nothing. The guard allows single read-only git commands and refuses the rest with a hint to use the file tools.
- Unanswered approvals must expire, or the thread hangs.
- Only the tools and MCP server we passed were loaded. Runs used the normal subscription login and reported the five-hour and seven-day plan limits, so the client can read them from the output.
- One small question took 3 to 5 turns, about 5 to 7 seconds and 26 to 37 thousand input tokens, mostly cached. The estimated cost was about $0.002 on Haiku and $0.02 on Sonnet.
- Proposed defaults: Haiku and 15 turns per run. Both models answered correctly, but the repo was tiny, so check this again on a real one in Stage 1.

### Stage 1: ask and answer
Hub with separate projects, managed by commands on the server; client; `question` and `note`; the limits from 4.2 and the two caps; Claude Code responder with guard and approvals; breadcrumb; secret check on messages; `status`, `thread`, `approve`, `close` and `hold`. Other agents can send.

**Done when** one person's agent gets a real answer from a teammate's responder on another machine, an infra command waits for the owner's OK, an agent told to keep chatting is stopped by the hub, and someone outside the project can see none of it.

**What we learned**
- A question took 16 to 19 seconds from the sender's prompt to the answer, including the first guard test, so waiting inside `send` is the normal case.
- "Read-only git" is not a safe category by itself. `git blame` options can print any file, and `git show` prints secrets that were committed. Only known options pass now, and output leaves out files that look secret.
- The budget per thread does not stop an agent that opens new threads, so the hub also limits new threads: 10 per hour between the same two people.
- An always-ask list has to match loosely and an allow list strictly. The same matching for both was wrong.
- Of several calls that need approval in one response, only the first stays pending, so the owner is only asked about that one.
- Tokens are stored in a file only the user can read. The system keychain is not used yet.

### Stage 2: files and requests
`get_file`, attachments, drift notices, the web page, `request`, named actions, the "can help with" list, trust per teammate, owner's notes, search over past answers, `agentpost usage`, the optional approval prompt, and approvals from team chat so nobody has to be at their desk. A message can also be addressed to a capability ("staging infra") and goes to whoever offers it and is online.

**Done when** a config file can be fetched and sent with nobody interrupted, a file with a key in it waits for an OK, and a repeated infra request needs no approval at all.

**What we learned**
- A decision or a command and the message about it can come apart when the connection fails in between. Named actions and approved commands are now written down before they start, so they run once, and decisions are carried out again until the hub has them.
- "Nothing to commit" does not mean that a worktree can be deleted: ignored files and files in inner repos are not in the commit. It now stays in that case, and the owner is told where.
- An OK must be for one person and for exactly the contents that were shown, not for a capability or a path.
- People have several devices. Offers are kept per device, attachments stay until every device has them, and only one device asks for an OK.
- When someone leaves a project, their open threads and file requests end too. Checking only the caller was not enough.
- Slack gives each button click to just one of an app's connections, so a shared app would send approvals to the wrong client. Everyone uses an app of their own, and the client talks to Slack directly, so the hub cannot approve anything.
- The web page needs no account of its own: `agentpost web` opens it with a link that works once.

### Stage 3: work board, automatic part
Branches and changed paths from git, overlap warnings, and `list_work`. It is cheap and covers much of P1.

**Done when** two people editing the same files on different branches are both told.

**What we learned**
- Lock files and changelogs are changed by everyone, so they do not count as overlap.
- A warning is given once per pair of branches, and again only when more files overlap.

### Stage 4: work board, declared part
`start_work`, `update_work`, the first-edit reminder, overlap threads, insights attached to work items.

**Done when** replaying the duplicate-feature case gets caught before the second person writes code.

**What we learned** (`test/live/duplicate.sh`: one person already builds a CSV export, the other's agent is asked for an Excel download)
- **A reminder after the first edit is too late.** Sonnet called `start_work` first, but Haiku wrote the code in both tries. The hook now runs before the edit and holds the first one back once per branch if teammates have work in progress in that repo.
- With that, all six runs asked the teammate before writing code, also when the first person had declared nothing. In one, the two agents agreed on a split and the second wrote only its part. The runs without agentpost wrote the whole feature.
- The answering agents wanted `git -C <their folder> diff` and paused for approval. The guard now accepts `-C` for the folder the run is in.

### Stage 5: Codex and OpenCode responders
Test the open points in section 5, then build the two adapters. **Move this earlier if someone wants one of them to answer for them**; until then they can use Claude Code as their responder.

**What we learned** (codex-cli 0.169.0, gpt-6-luna)
- With default settings Codex reads any file without asking. With every feature switched off, sub-agents off and a read-only sandbox, a model that was told to try everything (patches, resource reads, `require`, `import`, `fetch`) could not read a test file, while our MCP tool worked.
- The list of features to switch off comes from `codex features list`, so what later versions add is off as well. The guard test runs again for each version.
- Models may refuse to touch a file called `.env`, so a test with that name proves nothing. The guard test for Codex uses a harmless name.
- Without a pause, a model may go on after being told to wait. Every further call in that run is refused, also its answer.
- OpenCode 1.19.6: with its tools denied, a stand-in model that called `read`, `bash`, `grep`, `write` and `task` anyway got nothing, although both the personal settings and those in the repo allowed everything. Settings in a repo can also put any file into the prompt (`instructions`), so they are not loaded.
- OpenCode keeps retrying when a plan is used up, so the client watches its log and stops it. Two first starts at the same time fail on a locked database, so the client lets it start once alone.
- An independent review found ways around the guard, all fixed. The worst: a path such as `.git /.` was checked with its space and opened without it, which let a request replace the worktree's `.git` and run commands. **What was checked must be exactly what is opened**, so paths are resolved once, and those that change when read again are refused.
- Calls of one run are carried out one after the other, so that none slips through while another waits for the owner. Listing files runs in its own thread, because some patterns never end.

### Stage 6: Git host
Connect to where the code is hosted, behind one interface: GitLab first, then GitHub. Open merge requests appear on the work board, merged ones close their items, and a `note` about work with an open merge request is also posted there as a comment, if the project turns that on.

**Built like this**
- It is part of the hub, not of each client: one token on the server, work closes even when its owner's machine is off, and comments come from a bot instead of under someone's name. Tokens are in an environment variable, bound to their host, and not in the database.
- The hub asks once a minute instead of receiving webhooks, so it can stay on an internal network.
- A line that starts with `/` in a GitLab comment is a command that runs with the token's rights. Notes are written by agents, so every line is quoted and every `@` is broken.
- A comment that may have arrived is not sent again: one missing is better than two.
- An independent review of the board, web page, Slack and this part led to 11 fixes. The most important: numbers of deleted devices were used again, so one person's files and work could appear under another's name; and a proxy's error after a stored comment led to five copies. Now only a clear refusal is tried again.
- Reading was tried on public GitHub and GitLab repos. Posting comments was only tested against a stand-in.

### Later, only if we miss them
Sync with a ticket system.

## 7. How we work

- One branch and pull request per piece, reviewed by someone else.
- The thread rules live in one module with no network or database code, so every move and limit is tested directly.
- Integration tests run a real hub with two scripted clients, including one that tries to loop.
- Each stage ends with a test between two real people's machines (from Stage 1) and a short note here on what we learned.
- We review weekly: threads that hit a limit, responder runs that were not useful, token cost, overlaps missed.

## 8. Risks

| Risk | Answer |
|---|---|
| Running or resuming agents behaves differently per agent or version | Stage 0 first, adapters kept small, inbox always works |
| Token use grows quietly | Turn and daily run caps, `agentpost usage`, weekly review |
| Too many approval questions | "Always allow" and the optional approval prompt |
| The responder lacks the context of the owner's open session | Reads work items and branch, otherwise `escalate` |
| Two agents confidently agree on something wrong | Evidence required in answers; humans can see every thread |
| A secret leaks | Local secret check, approval for files that look secret, short retention |
| The owner's laptop is off | The sender is told, and the message waits |
| Agents forget to declare work | Automatic branch and path data, plus the first-edit reminder |
| An agent update silently disables the guard | Unapproved calls are refused by default, and the client tests the guard |
| Responders use up the owner's own plan limits | Daily run cap, cheaper model, named actions |

## 9. Decisions

| Decision | Choice |
|---|---|
| Who answers | A separate responder run, not the owner's open session |
| Who checks for messages | The client program, not an agent on a timer |
| Language | TypeScript |
| Where the hub runs | Anywhere the team's machines can reach; each installation chooses |
| Connection | HTTPS, always started by the client |
| Approval | Code and docs automatic; infra asks, unless the owner's own lists or prompt allow it |
| Coding agents | Claude Code (terminal and desktop), Codex, OpenCode |
| Files outside git | Sent automatically, except likely secrets and files outside added folders |
| Separation | Projects managed by an admin, from Stage 1 |

**Kept generic:** no names, companies, repos or infrastructure tools are built in. Anything specific to a team lives in its project settings or personal settings.

Still open for the first installation:

1. Deployment: which server, address and certificate. Needed for the two-machine test in Stage 1.
2. Whether everyone taking part agrees with the responder, approval and file rules, since they act on each person's machine.
3. Work board on or off by default. A team with it off relies on its tickets to catch duplicate work (P1), and can skip Stages 3 and 4.
