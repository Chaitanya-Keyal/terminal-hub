#!/usr/bin/env bash
# Tests for bin/hub-state: feeds it hook events shaped like Claude Code's (and Codex's) and checks the mark it
# leaves on a tmux session (a private tmux server, found through $TMUX as inside a real pane).
set -u
cd "$(dirname "$0")/.." || exit 1
dir=$(mktemp -d)
# -S everywhere it matters: run inside tmux, a bare `tmux kill-server` would end your own server.
trap 'for s in sock sock2 sock3; do tmux -S "$dir/$s" kill-server 2>/dev/null; done; rm -rf "$dir"' EXIT
tmux -S "$dir/sock" -f /dev/null new-session -d -s t
export TMUX="$dir/sock,0,0"
# The saved session list goes here, never into your own; the boot is made up.
export XDG_STATE_HOME="$dir/state" HUB_STATE_BOOT=boot-1
TMUX_PANE=$(tmux display-message -p -t t '#{pane_id}')
export TMUX_PANE

fails=0
pass() { echo "ok   $1"; }
fail() { echo "FAIL $1"; fails=$((fails + 1)); }
opt() { tmux display-message -p -t "$TMUX_PANE" "#{$1}"; }
# check WHAT STATE/WAITER
check() {
  local got
  got="$(opt @hub-state)/$(opt @hub-wait)"
  if [[ $got == "$2" ]]; then pass "$1"; else fail "$1: expected $2, got $got"; fi
}
# ev EVENT [AGENT] [MORE-JSON]: a hook event, with the fields in the order Claude Code sends them
ev() {
  printf '{"session_id":"s","cwd":"/x","permission_mode":"default",%s"hook_event_name":"%s"%s}' \
    "${2:+\"agent_id\":\"$2\",\"agent_type\":\"Explore\",}" "$1" "${3:-}" | bin/hub-state hook
}
T=',"tool_name":"Bash","tool_input":{"command":"ls"},"tool_use_id":"toolu_1"'

ev UserPromptSubmit;              check "a prompt: working" working/
ev PermissionRequest '' "$T";     check "a permission dialog or question: waiting" waiting/main
ev PostToolUse sub1 "$T";         check "a subagent's tool doesn't end the main agent's wait" waiting/main
ev PostToolUse '' "$T";           check "the main agent's tool: working again" working/
ev PermissionRequest sub1 "$T";   check "a subagent asks: waiting" waiting/sub1
ev PostToolUse '' "$T";           check "the main agent's tool doesn't end the subagent's wait" waiting/sub1
ev PostToolUseFailure sub1 "$T";  check "the subagent's tool, even failing: working" working/
ev PostToolUse '' ',"tool_name":"X","tool_input":{"agent_id":"evil"}'
check "an agent_id inside a tool's input is ignored" working/
ev Stop;                          check "the turn ends: done" done/
tmux set-option -t t @hub-state-at 1
ev StopFailure;                   check "a turn ending on an error: done" done/
if [[ $(opt @hub-state-at) == 1 ]]; then pass "done again keeps its time"; else fail "done again changed its time"; fi
ev SessionEnd;                    check "the session ends: no mark" /
if [[ -z $(opt @hub-state-at) ]]; then pass "the session ends: no time either"; else fail "the session ends: time left behind"; fi

bin/hub-state waiting;            check "waiting, set by hand" waiting/
ev PostToolUse sub2 "$T";         check "any tool ends a wait set by hand" working/
bin/hub-state clear;              check "cleared by hand" /

{ printf '{"hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"'
  head -c 3000000 /dev/zero | tr '\0' a; printf '"}}'; } | bin/hub-state hook
check "a 3 MB event" waiting/main
printf '{"something":"else"}' | bin/hub-state hook
check "an event it doesn't know changes nothing" waiting/main

