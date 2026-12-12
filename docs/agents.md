# Agent status

A blue dot while an agent works, yellow when it waits for you (a permission prompt or a question;
also counted in the tab title), green when it's done, until you look at the session.

The dots come from options on each tmux session, which anything inside the session can set with
`hub-state`, so any script or agent can use them:

```sh
hub-state working    # blue
hub-state waiting    # yellow: needs you
hub-state done       # green, until you look at the session
hub-state clear
```

Agents on the other machines need `hub-state` there too: run `./install.sh --no-services` on each
([install.md](install.md#the-other-machines)), then set up the hooks or the plugin as below.

## Claude Code

Add the hooks in [integrations/claude-code.json](../integrations/claude-code.json) to
`~/.claude/settings.json`: if you have no `"hooks"` there yet, copy the block in; otherwise add
each event's entry to your lists. With [jq](https://jqlang.org), this merges them for you:

```sh
jq --slurpfile h integrations/claude-code.json \
  '.hooks = ((.hooks // {}) as $old | reduce ($h[0].hooks | to_entries[]) as $e
     ($old; .[$e.key] = ((.[$e.key] // []) + $e.value | unique)))' \
  ~/.claude/settings.json > settings.tmp && cat settings.tmp > ~/.claude/settings.json && rm settings.tmp
```

Every hook runs `~/.local/bin/hub-state hook`, which reads the event and sets the dot:

- working when you send a message;
- waiting when a permission prompt or a question opens, and working again as soon as you answer;
- done when the turn ends (on an error too);
- cleared when you stop Claude (Esc, or no to a permission) or it exits.

They also note the conversation, so after a restart the session comes back with
`claude --resume ID` typed in ([using.md](using.md#after-a-restart)). Claude Code started by
[`ccp`](https://github.com/Chaitanya-Keyal/cc-with-proxy) comes back with `ccp --resume ID`
instead, so a conversation on one of its models keeps them.

Claude Code has no hooks for answering a prompt or for stopping, so during a turn `hub-state`
watches for those in the background: the prompt closing on screen, and the interruption in
Claude's transcript. A subagent finishing its work doesn't hide a question the main agent is
asking you. Claude Code started by Claude Code (say `claude -p` runs from its Bash tool) shares the
session but not its dot: their events are ignored, so a batch of them can't mark the session as
waiting or done. Outside tmux the hooks do nothing.

## OpenCode

OpenCode (v2) sets the dots through a small plugin that runs in its terminal window, so it knows
its tmux pane even when OpenCode's server is the shared background service. install.sh puts it in
`~/.local/share/terminal-hub/opencode`; list that folder, with its full path, in
`~/.config/opencode/cli.json` (create the file if you have none):

```json
{ "plugins": ["/home/you/.local/share/terminal-hub/opencode"] }
```

The dot is working while one of the window's tabs is busy, waiting when one asks for a permission
or a question, done when they finish, and cleared when you stop one with Esc or close OpenCode.
It also notes the conversation on screen, for `opencode --session ID` after a restart.

## Codex

Add the hooks in [integrations/codex.json](../integrations/codex.json) to `~/.codex/hooks.json`,
as for Claude Code (this makes the file if you have none, and keeps hooks you have):

```sh
[ -f ~/.codex/hooks.json ] || echo '{}' > ~/.codex/hooks.json
jq --slurpfile h integrations/codex.json \
  '.hooks = ((.hooks // {}) as $old | reduce ($h[0].hooks | to_entries[]) as $e
     ($old; .[$e.key] = ((.[$e.key] // []) + $e.value | unique)))' \
  ~/.codex/hooks.json > hooks.tmp && cat hooks.tmp > ~/.codex/hooks.json && rm hooks.tmp
```

Codex runs new hooks only once you trust them: the next time it starts it says **Hooks need
review**; pick **Trust all and continue** (or look them over in **Review hooks**, or later in
`/hooks`).

The dot is working when you send a message, waiting when Codex asks you something (an approval
or a question), done when the turn ends (on an error too), and cleared when you stop it with Esc
or it exits. The hooks also note the conversation, so after a restart the session comes back with
`codex resume ID` typed in. Codex's terminal title says when it's waiting for you and when it's
working again, so the hub's tmux settings ([install.md](install.md#tmux-settings)) are needed for
those, and they keep its spinner (ten title changes a second) from costing anything. Codex
started by Codex (`codex exec` from its shell) is ignored, as with Claude Code.

## Session names

Claude Code, OpenCode and Codex show the conversation's name in the terminal title: the one you
gave it (`/rename`), or the topic they picked. The hub can name the session after it:

- **Name after** in a session's ⋯ renames it once, as a session name (`Fix the login page` becomes
  `fix-the-login-page`, with a `-2` if that's taken), and from then on it follows the conversation.
- Or have every session follow its conversation by itself: in `~/.tmux.conf` on that machine,
  after the hub's settings,

  ```tmux
  set -g @hub-auto-name on
  ```

  A session you rename by hand (its ⋯, or tmux's own rename) keeps that name, until you pick
  **Name after** again. Open panes, links and the order on the page follow the new name.

It's off by default because anything that drives sessions by name (a script running
`tmux send-keys -t build`, say) would lose them. It needs the hub's tmux settings
([install.md](install.md#tmux-settings)), which run `hub-state title` whenever a title changes;
no hooks or plugin needed.
