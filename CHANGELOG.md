# Changelog

## Unreleased

- Scan button: when the feeder halts in the middle of a stack (double feed, paper jam), nothing is lost. A window shows the last safe sheet, you put the rest back in and continue, and everything becomes one PDF. Sheets that were put in twice are recognised. Closing the window keeps the scan, the next click on the scan button brings it back. This needs a scan command that supports it (exit code 8 and `BLATT n` on stderr, options `--sitzung`, `--weiter`, `--fertig`, `--verwerfen`).
- New setting "More scan folders": a right click on the scan button scans into one of them. The session then follows the rules for that folder instead of running the inbox.

## 1.25.0

- New file button (setting "Show the file button" in the inbox section, off by default). A paper clip left of the scan and inbox buttons lists the newest files from Desktop and Downloads, with a preview for images, PDFs and other documents. A click puts the file into the prompt line as a mention, without sending, so you can add what to do with it. Handy in full screen, where dragging a file in from Finder is awkward. iPhone photos (HEIC) are converted to JPEG first, because Claude cannot read HEIC. "Other file …" opens the file dialog. The folders can be changed in the settings. Command "Insert a file from Desktop or Downloads".
- Files dragged in from Finder now arrive in the prompt line as mentions. Before, only notes from the file explorer and text were taken.

## 1.24.0

- New "Show changes…" in the menu of the files chip (also as a command): shows what the last task changed, one folded entry per file, with changed words marked. Select text there to send it to the session.
- New button "Last prompt" below "Jump to top": goes to your last prompt, each further click goes one prompt back. It also finds prompts that started a skill or slash command.
- Model names in the Claude pickers show Opus 5.6 and Sonnet 5.6.
- Scan button: the scan command may now take up to 5 minutes, for scanners that start slowly.
- Fixed: Antigravity tabs could keep pulsing after a session had finished, for example after a timer, an interrupt or a used-up quota. A question from Antigravity now shows as waiting for input.
- Fixed: the inbox button could show a warning after processing files from a folder outside the vault, because it checked an outdated file list.

## 1.23.0

- New setting "Remote Control server" (off by default). While Obsidian is open, the plugin keeps `claude remote-control` running in the vault, so a new session started in the Claude app or on claude.ai/code gets an answer from this computer. It stops with Obsidian, together with the sessions it started. If it keeps stopping, it is not restarted and the developer console says why. The command "Copy Remote Control link" copies the link to this computer's Remote Control environment, so a phone opens the right one.
- Links in the terminal open directly: web and mail links in the browser or mail app, file links like a vault path (a note opens in Obsidian, other files show in Finder). Before, links that Claude Code writes itself asked first and then opened an empty window.
- New scan button left of the inbox button (setting "Show the scan button", off by default). One click scans the page on the flatbed without asking (command "Scan command", default `~/bin/escl-scan`, called with the PDF path), copies the PDF as "Scan YYYY-MM-DD HH-MM-SS.pdf" into the first inbox folder outside the vault (or "Scan folder"), then starts the inbox run with the chosen agent and its default model. The message is the inbox message plus a line naming the new scan. Scanner offline (exit 2) or busy (exit 3) shows a notice and starts nothing. Command "Scan a page into the inbox and process it".

## 1.22.0

- New command bar under the terminal. When an answer of Claude or Antigravity contains shell commands in code blocks, they appear in a small list, one row per block. The copy button (or a click on the command) puts a command on the clipboard as it was written, without the line breaks and indentation that the terminal adds when you select text there.
- The insert button types the command into a terminal without running it: you check it and press Enter yourself. Choose where under "Insert commands into": the system terminal (default; on macOS a new Terminal tab in the vault folder), iTerm (macOS, if installed), a tab of the Terminal plugin in Obsidian, or the session's own prompt line in "!" shell mode. On macOS this needs zsh, the default shell. On Windows and Linux the terminal opens in the vault folder and the command is put on the clipboard.
- Only blocks without a language or with a shell language (bash, sh, zsh, console …) count; in console blocks only the lines with a "$ " prompt. The bar hides while the agent works and in the reading view (its code blocks have copy buttons of their own), and comes back with the next answer; the × hides it until then. Switch it off under "Command bar".