# A Claude Code started by another one (`claude -p` from its Bash tool) inherits the pane, but
# its events aren't the session's. Fake Claude Code processes: bash under the name claude, N deep,
# started by tmux, so no real Claude Code (one running these tests, say) is above them.
ln -s "$(command -v bash)" "$dir/claude"
ln -s "$(command -v bash)" "$dir/codex"
cat >"$dir/run-hook" <<'EOF'
if (($1 > 1)); then "$0" "${BASH_SOURCE[0]}" $(($1 - 1)) "$2" "$3"; else printf %s "$2" | bin/hub-state hook "$3"; fi
EOF
# inside N EVENT [SESSION] [KIND]: the event from N nested Claude Code (or KIND) processes
# (run-shell targets a session of its own: it leaves its pane in view mode, where the dialogs
# below can't be typed)
tmux new-session -d -s run-shell
inside() {
  tmux run-shell -t run-shell "cd '$PWD' && env TMUX='$TMUX' TMUX_PANE='$TMUX_PANE' XDG_STATE_HOME='$XDG_STATE_HOME' \
    HUB_STATE_BOOT=boot-1 '$dir/${4:-claude}' '$dir/run-hook' $1 '{\"session_id\":\"${3:-s}\",\"hook_event_name\":\"$2\"}' ${4:-claude} >/dev/null 2>&1"
}
bin/hub-state working
inside 2 PermissionRequest;       check "a nested Claude Code asking: ignored" working/
inside 2 Stop nested;             check "a nested Claude Code ending its turn: ignored" working/
if [[ $(opt @hub-resume) != *nested* ]]; then pass "a nested conversation isn't the one to resume"
else fail "a nested conversation became the one to resume"; fi
inside 1 Stop;                    check "the session's own Claude Code still counts" done/
bin/hub-state working
inside 2 Stop cx-nested codex;    check "a nested Codex (codex exec) ending its turn: ignored" working/
inside 1 Stop cx-own codex;       check "the session's own Codex still counts" done/
tmux kill-session -t run-shell

# The watch, for what no hook reports: each prompt and each permission dialog starts one.
bin/hub-state clear
sleep 0.6  # the watches started above see the change and stop
TR=",\"transcript_path\":\"$dir/t.jsonl\""
: >"$dir/t.jsonl"
dialog() { tmux send-keys -t t "clear; printf ' Do you want to proceed?\n 1. Yes\n\n Esc to cancel - Tab to amend\n'" Enter; sleep 0.5; }
answer() { tmux send-keys -t t clear Enter; }
# wait_for STATE/WAITER: true once the mark is that (up to 4 s)
wait_for() { local i; for ((i = 0; i < 40; i++)); do [[ "$(opt @hub-state)/$(opt @hub-wait)" == "$1" ]] && return 0; sleep 0.1; done; return 1; }
# expect WHAT STATE/WAITER: check, allowing the watch its moment
expect() { if wait_for "$2"; then pass "$1"; else fail "$1: expected $2, got $(opt @hub-state)/$(opt @hub-wait)"; fi; }
# Lines Claude Code adds to the transcript: stopped [" for tool use"], and no [WHAT-INSTEAD].
stopped() { printf '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user%s]"}]}}\n' "${1:-}" >>"$dir/t.jsonl"; }
no() {
  printf '{"type":"user","message":{"content":[{"type":"tool_result","content":"The user doesn'\''t want to proceed with this tool use. %s"}]}}\n' \
    "${1:-STOP what you are doing and wait for the user to tell you how to proceed.}" >>"$dir/t.jsonl"
  [[ -n ${1:-} ]] || stopped ' for tool use'
}
stopped  # from an earlier turn
ev UserPromptSubmit '' "$TR"
sleep 1.5;                        check "an earlier turn's interruption doesn't count" working/
stopped
expect "pressing Esc: the mark clears" /
ev UserPromptSubmit '' "$TR"
dialog
ev PermissionRequest '' "$TR$T"
sleep 1.5;                        check "while the dialog is open: waiting" waiting/main
answer
expect "answering it: working at once" working/
dialog
ev PermissionRequest '' "$TR$T"
sleep 1
no
answer
expect "saying no: Claude stops, and the mark clears" /
ev UserPromptSubmit '' "$TR"
dialog
ev PermissionRequest '' "$TR$T"
sleep 1
no 'To tell you how to proceed, the user said: use ls'
answer
expect "saying no and what to do instead: working" working/
ev Stop
stopped
sleep 1.5;                        check "after the turn, nothing is watched" done/

