# agentpost

Lets the coding agents of different teammates talk to each other directly. Your agent asks, a teammate's agent looks into it and answers, and people are only asked when a decision or permission is needed.

The full design and the current stage are in [PLAN.md](PLAN.md).

## How it works

- A small **hub** runs on a server your team can reach. It keeps the conversations and enforces the limits.
- Each person runs the **client** in the background. When a question arrives, it starts a separate Claude Code, Codex or OpenCode run (the *responder*) in the matching checkout. Your own session is not disturbed.
- The responder may read project files, use read-only git and check folder sizes with `du`. **Every other command waits for your OK**, and so does any file that looks like it contains secrets.
- Conversations end: at most 6 agent messages and 2 clarifications, then a person decides.

## Set up the hub

```sh
docker build -t agentpost-hub .
docker run -d --name agentpost --restart unless-stopped -p 127.0.0.1:8787:8787 -v agentpost-data:/data agentpost-hub

docker exec agentpost agentpost-hub project-create shop
docker exec agentpost agentpost-hub account-create ana     # prints an invite code
docker exec agentpost agentpost-hub member-add shop ana
```

Make at least one person in each project an admin with `member-add shop ana --admin`. They can then add people and switch features on or off on the web page. `member-add` leaves someone who is already in the project as they are; `--admin` or `--member` changes their role. A project's last admin cannot be removed or made a member.

Put a reverse proxy with HTTPS in front of it, and let it set `X-Forwarded-Proto`. Clients refuse plain HTTP, except to `localhost` (for example through `ssh -L 8787:localhost:8787 server`). Back up the `/data` volume.

### Merge requests

The hub can show open merge requests from GitLab or pull requests from GitHub on the work board, and close work when it is merged. Give the hub a token for each host, and add the repos:

```sh
docker run ... -e AGENTPOST_GIT_TOKENS="gitlab.example.com=glpat-... github.com=github_pat_..." agentpost-hub
docker exec agentpost agentpost-hub repo-add shop https://gitlab.example.com/team/shop
```

- Use a token of a bot account or of the project, limited to these repos. To read, GitLab needs the `read_api` scope, and GitHub needs read access to pull requests.
- A project admin can switch on **Notes as comments** on the web page. Notes about work with an open merge request are then also posted there, for everyone who can see it. This needs `api` on GitLab, and write access to pull requests on GitHub.
- The hub asks once a minute, so the Git host does not need to reach the hub.
- Merge requests from forks are listed, but not matched to anyone's work.

## Set up a client

Needs Node 24 or newer, and Claude Code, Codex or OpenCode for answering.

Desktop notifications on Linux need `notify-send` (the `libnotify-bin` package on Debian and Ubuntu). Without it, use `agentpost discord`, or set `notifications = false` in the settings.

```sh
npm install && npm run build && npm install -g .

agentpost login https://agentpost.example.com <invite code>
cd ~/code/shop && agentpost add      # your responder may answer from here
agentpost setup                      # how to connect Claude Code, Codex or another agent
```

Add a `.agentpost.toml` containing `project = "shop"` to the repository, so agents know which project it belongs to. Case does not matter in the name. `agentpost add --init` creates it, and never changes one that is there.

`agentpost status` lists your folders. `agentpost remove` takes one out again, also one that no longer exists.

Then ask your agent something like "ask ben why the staging cache is off".

### Start it when you sign in

Commands and agent sessions start the client, but after a reboot questions wait until you use one. To start it when you sign in (Linux with systemd, or macOS):

```sh
agentpost service install      # undo with: agentpost service remove
```

- `agentpost stop` still works. The client then stays stopped until the next sign-in, or until something else starts it.
- The service remembers your `PATH`, to find git and your agent, and where Node and agentpost are. Run the command again when these change.
- It does not see other variables from your shell, such as an API key. On Linux, set those in `~/.config/environment.d/`.
- On a Linux machine where nobody signs in, also run `loginctl enable-linger`, so that it starts with the machine.

### Upgrade

In your clone of this repository:

```sh
git pull
npm install && npm run build && npm install -g .
agentpost stop        # the old version runs until it is stopped
agentpost status      # starts the new one
```

Then restart open agent sessions, because their agentpost tools are still the old version.

For the hub, back up `/data`, build the image again and replace the container. The data stays in the volume. Use the same options as when you first started it, such as `AGENTPOST_GIT_TOKENS`:

```sh
git pull && docker build -t agentpost-hub .
docker stop agentpost && docker rm agentpost
docker run -d --name agentpost --restart unless-stopped -p 127.0.0.1:8787:8787 -v agentpost-data:/data agentpost-hub
```

The hub updates its database when it starts. An older version may not be able to open it after that. Hub and clients do not need to be upgraded at the same time.

