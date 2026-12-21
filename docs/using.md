# Using it

## Desktop

Click a session to open it. Shift+click, or the split button that appears on hover, opens it in a
new pane beside the others (up to four). The ⋯ button next to a session, or a right-click on it,
renames it (or names it after the Claude Code, OpenCode or Codex conversation in it:
[agents.md](agents.md#session-names)), moves it to another category, kills it (after asking), shows its text to select
(see Phone, below), and for an open session sends a file. Drag sessions to reorder them or move them between groups (see Order, below).
Click a group's name to collapse it (a collapsed one still shows a session that needs you). Press +
by a place for a new session (see below).

The keyboard button at the bottom of the sidebar lists the shortcuts, and common tmux keys after
the open session's tmux prefix:

| | |
| --- | --- |
| Alt+↑, Alt+↓ | previous, next session |
| Alt+\` | the last session |
| Shift+click | open in a new pane |
| Shift+drag | select text to copy |
| Shift+right-click | the browser's menu |

With tmux's mouse mode on, tmux gets plain drags (its copy reaches your clipboard) and
right-clicks (its own menu); Shift hands them to the page instead. On a Mac, use ⌥ rather than
Shift. Recent sessions stay connected in the background, so switching is instant, and a reload
brings your layout back.

One click on a link opens it in a new tab, on a phone too: any address in the text, and links that
a program makes (Claude Code's, for example), whose address shows when you point at them. The
program doesn't get that click. The second kind needs tmux 3.4 with the hub's tmux settings
([install.md](install.md#tmux-settings)).

"Detached" on a terminal means you (or another tmux client) detached it: **Reattach** brings it
back. "Couldn't attach" means tmux refused, with its reason under the title.

## Phone

Tap a session to open it, and use the back button (or the browser's) to return to the list. The
⋯ on each session, and the one in the top bar, rename, move or kill it; the top bar's also sends a
file into the session. To drag a session, hold it a moment first. The swap button
jumps to the last session. The key bar has what a phone keyboard lacks: esc, tab, shift-tab, ctrl
(for the next key), ^C, arrows (they repeat while held) and paste. Swipes scroll tmux's history.

- **Select text** (the top bar's text button, or ⋯, **Select text**): the session's screen and its
  last 2000 lines of history as plain text, where your phone's own selection works: hold a word,
  drag the handles, Copy. **Copy all** takes everything.
- **The typing box** (the last key): a plain text field above the key bar, so your keyboard's
  autocorrect and suggestions work as in any app (typing straight into a terminal can't take a
  picked suggestion: it arrives as edits that come out as stray characters). The keyboard's Enter
  puts the text in where the cursor is, as if typed, and nothing more. The buttons beside it add a
  new line (Alt+Enter: a line break in Claude Code) or press Enter, after putting in what's in the
  box. The key closes it.

## New sessions

Press + by a place, then type one of these and press Enter:

| | |
| --- | --- |
| a name | a shell in a new session of that name |
| nothing | a shell named `shell` (or `shell-2`, …) |
| `! command` | the command runs in a new session named after its program: `! claude` makes `claude` |
| `name ! command` | the same, in a session called `name` |

The command is typed into the new session's shell, so your aliases work, and when it ends you're
back at the prompt with its output still there (`exit` closes the session). It runs once, when the
session is made: never on a reconnect, and never in a session that's there already.

A category has a + too when all its sessions are on one machine: the new session goes there, into
that category, and starts in the deepest folder its sessions' shells are all in right now (your
home folder if that's only /). The field says which.

## Order

Drag a session up or down its group to reorder it, onto a category to move it there (categories
with no sessions show while you drag), or onto its own place to take it out of its category. It
can't go to another place: tmux sessions don't move between machines.

The order is kept on the hub (`~/.config/terminal-hub/order`), so every device shows it; new
sessions join the end of their group, and a renamed one keeps its place.

## Hindi and other Indic scripts

Terminals draw one character cell at a time, which breaks scripts like Devanagari, Bengali or
Tamil: vowel signs stand apart and conjuncts come undone. The page draws each word of them as the
browser draws text, over the same cells, so `पता`, `क्ष` and `श्री` read right. Only the word under
the cursor, and one cut by the end of a line, can still look split. For a whole screen of it, the
⋯ menu's **Select text** shows the text as plain text.

## Pictures

Terminals show Sixel pictures from programs that send them through tmux to the page, as
[leaf](https://leaf.dipxsy.app) does: `leaf open shot.png`, or a Markdown or PDF file with pictures
in it, shows them at full size, on a phone too. A program that sends Sixel to tmux itself (not
through it) gets tmux's `SIXEL IMAGE` placeholder: tmux draws those only when it knows the
terminal's size in pixels, which a browser terminal can't give it.

## Sending files

Send a photo or any file from your phone (the top bar's ⋯, **Send a file**), or on a desktop drop
one on a terminal, paste an image into it, or use the session's ⋯. The file is saved on the
session's machine and its path is typed in, ready for a command, or for Claude Code, which reads a
pasted image path as the image.

Files land in a private folder there, `$TMPDIR/terminal-hub-files-UID` (`/tmp/…` without a
TMPDIR), which the system clears now and then. Their names keep letters, digits, `.`, `-` and `_`,
and get a number in front if the name is taken.

## Notifications

The bell at the bottom of the sidebar (on a phone: the gear, then Notifications) asks the browser
to allow them. Then a session that starts waiting for you, or finishes, raises a notification,
unless it's on your screen; clicking it opens the session. They come while the hub is open, in any
tab or window: a browser can't run a page that's closed, so a phone gets them while the app is
open or just in the background. On an iPhone, add the hub to the home screen first (Safari offers
notifications only to installed apps).

## Status page

For the commands you like to keep an eye on (a dashboard, `htop`, `df -h`), in one terminal that's
always a click away. The chart button at the bottom of the sidebar (on a phone: **Settings**,
**Status page**) asks for them, one per line, up to 8. **Status** then sits at the top of the list,
and the pencil on it changes the commands; clear them all to remove it.

They run side by side on the first place, each in your login shell (so with its `PATH`, but not
its aliases), and only while they're on a page: every device shows the same ones, and when the last
page showing them closes, they stop and nothing is left behind. (Like other sessions, the page
stays connected for a while after you switch to another.) A command that ends leaves its output:
click it and press Enter to run it again. `terminal-hub --status` opens the same page in any
terminal.

## Links to sessions

`/?arg=KEY:NAME` opens session NAME on place KEY, creating it if it doesn't exist. `/?arg=NAME`
does the same on the first place, `/?arg=new` starts a new shell there, and `/?arg=KEY:new` starts
one on place KEY.

## After a restart

When a machine restarts, its sessions come back (with the hub's tmux settings, see
[install.md](install.md#tmux-settings)): same name, folder and category, each a fresh shell. One
that was running Claude Code, OpenCode or Codex has the command to pick that conversation up typed
at its prompt, `claude --resume ID`, `opencode --session ID` or `codex resume ID`; press Enter to
run it, or clear it.
Nothing starts by itself. Sessions you ended stay ended, and other windows in a session don't come
back, only its first.

The list is saved whenever a session starts, ends or is renamed, and when you leave one, in
`~/.local/state/terminal-hub/sessions` on each machine. `terminal-hub-restore` brings it back once
per boot, or the first tmux event after the boot does, whichever comes first.

## share

```sh
share [NAME] [-- COMMAND...]
```

Run in an ordinary terminal, `share` moves you into a tmux session (named after the folder, or
NAME) so it shows up in the hub; detach with your tmux prefix and `d` to get the plain terminal
back. With a command, the session runs just that command and closes when it exits. A shell
function saves typing, and passes arguments along:

```sh
cl() { share -- claude "$@"; }       # cl --resume
```