# Codex's hooks: much the same events, its fields in its order, and a hook for being stopped.
# cev EVENT [AGENT] [MORE-JSON]
cev() {
  printf '{"session_id":"019a-cx","turn_id":"1",%s"transcript_path":null,"cwd":"/x","hook_event_name":"%s","model":"m","permission_mode":"default"%s}' \
    "${2:+\"agent_id\":\"$2\",\"agent_type\":\"worker\",}" "$1" "${3:-}" | bin/hub-state hook codex
}
bin/hub-state clear
cev UserPromptSubmit;             check "Codex: a prompt: working" working/
cev PermissionRequest '' "$T";    check "Codex: an approval: waiting" waiting/main
cev PostToolUse sub1 "$T";        check "Codex: a subagent's tool doesn't end the wait" waiting/main
cev PostToolUse '' "$T";          check "Codex: its tool: working again" working/
cev Stop;                         check "Codex: the turn ends: done" done/
cev UserPromptSubmit
cev Interrupt;                    check "Codex: stopped with Esc: no mark" /
if [[ $(opt @hub-resume) == 'codex 019a-cx' ]]; then pass "Codex: the conversation to resume"; else fail "Codex resumes '$(opt @hub-resume)'"; fi
cev SessionEnd;                   check "Codex: it exits: no mark" /
if [[ -z $(opt @hub-resume) ]]; then pass "Codex: it exits: nothing to resume"; else fail "Codex still resumes $(opt @hub-resume)"; fi
printf '{"hook_event_name":"Stop"}' | bin/hub-state hook gemini
check "an agent it doesn't know: ignored" /

# Remembering the sessions, and bringing them back after a restart.
saved="$dir/state/terminal-hub/sessions"
ev UserPromptSubmit
if [[ $(opt @hub-resume) == 'claude s' ]]; then pass "a prompt records the conversation to resume"; else fail "no conversation recorded: '$(opt @hub-resume)'"; fi
if grep -qx $'session\tt\t[^\t]*\t.\tclaude s' "$saved"; then pass "a new conversation is saved at once"; else fail "not saved: $(cat "$saved")"; fi
ev SessionEnd
if [[ -z $(opt @hub-resume) ]]; then pass "the conversation ends: nothing to resume"; else fail "still resumes $(opt @hub-resume)"; fi
CCP=1 ev UserPromptSubmit
if [[ $(opt @hub-resume) == 'ccp s' ]]; then pass "Claude Code started by ccp resumes with ccp"; else fail "ccp's conversation: '$(opt @hub-resume)'"; fi
CCP=1 ev SessionEnd
if [[ -z $(opt @hub-resume) ]]; then pass "and ends like Claude Code's"; else fail "ccp's still resumes $(opt @hub-resume)"; fi
CCP=1 cev UserPromptSubmit
if [[ $(opt @hub-resume) == codex* ]]; then pass "CCP=1 doesn't touch Codex"; else fail "Codex under CCP=1 resumes '$(opt @hub-resume)'"; fi
cev SessionEnd