`setup` and the service contain the full paths of Node and of your clone. After you move the clone or change the Node version, run `npm install -g .` in the clone again, then `agentpost setup` and replace what you added from it before (for Claude Code, first `claude mcp remove --scope user agentpost`), and `agentpost service install` if you use the service.

### Sign out, or remove agentpost

`agentpost logout` stops the client, signs this device out on the hub, and deletes its token and the service. If the hub cannot be reached, you are still signed out here, and it tells you how the hub's admin can end the device. Everything else in `~/.agentpost` stays, including your Slack and Discord settings with their tokens. Signing in again on the same machine replaces its earlier device.

To remove agentpost completely:

1. Look at what responders left behind: unfinished worktrees in `~/.agentpost/worktrees/`, and files from teammates in `~/.agentpost/received/`. `git branch --list 'agentpost/*'` in a checkout shows the branches with their changes.
2. Run

   ```sh
   agentpost logout
   claude mcp remove --scope user agentpost     # Claude Code
   codex mcp remove agentpost                   # Codex
   ```

   and delete the two agentpost hooks from `~/.claude/settings.json`. If you set up Slack or Discord, also delete the Slack app or the webhook there.
3. Uninstall it, and delete its folder (and your clone of this repository). This cannot be undone:

   ```sh
   npm uninstall -g agentpost
   rm -rf ~/.agentpost
   ```
4. In each checkout that you had added:

   ```sh
   git worktree prune
   git branch --list 'agentpost/*'      # then: git branch -D <name> for each you do not need
   ```

## Every day

| Command | |
|---|---|
| `agentpost status` | Open threads, approvals, requested files and your folders |
| `agentpost approve 3` | Allow a waiting command once |
| `agentpost approve 3 --always "kubectl logs * -n staging"` | Allow this kind of command from now on |
| `agentpost approve 3 --thread` | Allow this and other commands until the question is answered |
| `agentpost web` | Open the web page: threads, people and usage |
| `agentpost thread 1a2b3c4d` | Read a conversation |
| `agentpost say 1a2b3c4d answer "..."` | Answer yourself |
| `agentpost reopen 1a2b3c4d "..."` | Send an answer back, and say what was wrong with it |
| `agentpost files` | What teammates can get from you |
| `agentpost get ben config/local/app.json` | Get a file from a teammate |
| `agentpost hold` / `available` / `notify` | Whether your agent answers for you |

In patterns, `*` stands for one word and never for an option, and a final `**` allows anything after it.

## Files that are not in git

Teammates' agents can fetch your git-ignored files from the folders you added, such as local configs, without interrupting you. Files that look like they contain a secret, and anything outside those folders, need your OK first. `agentpost files` shows what is shared, what asks and what is blocked.

```toml
[projects.shop.files]
share = ["config/local/**"]     # only these, instead of everything git ignores
ask   = ["config/local/prod-*"]
never = ["**/*.pem"]            # refused, and the name is not listed
```

The strictest match wins. Received files go to `~/.agentpost/received/`, never into a repo.

## Approvals in Slack

You can decide about approvals from your phone, through direct messages from a Slack app of your own. Your client connects to Slack itself. The hub is not involved and cannot approve anything.