## 1.21.0

- New setting "Keep Claude sessions running in the background" (off by default). Claude sessions then run as Claude Code background sessions (`claude --bg`) and the tab shows them with `claude attach`. Reloading or updating the plugin, restarting Obsidian or quitting it no longer cuts off a running answer: the work goes on, and the tab reattaches when you show it again. State dots, notifications and the reading view work as before.
- Closing a tab, switching the model and "Restart" stop the background session; a model switch continues it under the same id. Note that a background session keeps running (and using your plan) after you quit Obsidian until it is done or you close its tab, and it shows in the Claude app.
- "Reload when idle" no longer waits for background sessions; it still waits for Antigravity sessions and for sessions started without the setting.

## 1.20.0

- Antigravity sessions now resume by themselves after a used-up quota, like Claude sessions: when agy stops with "Individual quota reached", the plugin sends the resume message one minute after the reset time agy reports. The info row shows "⏳ Resume hh:mm", a click cancels. Obsidian and the session must stay open; switching off "Resume after usage limit" turns it off for both agents.
- Fixed: with four or more open tabs, the Terminal / Read switch slid out of the panel on the right. Tabs now shrink first and then scroll in their own strip, the switch always stays visible, and the active tab is scrolled into view.

## 1.19.0

- New inbox button next to the lock in the info row (or in Obsidian's status bar, see "Place of the buttons"). One click starts a session that processes your inbox folder, without a dialog, as a new tab in the background: the session you are in stays in front (switch off with "Start in the background"). Set the folder, agent, model and message under "Inbox button"; the message can use {folder}, {folders} and {files} (the list of files). The number on the button counts the files in the folder, plus optional folders outside the vault. Right-click for "process now", "show the folder" and the settings. Command: "Process the inbox".
- The inbox can start on its own when new files arrive: in the background, after the files have settled for two minutes, with a minimum gap between runs and an optional time window such as 08:00-20:00. It runs on the device where you switched it on only, so two computers never process the same files.
- Standard tasks can get a button of their own ("Show as a button", with a Lucide icon of your choice) and can start in the background as a new tab ("Start in the background").
- Task buttons show their run: spinning while working, a question mark while waiting for your answer, a check mark for ten seconds when done (then the icon is back), a warning when files are left or the session ended early, which stays until you open the session. While a run works or needs a look, a click opens its session instead of starting a new one.
- New option "Without permission prompts" for a single session (dialog, standard tasks, inbox): starts Claude or Antigravity with --dangerously-skip-permissions for that session only.
- Fixed: switching the model of a working Antigravity session restarted it without asking and left it waiting. It now asks first like Claude, and the session goes on with the new model by itself.
- Fixed: "Default" in the model menu of a resumed Antigravity conversation kept its last model; it now starts with your default model.
- Fixed: after a restart a session kept the "working" state of the old process, which could hold off "Reload when idle" forever.
- Models are sorted by capability: Antigravity strongest model first, high before medium effort; Claude Fable, Opus, Opus plan, Sonnet, Haiku. Claude pickers offer each model with high and medium effort ("Opus 5.5 · High"), and Claude names always show the version, taken from the newest model your sessions used.

## 1.18.0

- New skill chip next to the files chip (Claude): it names the skill loaded last in the session, "+n" when there are more, whether it was typed as /name or called by Claude. A click lists them with the time they were loaded; an entry opens the skill (the vault note SKILLS/<name>.md when there is one, else its SKILL.md). Compacting starts the list over.
- The files chip reads "4 loaded · 1 changed". Its list shows file names only, in two sections ("Changed in this task" and "Loaded into the context"), each file once, with where it came from ("at the start", "mentioned with @", "after compacting"). Files that do not exist (a failed read) are left out.

## 1.17.0

- New chip in the info row: how many files are in Claude's context and how many files changed in the current or last task. A click lists them, an entry opens the note (other files are shown in Finder).
  - In the context: files Claude read, files mentioned with @, the instruction files loaded at the start (CLAUDE.md and the like) and the files re-attached after compacting. Compacting starts the list over. Files read with shell commands (cat, grep) cannot be seen and are not listed.
  - Changed: files Claude edited with its tools, plus every vault file that changed while the session was working, so changes made with shell commands or scripts count too, also for Antigravity. When another session was working at the same time, such a change is marked "maybe". The chat notes folder is left out.
- When a task ends while you are looking elsewhere, a notice lists the changed files; a click on a name opens it. Not shown when notifications are turned off.

## 1.16.0

- Bare file names in the terminal are links too: when Claude writes "updated hot.md", the name links to the note if exactly one file in the vault has that name (or it sits at the vault root).
- Links across a line break: agents such as Claude Code break long lines themselves, which used to cut paths and `[[wikilinks]]` in two. A path or wikilink that runs from the end of one line into the next is now recognized and underlined on both lines, whether the break replaced a space or split a word. As before, only targets that exist become links.

## 1.15.3

- The "Terminal" and "Read" switch at the right of the tab bar only appears for Claude sessions. Antigravity and the other agents have no reading view, so they always show the terminal.
- Searching the session list finds real sessions only, not the chat notes from the vault (label "history").

## 1.15.2

- Fixed: since Obsidian 1.15.1 the terminal showed tiny letters with large gaps. GPU rendering (WebGL) draws text incorrectly there, so the terminal now uses the regular renderer on Obsidian 1.15.1 and later, even if "GPU rendering" is turned on.

## 1.15.1

- New setting "Hide models" (Antigravity): comma-separated terms such as `flash`. Models whose name contains one of them no longer appear in the model pickers. A saved task with "Newest Flash model" keeps working.

## 1.15.0

- Polling loops without a fixed end (for example `until curl -s localhost:8080; do sleep 300; done`) now show their next check in the progress row: "next check 17:55 · in 4:12". When a check has passed, the countdown moves on to the following one. The tooltip says that Claude only reports back once the condition is met.

## 1.14.0

- The progress row now tells you when Claude will report back on its own: "next report 17:55 · in 8:12". It counts down to a scheduled wakeup or cron run, or to the end of a background command that only waits (for example `sleep 600` before a check, or a polling loop with a fixed number of rounds, shown as "by 17:55" because it can end earlier).
- When a task list is shown, the background chips only show their icon and time; the full description is in the tooltip. This avoids the same text appearing twice.
- The progress bar uses the same muted color and size as the context and limit bars below.
- Fixed: Claude's text could turn into Obsidian's default purple when a second vault with another accent color was open. Each vault now writes its own color scheme for Claude.

## 1.13.0

- The progress row under the tabs now shows what Claude is waiting for: commands running in the background and subagents appear as small chips with their own running time. A subagent chip also counts the steps it has taken so far, and the tooltip names its last tool call. Up to two chips are shown, more as "+n". They disappear when the command or subagent ends.
- Fixed: sessions that started with a slash command (for example `/review`) were missing from the session list and the chat history, and their tab had no name.

## 1.12.0

- Chat history in the vault (optional, off by default): after each answer, Sidecar Agent can keep a readable copy of the chat as a note in a vault folder, for Claude and Antigravity alike. A vault sync such as Obsidian Sync carries the notes to your other devices. Turn it on under Settings → Chat history in the vault, where you also pick the folder and an optional start date. Notes hold your messages, the answers and a folded line per tool call, not the tool results, so they stay small. Chats can contain sensitive content, and this puts them in your vault, its sync and its backups.
- Chats from other devices appear in the session list with the label "history". A click opens the note, the search finds its text.
- Continue with Claude or Continue with Antigravity (right-click on a chat): starts a new session that reads the note first. This is no real resume, the tool results are missing, but it works across devices and even across the two agents.
- The three icon-only buttons in the bottom row now have labels: Session list, Tasks and Reload.

## 1.11.0

- Standard tasks: save a recurring job with **Save as standard task** in the new-session dialog (agent, model, effort, first message, current note yes or no). The sliders button then opens a list of your tasks, and one click starts the session. Sort, edit and delete under **Edit standard tasks…** in that list. For Antigravity you can pick "Newest Flash model", so a saved task follows new models.
- New layout: the session list, the Claude and Antigravity buttons and the search moved to the bottom of the panel. The list opens right above the buttons that control it, and the terminal stays on top. Both button rows use equal widths, so their columns line up.
- Fixed: the pulsing icon of an Antigravity session could keep going after the task ended. This happened when Antigravity cancelled a background task itself, and when it compacted the conversation right after an answer.

## 1.10.1

- The microphone button shows a green, pulsing microphone while recording, instead of a red crossed-out one that looked like "microphone off".
## 1.10.0

- Voice input: a microphone button in the action row and the command "Voice input: start/stop recording" (assign a hotkey if you like). Click once to talk, click again to stop; the text lands in the prompt line of the active session and is not sent on its own.
- Claude sessions use Claude Code's own dictation: plugin sessions start with voice mode on (hold space to talk, also works on the keyboard), and the button holds the key for you. Fast, no key needed, part of your Claude account. Can be switched off in the settings.
- Antigravity sessions (or Claude sessions with that setting off) transcribe with the Gemini API. Add a Gemini API key under Settings → Voice input; a free key from Google AI Studio is enough. The key is kept in Obsidian's secret storage on this device. The newest Flash model is used, with a fallback to the next one when a model is overloaded. A vocabulary list helps with names and technical terms.
## 1.9.0

- Vault paths and `[[wikilinks]]` in the terminal are links. A click opens a note (or a PDF, image, canvas …) in a new tab, or focuses the tab that already shows it; other files and folders are shown in Finder, nothing is ever run. Paths may contain spaces and a trailing `:12`; only targets that exist are underlined. Option-click shows a note in Finder instead.
- Scheduled runs of a Claude session (`/loop`, cron jobs, wakeups) show as an alarm clock on its tab; the tooltip lists each run with its time, schedule and prompt. Read from the session file, so it covers runs Claude scheduled by itself too. Jobs end with the Claude process, a restarted session starts without them.
- Pace on the limit bars: a thin mark shows where the use would be with an even pace over the window, and the tooltip adds the expected use at the reset or, if the limit comes first, roughly when it is reached. A bar heading for the limit before its reset turns a muted orange.
## 1.8.1

- The limit bars of the Gemini quotas (Antigravity: Gemini group and Argon) are a subtle blue instead of the accent color. Orange and red from 70 and 90 % stay.
## 1.8.0

- Usage limits as bars in the info line, in the same style as the context chip: "5h" and "week" for Claude and for the Antigravity model group of the session, for Antigravity also "Argon" (the separate Gemini 4 Argon weekly quota). Orange from 70 %, red from 90 %, the tooltip shows group, percentage and reset time. In an Argon session, 5h and week come from the general Gemini group.
## 1.7.2

- Consistent text color in the bottom rows: model and effort switches and the Note, Selection and Stop buttons now use the same muted color as the rest of the info line, full color on hover.
## 1.7.1

- Leaner info line: the session name, agent icon and state dot are gone from it, the active tab already shows all three (rename: right-click the tab).
- The note-context chip (which note goes along with your message) moved from the info line to the action row, between "Selection" and "Stop".
## 1.7.0

- Progress row under the session tabs while an agent works: a bar with "3/7" and the current step from Claude's task list (hover shows all steps: ✓ done, ▶ running, ○ open), plus the time since the job started. Without a task list, or for Antigravity, only the time.
- Current Claude Code versions switch the task list tools off by default. Plugin sessions now get them back (`CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, plugin sessions only), so Claude plans larger jobs in steps. Setting "Task list for the progress row", on by default.
## 1.6.0

- "What's new" after an update: the changes of the new version (all versions since the last one you saw, if you skipped some) appear once in a dialog, with a link to the GitHub release. Taken from the changelog bundled with the plugin, no network access. Can be turned off in the dialog or in the settings; the command "What's new in this version" shows it again. Nothing is shown after a fresh install.
## 1.5.2

- "Reload when idle" re-reads `manifest.json`, so Obsidian shows the new version number after the reload.
## 1.5.1

- While an agent works, its icon in the session tab and in the info line pulses (Claude's star, Antigravity's orbit) instead of a separate pulsing dot. The dots for "waiting for you" and "finished while you were away" stay.
## 1.5.0

- Compact for Antigravity sessions too: click the context chip or use the command (now named "Compact active session"). Antigravity gets a plain `/compact`, because there `/compact <text>` would compact and then answer the text.
- Background tasks: a session whose turn ended while a background task still runs (Claude `run_in_background`, Antigravity's background commands) now counts as working. Both agents continue by themselves when the task finishes, so there is no premature "finished" notification and "reload when idle" waits. Claude reports the tasks through its Stop hook, for Antigravity the plugin matches started and finished task ids in the transcript.
- Fixed: the Antigravity state (working / finished) often never changed, because drawing the info line refreshed the cache the state check compared against.
- "Reload when idle" also waits for an Antigravity session that was just started and is not identified yet.
## 1.4.0

- Session state on the tabs and in the info line: working (pulsing), waiting for you (permission or question), finished while you were looking elsewhere. Claude reports it through hooks (plugin sessions only), Antigravity through its transcript.
- Notifications when a session finishes or waits for you and you are not looking at it: a notice in Obsidian, a system notification when Obsidian is in the background. Clicking it opens the session. Setting "Notifications".
- New command "Reload plugin when no session is working": waits until no answer is running, then reloads. A reload ends the panel terminals, this keeps it from cutting off an answer. An agent in a panel session can trigger it itself.
- Warning when Claude switches to paid usage credits after a limit: red chip in the info line and a notice.
- Compact from the context chip (now or with a focus), a compact button from 85 %, and a command.
- New filter "This note": the sessions that read or edited the note shown in the editor. The index now records the vault files each session touched (tools, shell commands, `@` mentions), for Claude and Antigravity. The first index run after the update takes a little longer.
- Copying in Claude's fullscreen view: its mouse selection (OSC 52) now reaches the clipboard.
- Antigravity: new conversations are found reliably. agy often stores no working folder (outside git repositories), so the plugin also uses agy's last conversation per folder and checks the first prompt, so two sessions started at once do not swap conversations. Conversations started in the panel stay in the list.
- Full-text search without ripgrep is now case-insensitive for umlauts too.
- Tests for the parsers and hooks, and a pre-release check against the installed Claude Code and the newest local sessions.

## 1.3.0

- Context size for Antigravity sessions in the info line: tokens in the context after the last answer, read from the conversation transcript (`input_tokens + cache_read_tokens`), refreshed every 5 s while the session runs. Shown as an absolute number without bar or percentage, because Antigravity does not report the size of the context window.

## 1.2.1

- Subtler context bar: muted accent tint, thinner bar, no coloured text in the warning range (only above 85 % the text turns red).

## 1.2.0

- Context window fill level for Claude sessions: a small bar with percentage in the info line (orange from 65 %, red from 85 %), tooltip with used and total tokens. The plugin's status line stores the value per session after every answer, so it updates live and stays correct when switching tabs. The terminal status line shows it as well.

## 1.1.5

- Subtler agent colours: the new-session buttons in the toolbar and the active session tab use a lighter tint, a fainter border and a muted text colour.

## 1.1.4

- The panel follows Claude Code to the new session after `/clear` or an in-app `/resume`. Before, the reading view, the tab and "resume after restart" stayed on the old session. A SessionStart hook (plugin sessions only) reports the current session id.

## 1.1.3

- Agent colours in the toolbar and the session tabs: Claude keeps the accent colour, Antigravity uses a cold blue. The Antigravity tab icon is now blue instead of orange.

## 1.1.2

- Session tabs look like the new-session buttons in the toolbar: outlined, the active tab tinted with the accent colour.

## 1.1.1

- Slightly larger session tabs (font, padding and icons).

## 1.1.0

- "Jump to top" button: while Claude Code shows its "Jump to bottom" hint after scrolling up, a button at the top right of the terminal jumps to the start of the conversation (Ctrl+Home).

## 1.0.2

- The note context follows the open note when it or its folder is renamed.

## 1.0.1

- Styles no longer use `!important`.

## 1.0.0

First public release.

- Real terminal sessions for Claude Code and Antigravity in the right sidebar, several in parallel as tabs.
- Session list with quick and full-text search, resume, fork, rename and resume with another model.
- Reading view for Claude sessions with Obsidian Markdown and clickable wikilinks.
- Model and effort per session, usage limits, resume after the usage limit.
- Note context, send note or selection, drag and drop, focus lock.
- English and German interface.