mkdir -p "$dir/work"
# Plain shells, not yours: your startup files might change folder or print things.
tmux set-option -g default-command 'exec bash --norc --noprofile'
tmux new-session -d -s plain -c "$dir/work"
tmux new-session -d -s sorted -c "$dir"
tmux set-option -t =sorted: @hub-category projects
tmux new-session -d -s agent -c "$dir/work"
tmux new-session -d -s out -c "$dir"
tmux set-option -t =out: @hub-category -
TMUX_PANE=$(tmux display-message -p -t =agent: '#{pane_id}') bin/hub-state resume claude abc-123
TMUX_PANE=$(tmux display-message -p -t =agent: '#{pane_id}') bin/hub-state resume claude 'x; rm -rf ~'
tmux new-session -d -s 'odd name'
bin/hub-state save
if [[ $(head -1 "$saved") == $'boot\tboot-1' ]] && grep -qx $'session\tplain\t'"$dir/work"$'\t.\t-' "$saved" &&
  grep -qx $'session\tsorted\t'"$dir"$'\tprojects\t-' "$saved" && grep -qx $'session\tagent\t'"$dir/work"$'\t.\tclaude abc-123' "$saved" &&
  grep -qx $'session\tout\t'"$dir"$'\t-\t-' "$saved"
then pass "save: name, folder, category and conversation of each session"; else fail "save wrote: $(cat "$saved")"; fi
if grep -q odd "$saved"; then fail "a name the hub can't open was saved"; else pass "names the hub can't open aren't saved"; fi

bin/hub-state restore
if [[ $(tmux ls -F '#S' | sort | tr '\n' ' ') == 'agent odd name out plain sorted t ' ]]; then pass "the same boot: restore changes nothing"
else fail "the same boot: sessions now $(tmux ls -F '#S' | tr '\n' ' ')"; fi

# A restart ends them all (here: all but t, the test's own).
for s in plain sorted agent out 'odd name'; do tmux kill-session -t "=$s"; done
HUB_STATE_BOOT=boot-2 bin/hub-state restore
if [[ $(tmux ls -F '#S' | sort | tr '\n' ' ') == 'agent out plain sorted t ' ]]; then pass "a new boot: the saved sessions are back"
else fail "after the restore: $(tmux ls -F '#S' | tr '\n' ' ')"; fi
if [[ $(tmux display-message -p -t =plain: '#{pane_current_path}') == "$dir/work" ]]; then pass "back in their folder"; else fail "plain is in $(tmux display-message -p -t =plain: '#{pane_current_path}')"; fi
if [[ $(tmux display-message -p -t =sorted: '#{@hub-category}') == projects ]]; then pass "back in their category"; else fail "sorted lost its category"; fi
if [[ $(tmux display-message -p -t =out: '#{@hub-category}') == - ]]; then pass "moved out of every category: still out"; else fail "out is in '$(tmux display-message -p -t =out: '#{@hub-category}')'"; fi
if [[ -z $(tmux display-message -p -t =plain: '#{@hub-category}') ]]; then pass "never moved: its folder still decides"; else fail "plain got category '$(tmux display-message -p -t =plain: '#{@hub-category}')'"; fi
line=$(tmux capture-pane -p -t =agent: | grep -F 'claude --resume abc-123')
if [[ -n $line ]]; then pass "the agent's resume command is typed"; else fail "agent shows: $(tmux capture-pane -p -t =agent:)"; fi
sleep 0.5
if [[ $(tmux capture-pane -p -t =agent: | grep -c .) -le 2 && $(tmux display-message -p -t =agent: '#{pane_current_command}') != claude ]]
then pass "but not run"; else fail "it ran: $(tmux capture-pane -p -t =agent:)"; fi
if [[ $(tmux display-message -p -t =agent: '#{@hub-resume}') == 'claude abc-123' ]]; then pass "and still remembered, for the next restart"; else fail "the restored session forgot its conversation"; fi
if [[ $(head -1 "$saved") == $'boot\tboot-2' ]]; then pass "the list now belongs to this boot"; else fail "the list's boot: $(head -1 "$saved")"; fi