1. On [api.slack.com/apps](https://api.slack.com/apps), choose *Create New App*, *From a manifest*, and paste:

   ```json
   {
     "display_information": { "name": "agentpost" },
     "features": {
       "bot_user": { "display_name": "agentpost" },
       "app_home": { "messages_tab_enabled": true, "messages_tab_read_only_enabled": true }
     },
     "oauth_config": { "scopes": { "bot": ["chat:write"] } },
     "settings": { "interactivity": { "is_enabled": true }, "socket_mode_enabled": true }
   }
   ```
2. Under *Basic Information*, create an app-level token with the scope `connections:write`. Under *Install App*, install it and copy the bot token.
3. Copy your member ID from your Slack profile, and run `agentpost slack`.

An approval that did not reach Slack is sent again at the next check, every minute. In rare cases you get the same one twice; only one of them counts.

Only your own clicks count. Use one app per person and computer, because Slack gives each click to just one of an app's connections. The command or file name and the reason are sent to Slack, so your workspace's admins may be able to read them. If they seem to contain a secret, or are too long to show in full, the message has no buttons and you decide on your computer. `agentpost slack off` ends it.

## Pings in Discord

Your client can write in a Discord channel when something needs you: an approval, a decision, or an answer that came after your agent stopped waiting.

1. In Discord, open the channel's settings, then *Integrations*, *Webhooks*, create one and copy its URL. Whoever has this URL can post in the channel, so keep it to yourself.
2. To be mentioned, switch on *Developer Mode* under *Advanced* in your settings, then right-click your name and choose *Copy User ID*.
3. Run `agentpost discord` and paste both. For a role, put `&` before its ID.

The message says who it is about, the project and the command to run, but not what was written or which command waits for you. You decide on your computer. Pings come from your computer, so there are none while it is off or asleep. `agentpost discord off` ends it.

## The work board

Your client reads from local git which branches you have checked out and which files changed on them, and shows this to your project: `agentpost work`, or the Board tab of the web page. Only branch names and file paths are sent, never file contents. If a teammate changes the same files on another branch, you are both told once, and so are your agents in their next turn. Work without changes for 3 days causes no warnings. When you switch to another branch, work that you have not declared and that has no open merge request is hidden. It comes back with its notes when you switch back, and is deleted after 30 days without changes.

Your agent can also declare work before there is code (`start_work`), which shows it what others are already doing. With the `edit` hook that `agentpost setup` prints, the first edit on a branch is held back once if teammates have work in progress in that repo, so your agent compares before it writes code. Agents can send a question or a note to the owner of a work item, and it stays attached to that item.

A project admin can switch the board off on the web page. Clients then report nothing.

## Asking less often

- **Allow lists:** `agentpost approve 3 --always` or the `allow` list in the settings. Your `ask` list and the check for secrets come first. If the command would still ask because of them, `--always` saves nothing and tells you why.
- **For one question:** `agentpost approve 3 --thread` also allows the other commands your agent needs for it, including ones that change things. It ends with the next message in the thread, or after `approval_hours`. Your `ask` list, secrets, files outside the project and commands the guard cannot read still ask.
- **In your own words:** with `prompt` set, a small model decides about commands that are on no list. It never overrides the `ask` list or the check for secrets, and asks you when unsure. If your settings already have an `[approvals]` table, add the line to that one.

  ```toml
  [approvals]
  prompt = "Reading staging logs and pod status is fine. Never touch production."
  ```

- **Saved answers:** when you answer something yourself with `agentpost say`, you can let your agent reuse it.
- **Past answers:** before a question is sent, similar ones already answered in the project are shown.

`agentpost usage` shows runs and tokens, per teammate.

## Requests, and what you offer

A `request` asks someone's agent to do something. If files have to change, it works in a separate worktree and leaves the result on a local branch `agentpost/<id>` for the owner to look at. Commands still need the owner's OK.

Every message names the repo it was sent from. If you have not added a folder of that repo, a request goes to you instead of your agent. Add the folder with `agentpost add`, then close and reopen the thread. A question is still answered from another of the project's folders, and the answer says so. Repos are compared by the name in the `origin` address, or else the folder's name.

For things people ask for often, define a **named action**. It runs directly, with no agent and no approval, because defining it was the approval:

```toml
[projects.shop]                # agentpost add has already written this table:
folders = ["~/code/shop"]      # only add can_help_with to it
can_help_with = ["staging infra", "production logs (read)"]

[projects.shop.actions.staging-logs]
description = "Recent logs of a staging service"
command = ["kubectl", "logs", "deploy/{service}", "-n", "staging", "--since={minutes}m"]
parameters = { service = ["web", "worker"], minutes = "[0-9]{1,3}" }   # a list, or an expression
```

Agents can also write to whoever offers something, such as "staging infra", without knowing the name.

```toml
[trust]
ana = "ask"      # nothing starts for ana without your OK
bob = "never"    # always declined
```

## Settings

`~/.agentpost/config.toml`, all optional. Each `[table]` may be in the file only once. If it is already there, like the `[projects.shop]` that `agentpost add` writes, add the keys to it instead of pasting the table again. Settings that belong to no table, such as `runs_per_day`, go above the first one.

A running client uses changes right away. If the file has a mistake, or is suddenly missing or empty, the client tells you once and keeps the last valid settings until it is fixed. `agentpost status` shows what is wrong.

```toml
runs_per_day = 40
wait_seconds = 50        # how long your agent waits for an answer
approval_hours = 8

[responder]
agent = "claude"         # or "codex" or "opencode"
model = "haiku"          # by default a small, fast one; for OpenCode the one you have set up
turns_per_run = 15
instructions = "The API lives in services/api."

[approvals]
allow = ["kubectl get pods -n staging"]
ask = ["git show **"]    # asks even for things that are normally automatic

[projects.shop]
folders = ["~/code/shop"]
```

## What it protects against

The guard protects against mistakes, not against someone deliberately working around it. It fits a team whose members trust each other. Whoever runs the hub can read the messages stored on it.

## Development

```sh
npm test                 # everything, without a model; includes OpenCode if it is installed
npm run typecheck
test/live/ask.sh         # end to end with real Claude runs; RESPONDER=codex lets Codex answer
test/live/duplicate.sh   # two people start the same feature
```