tmux kill-session -t =plain
tmux kill-session -t =out
HUB_STATE_BOOT=boot-2 bin/hub-state save
tmux kill-session -t =sorted
HUB_STATE_BOOT=boot-2 bin/hub-state restore
if ! tmux has-session -t =sorted 2>/dev/null; then pass "only once per boot"; else fail "restored twice in one boot"; fi
tmux kill-session -t =agent
HUB_STATE_BOOT=boot-3 bin/hub-state restore
if [[ $(tmux ls -F '#S' | sort | tr '\n' ' ') == 'agent t ' ]]; then pass "sessions ended on purpose stay ended; the rest come back"
else fail "after the next restart: $(tmux ls -F '#S' | tr '\n' ' ')"; fi
tmux new-session -d -s cdx -c "$dir/work"
TMUX_PANE=$(tmux display-message -p -t =cdx: '#{pane_id}') HUB_STATE_BOOT=boot-3 bin/hub-state resume codex 019a-77
tmux kill-session -t =cdx
HUB_STATE_BOOT=boot-3c bin/hub-state restore
if tmux capture-pane -p -t =cdx: | grep -qF 'codex resume 019a-77'; then pass "a Codex session comes back with codex resume typed"
else fail "the Codex session shows: $(tmux capture-pane -p -t =cdx: 2>&1)"; fi
tmux kill-session -t =cdx
tmux new-session -d -s ccp1 -c "$dir/work"
TMUX_PANE=$(tmux display-message -p -t =ccp1: '#{pane_id}') HUB_STATE_BOOT=boot-3c bin/hub-state resume ccp abc-9
tmux kill-session -t =ccp1
HUB_STATE_BOOT=boot-3d bin/hub-state restore
if tmux capture-pane -p -t =ccp1: | grep -qF 'ccp --resume abc-9'; then pass "a ccp session comes back with ccp --resume typed"
else fail "the ccp session shows: $(tmux capture-pane -p -t =ccp1: 2>&1)"; fi
tmux kill-session -t =ccp1

# shellcheck disable=SC2016  # on purpose: code that would run if the list were run as code
printf 'boot\told\nsession\t$(touch %s)\t/\t-\t-\nsession\tbad1\t/tmp\t-\tclaude ;touch %s\nsession\t-x\t/tmp\t-\t-\n' \
  "$dir/pwned" "$dir/pwned" >"$saved"
HUB_STATE_BOOT=boot-4 bin/hub-state restore
sleep 0.5
if [[ ! -e $dir/pwned ]] && ! tmux has-session -t '=-x' 2>/dev/null && ! tmux capture-pane -p -t =bad1: | grep -qF touch
then pass "a tampered list runs nothing"; else fail "a tampered list did something"; fi
for s in agent sorted bad1; do tmux kill-session -t "=$s" 2>/dev/null; done

# After a real restart there's no tmux server: the restore starts it, and must not leave it the lock.
printf 'boot\told\nsession\tfresh\t/tmp\t.\t-\n' >"$saved"
TMUX="$dir/sock2,0,0" HUB_STATE_BOOT=boot-5 bin/hub-state restore
if TMUX="$dir/sock2,0,0" timeout 5 env HUB_STATE_BOOT=boot-5 bin/hub-state save; then pass "the tmux server a restore starts doesn't hold the lock"
else fail "a save after a restore that started the tmux server waited for the lock"; fi
tmux -S "$dir/sock2" kill-server 2>/dev/null

# Naming sessions after their agent's conversation: tmux runs `hub-state title PANE` when a pane's
# title changes (here, by hand). The fake Claude Code from above runs in the pane.
export HUB_STATE_BOOT=boot-5  # the saved list's boot (above): renames save it, which mustn't restore
names() { tmux ls -F '#S' | sort | tr '\n' ' '; }
# o NAME OPTION, retitle NAME TITLE [PANE]
o() { tmux display-message -p -t "=$1:" "#{$2}"; }
retitle() { local p="=$1:${3:+.$3}"; tmux select-pane -t "$p" -T "$2" && bin/hub-state title "$(tmux display-message -p -t "$p" '#{pane_id}')"; }
tmux new-session -d -s c1 "'$dir/claude' --norc --noprofile"
retitle c1 '✳ Fix the login page'
if [[ $(names) == 'c1 t ' && $(o c1 @hub-agent) == 'Fix the login page' ]]; then pass "naming off: the name is kept for the page, the session isn't renamed"
else fail "naming off: sessions $(names), agent '$(o c1 @hub-agent)'"; fi
tmux set-option -g @hub-auto-name on
retitle c1 '✳ Fix the login page'
if [[ $(names) == 'fix-the-login-page t ' && $(o fix-the-login-page @hub-was) == c1 ]]; then pass "naming on: Claude Code's name becomes the session's"
else fail "naming on: sessions $(names), was '$(o fix-the-login-page @hub-was)'"; fi
retitle fix-the-login-page '⠐ Fix the login page'
retitle fix-the-login-page '✳ Claude Code'
if [[ $(names) == 'fix-the-login-page t ' ]]; then pass "the spinner and Claude Code's own title change nothing"; else fail "now: $(names)"; fi
tmux new-session -d -s c2 "'$dir/claude' --norc --noprofile"
retitle c2 '✳ Fix the login page'
if [[ $(names) == 'fix-the-login-page fix-the-login-page-2 t ' ]]; then pass "a name that's taken gets a -2"; else fail "a taken name: $(names)"; fi
retitle fix-the-login-page-2 '✳ Fix the login page'
if [[ $(names) == 'fix-the-login-page fix-the-login-page-2 t ' ]]; then pass "and keeps it"; else fail "the -2 moved: $(names)"; fi
tmux kill-session -t =fix-the-login-page-2

tmux rename-session -t =fix-the-login-page: mine && bin/hub-state renamed "$(o mine session_id)"
retitle mine '✳ Something else'
if [[ $(names) == 'mine t ' && $(o mine @hub-agent) == 'Something else' ]]; then pass "renamed by hand: that name stays"
else fail "renamed by hand: $(names)"; fi
got=$(bin/hub-state name =mine:)
if [[ $got == something-else && $(names) == 'something-else t ' && -z $(o something-else @hub-keep-name) ]]
then pass "name: after the agent again, and from then on"; else fail "name printed '$got', sessions $(names)"; fi
# (tmux doesn't tell a rename's hook the old name, so fix-the-login-page isn't among them.)
if [[ $(o something-else @hub-was) == 'mine c1' ]]; then pass "earlier names, newest first"
else fail "earlier names: '$(o something-else @hub-was)'"; fi
retitle something-else '✳ A rather long conversation title that goes on'
if [[ $(names) == 'a-rather-long-conversation t ' ]]; then pass "a long name is cut at a word"; else fail "a long name: $(names)"; fi

tmux new-session -d -s oc "'$dir/claude' --norc --noprofile"
retitle oc 'OC | Ship it…'
if tmux has-session -t =ship-it 2>/dev/null; then pass "OpenCode's name, without its ellipsis"; else fail "OpenCode: $(names)"; fi
# shellcheck disable=SC2016  # on purpose: a title that would run code if it were run as code
retitle ship-it 'OC | $(touch '"$dir"'/pwned) `id` ; rm -rf /'
if [[ ! -e $dir/pwned ]] && tmux ls -F '#S' | grep -qx 'touch-[a-z0-9-]*'; then pass "a hostile title is only a name"; else fail "a hostile title: $(names), pwned: $([[ -e $dir/pwned ]] && echo yes)"; fi
tmux kill-session -t "=$(tmux ls -F '#S' | grep -x 'touch-[a-z0-9-]*')"
# Codex: "NAME | project", a spinner in front while it works, "[ ! ] Action Required | ..." while
# it waits for you. (The fake Codex: bash under that name.)
tmux new-session -d -s cx1 "'$dir/codex' --norc --noprofile"
retitle cx1 'terminal-hub'
if [[ $(names) == *' cx1 '* && -z $(o cx1 @hub-agent) ]]; then pass "Codex: no name yet (the project alone)"; else fail "Codex, project only: $(names)"; fi
retitle cx1 '⠸ Fix the build | terminal-hub'
if [[ $(names) == *' cx1 '* ]]; then pass "Codex: a spinner title names nothing"; else fail "Codex renamed from a spinner: $(names)"; fi
retitle cx1 'Fix the build | terminal-hub'
if tmux has-session -t =fix-the-build 2>/dev/null && [[ $(o fix-the-build @hub-agent) == 'Fix the build' ]]; then pass "Codex: its name, without the project"
else fail "Codex naming: $(names), agent '$(o fix-the-build @hub-agent 2>&1)'"; fi
retitle fix-the-build 'A name with | a bar in it, cut at forty-eigh... | terminal-hub'
cs=$(tmux ls -F '#S' | grep -x 'a-name-with[a-z0-9-]*')
if [[ -n $cs && $(o "$cs" @hub-agent) == 'A name with | a bar in it, cut at forty-eigh' ]]
then pass "Codex: a bar in the name stays, its three dots go"; else fail "Codex, long name: $(names)"; fi
st() { o "$cs" @hub-state; }
tmux set-option -t "=$cs:" @hub-state working
retitle "$cs" '[ ! ] Action Required | A name | terminal-hub'
if [[ $(st)/$(o "$cs" @hub-wait) == waiting/ ]]; then pass "Codex: its title asks: waiting"; else fail "Codex asking: $(st)"; fi
if tmux has-session -t "=$cs" 2>/dev/null; then pass "Codex: that title names nothing"; else fail "Codex renamed from Action Required: $(names)"; fi
retitle "$cs" '⠹ A name | terminal-hub'
if [[ $(st) == working ]]; then pass "Codex: answered, working again"; else fail "Codex answered: $(st)"; fi
tmux send-keys -t "=$cs:" "clear; printf '  Working (3s • esc to interrupt)\n'" Enter
sleep 0.3
retitle "$cs" 'A name with | a bar in it, cut at forty-eigh... | terminal-hub'
if [[ $(st) == working ]]; then pass "Codex: a plain title while it says Working: still working"; else fail "Codex, working with no spinner: $(st)"; fi
tmux send-keys -t "=$cs:" clear Enter
sleep 0.3
retitle "$cs" 'A name with | a bar in it, cut at forty-eigh... | terminal-hub'
if [[ $(st) == "done" ]]; then pass "Codex: a plain title with the turn over and no Stop (an error): done"; else fail "Codex after an error: $(st)"; fi
tmux kill-session -t "=$cs"
tmux new-session -d -s sh1 -- bash --norc --noprofile
retitle sh1 '✳ Not an agent'
if tmux has-session -t =sh1 2>/dev/null; then pass "a shell's title with a mark: not an agent's"; else fail "a shell was renamed: $(names)"; fi
tmux kill-session -t =sh1
tmux split-window -d -t =a-rather-long-conversation: "'$dir/claude' --norc --noprofile"
retitle a-rather-long-conversation '✳ From the other pane' 1
if tmux has-session -t =a-rather-long-conversation 2>/dev/null; then pass "a pane you're not in doesn't name the session"; else fail "the other pane renamed it: $(names)"; fi
if [[ $(bin/hub-state name =t: 2>&1; echo "rc=$?") == *'no Claude Code, OpenCode or Codex'*rc=1 ]]; then pass "name with no agent: says so, fails"
else fail "name with no agent: $(bin/hub-state name =t: 2>&1)"; fi

tmux rename-session -t =a-rather-long-conversation: kept && bin/hub-state renamed "$(o kept session_id)"
bin/hub-state save
if grep -qx $'session\tkept\t[^\t]*\t.\t-\tkeep' "$saved"; then pass "a name given by hand is saved as such"; else fail "saved: $(grep kept "$saved")"; fi
tmux kill-session -t =kept
HUB_STATE_BOOT=boot-9 bin/hub-state restore
if [[ $(o kept @hub-keep-name) == 1 ]]; then pass "and comes back as such"; else fail "restored without its mark"; fi
for s in kept ship-it; do tmux kill-session -t "=$s" 2>/dev/null; done
tmux set-option -gu @hub-auto-name

# The hub's tmux settings: a title change really runs it (quoting included), and a rename by hand
# really marks the session. A server of its own, with a home where hub-state is installed.
mkdir -p "$dir/home/.local/bin" && ln -s "$PWD/bin/hub-state" "$dir/home/.local/bin/hub-state"
H=(env -u TMUX -u TMUX_PANE HOME="$dir/home" XDG_STATE_HOME="$dir/state3" tmux -S "$dir/sock3")
"${H[@]}" -f tmux/hub.conf new-session -d -s 'x1' "'$dir/claude' --norc --noprofile"
"${H[@]}" set-option -g @hub-auto-name on
"${H[@]}" select-pane -t =x1: -T '✳ Hooked up'
for _ in $(seq 20); do "${H[@]}" has-session -t =hooked-up 2>/dev/null && break; sleep 0.1; done
if "${H[@]}" has-session -t =hooked-up 2>/dev/null; then pass "the tmux settings run it on a title change"; else fail "no rename from the hook: $("${H[@]}" ls -F '#S')"; fi
"${H[@]}" rename-session -t =hooked-up by-hand
for _ in $(seq 20); do [[ $("${H[@]}" display-message -p -t =by-hand: '#{@hub-keep-name}') == 1 ]] && break; sleep 0.1; done
if [[ $("${H[@]}" display-message -p -t =by-hand: '#{@hub-keep-name}') == 1 ]]; then pass "and mark a rename by hand"; else fail "the rename hook didn't mark it"; fi
"${H[@]}" new-session -d -s x2 "'$dir/codex' --norc --noprofile"
"${H[@]}" set-option -t =x2: @hub-state working
# until3 SESSION FORMAT VALUE: wait (2 s at most) for SESSION's FORMAT to be VALUE
until3() { for _ in $(seq 20); do [[ $("${H[@]}" display-message -p -t "=$1:" "$2" 2>/dev/null) == "$3" ]] && return; sleep 0.1; done; return 1; }
"${H[@]}" select-pane -t =x2: -T '[ ! ] Action Required | Codex hooked | p'
if until3 x2 '#{@hub-state}' waiting; then pass "the tmux settings pass Codex's Action Required on"; else fail "no wait from Codex's title"; fi
"${H[@]}" select-pane -t =x2: -T '⠋ Codex hooked | p'
if until3 x2 '#{@hub-state}' working; then pass "and its spinner, to end the wait"; else fail "no working from Codex's spinner"; fi
"${H[@]}" select-pane -t =x2: -T 'Codex hooked | p'
if until3 codex-hooked '#{session_name}' codex-hooked; then pass "and its plain title, to name the session"; else fail "no Codex name: $("${H[@]}" ls -F '#S')"; fi
"${H[@]}" kill-server

if env -u TMUX -u TMUX_PANE bin/hub-state hook <<<'{}'; then pass "outside tmux: does nothing"; else fail "outside tmux: failed"; fi
bin/hub-state bogus 2>/dev/null
if [[ $? == 2 ]]; then pass "a bad argument: usage, exit 2"; else fail "a bad argument: wrong exit code"; fi

echo "$fails failed"
((fails == 0))
