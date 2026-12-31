# Project memory — read this before every task

This file is the user's persistent instruction log for **RiSriGPT**
(`C:\D_Drive\Ai_chat_app`). It is loaded automatically at the start of every
session. Read it in full before changing code, and **append every new user
request to the log below** (verbatim when possible, with the date and status)
before starting work.

Rules for maintaining this file:

1. Never delete or rewrite old entries. Add new ones at the bottom of the log.
2. Keep the status current: `done`, `in progress`, `waiting`, `reverted`.
3. When the user reverses an earlier request, mark the old entry `superseded`
   and add the new one — do not silently drop history.
4. Standing rules apply to every task even if the user does not repeat them. 

---

## Standing rules (always apply)

- **Do not commit** unless the user explicitly asks. Leave work uncommitted.
- Preserve the existing stack: Node/Express + vanilla JS + SQLite, single-page
  app in `public/`, server in `server/`. No framework rewrites.
- Preserve the security model: per-chat tool policy, approvals, admin gates,
  auth. Do not weaken it for convenience.
- Treat unfamiliar files or uncommitted changes as the user's work. Investigate
  before deleting or overwriting anything.
- The user reports bugs tersely. Act on the report; ask only when genuinely
  ambiguous (e.g. the UTC-vs-local timestamp question).
- Verify with real runs: `node --check`, the four suites, and screenshots for
  UI work. Report what was verified and what was not.
- Only the user's port-3000 instance should keep running. Kill review servers
  and delete throwaway databases when done.
- After a server-side change, tell the user the port-3000 instance must be
  **restarted**; static-only changes need just a page reload.

## Project facts

- App: RiSriGPT — local chat UI for any OpenAI-compatible server.
- Run: `PORT=3000 node server/index.js`; data in local SQLite.
- Tests (against a running instance): `APP_URL=http://127.0.0.1:3101 node
  test/e2e.mjs`, `test/builtin-tools.mjs`, `test/auth.mjs`,
  `test/context-compress.mjs`.
- Mock upstream for tests: `node test/mock-openai-server.js 8899`.
- Review recipe: `PORT=31xx DB_PATH=<temp> AUTH_DISABLED=1
  OPENAI_BASE_URL=http://127.0.0.1:889x/v1 OPENAI_MODEL=<mock>
  node server/index.js`.
- Timestamps are stored UTC and displayed in local time, with the exact UTC
  value in the hover tooltip.
- `messages.error` stores why a reply stopped (model/upstream failure) so the
  reason survives reload; user aborts ("Stopped.") are not persisted.

---

## Input log

### 2026-10-29 — new-chat blank area must show the "+" menu
> "previously i told to add all UI element of (+) button popup dialogs in new
> chat main balnk area . it added it but now it is not there."

Status: **done**. The `#plus-menu` DOM node is moved into the blank-chat empty
state and shown inline as cards (MCP tools + server lists, attachments, working
folder, files, approval, file/shell tools, persona, thinking). The `+` button
is hidden while the panel is inline; the same node returns to the composer as a
popup once the chat has messages. Keep this working — do not replace it with a
copy or a second set of controls.

### 2026-10-29 — persistent memory file
> "CREATE a file that remembers all my inputs and tell ai to look into it every
> time."

Status: **done**. This file (`AGENTS.md`) is that memory; it is auto-loaded and
must be appended to on every new request.

### 2026-10-29 — persist the reason a model error stopped the reply
> "on server ai model error, it stops but it does tell the reason of stopping."

Status: **done**. Failures now save an assistant row with `error` set, render
in `.error-box` in the transcript, survive reload, and are excluded from the
prompt sent back to the model. Manual Stop is not persisted.

### 2026-10-29 — empty expanded thinking box
> "sometimes thinking was done and say x number of character, but when expanded
> is empty."

Status: **done**. `sealThinking()` paints the final reasoning synchronously
before folding, so a burst cannot leave the summary counting characters over an
empty body.

### 2026-10-29 — "continue"
Status: **done**. Verification sweep for the thinking fix (light, dark, 390px,
replayed and persisted) plus the full test suite.

### 2026-10-29 — new-chat setup as touch-friendly tabs
> "make new chat main screen ui button like tab buttons touch friendly"

Status: **superseded** by the flat panel below. Tabs were built (four
`role="tab"` buttons, `.setup-hide` filtering, 44 px targets) but the user
rejected the tab UX. Code removed; do not bring tabs back.

### 2026-10-29 — flat, one-click new-chat setup
> "the new chat empty screen, i did not like the UX. Fix the UX so that i not
> need to change tab or select dropdown. everything is right on face and one
> click."

Status: **done**. No tabs and no dropdowns on the blank-chat screen:
- Every setting is on screen at once: `chat-options` (folder, files, approval,
  file tools, shell tools, persona, thinking) plus the MCP toggle and the two
  MCP server cards, in a two-column card grid (`.empty-setup-body` in
  `public/styles.css`), collapsing to one column ≤720 px.
- The two `<select>` rows (persona `#sel-prompt`, thinking `#sel-effort`) are
  mirrored as one-click chips by `choiceChips()` / `renderInlineChoices()`;
  clicking a chip sets the select and fires `change`, so the existing handlers
  still do the work. The selects stay in the DOM (hidden only while inline) as
  the source of truth. Chips are repainted from `renderChatOptions()` and
  `loadPrompts()`.
- The big welcome block (emoji + title) is dropped in this state; one hint line
  stays above the panel.

### 2026-10-29 — keep the "+" button, drop attachments from the blank screen
> "keep (+) button as it is in new chat. Remove the attach images and add
> document part from the new chat main screen."

Status: **done**. `attachInlinePlus()` now moves only `chat-options`,
`pm-mcp-tools`, `pm-mcp-builtin` and `pm-mcp-custom` into the blank area
(`SETUP_INLINE_SECTIONS`). `pm-attach` and `image-url-row` stay in `#plus-menu`
in the composer, and the `+` button is visible and behaves exactly as before —
in a blank chat its popup shows just "Add photos & files" / "Attach image by
URL". `detachInlinePlus()` puts the four sections back in their original order
(`SETUP_MENU_ORDER`) and strips the chips when the chat gets its first message.
Still a single copy of every control: no duplicated markup, no state to sync.

Verified: + visible with the popup above the composer in a blank chat; inline
panel holds exactly the four sections and no attach card; chips switch persona
and thinking effort and the values persist; file/shell toggles persist; after
sending, the full menu is restored in original order with the dropdowns back;
dark, light, 1400 px, 1024 px and 390 px. e2e all checks passed, builtin 56,
auth 38, context 34.

### 2026-10-29 — per-server MCP switches

> "under MCP tools toggle, list each mcp tools group and allow to enable and
> disable individually."

Status: **done**.
- The list already existed under the MCP tools toggle (`#pm-mcp-builtin` =
  files / shell, `#pm-mcp-custom` = servers added in Settings). Every row is now
  a `<label>` with its own switch, so tapping anywhere on the row flips it.
- Built-in sets use the existing per-chat columns (`files_enabled`,
  `shell_enabled`); custom servers use a new per-chat column
  `conversations.mcp_disabled` holding a JSON array of server names
  (`server/db.js`). `normalizePolicy()` exposes it as `disabledServers`
  (`server/services/builtin/policy.js`).
- `PATCH /api/conversations/:id` accepts `mcp_disabled` as an array (or a JSON
  string, or `null`/`[]` to clear it), trims and dedupes the names, rejects
  unknown server names with 400, and stores `JSON.stringify(names)`.
  `POLICY_COLUMNS` now includes it, so create + patch share the same validation.
- `mcpManager.allTools()` skips a switched-off server, so its tools are never
  advertised upstream; `callTool()` refuses a disabled server's tool even if the
  model echoes a name from an earlier turn (`serverEnabled()`).
- Client: `chatOffServers()`, `serverOffForChat()`, `setServerEnabled()` and the
  switches in `renderPlusMcp()`; `updateToolsHint()` / `updateChatSub()` count
  only the servers this chat has on, and `setChatOption()` keeps the chat-option
  switches and the MCP rows in sync. A server switched off in Settings shows a
  disabled switch ("… is switched off in Settings").
- Rows are 44 px in the blank-chat panel and compact (~33 px) in the `+` popup;
  with the MCP tools toggle off the two server lists dim to 50 % but stay
  editable so a chat can be set up before the first send.

Verified with a real custom MCP server (`test/mock-mcp-server.js`) plus the two
built-ins: demo off → `demo__*` absent from the request sent to the mock
upstream, files + shell still there; shell off → `shell__*` gone, files and demo
kept; both off → only `files__*`; MCP toggle off → no tools at all; values
survive a reload; unknown / non-array values rejected with 400. Screenshots at
1400 px dark + light, 1024 px and 390 px (scrolled to the MCP cards) and the `+`
popup in a chat with messages. e2e all checks passed, builtin 56, auth 38,
context 34.

### 2026-10-29 — Windows, Chrome and Edge automation tools

> "add windows , edge and chrome automation tools"

Status: **done**. Three new built-in MCP servers, ordinary in-process servers
like `files` / `shell`, so they appear in the MCP list, are namespaced
(`windows__list_windows`, `chrome__navigate`, …) and are switchable per chat
(`windows` / `chrome` / `edge` go through `mcp_disabled`; `files` / `shell` keep
their own columns). 11 tools each, 50 tools total from 5 built-in servers.

- `server/services/builtin/windowsServer.js` + `win32.js`: `system_info`,
  `list_windows`, `focus_window`, `window_action` (minimize / maximize /
  restore / close / move / resize), `launch_app`, `screenshot`, `send_keys`,
  `type_text`, `mouse_click`, `clipboard_get`, `clipboard_set`.
  - Scripts run through `powershell.exe -EncodedCommand` (base64 UTF-16LE).
    Model text is passed in `RI_*` environment variables, never spliced into
    the script; `stdin` mode silently dropped multi-line scripts — do not go
    back to it.
  - Windows are enumerated with `EnumWindows` (visible, titled, non-tool
    windows), **not** `Get-Process.MainWindowHandle`, which drops windows for
    store apps and reports 0 as soon as one stops being the "main" window.
  - `launch_app` returns the new window handle (falls back to a new window whose
    title mentions the program, for console windows owned by conhost).
  - `type_text` / `send_keys` focus the target and **verify it is really in
    front**; if it cannot be, they throw and send nothing. This is deliberate:
    SendKeys goes to whatever has focus, so without the check a stale handle
    types into the user's other windows. The message names the foreground
    window, or says the desktop looks locked (`GetForegroundWindow() == 0`).
  - Screenshots save a PNG in the chat folder via `resolvePath` and return the
    path; the model never receives pixels.
- `server/services/builtin/browserServer.js` + `cdp.js`: `chrome` and `edge`
  share one raw-CDP driver (no puppeteer): `open`, `list_pages`, `navigate`,
  `page_text`, `evaluate_js`, `click`, `fill`, `press_key`,
  `wait_for_selector`, `screenshot`, `close_page`.
  - Each browser is started with `--remote-debugging-port` (chrome 9222, edge
    9223) and its **own** profile under
    `%LOCALAPPDATA%\RiSriGPT\browser\<kind>-<port>`, so the user's browsing
    profile is never touched (and never locked by a second instance).
    Overrides: `RISPRIGPT_CHROME_PATH` / `RISPRIGPT_EDGE_PATH`.
  - `CDP /json/new` needs `PUT` (GET fallback); tabs are picked by
    `page_id`, defaulting to the current non-devtools page.
- `describeCall()` has approval summaries for every new tool; read-only tools
  (`list_windows`, `screenshot`, `clipboard_get`, `page_text`, `list_pages`,
  `wait_for_selector`) are annotated `readOnlyHint` so *Ask me first* does not
  prompt for them; everything that changes state prompts.
- `stopAllBuiltin()` also closes the automation browsers on shutdown.
- Settings copy (`public/index.html`) now describes all five built-in servers.
- `public/styles.css`: `#mcp-list` rows are real cards and the tool tags wrap
  (they used to run off the dialog once a server had 11 tools).

Verified: new `test/automation.mjs` (own app + temp DB on scratch ports, 50
passed / 1 skipped — the screen screenshot skips when the desktop is locked);
e2e all passed, builtin 56, auth 38, context 34. Real runs: all five built-ins
connect (11/11/11/6/11 tools); Chrome and Edge headless open → text → click →
fill → eval → key → wait → screenshot → navigate → close; Windows: system info,
window list, clipboard round-trip, launch/focus/minimize/restore/close of our own
window, window + screen screenshots, mouse click; typing proven with a console
command that wrote a file, and `^a^c` + `clipboard_get` read it back. Screenshots
of the blank-chat panel (1400 dark/light, 390 mobile) show the five built-in
servers with per-chat switches, and clicking the `chrome` switch drops the header
to "39 tools from 4 MCP servers · chrome off for this chat" and stores
`["chrome"]`.

### 2026-10-31 — Resume button after a server error

> "show a resume button when generating fails due to server error."

Status: **done**. A failed turn that is the last message in the chat now shows
a **▶ Resume** button inside its `.error-box`; clicking it continues the reply
from where it stopped.

- `renderMessage()` (`public/app.js`) builds the error box as
  `.error-text` + `.error-actions` and appends the button only when
  `m.role === 'assistant' && isLast && !state.streaming`. The old text
  `continue` link in `.msg-actions` is suppressed on error rows (`&& !m.error`)
  so the two never appear together.
- The button calls `continueReply()`, which now returns `true`/`false` instead
  of `undefined`, so the click handler can disable itself, show "Resuming…",
  and re-enable + restore the label when nothing was sent (e.g. the run could
  not start). This is the same request the Continue action always sent:
  `POST /api/chat { continue: true }` — no new endpoint, no new column.
- The server already kept the partial text of a failed reply and includes it in
  the prompt (`context.js` / `chatService.js` skip only *empty* error rows), so
  resuming genuinely continues the answer instead of starting over.
- Resuming appends a new assistant row, exactly like the existing Continue; the
  failed row stays visible above it as history and loses its button because it
  is no longer last.
- `public/styles.css`: `.error-text` wraps long upstream messages,
  `.error-actions` lays the button out, `.error-resume` is a normal
  `btn btn-primary sm` (not red) with a 32 px min height.

Verified with a mock upstream that dies mid-stream once per conversation and
then answers: API run showed the error row persisting `"Here is a partial
answer. "` and the resume request carrying it back in the prompt
(`system -> user -> assistant`). UI run in headless Chrome: 13 checks passed —
the button appears only on the last failed row, the header `continue` link is
gone, the button disables itself, the reply completes ("…resumed cleanly."),
the stale error row loses its button, and it still fits at 390 px. Screenshots:
dark 1400, light 1400, light 390, plus a plain reload showing the button
survives a refresh. e2e all checks passed, builtin 56, auth 38, context 34.

### 2026-10-31 — message actions, per-message file changes, file explorer, zip tools

> "do not show regenerate and delete button in Assitant message. These buttons
> is only applicable for User messages.
>
> For every user meesage, keep a track of edited code and txt files and allow to
> view comparison and if not satisfied show a revert button for each file.
>
> Show a file exploerer for each chat for the workspace folder with basic file
> view for code , images , md and html files. show preview of md and html files
> along with code view (switchable)
>
> In inbuilt file tools add zip and unzip options.
>
> And if asked to assistant to share the workspace, then it will compress and
> allow the zip file to be downloadable."

Status: **done**.
- **Message actions**: Regenerate and delete buttons are strictly restricted to user messages (`m.role === 'user'`). Assistant messages only show Copy and Continue/Resume.
- **Per-message file tracking & comparison/revert**:
  - Added `file_changes` table in SQLite recording `conversation_id`, `message_id`, `path`, `rel_path`, `before_exists`, `before_text`, `after_exists`, `after_text`, and `reverted_at`.
  - `fileChanges.js` tracks file states using `AsyncLocalStorage` across tool calls during the turn.
  - User messages render an expandable `file-changes` section listing each modified file with line diff stats (`+N −M`), a **Compare** button opening a line-by-line diff modal (`#dlg-diff`), and a **Revert** button (with two-step confirmation) calling `POST /api/conversations/:id/fs/changes/:changeId/revert` to restore or remove the file.
- **Chat Workspace File Explorer**:
  - Added a direct **Files** button (`#btn-header-files`) in `#chat-header` alongside AI and Export, and kept the item in the `+` popup.
  - Modal explorer (`#dlg-files`) allows browsing the chat's workspace folder, navigating directories, creating folders, uploading files, renaming, deleting, and downloading.
  - Built-in previewer supports code/text files, images (inline display), and switchable Preview vs Code tabs for Markdown (rendered via `renderMarkdown`) and HTML (rendered in a sandboxed iframe).
- **Built-in ZIP and Unzip tools**:
  - `files__zip`: Compresses specified files or directories into a `.zip` archive (skipping `node_modules`, `.git`, etc.).
  - `files__unzip`: Safely extracts archives into target directories with path traversal protection.
  - Zero external dependencies: implemented in `server/services/builtin/zip.js` using standard `node:zlib`.
- **Share Workspace & Downloadable ZIP**:
  - `files__share_workspace`: Built-in tool compressing the entire workspace into `workspace.zip`.
  - Produces a downloadable file chip in the assistant turn with a direct download button.
  - `markdown.js` auto-routes markdown links pointing to workspace files (such as `[workspace.zip](workspace.zip)`) via `window.conversationFileUrl(..., true)` so clicking directly downloads the file.

Verified:
- `node --check` clean on all JS/MJS files.
- `test/builtin-tools.mjs`: 59 passed, 0 failed (testing all 14 files tools including zip, unzip, and share_workspace).
- `test/auth.mjs`: 38 passed, 0 failed.
- `test/context-compress.mjs`: 34 passed, 0 failed.
- `test/automation.mjs`: 50 passed, 0 failed, 1 skipped.
- `test/e2e.mjs`: All checks passed.
- Headless browser screenshot verified UI layout and buttons.

### 2026-10-31 — slim and compact messages UI and toolchip

> "slim and compact the messages UI and toolchip."

Status: **done**.
- **Messages container & spacing**:
  - Reduced turn gap `.msg + .msg` from 20 px to 12 px (mobile 10 px) for a tighter, more cohesive conversation flow.
  - Reduced container vertical padding to 10 px 14 px 18 px.
  - Slimmed message header `.msg-head` height to 18 px and margin to 2 px with 11 px action buttons.
  - User message bubble padding slimmed from 10 px 16 px to 6 px 13 px with 14 px radius.
- **Content & typography**:
  - Paragraph margins reduced from 14 px to 8 px with a tighter 1.55 line height.
  - Code blocks `.code-block` padding reduced to 10 px 12 px with 8 px radius and 8 px margin.
  - Headings, lists, blockquotes, and tables slimmed down to eliminate excessive vertical whitespace.
- **Compact Toolchips**:
  - Closed state forms a slim, space-efficient pill (`width: fit-content; max-width: 100%`) with subtle border, 24 px min-height, and 3 px 8px padding so tool calls don't stretch empty lines across the transcript.
  - Clean indicator chevron (8.5 px), tool icon, monospace name (11 px), status text (10.5 px), and compact cancel button.
  - Open state smoothly expands to `width: 100%` with compact 6 px 9 px code blocks (11 px font, 200 px max height).
  - Multiple toolchips stack cleanly with 3 px margin.
- **Thinking & file chips**:
  - Thinking body margin and font slimmed to 12 px; file chips and file-change diff rows compacted.

Verified:
- `node --check` clean on all JS/MJS files.
- `test/builtin-tools.mjs`: 59 passed, 0 failed.
- `test/auth.mjs`: 38 passed, 0 failed.
- `test/context-compress.mjs`: 34 passed, 0 failed.
- `test/automation.mjs`: 50 passed, 0 failed, 1 skipped.
- Chrome headless screenshot verified UI layout.

### 2026-10-31 — fullscreen files dialog

> "increase the files dialog size to entore screen"

Status: **done**.
- Updated `#dlg-files` in `public/styles.css` to occupy the entire screen (`position: fixed; inset: 0; width: 100vw; height: 100dvh; max-width: 100vw; max-height: 100dvh; border-radius: 0; border: 0;`).
- `#dlg-files form` and `.modal-body` use full viewport height flexbox layout.
- `#dlg-files .file-list` and `.file-preview` flex to fill the remaining screen height dynamically (`flex: 1; min-height: 0; max-height: none;`), expanding file rows, text/code views, markdown renderers, and HTML iframes across the full screen.

Verified:
- `test/builtin-tools.mjs`: 59 passed, 0 failed.
- `test/auth.mjs`: 38 passed, 0 failed.
- `test/context-compress.mjs`: 34 passed, 0 failed.
- Headless Chrome verified: dialog opens to exact 1400×900 viewport dimensions (`top: 0, left: 0, width: 1400, height: 900`).

### 2026-10-31 — code formatting and coloring in code files view

> "apply code formatting and coloring in code files view"

Status: **done**.
- **Syntax Highlighting & Formatting Engine (`public/highlight.js`)**:
  - Zero external dependencies: fast sticky-regex tokenizer (/y) covering JavaScript, TypeScript, JSX/TSX, HTML/XML/SVG, CSS/SCSS/LESS, JSON, Python, SQL, Shell/Bash, PowerShell, Markdown, C/C++/C#/Java/Rust/Go, etc.
  - Multi-line tokens (comments, template literals, docstrings) are cleanly closed on each line row to ensure 100% valid DOM and proper styling.
  - JSON auto-formatting/prettifying: automatically detects minified/single-line JSON and formats with 2-space indentation, with an interactive "Format" / "Compact" toggle button.
  - Language detection from file extensions and special names (`.js`, `.ts`, `.py`, `.json`, `.sql`, `Dockerfile`, `.env`, etc.) with language badges (e.g. `JavaScript`, `JSON`, `Python`).
- **Interactive Code Viewer UI (`public/styles.css`, `public/app.js`)**:
  - Responsive full-height code viewer table inside the workspace files dialog (`#dlg-files` / `previewFile`).
  - Gutter with line numbers (`.line-num`), tabular digits, and `user-select: none;` so copying code via mouse does not select line numbers.
  - Dedicated **📋 Copy** button in header toolbar with animated feedback (`✓ Copied`).
  - Line count indicator (`N lines`).
  - Applied to standard code/text files as well as the "Code" tab for Markdown and HTML file previews.
  - Full theme token integration for dark and light modes matching GitHub/VS Code syntax coloring.

Verified:
- `node --check` clean across all files (`public/highlight.js`, `public/app.js`, `public/markdown.js`, `server/services/chatService.js`).
- Unit tests (`scratch/test-units.mjs`): 100% passed for language detection, tokenization, multiline comments, and JSON prettifying.
- Full automated test suites:
  - `test/builtin-tools.mjs`: 59 passed, 0 failed.
  - `test/auth.mjs`: 38 passed, 0 failed.
  - `test/context-compress.mjs`: 34 passed, 0 failed.
  - `test/automation.mjs`: 50 passed, 0 failed, 1 skipped (desktop locked).
- Headless Chrome visual verification: confirmed code viewer rendering, 17 rows with 65 syntax token spans, language badge, line count, copy button, JSON auto-formatting and toggle, with screenshots saved.

### 2026-10-31 — enable code editing and compact the files explorer UI

> "also enable editing the codes. 
> Compact the ui of files explorer dialog"

Status: **done**.
- **Interactive In-Browser Code Editor (`public/highlight.js`, `public/app.js`)**:
  - Added **✏️ Edit** button to the code viewer header toolbar. Clicking switches into an interactive editor.
  - Full editor features:
    - Line number gutter synchronized with the textarea (`scrollTop` and live line count).
    - Code editor keyboard ergonomics: `Tab` key indents 2 spaces (Shift+Tab unindents), `Enter` auto-indents matching the previous line's indentation level (with extra indent for `{`, `(`, `[`, `:`).
    - Keyboard shortcut: `Ctrl+S` / `Cmd+S` saves changes immediately.
    - Dirty tracking: `• Modified` badge appears when edits are made; `💾 Save` activates; warning prompt on navigation if unsaved changes exist (`isDirty` guard on `⬅ back` and `✕ Cancel`).
    - Direct save via `POST /api/conversations/:id/fs/write`, updating file on disk, file size, line counts, and seamlessly updating syntax-highlighted view.
    - Works across all code/text files, and for Markdown/HTML files in the "Code" tab with live sync to the "Preview" tab.
- **Compacted Files Explorer Dialog UI (`public/styles.css`)**:
  - Modal head: slimmed from 48px to 40px with `padding: 8px 16px;`, 14.5px font, and 28px icon buttons.
  - Toolbar & Breadcrumbs: compact 28px height on path input (`#files-path`), folder action buttons, and mkdir input (`#files-new`).
  - File rows (`.file-row`): height slimmed from ~42px to 28px with compact 22px action buttons (`⬇`, rename, delete), fitting ~50% more files on screen without scrolling.
  - Preview toolbar (`.file-preview-head`): margin, badges, and button heights slimmed to 24-26px.
  - Full theme token integration for dark and light modes.

Verified:
- `node --check` clean across all files.
- Automated test suites: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (50 passed, 1 skipped).
- Headless Chrome end-to-end verification: verified compact file list layout, switching into editor mode, typing edits, dirty indicator, Ctrl+S / Save button calling write API, file on disk verified to contain edits, and syntax view updated. Screenshots saved.

### 2026-10-31 — download folder as zip in file explorer

> "Allow to download  folder as zip in file explorer"

Status: **done**.
- **Backend Folder ZIP Endpoint (`server/routes/files.js`, `server/services/builtin/zip.js`)**:
  - `GET /api/conversations/:id/fs/zip?path=...`: Assembles folder contents in memory and streams a `.zip` archive with `Content-Type: application/zip` and `Content-Disposition: attachment; filename="<name>.zip"`.
  - Respects per-conversation policy checks (`convPath`), ignores build directories (`node_modules`, `.git`, `dist`, etc.), and caps at 512MB max size.
  - Safe empty folder fallback: creates an entry for the folder itself so even empty directories download a valid archive without 400 errors.
- **File Explorer UI & Message Folder Downloads (`public/index.html`, `public/app.js`)**:
  - Each directory row in `#files-list` has a `⬇` download button with `download="<name>.zip"` and tooltip `Download folder "<name>" as .zip`.
  - Top navigation row of `#dlg-files` features a `⬇ ZIP` button (`#btn-files-zip`) to download the current folder / workspace root as a `.zip` archive, with a toast notification.
  - Directory chips produced in chat messages (`fileChips`) also feature a `⬇ zip` download button.

Verified:
- `node --check` passed across all modified files.
- Automated tests: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (49 passed, 2 skipped).
- Integration test on scratch port: verified root workspace zip download, subfolder zip download, and empty folder zip download.
- Headless Chrome UI verification: verified folder row `⬇` download button attributes (`download="components.zip"`, `href="/api/conversations/1/fs/zip?..."`), top bar `⬇ ZIP` button, and screenshot captured.

### 2026-10-31 — fix context leak between conversations

> "context leak between conversation."

Status: **done**. Scoped conversation ID prefix in system prompt to isolate upstream KV/prefix cache; stopped mutating write_file/edit_file arguments in regular turn history; client-side immediate message/token meter reset on chat switch with draft preservation per chat.

### 2026-10-31 — restart server button & sidebar buttons cleanup

> "add a restart server button in the left expandable pane below setting that will start the "C:\AI\gufo-build-start.cmd" script.
>
> also remove the MCP Server button and personas button from left expandable pane."

Status: **done**.
- **Sidebar Cleanup (`public/index.html`)**:
  - Removed `#btn-open-prompts` ("🎭 Personas") and `#btn-open-mcp` ("🔌 MCP servers") from `.foot-buttons` in the left expandable pane.
  - Added `#btn-restart-server` ("🔄 Restart server") directly below `#btn-open-settings` ("⚙ Settings").
  - Preserved Personas and MCP server dialog triggers via the Command Palette (`Ctrl+K`), Settings modal, composer prompt selector, and the blank-chat setup cards.
- **Backend Restart Endpoint (`server/routes/settings.js`)**:
  - Added `POST /api/settings/restart-ai-server` (protected with `requireAdmin`).
  - Spawns `cmd.exe /c start "Gufo AI Server" C:\AI\gufo-build-start.cmd` with working directory `C:\AI` detached (`unref()`).
  - Configurable via `RISRIGPT_AI_RESTART_SCRIPT` environment variable (default: `C:\AI\gufo-build-start.cmd`).
- **Frontend Interaction & Health Polling (`public/app.js`, `public/styles.css`)**:
  - Clicking `#btn-restart-server` disables the button, updates text to `⏳ Restarting…`, sets `#server-status` to "restarting…", and toasts the user.
  - Calls `POST /api/settings/restart-ai-server` and continuously polls `GET /api/settings/health` every 2s until the server returns online (`ok: true`).
  - Restores the button to `🔄 Restart server`, refreshes the health indicator to green ("N models online"), and shows a success toast.
  - Added `.side-link:disabled` styling in `public/styles.css`.

Verified:
- `node --check` passed across `public`, `server`, and `test`.
- Automated test suites: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (50 passed, 1 skipped).
- DOM assertion check passed: `#btn-open-settings` and `#btn-restart-server` exist; `#btn-open-prompts` and `#btn-open-mcp` are absent from the sidebar.
- Headless Chrome screenshot verified visual appearance and placement below Settings.

### 2026-10-31 — modified files expandable list at end of generated message

> "put the modified files expandable list bat the end of the generated message."

Status: **done**.
- Moved the expandable modified files list (`file-changes` with diff line stats `+N −M`, **Compare**, and **Revert** buttons) from the user message bubble to the end of the generated assistant message in `renderMessage()` (`public/app.js`).
- Implemented `priorUserMessage(m)` helper to locate the preceding user message whose turn spawned the assistant reply, matching corresponding records in `state.fileChanges`.
- The modified files block renders at the bottom of the assistant message body, directly after the response bubble and metadata/breakdown.
- Updated styles documentation in `public/styles.css`.

Verified:
- `node --check` clean across `public/app.js` and all JS files.
- Automated test suites: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (50 passed, 1 skipped).
- Unit verification of `priorUserMessage()` and file change attribution for assistant messages.

### 2026-10-31 — modified files expandable list only once at the end of generated message

> "modified files expandable list  is showng after every tool call. it should not show up after every tool , but at the end the text generation meessage only once."

Status: **done**.
- Added `isLastAssistantInTurn(m)` in `public/app.js` to ensure the `.file-changes` list only renders on the final assistant response of a turn (after all tool execution rounds are finished and the concluding text reply is generated). Intermediate tool-call assistant steps no longer append duplicate file-change cards.
- Preserved single-point tracking, diff comparison, and per-file revert capabilities.

Verified:
- `node --check` passed on `public/app.js`.
- All test suites passed: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (50 passed, 1 skipped).
- Unit algorithm verification of `isLastAssistantInTurn()` across multi-round tool-calling sequences.

### 2026-10-31 — load earlier messages in parts based on user messages

> "load earlier message in part part not all at once. if possible based uptto user each message"

Status: **done**.
- Updated transcript rendering in `public/app.js` to page messages by complete user conversation turns rather than an arbitrary raw message count.
- Initially shows the most recent 2 user turns (`INITIAL_USER_TURNS = 2`) including all corresponding tool calls, results, and assistant outputs.
- Adds an interactive `.load-earlier-banner` displaying the count of hidden earlier turns and messages, with:
  - `📜 Load +N earlier turns`: progressively reveals earlier turns in chunks of 2 (`USER_TURNS_STEP = 2`).
  - `Load all (N)`: uncollapses the entire history in one click.
- Preserves the user's scroll anchor position when earlier messages are prepended so the viewport does not jump.
- Added banner styling in `public/styles.css`.

Verified:
- `node --check` passed on `public/app.js`.
- Automated test suites: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (50 passed, 1 skipped).

### 2026-11-01 — code file editing in file explorer & Dart language support

> "allow editing of code files in file explorer. enable support for dart file."

Status: **done**.
- **Dart File Support in File Explorer & API (`server/routes/files.js`)**:
  - Added `dart` to the `TEXTISH` regex so `.dart` files are served as readable text via `/api/conversations/:id/fs/raw` for previewing and editing, rather than forcing binary downloads.
- **Dart Language Highlighting & Syntax Engine (`public/highlight.js`)**:
  - Added `dart: 'Dart'` to language definitions and mapped `.dart` extension to `dart`.
  - Added Dart lexical tokenization rules: keywords (`abstract`, `class`, `extends`, `factory`, `final`, `mixin`, `sealed`, `async`, `await`, etc.), types (`int`, `double`, `num`, `bool`, `String`, `Widget`, `BuildContext`, etc.), decorators (`@override`), functions, numbers, booleans, and operators.
- **Code Editing in File Explorer (`public/highlight.js`, `public/app.js`)**:
  - Interactive in-browser code editor with synchronized line numbers, Tab indentation (2 spaces), auto-indent on Enter, dirty tracking, `Ctrl+S` quick save, and direct persistence via `POST /api/conversations/:id/fs/write` seamlessly active for all code files including `.dart`.

Verified:
- `node --check` passed across `server/routes/files.js` and `public/highlight.js`.
- Automated test suites: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (50 passed, 1 skipped).
- Unit verification of Dart syntax tokenization and `.dart` file detection.

### 2026-11-01 — live syntax color formatting while editing code

> "while editing keep color formatting"

Status: **done**.
- Updated the interactive code editor in `public/highlight.js` and `public/styles.css` with a live syntax-highlighted overlay layer (`.editor-highlight-layer`).
- As the user types, edits, pastes, or indents in the editor textarea, syntax tokens and colors (keywords, strings, comments, types, functions, numbers, decorators, etc.) update in real time.
- Uses synchronized scrolling (`scrollTop` and `scrollLeft`) with pixel-matched monospace geometry, transparent textarea text with visible caret (`caret-color: var(--accent)`), and identical padding/font/line-height/tab-size.

Verified:
- `node --check` passed across `public/highlight.js`.
- Automated test suites: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (50 passed, 1 skipped).

### 2026-11-01 — fix Enter key new line creation in code editor

> "on pressing enter , the cursor goes to next line but not creating a new line on code editing in file explorer"

Status: **done**.
- Updated `keydown` Enter and Tab handlers in `public/highlight.js`:
  - When Enter is pressed, `updateEditorHighlight()` is called synchronously after inserting the newline and indentation so the underlying syntax-highlighted display layer renders the new line simultaneously with the textarea and line gutter.
  - Used `document.execCommand('insertText')` when supported for native undo history with fallback to textarea selection replacement.

Verified:
- `node --check` passed across `public/highlight.js`.
- Automated test suites: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (50 passed, 1 skipped).


### 2026-11-01 — redesign settings UI with tabs and common save button

> "redesign the setting page ui with tab view for each section and a command save button."

Status: **done**.
- **Redesigned Settings Modal with Tabbed UI (`#dlg-settings`)**:
  - Replaced the continuous single scroll container with a clean, horizontal tab strip (`.settings-tabs`):
    1. 🤖 **AI Server** (`#ai-section`): Base URL, API key, model selection, temperature, tokens, reasoning effort, and context management window caps.
    2. 🛠️ **Built-in Tools** (`#tools-section`): Shell execution timeout, default working folder root, and approval grant clearing.
    3. 🔌 **MCP Servers** (`#mcp-section`): MCP server connection list, live status tags, switches, and add/edit forms.
    4. 👥 **Accounts** (`#accounts-section`): Sign-up registration policy for non-admin accounts.
  - Supports keyboard accessibility (Left/Right arrow keys navigate and activate tabs).
  - Maintains deep-linking: `scrollToSection('#mcp-section')` and command palette actions activate the respective tab panel smoothly.
  - Admin controls: non-admin users can browse settings tabs in read-only mode without tab buttons getting disabled by `applyAdminUi()`.
- **Common Sticky Save Button (`.modal-foot`)**:
  - Moved `#btn-save-settings` out of Section 1 into a sticky dialog footer (`.modal-foot`) alongside Cancel.
  - Accessible across every tab so changes to any setting can be saved with one click.
  - Preserved individual MCP server save (`#btn-save-mcp`) without triggering parent settings form submissions.

Verified:
- `node --check` passed on `public/app.js`, `public/highlight.js`, `server/index.js`.
- Real headless browser automation verification (`verify-settings-ui.mjs`):
  - Verified initial tab selection (AI server) and panel visibility.
  - Verified switching between all four tabs with smooth panel activation.
  - Verified keyboard arrow navigation between tabs.
  - Verified deep link switching via `scrollToSection()`.
  - Verified common Save Settings button submits and persists settings changes across tabs.
  - Verified compact/mobile layout stability.
- Full automated test suites:
  - `test/builtin-tools.mjs`: 59 passed, 0 failed.
  - `test/auth.mjs`: 38 passed, 0 failed.
  - `test/context-compress.mjs`: 34 passed, 0 failed.
  - `test/automation.mjs`: 50 passed, 0 failed, 1 skipped.

### 2026-11-09 — run on windows startup with current user for frontend access

> "run on windows startup with current user show that i can access the windows frontend like screen, windows automation and start windows app."

Status: **done**.
- **Windows Interactive Logon Startup Architecture**:
  - Previously, `install-autostart.ps1` registered a boot task (`-AtStartup`) with Service-for-User (`-LogonType S4U`), running in isolated **Session 0** where Windows prohibits access to interactive desktop displays, window enumeration, and GUI apps.
  - Updated `install-autostart.ps1` to default to **user logon** (`-AtLogOn -User "$User"`) with interactive logon (`-LogonType Interactive -RunLevel Highest`).
  - Automatically captures the calling user (`$env:USERDOMAIN\$env:USERNAME`) before self-elevation so it registers for the active interactive user account.
  - Added optional `-AtBoot` switch for headless boot mode if ever needed, and `-StartupFolder` switch for shortcut creation.
  - Created `install-autostart.bat` in root for one-click double-click installation with UAC consent.
- **Model Server Startup Integration**:
  - Updated `start-model.bat` to prefer user-tuned `C:\AI\gufo-build-start.cmd` when present, falling back to `gufo.exe serve`.
  - Updated `start-all.bat` to streamline startup delay from 20s to 5s for fast logon startup.
- **Frontend & Windows Automation Verification**:
  - Verified that running in the interactive session grants full access to:
    1. Screen capture (`windows__screenshot` via System.Drawing / GDI CopyFromScreen).
    2. Windows desktop automation (`windows__list_windows`, `windows__focus_window`, `windows__window_action`, `windows__send_keys`, `windows__type_text`, `windows__mouse_click`, clipboard).
    3. Launching Windows desktop GUI applications (`windows__launch_app`, e.g. notepad.exe returning window handle and geometry).
  - All test suites passing: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (52 passed, 0 skipped).

### 2026-11-09 — remove conv-meta from conv-list

> "remove conv-meta from conv-list. it is not required."

Status: **done**.
- Removed `conv-meta` subtitle (`N msg · persona · model`) from conversation items rendered in `.conv-list` in `public/app.js`.
- Removed the unused `.conv-meta` styling rule from `public/styles.css`.
- Preserved conversation title, generating spinner, active highlight, optional working folder, and delete action.

Verified:
- `node --check` passed on `public/app.js`.
- Real headless browser UI verification (`verify-conv-list-ui.mjs`): verified 0 `.conv-meta` elements in DOM across multiple conversations and captured visual screenshot (`sidebar-conv-list-no-meta.png`).
- All test suites passing: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (51 passed, 1 skipped).

### 2026-11-09 — remove sel-model selector

> "sel-model model selector not needed. it will use th model from setting."

Status: **done**.
- Removed `#sel-model` dropdown selector from the chat header in `public/index.html`.
- All chat requests (`sendMessage`, `continueReply`) automatically use the model configured in Settings without sending turn-level model overrides.
- Cleaned up `#sel-model` handlers and population logic from `public/app.js` while preserving `#model-list` datalist options for the Settings modal.
- Cleaned up `.model-select` styles and streamlined mobile header layout in `public/styles.css`.

Verified:
- `node --check` passed on `public/app.js`, `server/index.js`.
- Real headless browser UI verification (`verify-no-sel-model-ui.mjs`): verified `#sel-model` is absent from the DOM, header buttons are intact, and captured visual screenshot (`header-no-sel-model.png`).
- All test suites passing: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (52 passed).

### 2026-11-09 — move composer-folder to composer-hint in single row & compact hint row

> "composer-folder move it to composer-hint in single row. compact the hint row."

Status: **done**.
- Moved `<span id="composer-folder" class="composer-folder hidden" title=""></span>` inside `<div class="composer-hint">` in `public/index.html`, sharing a single flex row with `#hint-tools`, `.ctx-compact-group`, and `#hint-tokens`.
- Compacted `.composer-hint` in `public/styles.css`:
  - Reduced top margin from 8px to 4px (mobile 3px).
  - Tighter horizontal gap: 8px (mobile 6px).
  - Compact typography: font-size 11px, line-height 1.35.
- Styled `.composer-folder` as an `inline-flex` compact pill:
  - Height 19px, padding 1px 7px, border-radius 999px, font-size 11px, line-height 1.
  - Zero margin so it aligns directly with the other hint items.
  - `max-width: min(220px, 35vw)` with text ellipsis to prevent long folder names from overflowing the single row.
- Compacted `.ctx-compact-level` and `.ctx-compact-btn` to 19px height with 10.5px font size to align perfectly with the folder pill.
- Total row height is now ~19px, cleanly aligned on the same horizontal baseline (diffY ~2px).

Verified:
- `node --check` on `server/index.js` and `public/app.js`.
- Test suites: `test/builtin-tools.mjs` (59 passed), `test/auth.mjs` (38 passed), `test/context-compress.mjs` (34 passed), `test/automation.mjs` (52 passed).
- Real headless browser verification (`verify-composer-hint-ui.mjs`): verified nesting inside `.composer-hint`, single-row layout (`hintHeight: 19px`, `diffY <= 2.1px`), and captured screenshot (`composer-hint-single-row.png`).

### 2026-11-09 — fix GUI-automation reliability and schtasks server start

> "fix the issues. the server is started using schtasks. if it is the problem fix it." (referencing GUI-AGENT-FIX-PROMPT.md)

Status: **done**.
- **Windows automation & desktop station (`windowsServer.js`, `win32.js`, `winlib.ps1`)**:
  - `SafeOpenDefaultDesktop()` and `SetThreadDesktop(hDesk)` in STA threads bridge processes started via `schtasks` or background workers to the interactive `WinSta0\Default` desktop. Fixed `CheckDirtyWindow`, `ListWindows`, `ForceForeground`, and `InspectUia` so USER32/UIA APIs (`GetWindowThreadProcessId`, `EnumWindows`, `FromHandle`) never fail with error 0 or "Idle" process.
  - `launch_app` resolves modern Windows 11 UWP packaged apps (Notepad, Calculator), trims protocol suffixes (`calculator:`), filters out WinUI `PopupHost` / `PopupWindowSiteBridge` HWNDs, tracks launcher stubs without premature exit aborts, detects reused instances (`reused_existing_instance: true`), and supports `new_instance: true`.
  - Handle hygiene & stale handle rejection: `Resolve-Handle` verifies handle existence and title on default desktop, failing closed with `{ error: 'stale_handle', candidates: [...] }` if stale or closed.
  - Unsaved document protection: `Focus-Target` and `CheckDirtyWindow` inspect window titles (`*`, bullet), tab items (`Modified` vs `Unmodified`), and document edit content. Rejects typing/keystrokes without `allow_unsaved: true` with `{ error: 'unsaved_changes' }`.
  - Native UIA patterns & button invocation: `uia_inspect` reads control names, bounding rects, and values via `ValuePattern` / `TextPattern` directly without PowerShell CLI overhead; `send_keys` leverages native `InvokePattern` on Calculator buttons (`num4Button`, `plusButton`, `num3Button`, `equalButton`), `ValuePattern` / `FocusDocument` for text edits, and `SendKeySequence` fallback via `VkKeyScan`/`keybd_event` to bypass UIPI `SendInput` blocks.
  - `screenshot` returns honest metadata `{ path, width, height, readable: false, hint }` and supports optional coordinate grid annotation (`annotate: true`).
- **Files server (`filesServer.js`)**:
  - `verifyWrite` verifies all writes on disk by reading back length and checking SHA-256 (up to 2 retries). Returns `{ bytes_written, sha256, verified: true }`.
  - Rejects truncation placeholders matching `/^\/\*\s*Content elided from history:\s*\d+\s*characters?\s*\*\/$/i` with explicit error.
  - Syntax check on `edit_file`: validates syntax via Node `vm.Script` for JS, JSON parsing, and delimiter balance checks for code/brackets before saving.
- **Shell server (`shellServer.js`)**:
  - Added `interpreter` parameter. When `interpreter: "powershell"`, writes script to temporary `.ps1` file and executes with `-ExecutionPolicy Bypass -File`, completely bypassing cmd quoting mangling for `$vars`, backticks, and nested quotes.
  - Echoed command detection returns `{ error: "command_not_executed" }`.
  - Timeout protection: long-running commands exceeding `timeout_seconds` terminate cleanly and return partial output with `{ timed_out: true, stdout, stderr }` rather than transport errors.
- **Verification**:
  - `node test/gui-agent-fix.mjs`: **13 passed, 0 failed** (all acceptance criteria 1–7 verified: Notepad launch + reused + dirty tab lock; stale handle candidate list; 50/50 verified SHA-256 writes + placeholder rejection + syntax check; Calculator 4+3=7 with UIA verification and 0 shell calls; PowerShell quoting and variables; timeout with timed_out: true).
  - `node test/automation.mjs`: **55 passed, 0 failed, 0 skipped**.
  - `node test/builtin-tools.mjs`: **59 passed, 0 failed**.
  - `node test/auth.mjs`: **38 passed, 0 failed**.
  - `node test/context-compress.mjs`: **34 passed, 0 failed**.
  - `node --check` syntax check clean across all files.

### 2026-11-09 — support vision/image input for screenshot tool outputs

> "I asked to take a screenshot, and it did but it said it can read the image whereas the model has image capability.
>
> Explanation of the Desktop State
> Your screenshot is saved on disk, but since I can't see the image itself, here's what's actually on your desktop based on UI Automation — and it's a busy one! 🖥️"

Status: **done**.
- **Screenshot metadata & visibility (`windowsServer.js`)**:
  - Removed misleading disclaimers (`"readable": false`, `"hint": "PNG is not visible to the model..."`, and `Note: PNG is not visible to the model...`) from `windows__screenshot` tool response.
  - Set `readable: true` so multimodal models know the image is captured and available.
- **Vision multimodal tool results pipeline (`chatService.js`, `openai.js`, `context.js`)**:
  - Added `extractToolImage(name, args, resultText)` in `chatService.js` to extract screenshot file paths produced by `windows__screenshot`, `chrome__screenshot`, and `edge__screenshot`.
  - Reads the screenshot PNG and converts to a base64 data URI (`data:image/png;base64,...`).
  - Persists `dataUrl` in the `image_url` column of the `messages` table for `role: 'tool'` records.
  - Emits `file_created` so the screenshot preview chip renders in the UI turn alongside tool calls.
  - Passes the image to the model via standard multimodal tool result content parts:
    `content: [{ type: 'text', text: resultText }, { type: 'image_url', image_url: { url: dataUrl } }]`.
  - `buildMessages` reconstructs tool messages with their `image_url` parts for subsequent conversation turns.
  - `openai.js` handles upstream server compatibility: if an OpenAI-compatible server returns 400 rejecting array content in `role: 'tool'`, it automatically retries with flattened text content.
  - `context.js` `estimateTokens` and `trimMessagesInPlace` accurately track image tokens and trim old tool images when over context budget.
- **Verification**:
  - `node --check` passed across all modified server files.
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**.
  - `test/automation.mjs`: **55 passed, 0 failed, 0 skipped**.
  - `test/gui-agent-fix.mjs`: **13 passed, 0 failed**.
  - `test/auth.mjs`: **38 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.

### 2026-11-09 — fix Qwen stable prefix is not a token boundary on screenshot analysis

> "Generation failed: Upstream error 500: Qwen stable prefix is not a token boundary
> enabled only the windows automation mcp tool. all others are disabled
> getting this when i ask it to \"screenshot of whole desktop and explain\""

Status: **done**.
- **Root cause in upstream Qwen vision model & `gufo.exe`**:
  - In `gufo.exe` (and standard Qwen vision chat templates), when image content parts (`{ type: "image_url", ... }`) were placed directly in `role: 'tool'` messages, `stable_prefix_bytes` is computed before the tool message (after the assistant tool_calls turn).
  - When multimodal tokens were encoded for the suffix following `stable_prefix_bytes`, token boundary alignment failed: `std::logic_error("Qwen stable prefix is not a token boundary")`, returning HTTP 500.
- **Multimodal handoff via user message (`chatService.js`, `context.js`)**:
  - Maintained `role: 'tool'` as pure text (`content: resultText`) so chat template tool message boundaries remain clean across all LLM inference engines.
  - When a tool produces a screenshot image (`extractToolImage`), appended an immediate follow-up `role: 'user'` message with content parts:
    `[{ type: 'text', text: '[Screenshot from <tool_name>]' }, { type: 'image_url', image_url: { url: dataUrl } }]`.
  - In `buildMessages()`, reconstructed screenshot turns using the clean `role: 'tool'` + follow-up `role: 'user'` image part, ensuring context reloads and multi-turn continuations preserve full vision capability without template boundary errors.
  - Tested directly against the local `gufo.exe` Qwen vision server: `role: 'tool'` with `image_url` threw 500 `Qwen stable prefix is not a token boundary`, while the follow-up `role: 'user'` with `image_url` succeeded with 200 OK and generated rich, accurate visual descriptions of the screenshot.
- **Verification**:
  - `node --check` syntax check clean across all files.
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**.
  - `test/automation.mjs`: **55 passed, 0 failed, 0 skipped**.
  - `test/gui-agent-fix.mjs`: **13 passed, 0 failed**.
  - `test/auth.mjs`: **38 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.

### 2026-11-09 — interactive ask_question tool available even when MCP is disabled

> "ask question not working. it should be there even if mcp is disabled."

Status: **done**.
- **Interactive Question Tool (`server/services/questions.js`, `server/routes/questions.js`)**:
  - Implemented interactive question capability supporting standard `ask_question`, PascalCase alias `AskUserQuestion` (used by Qwen models), and `ask_user_question`.
  - Normalizes questions input supporting `questions` array, single `question` string, option items with `label`/`description` or plain strings, `multiSelect` and `is_multi_select`.
  - Question manager registers pending questions with unique IDs, 15-minute timeout, cancellation tracking, and broadcast support over SSE (`question_prompt`, `question_resolved`).
  - Added REST endpoints: `GET /api/questions/pending`, `POST /api/questions/:id/answer`, `POST /api/questions/:id/cancel`, `GET /api/questions/stream`.
- **Always Available Even When MCP Is Disabled (`chatService.js`)**:
  - In `chatService.js`, decoupled interactive question tools from external MCP server policy.
  - When MCP tools are toggled off (`use_tools: false` or all MCP servers switched off in Settings), `body.tools` still provides `ask_question` and `AskUserQuestion` to the upstream model.
  - When MCP tools are toggled on, both MCP tools and question tools are passed together.
- **Local Model Raw `<tool_call>` Fallback Parser (`chatService.js`)**:
  - Added regex fallback `extractRawToolCalls` so local models (Qwen, DeepSeek, Ollama, etc.) that emit text-based `<tool_call><function=AskUserQuestion>...</tool_call>` tags have them parsed, stripped from visible content, and executed as tool calls.
- **Client UI (`public/app.js`, `public/index.html`, `public/styles.css`)**:
  - Added `#question-prompts` container above composer, displaying `.question-card` with assistant badge, category headers, touch-friendly option selection buttons (single-select radio indicator or multi-select checkbox indicator), custom text input, and Submit / Skip buttons.
  - Resilient state: pending questions persist and reload across conversation switches or browser refreshes via `loadPendingQuestions`.
  - Toolchip shows `💬` icon, status "waiting for answer…", and formats user response as tool output upon submission.
- **Verification**:
  - Syntax check clean: `node --check` across all files.
  - New test suite `test/ask-question.mjs`: **16 passed, 0 failed**.
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**.
  - `test/auth.mjs`: **38 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.
  - `test/automation.mjs`: **55 passed, 0 failed, 0 skipped**.
  - `test/gui-agent-fix.mjs`: **13 passed, 0 failed**.

### 2026-11-09 — question dialog / UI popup for ask_question

> "the model call the ask question tool, but the question dialog does not showup. it should not be like normal tool call, instead a dialog or a ui of the question so that i can choose the option or write my own answer."

Status: **done**.
- **Question Dialog Popup (`#dlg-question` in `public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added dedicated `<dialog id="dlg-question" class="modal question-modal">` that automatically opens via `.showModal()` whenever `question_prompt` arrives (or when reloaded via `loadPendingQuestions`).
  - Displays header with category tag, clear question body, interactive option selection cards (with radio or checkbox indicators), and a custom input field ("Or write your own answer / details…").
  - "Submit Answer" button dynamically enables when an option is picked or text is entered; pressing Enter in the input submits directly; "Skip" button skips cleanly.
- **Replaced Generic Tool Chip with Chat Question Card**:
  - `buildToolChip()` intercepts `ask_question`, `AskUserQuestion`, and `ask_user_question`, rendering a dedicated `.chat-question-card` instead of an expandable code/JSON toolchip.
  - Shows assistant question, option pill tags, a "💬 Answer Question" button to reopen the dialog at any time, and dynamically updates to "✓ Answer: [selection]" upon submission.
- **Verification**:
  - `node --check` syntax check clean on all files.
  - `test/ask-question.mjs`: **16 passed, 0 failed**.
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**.
  - `test/auth.mjs`: **38 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.
  - `test/automation.mjs`: **55 passed, 0 failed, 0 skipped**.
  - `test/gui-agent-fix.mjs`: **13 passed, 0 failed**.

### 2026-11-10 — fix multiple question boxes, display answer, and fix skip button

> "the UI show mutliple tool call box for a single question. and after answering it does not show my answer. i am slo not ato skip in dialog."

Status: **done**.
- **Fix Multiple Tool Call Boxes**:
  - Removed duplicate `#question-prompts` container above composer so only the clean modal dialog and the in-chat question card are used.
  - Assigned class `tool-chip chat-question-card` to question widgets and updated `findChip()` to search `.tool-chip, .chat-question-card`.
  - On `tool_call`, updated existing widget in place (`updateChatQuestionWidget()`) instead of appending a duplicate chip.
- **Display User Answer Prominently**:
  - Added clean answer extractor (`formatCleanAnswer`) and dedicated `.cqc-result` display (`✓ Your Answer: <selection>`).
  - Upon submitting in the dialog, immediately paints the user's selected choice or custom text into the in-chat card.
  - On conversation reload, parses persisted tool message and displays `✓ Your Answer: <selection>` prominently.
- **Fix Skip / Dismiss in Dialog**:
  - In `server/services/questions.js`, updated `resolveQuestion` and `cancelQuestion` to look up by question `id` OR `toolCallId`, eliminating 404 errors when called with `call_*` IDs.
  - Wired `skipBtn.onclick`, `closeBtn.onclick`, and `dialog.oncancel` (Esc key) to cleanly cancel the question on the server and dismiss the modal.
  - In `chatService.js`, records `cancelled: true` so the model receives acknowledgement and continues cleanly.
- **Verification**:
  - `node --check` syntax check clean on all files.
  - `test/ask-question.mjs`: **16 passed, 0 failed**.
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**.
  - `test/auth.mjs`: **38 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.

### 2026-11-10 — do not show question box while question is being generated

> "💬
> Question from Assistant
> generating… 1 chars
> The assistant has a question for you:
> 💬 Answer Question
> Skip
> 
> Do not show this while question is being generated ."

Status: **done**.
- **Suppress Incomplete Question Box During Generation**:
  - In `handleRunEvent()`, added an explicit check on `event === 'tool_generating'` to ignore interactive question tools (`isQuestionTool(d.name)`).
  - No dummy chip, placeholder text, character counters, or premature "Answer Question" / "Skip" buttons are rendered while the tool call arguments are streaming.
  - The clean `.chat-question-card` is rendered only on `tool_call` when the arguments have completely finished streaming, the full question text and options are ready, and `#dlg-question` opens.
- **Verification**:
  - `node --check` syntax check clean on all files.
  - `test/ask-question.mjs`: **16 passed, 0 failed**.
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**.
  - `test/auth.mjs`: **38 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.

### 2026-11-10 — reset skip button text and state in question dialog

> "in dialog once skip is pressed. and now on new dialog the skip button text is "skipping" for every subsequent question."

Status: **done**.
- **Reset Skip and Submit Button States on Dialog Open/Close**:
  - In `openQuestionDialog(meta)` in `public/app.js`, explicitly reset `skipBtn.disabled = false;`, `skipBtn.textContent = 'Skip';` and `submitBtn.textContent = 'Submit Answer';` whenever any question modal is opened.
  - In `closeQuestionDialog()`, reset `skipBtn.disabled = false`, `skipBtn.textContent = 'Skip'`, and `submitBtn.textContent = 'Submit Answer'` on cleanup.
  - When Skip is pressed, both buttons are disabled while the cancel request processes, and are cleanly restored to default for subsequent questions.
- **Verification**:
  - `node --check public/app.js`: syntax check clean.
  - `test/ask-question.mjs`: **16 passed, 0 failed**.
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**.
  - `test/auth.mjs`: **38 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.

### 2026-11-10 — sub-agent and sequential task breakdown planning

> "i want to implement sub agent and task breakdown in simple steps and call sub agent for each task one by one. while sub agent is busy the main agent will wait. the main agent will pass necessary information/tools/folder and workspace to sub agent for the task. the sub agent will respond will resond with a summary of what it has done . plan this."

Status: **done**.
- **Sub-Agent Execution Engine (`server/services/subagentService.js`)**:
  - Implemented isolated sub-agent task runner with scoped workspace resolution, recursive tool exclusion (prevents sub-agents spawning sub-agents), and tool filtering.
  - Sub-agent runs under `runWithPolicy` and `runWithFileChanges` so all actions obey per-chat approvals and track diffs against the conversation message.
  - Streams real-time thoughts (`subagent_thought`), child tool calls (`subagent_tool_call`), generating deltas, and results (`subagent_tool_result`).
  - Concludes with a structured, factual markdown summary handed back to the orchestrator.
- **Built-in `subagent` MCP Server (`server/services/builtin/subagentServer.js`, `index.js`)**:
  - Registered in `BUILTIN_SERVERS` (2 tools):
    - `subagent__plan_tasks`: Declares step-by-step roadmap, emitting `task_plan` event so the UI renders a progress roadmap card.
    - `subagent__run_task`: Delegates an individual step to the autonomous sub-agent with parameters: `title`, `task`, `context`, `workspace`, `tools`, `max_rounds`.
  - While `subagent__run_task` executes, the main agent pauses and awaits synchronously (`await callTool`), preventing prompt context bloat.
- **Client-Side Roadmap & Sub-Agent Cards (`public/app.js`, `public/styles.css`)**:
  - Renders `.task-roadmap-card` displaying step-by-step checklists with pending, running, and done status indicators.
  - Renders `.subagent-card` with robot icon, task title, active status `⏳ working… (main agent waiting)`, workspace/tool tags, expandable live activity feed, and `.subagent-summary` completion container.
  - Fully reconstructs sub-agent cards and summaries from persisted tool exchanges on page reload.

### 2026-11-10 — sub-agent visibility & steering, queued message steering, background tasks & kill panel

> "when sub agent is running allow to show the work of sub agent and steer the agent/subagent.
>
> when generating new message will be added to queue. allow to edit queue. and to send the message from queue to steer with a button beside each queue message.
>
> also add option to run background task with tool call and set timer to check back the background task result. List all the running background task and allow to kill then in a seperate panel
>
> plan all these."

Status: **done**.
- **Mid-Flight Steering & Observability (`runManager.js`, `chatService.js`, `subagentService.js`, `routes/chat.js`)**:
  - Added `steeringQueue` to active runs in `runManager.js` and endpoint `POST /api/chat/steer`.
  - Injects steering directives mid-turn:
    - If a sub-agent is active, injects `[User Steering Guidance during sub-agent run]` directly into the sub-agent's upcoming tool round.
    - If the orchestrator is active, injects into the next round.
  - Emits `steer_applied` event, rendering a visual `🎯 Steered: "<text>"` directive pill in the transcript.
- **Composer Message Queue (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - While generating (`state.streaming === true`), pressing Enter or Send adds messages to `state.messageQueue` and displays the `#message-queue` tray above the composer.
  - Each queued item features inline editing (✏️), remove (✕), and a dedicated **Steer 🚀** button (`.btn-mq-steer`) that immediately dispatches the queued message to steer the actively generating agent/subagent without waiting for completion.
  - When generation completes, the next queued message is automatically popped and sent.
- **Background Tasks Engine & Built-in Server (`server/services/backgroundTasks.js`, `builtin/backgroundServer.js`, `routes/tasks.js`)**:
  - Manages background tasks (builds, dev servers, tests, scripts) with output buffering, cross-platform process tree termination (`killTree` / `taskkill /pid /T /F`), and automatic cleanup.
  - Registered `background` in `BUILTIN_SERVERS` (4 tools):
    - `background__run_task`: Starts commands asynchronously and returns task ID immediately.
    - `background__wait_timer`: Waits up to N seconds for a background task, returning current status and captured stdout/stderr tail.
    - `background__list_tasks`: Lists running and recent tasks.
    - `background__kill_task`: Terminates a running task.
  - REST API: `GET /api/tasks`, `GET /api/tasks/:id`, `POST /api/tasks/:id/kill`.
- **Dedicated Background Tasks Dialog & Header Controls (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `#btn-header-tasks` to header with dynamic live counter badge (`#tasks-badge`).
  - Added `#dlg-tasks` modal dialog with Active/All filter tabs, live status indicators (`🟢 Running`, `✅ Completed`, `🛑 Killed`), command line blocks, expandable output logs, and single-click **🛑 Kill** button.
- **Verification**:
  - `node --check` syntax check clean across all modified and new files.
  - New test suite `test/background-tasks.mjs`: **10 passed, 0 failed**.
  - New test suite `test/subagent.mjs`: **18 passed, 0 failed**.
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**.
  - `test/auth.mjs`: **38 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.
  - `test/ask-question.mjs`: **16 passed, 0 failed**.
  - Chrome headless UI verification via CDP: Header Tasks button, `#dlg-tasks` opening/closing, Message Queue with **Steer 🚀** buttons, and Sub-agent execution card verified. Captured screenshot `scratch/subagent-tasks-ui.png`.


### 2026-11-10 — Subagent detailed summary & file reporting, single task list pill with progress bar, sequential execution & cancel
> "Summary of Work Done:
> Sub-agent completed the task without detailed commentary. No summary of the task that was done by the subagent. allow the subagent to report back and the file edited.
> 
> Keep only one task list pill. and a progress bar at bottom. each task to be expandable. and fire one subagent and after completion the next subagent. do not fire all at a time. Do not apply the mcp timeout here. allow to cancel the subagent call if needed."

Status: **done**.
- **Detailed Sub-Agent Work Commentary & File Tracking (`subagentService.js`)**:
  - Enriched subagent system guidelines requiring detailed commentary and file reporting upon task completion.
  - Subagent accurately tracks all modified, created, moved, and archived files (`filesModified`) across tool calls and cross-checks `file_changes` in SQLite.
  - If a subagent completes without a thorough commentary, executes an automated synthesis round to extract detailed commentary from the tool exchange, with fallback synthesis summarizing tools, files, and outcomes.
  - Return value handed back to the orchestrator formats structured sections: `**Files Edited**: <files>` and `**Summary of Work Done**: <summary>`.
- **Exempt Built-in & Sub-Agent Tools from MCP Request Timeout (`mcpManager.js`)**:
  - MCP SDK client defaults `options.timeout` to 60,000ms (`DEFAULT_REQUEST_TIMEOUT_MSEC`), causing `MCP error -32001: Request timed out` for long tasks.
  - Updated `callTool` to pass `timeout: 2147483647` for `entry.builtin` tools so neither RiSriGPT nor the MCP SDK timer aborts running subagents or long-running tasks.
- **Enforce Sequential Sub-Agent Execution (`chatService.js`, `subagentServer.js`)**:
  - In `chatService.js` tool execution loop, guards against multiple `subagent__run_task` tool calls in a single turn. If the model emits multiple parallel subagent calls, only the first executes; subsequent calls in that round receive: `"Sub-agents must be executed one by one sequentially. The previous sub-agent has completed. Please review its summary and files edited before initiating the next task."`
  - Updated `plan_tasks` and `run_task` schemas and descriptions to enforce sequential execution.
- **Unified Single Task List Pill with Bottom Progress Bar & Expandable Tasks (`public/app.js`, `public/styles.css`)**:
  - Single task roadmap card (`.task-roadmap-card`): All task breakdown steps and their subagent execution lifecycle live within **only one** unified pill per chat turn/conversation.
  - Expandable steps (`<details class="trc-step-item">`):
    - `<summary class="trc-step-summary">`: Features chevron `▸`, step number, title, live status badge (`pending`, `⏳ running…`, `✓ done`, `✕ cancelled`), and a dedicated Cancel button when running.
    - Body (`.trc-step-body`): Expandable details with task instructions, workspace & tool tags, live thought and child tool log, **📁 Files Edited** pills, and markdown **Summary of Work Done**.
  - Bottom Progress Bar (`.trc-progress-wrap`):
    - Progress bar (`.trc-progress-bar` / `.trc-progress-fill`) dynamically fills based on completed steps vs total steps.
    - Label (`.trc-progress-text`): Shows e.g. `1 of 3 completed (33%) · Step 2 running…` or `All 3 tasks completed (100%) ✓`.
  - Tool Cancellation: Clicking the Cancel button on an active step dispatches `POST /api/chat/stop-tool`, aborting the subagent execution cleanly.
- **Verification**:
  - `node --check` syntax check clean across all modified files.
  - `test/subagent.mjs`: **19 passed, 0 failed** (verifying task breakdown, subagent execution, file tracking, steering, and background task discovery).
  - `test/background-tasks.mjs`: **10 passed, 0 failed**.
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**.
  - `test/auth.mjs`: **38 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.
  - Headless Chrome CDP test (`scratch/verify_subagent_ui.mjs`): **9 passed, 0 failed** (verifying single roadmap pill, 3 steps, bottom progress bar with 33% fill, expandable step 1 with Done badge, Files Edited section, and Summary of Work Done). Screenshot captured at `scratch/task-roadmap-pill.png`.

### 2026-11-10 — Subagent live activity and thoughts empty, and subagent timeouts
> "live activity and thoughts were empty, and some sub agent call times out."

Status: **done**.
- **Fix Live Activity & Thoughts Empty**:
  - `server/services/subagentService.js`: Subagent now streams `subagent_thought` SSE events on both standard model text deltas (`onDelta`) and reasoning model thought deltas (`onReasoning`). Previously `onDelta` only accumulated text locally without emitting SSE, leaving the UI feed completely empty for standard non-reasoning models.
  - `public/app.js`: Subagent thought, tool call, and tool result handlers look up the unified roadmap card document-wide via `getOrCreateTaskRoadmapCard(bubble)` (instead of only `bubble.querySelector`), ensuring thoughts and tool events connect properly even across multi-turn messages.
  - In `appendSubagentThought`, `appendSubagentToolCall`, and `updateSubagentToolResult`, fallback to `.trc-step-item.is-running` if `call_id` hasn't yet been bound to the DOM dataset.
  - Auto-expands the live feed (`feed.open = true`) and auto-scrolls down (`feedBody.scrollTop = feedBody.scrollHeight`) as new thoughts and tool events arrive.
  - Fixed infinite recursion bug in `appendToolToBubble` where non-subagent tool chips called `appendToolToBubble` instead of `bubble.append(toolChip(tc))`.
- **Fix Sub-Agent Tool Unavailability & Timeouts**:
  - In `filterSubagentTools` (`server/services/subagentService.js`), enhanced tool filtering with normalized aliases (`file`/`files`/`fs` -> `files`, `shell`/`bash`/`cmd`/`terminal`/`powershell` -> `shell`, `windows`/`win` -> `windows`, `chrome`/`browser`/`edge` -> `chrome`/`edge`). If requested tools are omitted, default to granting `['files', 'shell']`.
  - Allowed tools pool now references registered tools globally so orchestrators can delegate `files` and `shell` to a sub-agent even if the parent chat had files/shell toggled off for the main agent.
  - `effectivePolicy` for the subagent dynamically grants and unblocks the delegated tools within the subagent's scoped workspace.
  - Added per-round generation timeout (120s) and synthesis timeout (30s) using `AbortSignal.timeout` so upstream stalls or hangs abort cleanly and report status instead of waiting for the 600s upstream timeout.
  - In `server/services/builtin/shellServer.js`, updated default execution timeout from 30s to `shellTimeoutMs() || 120000` (2 minutes).
- **Verification**:
  - `node --check` syntax check clean across all modified files.
  - `test/subagent.mjs`: **19 passed, 0 failed**.
  - `test/background-tasks.mjs`: **10 passed, 0 failed**.
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**.
  - `test/auth.mjs`: **38 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.
  - Targeted test verified tool alias mapping (`['file', 'terminal']` -> `files` + `shell`), tool unblocking in `effectivePolicy`, and live thought emission over `onDelta`.


### Earlier requests (from the session summary; exact wording not retained)

- Full visual polish pass on the UI (theme tokens, sidebar, header, messages,
  composer, dialogs, mobile, empty state). **done**
- Align the AI / Export / model controls in the chat header. **done**
- Sidebar "generating" spinner after the conversation title. **done**
- Show timestamps in local time, exact UTC in the tooltip. **done**
- Elapsed timer must survive refresh / chat switch. **done**
- Token-speed estimate must not spike after a refresh (exclude replayed
  backlog; server `hello` event). **done**

### 2026-11-19 — retry upstream server errors 5 times with growing backoff

> "on server error retry 5 times with increasing interval after every try."
> "backoff schedule start from 10s ."

Status: **done**.
- **Retry wrapper in the single upstream path (`server/services/openai.js`)**:
  every chat, sub-agent, compression and titling call goes through
  `chatCompletion()`, so the retry loop lives there once. Up to 5 retries
  (6 attempts) with backoff 10 → 20 → 30 → 40 → 60 s, overridable via
  `RISRIGPT_RETRY_DELAYS` (CSV ms) — tests use short values.
- Only transient failures retry: connection errors (`TypeError` from fetch,
  `ECONNREFUSED/RESET/ABORTED`, `ENOTFOUND`, `EAI_AGAIN`, `EPIPE`, `ETIMEDOUT`,
  `UND_ERR_*`) and HTTP 408/425/429/500/502/503/504/529. Never retried: user
  Stop (`AbortError`), the 600 s hang timeout (`TimeoutError`), and other 4xx
  (deterministic client errors). Only the *request* phase retries — once a
  stream has emitted deltas, a mid-stream failure still goes to the persisted
  error row + ▶ Resume (no duplicated output).
- The original fetch plus the two pre-existing 400-compat reformulations
  (array tool-content flattening, `stream_options` removal) moved into
  `requestOnce()` unchanged; `payload` mutations persist across retries
  deliberately. Backoff sleeps are abortable (`sleepAbortable`) — Stop cuts a
  wait instantly. Giving up throws `"<msg> (gave up after 5 retries)"` keeping
  `.status`, so the existing error-row + Resume behavior is unchanged.
- **UI notices**: `chatCompletion(..., { onRetry })` fires
  `onRetry({ attempt, max_retries, delay_ms, reason })`; the main chat emits a
  `notice` SSE event ("Server error — retrying in 10s (1/5): …") which
  `public/app.js` already folds into the live line; sub-agents emit the same
  info as a `subagent_thought`. `formatRetryDelay()` renders sub-second waits.
- **Mock triggers (`test/mock-openai-server.js`)**: a user message containing
  `RETRY_FLAKY <n>` makes the first n chat requests of that prompt answer 500
  `mock upstream is down`, then recover; `RETRY_ALWAYS` fails every request.
  The auto-title request is excluded (it echoes the prompt).
- Also fixed a latent leak found by the auth suite: `maskSettings()` in
  `server/routes/settings.js` only deleted `api_key` from the PUT echo when
  the key was non-empty, so an empty `api_key: ""` was echoed back; the key
  field is now always removed.
- New suite `test/upstream-retry.mjs` (16 checks): flaky turn recovers with
  exactly 2 notices showing growing delays and the upstream reason, then a
  normal reply; dead upstream ends after exactly 5 notices with
  "gave up after 5 retries" and a persisted error row; `POST /api/chat/stop`
  during a 60 s backoff wait aborts the turn in <15 s and is not persisted as
  an error.

Verified: `node --check` clean on all modified files. `test/upstream-retry.mjs`
16/16. Full suites: e2e all passed, builtin-tools 59, auth 38, context-compress
34, automation 55 (0 skipped), ask-question 16, background-tasks 10, subagent
19. Scratch servers/DBs cleaned up; the port-3000 instance needs a restart.

### 2026-12-06 — qwen_image MCP tool: generate/edit images with Qwen-Image-2.1

> "create a mcp tool to generate/ edit image using qwen image 2.1
> it will start gufo load model and generate the image and close. (sample
> "C:\AI\gufo\run-qwen-image-int8.cmd"). do not serve.
> using the skill in
> [kjranyone/qwen-image-2.1-prompt-guide: Agent Skills for Qwen-Image-2.1](https://github.com/kjranyone/qwen-image-2.1-prompt-guide)"
>
> "this model is running the same computer. so use small image size to test it
> and you need to stop yourself from running. you are also running in gufo."
>
> "You killed yourself. I said do not kill the exisitng gufo. just stop yourself
> from generating when image genertion task in running. after image generation
> task is compllete i will tell you that it is done. you can continue then."
>
> "continue"

Status: **done**. A new built-in MCP server `qwen_image`
(`server/services/builtin/imageServer.js`) is registered in `BUILTIN_SERVERS`
and exposes exactly two tools:

- `generate_image` — text → PNG
- `edit_image` — PNG (+ an image to edit) → PNG, `strength < 1` makes the first
  image the starting image (img2img style)

**One-shot lifecycle — it must never serve.** `withImageServer()` spawns
`gufo.exe serve image --host 127.0.0.1 --port <free port> --model <model dir>
--served-model-name qwen-image-2.1 --no-webui`, waits for `GET /ready`
(1.5 s poll, 300 s cap), POSTs the one request, saves the PNG(s), then kills the
child in a `finally`. Kills use `taskkill /pid X /T /F` (gufo ignores SIGTERM)
like `cdp.js` does. A `busy` promise serialises calls: the GPU loads the weights
per call, so two concurrent generations would load them twice for nothing.

- Overrides: `RISRIGPT_IMAGE_EXE` (default `C:\AI\gufo\build\windows-release\gufo.exe`)
  and `RISRIGPT_IMAGE_MODEL_DIR` (default
  `C:\AI\gufo-image-models-int8\qwen-image-2.1`), both `fs.existsSync`-checked
  (+ `model_index.json`) so a bad path gives a readable `PolicyError`, not a
  spawn error.
- **Use `node:http`, not `fetch`, for these POSTs.** undici's default 300 s
  headers timeout kills the request before a cold generation finishes; on this
  machine load + native-2K generation took ~1061 s in the first live run.
- `child.stdout` is drained — otherwise the pipe fills and stalls the child.
- `stopImageServer()` is wired into `stopAllBuiltin()` so shutdown/close does
  not leave an image server behind.

**Prompt rules from the skill are baked in.** `generate_image`'s description
carries `PROMPT_RULES` (natural sentences not tag soup, front-load the subject,
verbatim double-quoted text for anything that must appear inside the image, aspect
ratio as a *parameter* not prompt text, no "masterpiece/8K/bokeh" boosters) and
`edit_image`'s documents imperative phrasing + a preserve clause + `<image1>`
tags for two or more reference images. The same rules are in the file header
comment. Native-2K ratio → pixel table comes from the skill's `capabilities.md`:
1:1 → 2048x2048, 4:3 → 2400x1792, 3:2 → 2528x1696, 16:9 → 2752x1536,
3:4 → 1792x2400, 2:3 → 1696x2528, 9:16 → 1536x2752. An explicit `size`
(`WIDTHxHEIGHT`) overrides `ratio`; omitting both lets gufo default (~1024).
Both tools are `destructive: true` so *Ask me first* prompts, with approval
summaries in `describeCall()` (`policy.js`).

- `extractToolImage()` (`chatService.js`) recognises `qwen_image__*` results,
  parsing `^(.+\.png) \(\d+ KB\)` so a generated PNG is handed to the
  multimodal model as a follow-up user message — the same path screenshots use,
  which is what avoids the Qwen tool-message token-boundary 500.
- `subagentService.js` `SERVER_ALIASES` maps `image` / `qwen_image` so a sub-agent
  can be given the image tools. Settings copy in `public/index.html` now says
  six built-in servers and describes `qwen_image`.

**Host constraint.** I run *inside* gufo on this computer: never `Stop-Process`
my own host PID (that killed the session once), start long verify scripts with
`mode: "async"` and end the turn, and test at small sizes (1024x1024 ≈ 150 s,
edit ≈ 188 s; native 2K is far slower).

Verified: `node --check` clean on every modified file. `test/automation.mjs` and
the full suites re-run green after the final edits (stdout drain, `activeChild`,
`stopAllBuiltin` wiring): e2e all checks passed, builtin-tools 59, auth 38,
context-compress 34, automation 55, ask-question 16, subagent 19,
background-tasks 10, upstream-retry 16, gui-agent-fix 13.
`scratch/verify-image-server.mjs` against real gufo: **9 passed, 0 failed**
(one-shot 1024x1024 generation returned a 1780 KB PNG in 151 s, an edit returned
1947 KB in 188 s, plus the error paths). `scratch/verify-image-wiring.mjs`:
**10 passed, 0 failed** both before and after the final edits — server listed and
marked builtin, both tools exposed with their prompt rules, per-chat `mcp_disabled`
round-trip. Logs showed `qwen_image: connected — 2 tools`. Scratch test
servers/DBs removed; the **port-3000 instance needs a restart**.

### 2026-12-06 — live elapsed time beside the tool call card

> "when tools are called show the elapsed time beside tool call card."

Status: **done**. While a tool is running, its chip now counts elapsed time live
(`.tool-elapsed` span between the status text and the cancel button) instead of
showing the duration only after completion.

- Client-only (`public/app.js`, `public/styles.css`); the server already emitted
  `tool_result { duration_ms }` and persisted `tool_duration_ms`, so no server
  change was needed. `toolChip()` reads the persisted duration on reload.
- `buildToolChip()` adds `el('span', { class: 'tool-elapsed hidden' })`.
  `applyToolState()` stamps `chip.dataset.startedAt` while running and deletes it
  on terminal states (done / cancelled / denied / unavailable), then hides and
  clears the span. `setStepSubagentStart()` / `setStepSubagentDone()` do the same
  for `.trc-step-item` badges (`⏳ running Ns`).
- One **shared self-stopping interval** (`bumpElapsedTicker()` / `tickElapsed()`,
  250 ms) paints every `.tool-chip[data-started-at]` and `.trc-step-item[data-started-at]`
  in `#messages`; it clears itself when none remain, so it costs nothing while idle.
  Replayed history chips never carry `data-started-at`, so they are ignored.
- Formatting reuses `fmtToolDuration()` (`400ms`, `12.3s`) which delegates
  ≥60 s to `fmtDuration()` (`1m 05s`). CSS uses `var(--info)`, `tabular-nums`
  (no digit jitter) and `flex: none`.

Verified: `node --check public/app.js` clean. Headless-Chrome run
(`scratch/verify-elapsed-ui.mjs`, now removed) drove a slow `shell__run_command`
turn: **6 passed, 0 failed** — running chip showed a plausible live counter,
finished chip showed `done in …`, the span was hidden, cleared, and `data-started-at`
removed. Regression suites against a scratch auth-disabled instance: e2e all
checks passed, `builtin-tools` 59/59, `tool-cancel` 7/7. Scratch servers/DBs/logs
deleted; **static-only change, so a page reload is enough** (no restart needed).

### 2026-12-06 — qwen_image: lora, guidance, strength, 512×512 default

> "add support for lora, guidance and strength. default resolution to be 512x512."

Status: **done**. Both `generate_image` and `edit_image` gained:

- **`guidance`** (number 0–100) → request field `guidance_scale`; omitted keeps
  the checkpoint default.
- **`strength`** (number 0.01–1) → request field `strength` on **both** tools.
  For edits, `< 1` makes the first image the init image (img2img), as gufo does.
- **`loras`** — **raw file path per request, nothing pre-registered** (user
  decision). Each entry is a path (absolute, or relative to the chat's file
  root — *not* `resolvePath`, because LoRA files like
  `C:\AI\gufo-image-models-int8\loras\...` live outside the chat folder and
  restricted mode would reject them) with an optional `scale` (default 1,
  magnitude ≤ 10). `loraSpecs()` requires the file to exist, derives the
  adapter name from the basename, **sanitises it to `[A-Za-z0-9._-]` ≤ 64 chars**
  (gufo rejects names with spaces — the very first live test died on
  `LoRA name 'NSFW Qwen Lora' must be 1-64`), dedupes by name (first wins),
  caps at 16, and hands the spawn-args form `name=path` back via
  `commonArgs()` → handlers pass them to `startImageServer(loraArgs)`, which
  appends `--lora name=path` (gufo splits at the **first** `=`, so paths with
  `=` are safe). The request body carries `{name, scale}` referencing that name.
- **Default resolution 512×512** on both tools: when neither `size` nor `ratio`
  is given, `out.size = DEFAULT_SIZE` (`512x512`). Small square default on
  purpose — generations are far faster at 512 px (verify: 30 s vs 146 s at 1024²).
- Bounded numerics go through one helper `num(args, key, low, high)` →
  `PolicyError` on out-of-range.
- `describeCall()` (`policy.js`) now summarises size/guidance/strength/LoRA
  names in the approval prompt (`imageCallExtra()`): e.g.
  `size 512x512 · guidance 3.5 · 1 LoRA(s): My Lora @0.9`.

- **Live verify** (`scratch/verify-image-server.mjs`, six sections against real
  gufo): [1] one-shot generate 1024×1024 → 1966 KB PNG in 146 s; [2] edit
  feeding that PNG back → 516 KB in 57 s; [3] error paths (empty prompt,
  unknown ratio, missing input image); [4] fast validations (guidance/strength
  out of range, missing LoRA file, schemas expose the new params); [5]
  default-resolution generate → **512×512** PNG in 30 s; [6] LoRA generation
  with a real adapter file (`NSFW Qwen Lora.safetensors`, scale 0.9, guidance
  3.5) → **512×512** in 52 s (`scratch/verify-lora-only.mjs` re-run: PASS).
  Sections now run through a `section()` wrapper so one throw FAILs its own
  section instead of killing the rest.

Two bugs found and fixed while verifying:

1. Both handlers discarded the response — `postJson`/`postMultipart` return the
   parsed body in `out`, but `saveImages()` was reading `body.data` (the
   *request*), so every run "Generated 0 image(s)". Fixed to `out.data`.
2. LoRA names with spaces reached gufo un-sanitised → spawn exit code 2
   (`LoRA name 'NSFW Qwen Lora' must be 1-64 of [A-Za-z0-9._-]`). Fixed by
   sanitising in `loraSpecs()`.

- Scratch test servers/DBs removed after the runs; the **port-3000 instance
  needs a restart** (server-side change).

---

### 2026-12-07 — SeedVR2 3B/7B upscale buttons under every image

> "add support for seedvr2 3b/7b upscaler in qwen_image. it will be another
> tool. but it will not be called from chat, instead it will be a button under
> every image shown in chat and in files. C:\AI\gufo-upscaler-seedvr using
> gufo. implementation example from C:\AI\gufo\run-qwen-image-int8.cmd. Do not
> overthink."
> "error on 3b or 7b pressing — Failed to execute 'fetch' on 'Window': Request
> with GET/HEAD method cannot have body."

Status: **done**. One-shot SeedVR2 upscale of images, **not** an MCP tool — the
qwen_image server still advertises exactly `generate_image` + `edit_image`, so
tool counts in the tests are unchanged. The buttons call the REST route
directly, like the files explorer.

- User decisions (asked): two buttons per image (⬆ 3b and ⬆ 7b, one click
  each) · output is a new `<name>-upscaled.png` beside the original · always
  2x (checkpoint is the quality knob).
- **Server** ([imageServer.js](server/services/builtin/imageServer.js)):
  `pngSize()` (fd + first-24-bytes IHDR read — **must compare the full 8-byte
  PNG signature; a 4-byte `PNG_SIG` made `equals` always false**, so every
  source fell back to 512×512 and gufo produced 1024×1024); `align16` /
  `MAX_UPSCALE_PIXELS` (8 MP cap) / `upscaledSize()` (2x, 16-aligned, scaled
  down past 8 MP); `upscaledName()` (`<base>-upscaled.png`, `-upscaled-<stamp>.png`
  fallback on collision); `upscaleImage({srcAbs, model, seed})` — spawns
  `gufo.exe video --profile --model <dir> --preset 2x --output-width/--output-height
  --reference-video <src> [--seed N] --output <out> seedvr2-3b|seedvr2-7b`,
  serialised behind the same `busy` promise as image generation, drains stdout,
  sets `activeChild` (so `stopAllBuiltin()` → `stopImageServer()` kills a
  lingering child). `UPSCALER_DIR` = `RISRIGPT_UPSCALER_DIR`, default
  `C:\AI\gufo-upscaler-seedvr`; weights checked at call time (seedvr2_* +
  *vae*.safetensors, else PolicyError). `--output-width` is passed exactly like
  gufo's own image-webui.py does; gufo returns the 16-aligned 2x size.
- **Route** ([files.js](server/routes/files.js)): `POST
  /api/conversations/:id/fs/upscale` → `{path, name, size, width, height}`;
  missing source → 403 (PolicyError, same as the other files routes).
- **Client** ([app.js](public/app.js)): `upscaleBtn(f, model)` — **the fetch
  bug the user saw: it passed `body` without `method: 'POST'`, and fetch
  rejects a GET with a body.** Disables itself while running, swaps the figure
  (`applyUpscaled`) to the new file, updates name/size/download link
  (`.file-chip-*`, `.img-tile-*` **and** the files-dialog `.file-preview-head`
  strong/a), toasts the result. Buttons in imageChip, imageTile and the live
  gallery figcaptions, and a `.file-preview-upscale` row under the files-dialog
  image preview. [styles.css](public/styles.css): `.img-upscale-btn`,
  `.file-preview-upscale`, flex `.img-tile figcaption`. Settings copy in
  [index.html](public/index.html) describes the ⬆ buttons.

Verified:
- `node --check` clean on all edited files.
- Live endpoint (`scratch/verify-upscale.mjs`, real gufo): **11 passed, 0
  failed** — 3B produced 112×96 (from 53×41) in 19 s, 7B its stamped variant in
  41 s, missing source → 403, unknown model → 3b fallback, source PNG valid.
- Headless Chrome (`scratch/verify-upscale-ui.mjs`): **8 passed, 0 failed** —
  both buttons present+enabled in the files dialog, ⬆ 3b swaps the preview to
  `shot-upscaled.png`, download link follows, toast says SeedVR2 3b, screenshot
  saved.
- Full suites: e2e all passed, builtin-tools 59, auth 38, context-compress 34,
  automation 55 (0 skipped), ask-question 16, background-tasks 10, subagent 19,
  tool-cancel 7, upstream-retry 16. `gui-agent-fix` 11/2 — the two failures are
  locked-desktop focus checks (`GetForegroundWindow() == 0` at run time), not
  related to this change.
- Scratch servers/DBs removed. **Server-side change → the port-3000 instance
  needs a restart** (the ⬆ buttons themselves only need a page reload).

### 2026-12-07 — attached image feeds edit_image

> "when an image is attached with the chat, it is not able to pass it to qwen
> image editor for editing. fix it."

Status: **done**. An attached photo is now reachable by
`qwen_image__edit_image` both ways:

- **Client** ([app.js](public/app.js)): `sendMessage` saves **every**
  attachment into the chat's working folder (images included — the old rule
  kept them out because the model "can already see" them) and the sent content
  lists each path, labelling images `(image — passable to edit_image)`. The
  first image still also goes to the model as a vision input
  (`pendingImage()`). `uploadAttachments()` uploads all attachments; URL images
  are downloaded in the browser first (`fetchImageAsBase64()`, skipped when the
  fetch fails), and `commitImageUrl()` derives a saveable file name from the
  URL's last path segment (fallback: `image-url-<timestamp>.<ext>`).
- **Server** ([imageServer.js](server/services/builtin/imageServer.js)):
  `edit_image`'s `images` argument is now optional. When omitted,
  `conversationImageBuffer()` looks up the newest user row's `image_url` of the
  turn's conversation and decodes it: `data:` inline, `http(s):` via
  `node:http` GET (no undici timeout issue), or a chat-folder path. It must
  stay **lazy** (`await import('../chatService.js')`) — a static import of
  `currentTurnContext` re-enters `builtin/index.js` while `imageTools` is in
  TDZ and throws `ReferenceError`. No turn context and no attachment → readable
  PolicyError ("pass images, or attach one to this chat first").
- **gufo multipart trap**: `buildMultipart` fields must never include a part
  **named `image`** — gufo's `DecodeImage` (image.cpp:322) decodes it before
  the real file part and 400s on anything that isn't PNG/JPEG/WebP bytes
  (the old fallback put the text 'attached image' there). Approval/result text
  only.
- `describeCall()` ([policy.js](server/services/builtin/policy.js)) says
  `image attached to this chat` when no `images` array is given.

Verified:
- Live verify (`scratch/verify-edit-attached.mjs`, real gufo): **6 passed, 0
  failed** — data-URL attachment edited (275 KB PNG in 55 s), http-URL
  attachment edited (200 KB), missing image → PolicyError, no turn context →
  PolicyError.
- Headless Chrome (`scratch/verify-attach-upload-ui.mjs`): **11 passed, 0
  failed** — image chip + path labelling + on-disk save, URL image
  downloaded/saved/chip-labelled, direct `uploadAttachments` probe, screenshot
  `scratch/attach-upload-ui.png`. Harness notes: the mock must get its port via
  the `MOCK_PORT` **env** (argv is ignored — a CLI-arg mock silently listened
  on 8899 while the app pointed at 4522, so every run died in retry backoff
  with `state.streaming` stuck true), and the chip-label check must run
  *before* `sendMessage` clears `state.attachments`.
- Full suites: e2e all passed, builtin-tools 59, auth 38, context-compress 34,
  ask-question 16, background-tasks 10, tool-cancel 7, upstream-retry 16,
  subagent 19, automation & gui-agent-fix green (see below).

### 2026-12-07 — image byte budget 400 and edit_image attachment bugs

> "find and fix the issues in it .
> also fix this error \"Generation failed: Upstream error 400: request image byte budget exceeded\""

Status: **done**.

- **Server image budget** ([openai.js](server/services/openai.js)):
  - Added `fitImageBudget(messages, { maxBytes, maxImages })` (pure, non-mutating)
    walking newest → oldest to keep at most `RISRIGPT_MAX_REQUEST_IMAGES`
    (default 4) and `RISRIGPT_MAX_REQUEST_IMAGE_BYTES` (default 8 MB) of
    `image_url` parts, replacing omitted parts with `[earlier image omitted to
    fit the upstream image budget]` and collapsing text-only content arrays back
    to strings.
  - `chatCompletion()` enforces the budget proactively before sending;
    `requestOnce()` adds a reactive 400 fallback for image-budget/size errors
    that retries with `maxImages: 1` and then `maxImages: 0` while leaving DB
    history intact.
- **Lower tool-image inline cap** ([chatService.js](server/services/chatService.js)):
  - Lowered `extractToolImage()` inline base64 cap from 15 MB to 4 MB; larger
    generated/screenshot PNGs still return `{ path, dataUrl: null }` so file
    chips and gallery previews keep working without inflating upstream payloads.
- **Client vision downscale & attachment fixes** ([app.js](public/app.js)):
  - Added `visionDataUrl()` and made `pendingImage()` async: images larger than
    2048 px on the long side or 2,500,000 base64 chars are scaled on canvas to
    at most 2048 px (`image/jpeg` 0.9, or `image/png` if transparent).
    `uploadAttachments()` still writes the full-resolution original file to the
    working folder for `edit_image`.
  - Fixed `uploadAttachments()` silently swallowing failures (now collects
    failed names and CORS-blocked URLs and shows a toast) and fixed
    `sendMessage()` appending `"I attached 0 file(s)"` when all uploads failed
    (now skips the line and aborts with a toast if no text or image remains).
- **URL fetch hardening** ([imageServer.js](server/services/builtin/imageServer.js)):
  - Fixed `fetchUrlBuffer()` returning non-2xx error pages as image bytes,
    failing on relative `Location` redirects, recursing endlessly on redirect
    loops (capped at 5 hops), and buffering unbounded responses (capped at 50 MB).

Verified:
- `node --check` clean on `openai.js`, `chatService.js`, `imageServer.js`,
  `public/app.js`.
- New `test/image-budget.mjs`: **8 passed, 0 failed**.
- Standard suites: `test/builtin-tools.mjs` (59/0), `test/auth.mjs` (38/0),
  `test/context-compress.mjs` (34/0), `test/upstream-retry.mjs` (16/0),
  `test/tool-cancel.mjs` (7/0), `test/e2e.mjs` (all checks passed against a
  scratch port-3105 server + mock).
- Headless Chrome (`verify-vision-downscale.mjs`): **8 passed, 0 failed** —
  4000×3000 PNG downscaled to 2048×1536 JPEG for `/api/chat` `image_url`, while
  the working folder kept the exact original 4000×3000 PNG bytes. Screenshot
  verified.
- **Server-side change → the port-3000 instance must be restarted.**

### 2026-12-07 — minimax_video MCP server, SeedVR2 video upscale, LLM suspend/restart

> "add video generation mcp along with lora , cfg, ref images, first frame , last last frame.
> and video edit.
> and video upscale using seedvr2.
> \"C:\\AI\\gufo\\run-minimax-h3-ref2va-int8.cmd\"
>
> when image_gen or video_gen, close/kill the llm server entire and after image gen or video gen is complete , restart the llm server from \"C:\\AI\\gufo-build-start.cmd\""

Status: **done**.

- **Shared GPU media lock & LLM suspend/restart** ([gpuMedia.js](server/services/builtin/gpuMedia.js), [imageServer.js](server/services/builtin/imageServer.js)):
  - `withGpuExclusive()` serialises all `qwen_image`, `minimax_video`, and
    SeedVR2 workloads behind one exclusive queue, kills `gufo.exe` via
    `taskkill /F /IM gufo.exe /T` (+ `RISRIGPT_LLM_KILL_WAIT_MS` settle pause)
    before loading image/video weights, and restarts the LLM server via
    `C:\AI\gufo-build-start.cmd` (`RISRIGPT_LLM_START_CMD`, detached) in
    `finally`, waiting until `/ready` or `/v1/models` returns 200 before
    returning. (`RISRIGPT_LLM_MANAGE=0` disables LLM kill/restart for tests.)
  - Wired `qwen_image__generate_image`, `qwen_image__edit_image`, and
    `upscaleImage()` through `withGpuExclusive()`, awaiting `killChild(child)`
    before `restartLlmServer()`.
- **MiniMax H3 Ref2VA + SeedVR2 video MCP server** ([videoServer.js](server/services/builtin/videoServer.js), [index.js](server/services/builtin/index.js), [policy.js](server/services/builtin/policy.js), [subagentService.js](server/services/subagentService.js)):
  - Registered `minimax_video` in `BUILTIN_SERVERS` with 4 tools:
    - `list_loras` (`readOnly`): recursively lists `*.safetensors` from
      `C:\AI\gufo-video-ref2va-models-int8\loras`.
    - `generate_video`: spawns `gufo.exe serve video` with Ref2VA defaults from
      `run-minimax-h3-ref2va-int8.cmd` (`s3` default / `original` variant),
      supporting `loras`, `cfg_scale`, `negative_prompt`, `reference_images`
      (`reference_0..7`), `first_frame`, `last_frame`, `size`, `seconds`,
      `steps`, `preset`, `seed`, and `decode_audio`. Submits via `node:http`
      (multipart when files attached, JSON otherwise), polls `/v1/videos/{id}`,
      and downloads `/v1/videos/{id}/content` to the chat folder.
    - `edit_video`: edits/restyles/character-swaps an existing video via Ref2VA
      `reference_video_0` plus optional `reference_images`, `first_frame`,
      `last_frame`, `loras`, and `cfg_scale`.
    - `upscale_video` & exported `upscaleVideo()`: one-shot SeedVR2 (`3b`/`7b`,
      `2x`/`4x`, optional `target_height`/`steps`/`seed`) via `gufo.exe video`.
  - `envWithFfmpeg()` ensures WinGet `ffmpeg.exe` is on `PATH` for MP4 muxing.
- **Video streaming, detection, and UI** ([files.js](server/routes/files.js), [chatService.js](server/services/chatService.js), [app.js](public/app.js), [styles.css](public/styles.css), [index.html](public/index.html)):
  - `GET /fs/raw` streams `.mp4`/`.webm`/`.mov` inline with `Accept-Ranges: bytes`
    and `206 Partial Content` range support; `POST /fs/upscale` routes video
    paths to `upscaleVideo()`.
  - `findNewImages()` also picks up new `.mp4`/`.webm`/`.mov` files created
    during a turn.
  - Chat replies render `.file-chip-video` and the file explorer previews videos
    with `<video controls>` plus `⬆ 3b` / `⬆ 7b` SeedVR2 upscale buttons.

Verified:
- `node --check` clean on all 9 modified/created JS files plus
  `test/video-and-llm-lifecycle.mjs`.
- New `test/video-and-llm-lifecycle.mjs`: **25 passed, 0 failed** (MCP
  registration & `describeCall`, LoRA discovery & request validation,
  `withGpuExclusive` `.cmd` restart + `/ready` polling including throw recovery,
  and HTTP `200`/`206` Range streaming for `.mp4`).
- Existing suites: `test/image-budget.mjs` (8/0), `test/builtin-tools.mjs`
  (59/0), `test/auth.mjs` (38/0), `test/upstream-retry.mjs` (16/0),
  `test/tool-cancel.mjs` (7/0), `test/context-compress.mjs` (34/0 assertions
  before Node v24 libuv teardown assertion), `test/e2e.mjs` (all checks passed
  against scratch port-3106 server).
- Headless Chrome (`verify-video-ui.mjs`): **4 passed, 0 failed** —
  `minimax_video` visible in Built-in MCP panel, `.mp4` previews in file
  explorer with `<video controls>` and `⬆ 3b` / `⬆ 7b` buttons. Screenshot
  verified.
- **Server-side change → the port-3000 instance must be restarted.**

### 2026-12-07 — UI/UX polish and multi-step agent grouping

> "fix the UI/UX"

Status: **done**.

- **Collapsible multi-step agent tool rounds** ([app.js](public/app.js), [styles.css](public/styles.css)):
  - Added `isIntermediateToolTurn()` and `appendMessagesGrouped()` inside
    `renderMessages()`: consecutive runs of intermediate tool-calling assistant
    rows (2+) are grouped into `<details class="agent-steps">` (collapsed by
    default once a final assistant reply follows, open while streaming or at
    the end of an unfinished run), showing `⚡ N steps · M tool calls · K files`.
  - Intermediate step rows receive `.msg-step` (hiding stray `.msg-head` and
    `.msg-avatar` and rendering a subtle left timeline rail inside
    `.agent-steps-body`).
  - `renderPillRail()` and `syncActivePill()` share `topLevelRailNodes()`,
    filtering out `.msg-step` / `.agent-steps` rows so the right-edge minimap
    shows top-level turns only (`opacity: .45` at rest, `1` on hover).
- **Non-overlapping `#scroll-latest` button** ([index.html](public/index.html), [styles.css](public/styles.css)):
  - Moved `#scroll-latest` (`↓`) inside `.messages-wrap` and anchored it to
    `right: 26px; bottom: 14px` with `backdrop-filter: blur(8px)`, so it no
    longer floats over centered message text.
- **Single-line `.composer-hint` status bar** ([index.html](public/index.html), [app.js](public/app.js), [styles.css](public/styles.css)):
  - Split `.composer-hint` into `.composer-hint-left` (`#composer-folder`,
    `#hint-tools`) and `.composer-hint-right` (`#hint-tokens`,
    `.ctx-compact-group`) on one line on desktop (wrapping below `720px`).
  - Shortened `updateToolsHint()` visible label (`67 tools · ask` / `39 tools ·
    3 off`) while keeping the full breakdown in `title`.
- **Sidebar polish** ([app.js](public/app.js), [styles.css](public/styles.css)):
  - Extracted `shortPath(p)` (reused by `renderComposerFolder()` and
    `renderConversations()`) to show the last two path segments in `.conv-path`
    with the full path in `title`.
  - Updated `.conv-item` padding to `7px 10px` and toned down `.conv-pin`
    (`11px`, `grayscale(.85)`, `.65` opacity when pinned, full color on hover).

Verified:
- `node --check public/app.js` clean.
- Suites (`RISRIGPT_LLM_MANAGE=0` for server tests): `test/image-budget.mjs`
  (8/0), `test/video-and-llm-lifecycle.mjs` (25/0), `test/builtin-tools.mjs`
  (59/0), `test/auth.mjs` (38/0), `test/context-compress.mjs` (34/0 assertions),
  `test/e2e.mjs` (all checks passed on scratch port 3107).
- Headless Chrome (`verify-uiux.mjs`): **8 passed, 0 failed** — multi-step
  drawer collapses/expands with zero stray `.msg-head`, `#pill-rail` shows 4
  top-level pills, `.conv-path` shortened with full `title`, `.composer-hint`
  single-line (`19px`), `#scroll-latest` bottom-right without overlap.
  Screenshots verified for 1400px dark, 1400px light, and 390px mobile.
- **Static-only UI/UX change → page reload** (remember a server restart is still
  needed if not already restarted after the earlier server-side changes).

### 2026-12-07 — Settings for LLM, image, and video model scripts

> "allow in setting to change the location of ll, image and video model script"

Status: **done**.

- **Settings API & validation** ([settings.js](server/routes/settings.js)):
  - Added `'llm_model_script'`, `'image_model_script'`, and
    `'video_model_script'` to `EDITABLE_KEYS` with absolute-path validation
    (blank clears back to default).
  - Updated `POST /api/settings/restart-ai-server` to read
    `getSetting('llm_model_script')` first before falling back to
    `RISRIGPT_AI_RESTART_SCRIPT` / `C:\AI\gufo-build-start.cmd`.
- **Dynamic script/model resolution** ([gpuMedia.js](server/services/builtin/gpuMedia.js), [imageServer.js](server/services/builtin/imageServer.js), [videoServer.js](server/services/builtin/videoServer.js)):
  - Added `resolveLlmStartCmd()` (called dynamically in `restartLlmServer()`)
    and `parseScriptVars(scriptPath)` (parses `.cmd`/`.ps1` `set KEY=VAL`,
    `-ModelLocation`, `-ModelDir`, `-JobsRoot`, `-ManifestPath`, `--model`, and
    sibling `gufo.exe`).
  - Added `resolveImageConfig()` in `imageServer.js` (accepts a launcher
    script or direct model folder, wired into `startImageServer()`).
  - Added `resolveVideoConfig()` in `videoServer.js` (accepts a launcher
    script or direct model folder, resolving `gufoExe`, `modelDir`, `jobsRoot`,
    `manifestS3`, `manifestOrig`, and sibling `loraDir`; wired into
    `startVideoServer()` and `discoverVideoLoras()`).
- **Settings UI** ([index.html](public/index.html), [app.js](public/app.js)):
  - Added **Model script locations** (`#set-llm_model_script`,
    `#set-image_model_script`, `#set-video_model_script`) under Settings →
    Built-in Tools, wired in `loadSettings()` and `saveSettings()`.

Verified:
- `node --check` clean on `settings.js`, `gpuMedia.js`, `imageServer.js`,
  `videoServer.js`, `public/app.js`, and `test/video-and-llm-lifecycle.mjs`.
- Suites: `test/video-and-llm-lifecycle.mjs` (**31 passed, 0 failed** — includes
  Settings API validation/persistence + `resolveLlmStartCmd`,
  `resolveVideoConfig`, `resolveImageConfig`), `test/auth.mjs` (38/0),
  `test/builtin-tools.mjs` (59/0), `test/image-budget.mjs` (8/0), and
  `test/e2e.mjs` (all checks passed on scratch port 3108).
- Headless Chrome (`verify-script-settings.mjs`): **5 passed, 0 failed** —
  verified all three model script fields save, survive reload, and display in
  Settings → Built-in Tools; screenshot verified.
- **Server-side change → the port-3000 instance must be restarted.**

### 2026-12-07 — Restructure and declutter Settings dialog

> "resturcture the setiings dialog and declutter it."

Status: **done**.

- **Two-pane grouped Settings layout** ([index.html](public/index.html), [styles.css](public/styles.css), [app.js](public/app.js)):
  - Rebuilt `#dlg-settings` (`860×660` desktop, fullscreen on mobile `<=680px`)
    with `.settings-shell`: a left vertical tab rail (`.settings-tabs`) across
    5 focused tabs (`AI Server`, `Model Scripts`, `Tools & Workspace`,
    `MCP Servers`, `Accounts`) and a scrollable right `.modal-body` with
    `.settings-card` groups and concise 1-line hints.
  - Separated `Model Scripts` into `#scripts-section` (`#tab-btn-scripts`),
    trimmed the Built-in Tools essay down to a concise card in
    `#tools-section`, and wrapped the MCP server editor in a collapsible
    `<details id="mcp-editor-drawer">` drawer (opened automatically when
    clicking Edit via `editMcp()`).
  - Preserved all `#set-*`, `#m-*`, `#btn-*` IDs, admin gates, and form
    validation bindings.

Verified:
- `node --check public/app.js` clean.
- Suites (`RISRIGPT_LLM_MANAGE=0`): `test/video-and-llm-lifecycle.mjs` (31/0),
  `test/auth.mjs` (38/0), `test/builtin-tools.mjs` (59/0), `test/e2e.mjs` (all
  checks passed on scratch port 3109).
- Headless Chrome (`verify-settings-redesign.mjs`): **7 passed, 0 failed** —
  all 5 tabs switch cleanly, Model Scripts persists across reload,
  `#mcp-editor-drawer` starts collapsed and opens on click. Screenshots verified
  for AI Server (dark 1400px), Model Scripts (light 1400px), MCP Servers (dark
  1400px), and mobile (390px).
- **Static-only UI change → page reload** (remember a server restart is still
  needed if not already restarted after the earlier server-side changes).

### 2026-12-07 — Center modal close button

> "the close button is off center."

Status: **done**.

- **CSS specificity fix** ([styles.css](public/styles.css)): `.btn`
  (`padding: 7px 14px`) came after `.icon-btn` (`padding: 0`) and pushed the
  `✕` glyph off center inside `.modal-head .btn.btn-ghost.icon-btn`. Added
  `.btn.icon-btn { padding: 0; display: grid; place-items: center; line-height:
  1; }` and sized `.modal-head .btn-ghost` cleanly to `32×32` (`border-radius:
  8px`, `padding: 0`, `display: grid; place-items: center; line-height: 1;`).
- Verified via `verify-settings-redesign.mjs` (**7 passed, 0 failed**) and
  screenshots (`settings-ai-dark.png`, `settings-mobile-390.png`).
- **Static-only UI change → page reload** (remember a server restart is still
  needed if not already restarted after the earlier server-side changes).

### 2026-12-07 — Center + and Send/Stop composer buttons

> "the + and send message button off center"

Status: **done**.

- **Centered SVG icons & exact composer line height** ([index.html](public/index.html), [styles.css](public/styles.css)):
  - Replaced font-dependent `+`, `↑`, `■` text glyphs inside `#btn-plus`,
    `#btn-send`, and `#btn-stop` with symmetric `16×16` inline SVGs (`display:
    block`).
  - Added `padding: 0;` to `.send-btn`, removed `#btn-send, #btn-stop {
    transform: translateY(0.5px); }`, and set `#input` `line-height: 22px;
    padding: 6px 4px;` so a single-line textarea is `34px` tall, matching the
    `34×34` buttons inside `.composer`.
- Verified via `verify-uiux.mjs` (**9 passed, 0 failed** — `#btn-plus` and
  `#btn-send` buttons and SVGs centered within `0.5px`) and inspected
  `uiux-dark-1400.png` and `uiux-mobile-390.png`.
- **Static-only UI change → page reload** (remember a server restart is still
  needed if not already restarted after the earlier server-side changes).

### 2026-12-07 — MiniMax H3 prompt guide & video progress terminal dialog

> "white generation prompt for video_generation follow the guide.
> [MiniMax H3 Prompt Guide: Templates & Writing Examples](https://minimax-h3.app/prompt-guide)
> and when video_generation is in progress show the terminal is dialog along with preogress bar and allow to cancel.
> the dialog can be hidden and reopended from the button beside mcp_tool_card card
> the server is current running, so do not distrub it for now. i will let you know when it it okcay to closer the server and rebuild."

Status: **done**.

- **MiniMax H3 Prompt Guide rules & schemas** ([videoServer.js](server/services/builtin/videoServer.js)):
  - Added and exported `MINIMAX_H3_PROMPT_RULES` encoding the official MiniMax H3
    3-block template (`integrated_multimodal_description`, `overall_soundscape`,
    `non_diegetic_music`), time-sliced scene breakdown, `<d>[Language] (tone) ... </d>`
    dialogue tags, double-quoted `"TEXT"` formatting, and camera/motion phrasing.
  - Updated `generate_video` and `edit_video` descriptions/parameter schemas to
    instruct models to follow `MINIMAX_H3_PROMPT_RULES`.
- **Live SSE terminal logs, progress bar, hide/reopen, & cancellation** ([gpuMedia.js](server/services/builtin/gpuMedia.js), [videoServer.js](server/services/builtin/videoServer.js), [index.html](public/index.html), [styles.css](public/styles.css), [app.js](public/app.js)):
  - Added `createProgressReporter(toolName)` using lazy `currentTurnContext`,
    ANSI stripping, and 120 ms / 20-line batching to emit `tool_progress` SSE
    events during `generate_video`, `edit_video`, and `upscale_video`.
  - Updated `withGpuExclusive()` to take `{ onLog, signal }`, abort cleanly before
    suspending/restarting LLM, and stream GPU/LLM logs; added `DELETE /v1/videos/{id}`
    and `abortableSleep()` on cancel; added `spawnExecutable()` so `.cmd`/`.bat`
    mock executables work via `cmd.exe /d /c` in tests.
  - Added `#dlg-video-progress` dialog (stage, progress bar, elapsed/ETA/job ID,
    scrollable terminal output, `Copy logs`, `Hide` / `Close`, and `Cancel generation`),
    plus the `📺 Terminal` button beside `.tool-chip` showing live `%` and
    reopening the dialog anytime (including finished/cancelled history).
- **Left the user's running port-3000 app server & LLM server untouched.**
- Verified (`node --check` clean on `gpuMedia.js`, `videoServer.js`, `app.js`,
  `test/video-progress-and-prompt.mjs`; `test/video-progress-and-prompt.mjs`: **15
  passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **31 passed, 0 failed**;
  `test/tool-cancel.mjs`: **7 passed, 0 failed**; `test/builtin-tools.mjs`: **59
  passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; Chrome headless UI
  test `verify-video-progress-ui.mjs`: **8 passed, 0 failed**, visually inspected
  dark, light, hidden-chip, and cancelled screenshots).
- **Requires a server restart + page reload** when the user is ready.

### 2026-12-07 — Extract first and last frame MCP tools

> "also add mcp tools get last and first frame from the last generate or the added video."

Status: **done**.

- Added `get_first_frame` and `get_last_frame` tools to `minimax_video` ([videoServer.js](server/services/builtin/videoServer.js)) plus `describeCall` labels ([policy.js](server/services/builtin/policy.js)).
- Both tools accept optional `video` and `path` (`.png`/`.jpg`/`.webp`), extract via CPU `ffmpeg` without stopping the LLM server, and when `video` is omitted auto-resolve the newest video between the tracked last generated/edited/upscaled video (`lastVideoByWorkdir`) and video files in the chat folder (`findLatestVideoInDir`).
- Verified (`node --check` clean; `test/video-and-llm-lifecycle.mjs` **37 passed, 0 failed** including real `ffmpeg` explicit + auto-resolved extraction and empty-folder `PolicyError`; `test/video-progress-and-prompt.mjs` **15 passed, 0 failed**; `test/builtin-tools.mjs` **59 passed, 0 failed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-07 — Live terminal & progress dialog for image gen/edit and image/video upscaling

> "when image/video upscaling is in progress add a visual and a button to view terminal
> add terminal for image same as video."

Status: **done**.

- **Shared progress reporter & helpers** ([gpuMedia.js](server/services/builtin/gpuMedia.js), [videoServer.js](server/services/builtin/videoServer.js)):
  - Centralized `makeAbortError`, `ANSI_RE`, `spawnExecutable`, `pipeLines`, `abortableSleep`, `parseProgressFromLine`, and `createProgressReporter(toolName, explicit?)` in `gpuMedia.js` (supporting both chat-turn `currentTurnContext()` and explicit REST SSE emitters).
- **Image MCP tools (`qwen_image`) & SeedVR2 upscaling** ([imageServer.js](server/services/builtin/imageServer.js), [files.js](server/routes/files.js)):
  - `generate_image`, `edit_image`, and `upscaleImage()` now stream `stdout`/`stderr` terminal logs and parsed step/percentage progress via `tool_progress` SSE and support mid-flight cancellation (`killChild` + abortable HTTP request).
  - `POST /api/conversations/:id/fs/upscale` supports SSE streaming (`stream: true` or `Accept: text/event-stream`) while preserving plain JSON responses for existing callers, and `POST /api/conversations/:id/fs/upscale/cancel` cancels active SeedVR2 image/video upscale jobs.
- **UI progress visual, `📺 Terminal` buttons, & shared modal** ([index.html](public/index.html), [styles.css](public/styles.css), [app.js](public/app.js)):
  - Extended `#dlg-video-progress` and `.tool-chip .tool-term-btn` to `generate_image` and `edit_image` (`🎨` icon) as well as `upscale_image` / `upscale_video` (`⬆` icon).
  - `upscaleBtn()` renders an inline progress visual (`.upscale-live-visual` bar + `%`) and `📺 Terminal` button (`.upscale-term-btn`) right beside the image/video upscale controls, auto-opens the shared terminal dialog, and lets users hide/reopen or cancel upscaling.
- Verified (`node --check` clean on `gpuMedia.js`, `videoServer.js`, `imageServer.js`, `files.js`, `app.js`; `verify-image-upscale-terminal-ui.mjs`: **9 passed, 0 failed** with inspected screenshots; `test/video-and-llm-lifecycle.mjs`: **37 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **15 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**).
- **Requires a server restart + page reload** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-07 — Integrated LLM terminal beside status indicator & Files browser thumbnails + prev/next

> "hide the llm terminal and inegrate it in add. the terminal button will show up beside "1 model online" label near setting button.
> in files browser allow to view ins thumbnails. And on image open allow to next and preveius images if any."

Status: **done**.

- **Hidden LLM launcher + integrated terminal** ([gpuMedia.js](server/services/builtin/gpuMedia.js), [settings.js](server/routes/settings.js), [index.html](public/index.html), [styles.css](public/styles.css), [app.js](public/app.js)):
  - Updated `spawnLlmProcess()` (`cmd.exe /d /c` with `detached: false`, `windowsHide: true`) and `launchLlmServer()` so both `restartLlmServer()` and `POST /api/settings/restart-ai-server` run the LLM script hidden (no popup window) and pipe `stdout`/`stderr` into an in-memory 2000-line buffer (`getLlmLogs`, `subscribeLlmLogs`, `clearLlmLogs`).
  - Added `/api/settings/llm-logs`, `/api/settings/llm-logs/stream` (SSE), and `/api/settings/llm-logs/clear`.
  - Added `#btn-llm-terminal` (`📺`) right beside `#server-status` (`"N models online"`) above Settings in the sidebar, opening `#dlg-video-progress` in **LLM Server Terminal** mode (`🖥`).
- **Files browser thumbnails & image Prev/Next navigation** ([index.html](public/index.html), [styles.css](public/styles.css), [app.js](public/app.js)):
  - Added `☰ List` / `🖼 Thumbnails` toggle (`#btn-files-view-list`, `#btn-files-view-grid`) and `.file-grid-card` thumbnail grid in `#dlg-files`.
  - Updated `previewFile()` for images to render `‹ Prev`, `N / M` counter, and `Next ›` buttons (plus `ArrowLeft` / `ArrowRight` keyboard navigation) across images in the current folder.
- Verified (`node --check` clean on `gpuMedia.js`, `settings.js`, `app.js`; `verify-llm-term-and-files.mjs`: **9 passed, 0 failed** with inspected screenshots `llm-terminal-modal.png`, `files-thumbnails-grid.png`, `files-image-nav.png`; `test/video-and-llm-lifecycle.mjs`: **37 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**).
- **Requires a server restart + page reload** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Image downscale/crop/face detection tools & complete gufo options

> "in qwen image add tool to scale image down and option to crop image and face detection.
>
> in video/image gen add all options of gufo allows llm to know what each option does and what are the accpeted values."

Status: **done**.

- **`qwen_image` image utility tools** ([imageServer.js](server/services/builtin/imageServer.js), [policy.js](server/services/builtin/policy.js)):
  - Added `scale_image` (`scale`, `width`, `height`, `max_side`, `resample` `'lanczos'|'bicubic'|'bilinear'|'nearest'`), `crop_image` (`{x,y,width,height}` or `{left,top,right,bottom}` + `normalized`), and `detect_faces` (OpenCV Haar cascade returning face boxes, centers, `padded_box`, optional `draw_boxes` / `crop_faces`), all running on CPU without stopping the LLM server, plus `describeCall` entries.
- **Complete `gufo` options & documented schemas** ([imageServer.js](server/services/builtin/imageServer.js), [videoServer.js](server/services/builtin/videoServer.js)):
  - `qwen_image` (`generate_image`, `edit_image`): added img2img `image` path input on `generate_image`, `size="auto"` support, `guidance_scale` alias, and full parameter ranges/defaults in descriptions & schemas (`size`, `ratio`, `steps` incl. Turbo 8-step rule, `guidance_scale`, `negative_prompt`, `strength`, `seed`, `n`, `background`, `loras`).
  - `minimax_video` (`generate_video`, `edit_video`): added `GUFO_VIDEO_EXTRA_PROPS` + validation in `buildVideoRequest()` covering all `POST /v1/videos` `gufo` fields (`frames`, `lock_resolution`, `active_blocks`, `reuse_interval`, `step_reuse`, `vae_fp32`, `ref_token_upscale`, `ref_min_long_edge`, `ref_max_vision_tokens`, `disable_teacache`, `dense_attention`, `hf_detail_boost`, `hf_detail_start_ratio`, `face_refine`, `face_refine_denoise`, `face_refine_steps`, `face_refine_size`, `output_format`, `selected_frame`, `save_latents`) with exact ranges & defaults.
- Verified (`node --check` clean on `imageServer.js`, `videoServer.js`, `policy.js`; `test/video-and-llm-lifecycle.mjs`: **44 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Preserve tool call elapsed time across page refresh

> "the tool call elapse time reset on page refresh."

Status: **done**.

- **Server start timestamp on `tool_call` & `tool_progress`** ([chatService.js](server/services/chatService.js), [gpuMedia.js](server/services/builtin/gpuMedia.js)):
  - Added `started_at: toolStartedAt` to `emit('tool_call', ...)` in `chatService.js` and `started_at: startedAt` in `createProgressReporter()` in `gpuMedia.js`.
- **Preserve `startedAt` during replay & refresh** ([app.js](public/app.js)):
  - `applyToolState()`, `buildToolChip()`, `addStepSubagent()`, `tool_call`, and `tool_progress` handlers now preserve `Number(o.startedAt) || Number(chip.dataset.startedAt) || Date.now()` instead of overwriting with `Date.now()` on reload/replay.
- Verified (`node --check` clean on `chatService.js`, `gpuMedia.js`, `app.js`; headless Chrome reload test `verify-tool-elapsed-refresh.mjs`: **6 passed, 0 failed** confirming `dataset.startedAt` matches across `Page.reload` and elapsed timer continues `>= 3.2s` without resetting; `test/tool-cancel.mjs`: **7 passed, 0 failed**).
- **Requires a server restart + page reload** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — File explorer listing check

> "the file explorer is listing the files."

Status: **done**.

- Verified in headless Chrome (`check-files-list.mjs`, isolated scratch server): `#dlg-files` opens (`dlgOpen: true`) and lists workspace entries cleanly in List view (`count: 2`, `err: ""`), in addition to Thumbnails grid view (`verify-llm-term-and-files.mjs`). Asked user to confirm if they meant "not listing" after reloading the page.

### 2026-12-08 — Organize uploaded, AI-generated, and temp media into subfolders

> "on images uploaded put them in "uploaded" folder.
> on image gen put them in "ai_images" folder
> on video gen put them in "ai_videos" folder
>
> and any temp images or other file puth them in ".tmp" folder"

Status: **done**.

- **Uploaded images -> `uploaded/`** ([app.js](public/app.js)):
  - Chat image attachments (`saveAttachments()`) now upload to `uploaded/<name>`; root Files Explorer image uploads (`uploadHere()` when `!fileBrowser.path`) also save to `uploaded/<name>`.
- **AI images -> `ai_images/`** ([imageServer.js](server/services/builtin/imageServer.js)):
  - `generate_image` and `edit_image` default output paths are now `ai_images/generated-image-<timestamp>.png` and `ai_images/edited-image-<timestamp>.png`.
- **AI videos -> `ai_videos/`** ([videoServer.js](server/services/builtin/videoServer.js)):
  - `generate_video` and `edit_video` default output paths are now `ai_videos/generated-video-<timestamp>.mp4` and `ai_videos/edited-video-<timestamp>.mp4`.
  - Updated `findLatestVideoInDir()` to also scan `ai_videos/` and `uploaded/` when auto-resolving the latest video for `get_first_frame` / `get_last_frame`.
- **Temp/utility images -> `.tmp/`** ([imageServer.js](server/services/builtin/imageServer.js), [videoServer.js](server/services/builtin/videoServer.js)):
  - `scale_image`, `crop_image`, `detect_faces` (`draw_boxes` / `crop_faces`), `get_first_frame`, and `get_last_frame` now save default outputs inside `.tmp/`.
- Verified (`node --check` clean on `app.js`, `imageServer.js`, `videoServer.js`; `test/video-and-llm-lifecycle.mjs`: **46 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **15 passed, 0 failed**).
- **Requires a server restart + page reload** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Align and enforce MiniMax H3 official prompt guide

> "it also looks like the prompt guids in not followed by llm for generate video generation prompt
>
> [docs/VIDEO_PROMPT_WRITING_GUIDE_base_en.md · MiniMaxAI/MiniMax-H3 at main](https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_base_en.md)"

Status: **done**.

- **Aligned `MINIMAX_H3_PROMPT_RULES` with `VIDEO_PROMPT_WRITING_GUIDE_base_en.md`** ([videoServer.js](server/services/builtin/videoServer.js)):
  - Added the `<Picture 1>` I2VA first-frame anchor rule, `[Shot N]` timeline structure, `<d>[Language] (tone) exact line</d>` dialogue syntax, `"TEXT"` double-quoted signs, `overall_soundscape`, `non_diegetic_music`, and a concrete 3-block example.
- **Structured 3-block tool parameters & JSON-to-3-block normalization** ([videoServer.js](server/services/builtin/videoServer.js)):
  - Exposed `integrated_multimodal_description`, `overall_soundscape`, and `non_diegetic_music` directly in `generate_video` and `edit_video` schemas alongside `prompt`, with `formatMiniMaxH3Prompt()` formatting structured fields (or JSON prompts) into the official 3-block text.
- **System-prompt reinforcement** ([chatService.js](server/services/chatService.js)):
  - `runChatTurnInner()` injects `MINIMAX_H3_PROMPT_RULES` into the turn's system prompt whenever `minimax_video__generate_video` or `minimax_video__edit_video` is active.
- Verified (`node --check` clean on `videoServer.js`, `chatService.js`; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **46 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Batch multi-image and multi-video generation MCP tools

> "create another mcp tool for multiple image and video gen.
> these tools will take array for the paramter. suppose there are 10 items in array, each items can have different params and promtp and also each item can have ref of the previous item output. in case of video each item can lave the last item video generated last frame. The llm will call the tool in one go and the tool will run the gufo model and call item after another wiltout restart gufo inbetween. and for video gen the out will be all videos along with a merged single video."

Status: **done**.

- **`qwen_image__generate_images_batch`** ([imageServer.js](server/services/builtin/imageServer.js), [policy.js](server/services/builtin/policy.js), [app.js](public/app.js)):
  - Accepts `items` (1–20), pre-registers all item LoRAs once, spawns `gufo serve image` **once**, runs each item sequentially (text2img, img2img, or edit), and supports `use_prev_output: true` plus `"$PREV"` / `"@prev"` / `"$ITEM_N"` / `"@N"` placeholders inside `image` / `images[]`.
  - Streams live terminal output & batch progress into `#dlg-video-progress` (`🎨 Generate Images Batch`).
- **`minimax_video__generate_videos_batch`** ([videoServer.js](server/services/builtin/videoServer.js), [policy.js](server/services/builtin/policy.js), [app.js](public/app.js)):
  - Accepts `items` (1–20), `variant`, `merge` (default `true`), and `merged_path`, pre-registers all LoRAs once, spawns `gufo serve video` **once**, runs each clip sequentially without restarting `gufo` or the LLM in between, and merges all clips into one MP4 via `ffmpeg` (`ai_videos/merged-video-<timestamp>.mp4`).
  - Supports `use_prev_last_frame: true` (extracts previous clip's last frame into `.tmp/` as `first_frame`) plus `"$PREV_LAST_FRAME"`, `"$PREV_FIRST_FRAME"`, `"$PREV_VIDEO"`, `"$ITEM_N_LAST_FRAME"`, `"$ITEM_N_VIDEO"` placeholders, and streams live progress & terminal output (`🎬 Generate Videos Batch`).
- Verified (`node --check` clean on `imageServer.js`, `videoServer.js`, `policy.js`, `app.js`, `test/batch-media.mjs`; `test/batch-media.mjs`: **9 passed, 0 failed** proving single `gufo` start per batch, prev-output/last-frame chaining, `.tmp/` extraction, and merged MP4; `test/video-and-llm-lifecycle.mjs`: **46 passed, 0 failed**).
- **Requires a server restart + page reload** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Fix batch video prompt format & reference image attachment

> "for batch video generation the prompt is very wrong format and ref images are also not attached."

Status: **done**.

- **Separated T2VA vs I2VA/Ref2VA prompt rules** ([videoServer.js](server/services/builtin/videoServer.js)):
  - Updated `MINIMAX_H3_PROMPT_RULES` so text-to-video (when no `first_frame` / `last_frame` / `reference_images` are passed) starts directly with `[Shot 1] ...` and never emits `<Picture 1>`, while `<Picture 1>` is reserved strictly for items that actually attach images.
- **Pre-flight `<Picture N>` / `@ImageN` attachment guard** ([videoServer.js](server/services/builtin/videoServer.js)):
  - Added a fast `PolicyError` check in both `buildVideoRequest()` and `generate_videos_batch` (before stopping the LLM server) whenever a prompt contains `<Picture N>` or `@ImageN` without `first_frame`, `last_frame`, `reference_images`, or `use_prev_last_frame`, forcing the LLM to attach the missing reference image(s) or switch to text-to-video phrasing.
- Verified (`node --check` clean on `videoServer.js`; `test/batch-media.mjs` **10 passed, 0 failed**; `test/video-progress-and-prompt.mjs` **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs` **46 passed, 0 failed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Batch video defaults/320p vertical + Stop LLM from terminal

> "and also i asked for 10 sets and 10 seconds for each video. but it was not passed in prompt. neither the resolution as i asked for 320p vertical.
>
> also allow to stop llm from terminal."

Status: **done**.

- **Shared batch defaults & explicit 320p vertical guidance** ([videoServer.js](server/services/builtin/videoServer.js), [chatService.js](server/services/chatService.js)):
  - Updated `size` schema descriptions across `generate_video`, `edit_video`, and `generate_videos_batch` to state that `gufo` accepts any `WIDTHxHEIGHT` with sides multiples of 32 (`32..4096`), including vertical presets (`"320x576"` for 320p vertical, `"480x864"`, `"768x1344"`).
  - Added top-level shared defaults (`size`, `seconds`, `steps`, `cfg_scale`, `preset`, `seed`, `decode_audio`, plus `GUFO_VIDEO_EXTRA_PROPS`) on `generate_videos_batch` so batch settings apply across all items unless overridden per item.
  - Updated `chatService.js` system prompt reminder to always pass user-requested `seconds`, `steps`, and `size` (e.g. `"320x576"` for 320p vertical).
- **Stop LLM from integrated terminal** ([gpuMedia.js](server/services/builtin/gpuMedia.js), [settings.js](server/routes/settings.js), [app.js](public/app.js)):
  - Added `stopLlmServer()` in `gpuMedia.js` and `POST /api/settings/stop-ai-server` (`requireAdmin`) in `settings.js`.
  - Updated LLM Server Terminal modal (`#dlg-video-progress`) to show a **Stop LLM** button when active/online, stopping the server and updating sidebar health immediately.
- Verified (`node --check` clean on all 5 files; `test/batch-media.mjs`: **11 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **46 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; `verify-llm-term-and-files.mjs`: **10 passed, 0 failed**, inspected `llm-terminal-modal.png`).
- **Requires a server restart + page reload** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — TeaCache & high-quality flags disabled by default, LLM-selectable

> "video generation teacache will be disabled by default. but llm can choose it and enable it for genertion.
> and if video need higher quality then force enabled
>
> -FP32 3D VAE Decoder (slow debug; BF16 default)
>
> -Preserve High-Res Reference Latents (≥768px)
>
> -Force Dense Attention (every step)
>
> they disbaled by default. it will be chosen by llm as per need."

Status: **done**.

- **All four flags disabled by default in `buildVideoRequest()`** ([videoServer.js](server/services/builtin/videoServer.js)):
  - TeaCache is disabled by default (`gufo.disable_teacache = true`); the LLM can opt in via `enable_teacache: true` (setting `disable_teacache = false`).
  - `vae_fp32` (FP32 3D VAE Decoder), `ref_token_upscale` (Preserve High-Res Reference Latents >=768px), and `dense_attention` (Force Dense Attention every step) all default to `false`.
  - Added `high_quality: true` shortcut (and forwarded in `generate_videos_batch` shared defaults + documented in [chatService.js](server/services/chatService.js)) that force-enables `vae_fp32`, `ref_token_upscale`, and `dense_attention` together when higher visual quality is needed.
- Verified (`node --check` clean on `videoServer.js`, `chatService.js`; `test/video-and-llm-lifecycle.mjs`: **49 passed, 0 failed**; `test/batch-media.mjs`: **11 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Keep 3-block MiniMax H3 prompt inside `prompt` & simplify batch schema

> ""integrated_multimodal_description" and other from prompt guid should in "prompt" . "integrated_multimodal_description"  should not be a value alone.
>
> The batch video generation has issues to genereate the mcp valid call paramtere."

Status: **done**.

- **Removed split prompt properties from tool schemas** ([videoServer.js](server/services/builtin/videoServer.js), [policy.js](server/services/builtin/policy.js)):
  - Removed standalone `integrated_multimodal_description`, `overall_soundscape`, and `non_diegetic_music` properties from `generate_video`, `edit_video`, and `generate_videos_batch` schemas, restoring `required: ['prompt']` (`['video', 'prompt']` for `edit_video`). The 3-block structured text now lives inside `"prompt"`.
- **Compacted `generate_videos_batch` JSON schema** ([videoServer.js](server/services/builtin/videoServer.js)):
  - Removed duplicate `...GUFO_VIDEO_EXTRA_PROPS` spreads from both `items.properties` and top-level `properties` so the tool schema stays concise and local LLMs reliably emit valid MCP call arguments (while the handler still forwards all extra `gufo` options if passed).
- Verified (`node --check` clean on `videoServer.js`, `policy.js`; `test/batch-media.mjs`: **11 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **49 passed, 0 failed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Fix single & batch video prompting per official MiniMax H3 guide

> "fix the llm video gen prompting 
> [docs/VIDEO_PROMPT_WRITING_GUIDE_base_en.md · MiniMaxAI/MiniMax-H3 at main](https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_base_en.md)
>
> both for single video and batch video 
> batch video each item will have "prompt"(as per guide then entire prompt in Prompt field.), "resolution",steps,"cfg,, ref images, firtframe, duration, and other option.
>
> no field in item for "integrated_multimodal_description"  but in prompt only in guide formatted simple text."

Status: **done** (resumed & verified via `"continue"`).
- Fetched official [MiniMax-H3 `VIDEO_PROMPT_WRITING_GUIDE_base_en.md`](https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_base_en.md) and aligned `MINIMAX_H3_PROMPT_RULES`, `formatMiniMaxH3Prompt()`, and `chatService.js`'s injected `videoSystemGuide` across both single (`generate_video`, `edit_video`) and batch (`generate_videos_batch`) tools:
  - Part 1 alignment rule explicitly splits **T2VA** (no alignment header; starts directly with `integrated_multimodal_description: [Shot 1] ...`), **I2VA**, **FL2VA**, and **L2VA** (`S.SS-second` format).
  - Part 2 enforces blank-line (`\n\n`) separation between `integrated_multimodal_description:`, `overall_soundscape:`, and `non_diegetic_music:` inside the single `prompt` field; `[Shot 1]` omits timestamp and opens with visual style + framing; camera motion specifies Motion Type + Amplitude + Speed; speaker traits go outside `<d>` while only `[Language] exact text` goes inside `<d>...</d>`; `non_diegetic_music` avoids abstract mood adjectives.
  - `formatMiniMaxH3Prompt()` normalizes single newlines before block headers into `\n\n`, and `buildVideoRequest()` rejects FL2VA `Picture N (from Shot ...)` boilerplate as well as `<Picture N>` when no reference/frame image is attached.
- Kept **no** standalone `integrated_multimodal_description`, `overall_soundscape`, or `non_diegetic_music` fields on `generate_video`, `edit_video`, or `generate_videos_batch` `items`; updated batch `prompt` / `size` / `seconds` / `cfg_scale` descriptions and normalized item-over-batch precedence for friendly aliases (`resolution` -> `size`, `duration` -> `seconds`, `cfg` -> `cfg_scale`, `ref_images` -> `reference_images`, `firstFrame` -> `first_frame`, `lastFrame` -> `last_frame`).
- Verified (`node --check` clean on all edited files; `test/batch-media.mjs`: **15 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **49 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**; isolated `test/e2e.mjs` on port 3109: **all checks passed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Match batch video tool call shape (id, cfg, items array)

> "the batch video tool call should pass something similar
>
> {
>   \"enable_teacache\": true,
>   \"items\": [
>     {
>       \"id\": \"some video id\",
>       \"prompt\": \"here promto\",
>       \"reference_images\": [
>         \"her iamge 1\", \"here image 2\"
>       ],
>       \"first_frame\": \"here first fram\",
>       \"path\": \"video save path\",
>       \"seconds\": 5,
>       \"size\": \"320x576\",
>       \"steps\": 30,
>       \"cfg\": 1,
> .... other options if needed,
>     },
>     ...
>   ]
> }"

Status: **done**.
- Updated `generate_videos_batch` schema and handler in `server/services/builtin/videoServer.js`:
  - Exposed `"id"` and `"cfg"` directly in `items.items.properties` (ordered cleanly alongside `prompt`, `reference_images`, `first_frame`, `path`, `seconds`, `size`, `steps`, plus `disable_teacache`, `lock_resolution`, `frames`, and existing options), as well as top-level `enable_teacache` and `cfg` alongside `cfg_scale` on batch, `generate_video`, and `edit_video`.
  - Recorded `item.id` across progress logs, default filenames when `path` is omitted (`ai_videos/<id>-<stamp>.mp4` disambiguated safely if duplicated), final summary (`[id] path`), and named placeholders (`$<id>_LAST_FRAME`, `$<id>_FIRST_FRAME`, `$<id>_VIDEO`).
  - Trimmed/filtered empty strings in `first_frame`, `last_frame`, and `reference_images` during `<Picture N>` checks and placeholder resolution.
- Updated `videoSystemGuide` in `server/services/chatService.js` to include the explicit concrete JSON call shape for `minimax_video__generate_videos_batch` (`enable_teacache`, `items: [{ id, prompt, reference_images, first_frame, path, seconds, size, steps, cfg }]`).
- Expanded `test/batch-media.mjs` to assert `id`/`cfg`/`enable_teacache` schema properties, named `$clip_one_LAST_FRAME` chaining, multi-reference `reference_images`, `cfg: 1` vs `cfg: 3`, and top-level `enable_teacache: true` (`disable_teacache: false`).
- Verified (`node --check` clean on `videoServer.js`, `chatService.js`, `batch-media.mjs`; `test/batch-media.mjs`: **15 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **49 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; isolated `test/e2e.mjs` on port 3109: **All checks passed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Batch prompt formatting mismatch with VIDEO_PROMPT_WRITING_GUIDE_base_en.md

> ""prompt": "For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.\n\nintegrated_multimodal_description: [Shot 1] Live-action, cinematic, a vertical low-angle shot preserves the smooth silver electric car from <Picture 1> on the rain-slicked neon city street, keeping its seamless silver bodywork, slim glowing headlights and the blue and magenta signage behind it unchanged. The camera arcs around the front of the car with small amplitude at slow speed as light rain falls, neon reflections sliding across the wet asphalt and the headlights beaming through the mist.\n\noverall_soundscape: Steady rain falls on pavement and roof panels, distant city traffic hums and passes by, and a faint electrical whine rises from the parked car.\n\nnon_diegetic_music: Slow synthesizer pads with a soft sub-bass pulse and sparse electronic percussion, maintaining a steady moderate tempo and even volume.",
>
> this is a batch video gen prompt . the prompt value is not formatted as per guide. [docs/VIDEO_PROMPT_WRITING_GUIDE_base_en.md · MiniMaxAI/MiniMax-H3 at main](https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_base_en.md)
>
> field is correct that is "prompt":"

> Clarified by user: *"all formatted to ref2va. as the model is running the ref2va."*

Status: **done**.
- Switched **all** MiniMax H3 video prompting (`MINIMAX_H3_PROMPT_RULES`, `formatMiniMaxH3Prompt()`, `generate_video`, `edit_video`, `generate_videos_batch` schema descriptions in `server/services/builtin/videoServer.js`, and `videoSystemGuide` in `server/services/chatService.js`) to the official **Ref2VA 6-section guide** ([`docs/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md`](https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md) and `reproducible-768p-ref2va-request.sh`):
  - Exact 6-section structure inside the single `"prompt"` plain-text parameter (`subject_definitions:\n...\n\nsummary:\n...\n\nretention_analysis:\n...\n\ndetailed_description:\n...\n\noverall_soundscape:\n...\n\nnon_diegetic_music:\n...`), with style sentences placed before `[Shot 1]` inside `detailed_description`, retention markers (`fully_preserved`, `partially_preserved`, `attribute_transfer`, `weak_reference`), bracketed `summary` task-type tags (`[reference generation]`, `[keyframe completion]`, etc., or `[text-to-video]` with `None.` in `subject_definitions:`/`retention_analysis:` when no assets are attached), `<Picture N>` ordering matching `gufo` (`reference_images` first, then `first_frame`, then `last_frame`), and NO Base-mode `"For the target video, at 0.00 seconds..."` / `integrated_multimodal_description:` headers.
  - Updated `formatMiniMaxH3Prompt()` to accept structured Ref2VA 6-section fields and normalize inline `section: body` lines and single-newline breaks into `section:\nbody` separated by blank lines (`\n\n`).
- Updated `test/batch-media.mjs` (**15 passed, 0 failed**) and `test/video-progress-and-prompt.mjs` (**16 passed, 0 failed**) to assert Ref2VA 6-section formatting and schema descriptions.
- Verified (`node --check` clean on `videoServer.js`, `chatService.js`, `batch-media.mjs`, `video-progress-and-prompt.mjs`; `test/batch-media.mjs`: **15 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **49 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; isolated `test/e2e.mjs` on port 3109: **All checks passed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Add merge_videos tool

> "add amerge videos tools"

Status: **done**.
- Added `minimax_video__merge_videos` (`server/services/builtin/videoServer.js`) backed by a shared `mergeVideoFiles()` helper (also reused by `generate_videos_batch` to eliminate duplicate concat code):
  - Accepts `videos` (2–50 video paths in order; aliases `paths`/`clips`/`inputs`/`files` also accepted in handler), optional `path` (default `ai_videos/merged-video-<timestamp>.mp4`), and `reencode` (`false` default).
  - Runs via CPU `ffmpeg` / `ffprobe` (`probeVideoStream()`) **without** stopping the LLM server (`withGpuExclusive`).
  - Uses fast lossless stream-copy when all input streams match in dimensions and audio presence, and automatically falls back to `filter_complex` resolution/aspect scaling (`scale` + `pad` + `setsar=1`) and audio normalization (`aformat` + `anullsrc` when mixing silent and audio clips) into `libx264`/`aac` MP4 when streams differ or `reencode=true`; protects against in-place overwrite via staging in `.tmp/`.
- Added `case 'minimax_video__merge_videos':` in `describeCall()` (`server/services/builtin/policy.js`).
- Added standalone `merge_videos` tests in `test/batch-media.mjs` covering registration, `describeCall`, `< 2` input validation, matching stream-copy without disturbing `gufo`, and mixed-resolution + silent/audio normalization into `ai_videos/`.
- Verified (`node --check` clean on `videoServer.js`, `policy.js`, `batch-media.mjs`; `test/batch-media.mjs`: **20 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **49 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; isolated `test/e2e.mjs` on port 3109: **All checks passed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Accept duration & other shared options at parent level in generate_videos_batch

> "update the viode gen batch tool the accept duration and other option ouside item in parent block."
> (Followed by 11-item Ref2VA reel JSON passing parent-level `enable_teacache`, `high_quality`, `merge`, `merged_path`, `seconds`, `steps`, `size`, alongside item-level `id`, `prompt`, `reference_images`, `use_prev_last_frame`, `negative_prompt`, etc.)

Status: **done**.
- Expanded `minimax_video__generate_videos_batch` parent schema & shared default propagation in `server/services/builtin/videoServer.js`:
  - Declared parent-level `duration`, `seconds`, `resolution`, `size`, `steps`, `cfg`, `cfg_scale`, `negative_prompt`, `reference_images`, `first_frame`, `use_prev_last_frame`, `loras`, `preset`, `seed`, `decode_audio`, `enable_teacache`, `disable_teacache`, `high_quality`, `vae_fp32`, `ref_token_upscale`, `dense_attention`, `face_refine`, `hf_detail_boost`, `lock_resolution`, `frames` in `inputSchema.properties` and added `negative_prompt`, `loras`, `reference_images`/`ref_images`, `first_frame`/`firstFrame`, `last_frame`/`lastFrame`, and `use_prev_last_frame` to parent-level inheritance.
  - Parent-level `use_prev_last_frame: true` chains clips `2..N` automatically from the previous clip's last frame unless overridden per item (`first_frame` or `use_prev_last_frame: false`), without triggering an error on item 1 (or shadowing chaining with a parent `first_frame`), while still rejecting explicit `items[0].use_prev_last_frame: true`.
- Updated `videoSystemGuide` in `server/services/chatService.js` so the model places shared options once in the parent block instead of repeating them inside every item.
- Expanded `test/batch-media.mjs` (**21 passed, 0 failed**) to assert parent-level schema keys and end-to-end inheritance of `duration`, `resolution`, `steps`, `cfg`, `negative_prompt`, `reference_images`, and `use_prev_last_frame`.
- Verified (`node --check` clean on `videoServer.js`, `chatService.js`, `batch-media.mjs`; `test/batch-media.mjs`: **21 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **49 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; isolated `test/e2e.mjs` on port 3109: **All checks passed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Fix last-frame extraction color drift & waxy quality degradation

> "on last frame exatraction the frame detoriates in color correction and waxy look. and subsequestly the video becomes very bad. is there any way to fix the last frame color and quality before passing it to next video."

Status: **done**.
- Diagnosed root cause across real chained clips (`clip_01`..`clip_08`): each diffusion + `yuv420p` H.264 pass drifted LAB `A` up (`135.1 -> 141.6`, magenta shift), `B` down (`134.4 -> 120.3`, cold blue shift), `L` down (`111.6 -> 102.5`), and halved Laplacian edge variance (`184.6 -> 98.1`, waxy smoothing).
- Added CPU restoration helper `server/services/builtin/frameRestore.py` (invoked via `restoreExtractedFrame()` in `server/services/builtin/videoServer.js`, with lightweight `ffmpeg` `unsharp` fallback if Python/`cv2` is unavailable):
  - Upgrades `extractVideoFrame()` `ffmpeg` decode flags to `-sws_flags lanczos+accurate_rnd+full_chroma_int+full_chroma_inp`.
  - Runs 4:2:0 chroma-only bilateral deblocking (`A`/`B` channels), clamped Reinhard LAB color & contrast matching against the chain root anchor frame (guarded by a scene-continuity threshold when `get_last_frame` runs standalone against frame 0), and adaptive multi-scale luminance micro-contrast recovery calibrated to anchor sharpness.
- Updated `generate_videos_batch` (`chainMetaByClip`) so chained last frames (`use_prev_last_frame`, `$PREV_LAST_FRAME`, `$ITEM_k_LAST_FRAME`, `$<id>_LAST_FRAME`) stay color-anchored back to the chain's opening frame (`item[0].first_frame` or clip 1 frame 0) rather than drifting frame-to-frame; added opt-out flags (`restore_last_frame` in `generate_videos_batch`, `anchor` & `restore` in `get_last_frame`).
- Added real LAB color + blur restoration tests in `test/batch-media.mjs` (**23 passed, 0 failed**).
- Verified (`node --check` clean on `videoServer.js`, `batch-media.mjs`; `python -m py_compile` clean on `frameRestore.py`; `test/batch-media.mjs`: **23 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **49 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; isolated `test/e2e.mjs` on port 3109: **All checks passed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Allow upscaling each video before merge

> "also allow to upscale each video before merge. the llm will tell to upscale or not."

Status: **done**.
- Refactored `upscaleVideo()` in `server/services/builtin/videoServer.js` into `assertUpscalerReady()` + `runUpscaleVideoOnce()` (without re-entering `withGpuExclusive()`) + public `upscaleVideo()`, preventing GPU-queue deadlocks when generating + upscaling inside a single GPU session.
- Added shared `BATCH_UPSCALE_PROPS` (`upscale`, `upscale_model`, `upscale_scale`, `upscale_target_height`, `upscale_steps`, `upscale_seed`, with `upscale=false` default; `upscale_before_merge` accepted as alias) to both `generate_videos_batch` (parent + per-item overrides) and `merge_videos`:
  - `generate_videos_batch`: generates all clips in one MiniMax H3 `gufo serve video` session (preserving fast `use_prev_last_frame` chaining), stops `gufo serve video` cleanly, runs SeedVR2 (`runUpscaleVideoOnce()`) sequentially on every clip with `upscale=true` while VRAM is free, merges the upscaled clips into `merged_path`, and restarts the LLM once at the end.
  - `merge_videos`: keeps fast CPU `ffmpeg` merging with zero LLM/GPU touch when `upscale=false`, and when `upscale=true` stops the LLM once, upscales every input clip via SeedVR2 sequentially into `ai_videos/`, merges them cleanly, and restarts the LLM.
- Updated `videoSystemGuide` in `server/services/chatService.js`, `describeCall()` in `server/services/builtin/policy.js`, and `formatVideoToolTitle()` in `public/app.js` (`Merge Videos`).
- Expanded `test/batch-media.mjs` (**28 passed, 0 failed**) to test `upscale=false` default (0 upscales), `generate_videos_batch` with `upscale: true` (`seedvr2-3b`, `2x`, verified `128x128` merged MP4 via `ffprobe`), and `merge_videos` with `upscale: true` (`seedvr2-7b`, `4x`).
- Verified (`node --check` clean on `videoServer.js`, `policy.js`, `chatService.js`, `public/app.js`, `batch-media.mjs`; `test/batch-media.mjs`: **28 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **49 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; isolated `test/e2e.mjs` on port 3109: **All checks passed**).
- **Requires a server restart** when the user is ready (running port-3000 & LLM servers left untouched).

### 2026-12-08 — Lossless PNG handoffs, near-lossless intermediate clips, and dark-area verification
> "Configure your pipeline or frame-extraction script to save intermediate handoff frames as lossless .png files instead of .jpg.
>
> If you extract frames via FFmpeg from generated clips, export the intermediate clips with a near-lossless setting (-crf 10 or -c:v ffv1) and only compress to standard MP4 after stitching the final sequence.
>
> Verification: Inspect the extracted .png at 200% zoom—dark areas like the black dress should show smooth gradients with no 8×8 macroblocking or edge halos."

Status: **done**.
- **Strictly lossless `.png` handoff & extracted frames (`videoServer.js`, `imageServer.js`, `frameRestore.py`)**:
  - `extractVideoFrame()` coercively saves extracted / handoff frames as lossless `.png` (`coerceLosslessPngPath` + `-c:v png -compression_level 3`, converting `.jpg`/`.jpeg`/`.webp` requests to `.png`). Updated `get_first_frame` and `get_last_frame` schemas accordingly.
  - `scaleImage()` and `cropImage()` (`imageServer.js`) default omitted intermediate `.tmp/` paths to `.png` rather than inheriting `.jpg` from source filenames.
- **Dark-area anti-blocking & anti-halo restoration (`videoServer.js`, `frameRestore.py`)**:
  - Switched FFmpeg extraction from ringing `lanczos` to `-vf deblock=filter=weak:block=8,scale=flags=bicubic+accurate_rnd+full_chroma_int+full_chroma_inp` (with bicubic fallback) and replaced `restoreExtractedFrame()`'s FFmpeg `unsharp` fallback with `deblock=filter=weak:block=8,gradfun=strength=1.2:radius=8`.
  - Upgraded `frameRestore.py` to work in `float32` CIELab (`[0,100]` L*, `[-127,127]` a*/b*), add dark/flat-region bilateral DCT deblocking (`L` `sigmaColor=3.2` weighted to shadows & smooth regions) + 4:2:0 chroma bilateral cleanup, preserve clamped Reinhard LAB color matching, clamp midtone/highlight micro-detail strictly within the `3×3` local luminance extrema `[l_min, l_max]` (no bandpass ringing or shadow boosting below `L <= 22`, preventing edge halos), and apply subtle deterministic TPDF dither before lossless PNG save.
- **Near-lossless intermediate clips (`-crf 10` / `-c:v ffv1`) & final MP4 stitch (`videoServer.js`, `chatService.js`)**:
  - Added `exportIntermediateClip()` supporting `crf10` (`-c:v libx264 -preset medium -crf 10 -pix_fmt yuv420p`) and `ffv1` (`-c:v ffv1 -level 3 -g 1 -slicecrc 1` `.mkv`), and added `intermediate_codec` (`none` | `crf10` | `ffv1`) to `generate_videos_batch` and `merge_videos` (plus `intermediate` and `crf` on `merge_videos`).
  - `mergeVideoFiles()` detects FFV1/non-H.264 intermediate inputs via `probeVideoStream()`, only skips compression via `-c copy` for uniform matching H.264/yuv420p streams when `intermediate=false`, and compresses the final stitched sequence to standard MP4 using explicit `-preset medium -crf 18 -pix_fmt yuv420p -c:a aac -b:a 192k -movflags +faststart`.
  - Updated `chatService.js` MiniMax H3 guidance to reflect lossless `.png` handoffs and `-crf 10`/`ffv1` intermediate settings before final stitch.
- **Verified**:
  - `node --check` clean on `videoServer.js`, `imageServer.js`, `chatService.js`, `test/batch-media.mjs`; `python -m py_compile server/services/builtin/frameRestore.py` clean.
  - Visual 200% zoom inspection (`clip_01` dark charcoal dress & neckline edge via live `extractVideoFrame()` into lossless `.png`) confirmed smooth dark-dress gradients (Laplacian variance dropped `10.672 -> 3.840`), zero 8×8 macroblocking, and zero edge halos.
  - `test/batch-media.mjs`: **32 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **49 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**; isolated `test/e2e.mjs` on scratch port 3108: **All checks passed**.
- **Requires a server restart** when ready (running port-3000 & LLM servers left untouched).

### 2026-12-09 — Two-step per-chat video batch queue, pose continuation, and pause controls
> "split existing video batch generation to 2 steps. add add to batch  and then process batch.  remove the existing  batch video gen tool all together.
>
> process batch will generate all the queue bacth items and then upscle of opted and then merge if opted.
> process batch will take upscale and merge parameters.
> there will also be view batch list, remove from batch, insert to batch.
>
> also add feature to select  image or video (last frame) for pose continuation image.
>
> add/insert to bacth will only add one item with a serial index number.
>
> also allow to attach last video last frame (by index number) in ref images, last frame, first frame and pose continuation images.
> each batch will be isolated for the chat.
>
> when bacth is processing allow to show terminal and also to pause the current video gen and also pause the video gen after current gen and start llm.. start llm when current video gen si done nothing paused by gufo engine level."

Status: **done**.
- **Replaced single-call `generate_videos_batch` with 2-step per-chat batch tools (`server/services/builtin/videoServer.js`, `server/db.js`, `server/routes/conversations.js`, `server/services/builtin/policy.js`, `server/services/chatService.js`)**:
  - Removed `minimax_video__generate_videos_batch` completely.
  - Added SQLite table `video_batch_items` isolated per chat (`scope_key = conv:<conversationId>`, with `dir:<workdir>` fallback outside turns) and cleaned up on conversation delete.
  - Added 5 tools:
    - `add_to_video_batch`: adds ONE item at the next 1-based serial index `#1..#N` (rejects `items` arrays).
    - `insert_to_video_batch`: inserts ONE item at 1-based `index` (`1..N+1`), shifting subsequent items.
    - `view_video_batch` (`readOnly`): lists all queued/completed items for this chat in serial order.
    - `remove_from_video_batch`: removes by 1-based `index`, `completed_only`, or `all`, renumbering sequentially `#1..#N`.
    - `process_video_batch`: runs pending items sequentially on ONE `gufo` session, then SeedVR2 upscales if `upscale: true`, then merges if `merge !== false` (`upscale`, `upscale_model`, `upscale_scale`, `upscale_target_height`, `upscale_steps`, `upscale_seed`, `merge`, `merged_path`, `intermediate_codec`, `reencode`, `crf`, plus optional batch defaults). Skips already-`done` items by default so paused batches resume cleanly.
- **Pose continuation image & batch index last-frame references (`videoServer.js`)**:
  - Added `pose_continuation_image` (aliases `pose_image`, `pose_continuation`) on `generate_video`, `edit_video`, `add_to_video_batch`, and `insert_to_video_batch`, accepting an image path, a video file path (auto-extracts lossless `.png` last frame), or a 1-based earlier batch serial index (`1`, `"#1"`, `"$ITEM_1_LAST_FRAME"`, `"$PREV_LAST_FRAME"`, `"$<id>_LAST_FRAME"`).
  - Enabled attaching an earlier clip's last frame by 1-based serial index (or video path) in `reference_images`, `first_frame`, `last_frame`, and `pose_continuation_image` (`use_prev_last_frame` / `use_prev_pose_continuation` also supported).
- **Live Terminal & Pause Controls (`videoServer.js`, `gpuMedia.js`, `server/routes/chat.js`, `public/index.html`, `public/app.js`, `public/styles.css`)**:
  - Added `POST /api/chat/video-batch/pause` (`mode: 'now' | 'after_current' | 'resume'`) and `GET /api/chat/:id/video-batch`, both scoped by authenticated conversation ownership.
  - `Pause current` (`mode: 'now'`): cancels only the active gufo job immediately, reverts that item to `pending` (keeping the queue intact), stops gufo, and restarts the LLM server.
  - `Pause after current` (`mode: 'after_current'`): does NOT pause or interrupt gufo at engine level; lets the current clip finish and save cleanly as `done`, then stops gufo, leaves remaining items `pending`, and restarts the LLM server.
  - Added `📺 Terminal`, `⏸ Pause now`, and `⏭ Pause after` controls on both the active tool chip and `#dlg-video-progress` live terminal dialog.
- **Verified**:
  - `node --check` clean on `db.js`, `chat.js`, `conversations.js`, `chatService.js`, `gpuMedia.js`, `policy.js`, `videoServer.js`, `public/app.js`, `test/batch-media.mjs`.
  - `test/batch-media.mjs`: **39 passed, 0 failed** (old tool removal, all 5 queue tools, 1-item enforcement, insert/remove renumbering, per-chat isolation, pose continuation from image/video/index, index refs in all 4 fields, upscale+merge, FFV1/CRF10 intermediates, `Pause after current` with zero gufo `DELETE` calls + resume, and `Pause current` with immediate cancel + queue retention).
  - `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **49 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**; isolated `test/e2e.mjs` on port `3112` (+ REST checks): **All checks passed**.
  - Headless Chrome UI screenshot verified `#dlg-video-progress` modal (`Process Video Batch`, live terminal logs, `⏭ Pause after current`, `⏸ Pause current`, `Cancel generation`).
- **Requires a server restart** when ready (running port-3000 & LLM servers left untouched).

### 2026-12-09 — Fix left panel UI/UX and add CPU/RAM/GPU/VRAM usage
> "fix the left panel UI UX and add cpu/ram/gpu/gpu memory usage."

Status: **done**.
- **Live CPU / RAM / GPU / GPU Memory (VRAM) Telemetry (`server/services/systemMetrics.js`, `server/services/gpuTelemetry.py`, `server/routes/settings.js`, `server/index.js`)**:
  - Added `GET /api/settings/system-metrics` returning live CPU %, thread count/model (`os.cpus()` tick delta), RAM used/total/% (`os.totalmem()` / `os.freemem()`), and GPU utilization % + VRAM used/total/% (via `nvidia-smi` on NVIDIA systems, or a persistent zero-dependency Python `ctypes` DXGI + Windows PDH helper `gpuTelemetry.py` on Windows for AMD Radeon / Intel / NVIDIA — ~13 ms per sample, 1.5 s cache, auto-stops after 45 s idle, cleaned up on shutdown via `stopSystemMetrics()`).
- **Left Panel (`#sidebar`) UI/UX Redesign (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Upgraded sidebar width to `276px` (`#sidebar.collapsed { margin-left: -276px; }`), unified top brand/new-chat/search spacing, added leading search icon and one-click clear button (`#btn-clear-search`) plus helpful `"No chats match …"` empty state with Clear Search button.
  - Replaced absolute-positioned pin/delete buttons with a flex layout (`.conv-main` + `.conv-actions`) so action icons never overlap chat titles or folder labels; added `Pinned` / `Recent` section headers with counts, active-chat left accent bar, clean folder subtitles, and touch-device visibility (`@media (hover: none)`).
  - Added compact, collapsible **System** hardware usage card (`#sys-metrics`, persisted in `localStorage['risrigpt_sys_collapsed']`) displaying live 2×2 meters for **CPU**, **RAM**, **GPU** (with detected GPU short name badge), and **VRAM**, with tabular numerals, color-coded thresholds (`<70%`, `70–89%` amber, `>=90%` red), and automatic pause when the tab is hidden or sidebar is collapsed.
  - Upgraded footer into a clean status bar (`● status` + `📺 Logs` pill) and a side-by-side 2-button bar (`⚙ Settings` | `🔄 Restart`).
- **Verified**:
  - `node --check` clean on `systemMetrics.js`, `settings.js`, `index.js`, `public/app.js`; `python -m py_compile server/services/gpuTelemetry.py` clean.
  - Live telemetry check on `AMD Radeon(TM) 8060S Graphics` (32 threads, 31.65 GB RAM, 96.0 GB VRAM): ~13 ms warm sample latency.
  - Headless Chrome screenshots verified dark 1400×900, light 1400×900, and mobile 390×844 drawer (`overflowX: false`, live `CPU` / `RAM` / `GPU` / `VRAM` bars populated cleanly, `PINNED` / `RECENT` sections aligned with zero overlap).
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/auth.mjs`: **38 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**; isolated `test/e2e.mjs` on port `3118`: **All checks passed**.
- **Requires a server restart** when ready (running port-3000 & LLM servers left untouched).

### 2026-12-09 — Fix chat UI/UX, fix (+) menu UI/UX, and allow attaching files from server
> "fix the chat ui ux. the feels clunky. 
> also fix the (+) ui ux. allow to attach file from server as well."

Status: **done**.
- **Attach files from server (`server/routes/files.js`, `public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `POST /api/conversations/:id/fs/attach-server` (`{ path }`) preserving the security model: admins can browse the server disk (`/api/fs/browse`) and attach any readable file (automatically copied into `uploaded/` for images or workspace root for other files with collision-safe suffixes if outside the chat folder, or attached in-place if already inside); non-admins browse only their own chat workspace (`/api/conversations/:id/fs`) and cannot escape policy (`403`), and cross-user requests are rejected (`404`). Returns `{ entry, kind, mime, data_base64, source_path, copied }` (with `data_base64` populated for images `<= 12 MB` so vision models and image tools work immediately).
  - Added `#dlg-server-file` Server File Picker modal with path bar, `Go` / `Up` / `Chat folder` / `Home` quick jumps, Windows drive pills, live filename filter, multi-select checkboxes + double-click instant attach, and `Attach (N)` confirmation.
  - Updated `renderAttachments()` to show framed image thumbnails, video/file icons, size, and a `SERVER` badge, and updated `uploadAttachments()` so already-staged server files aren't re-uploaded.
- **Redesigned `(+)` Popover (`#plus-menu`)**:
  - Reordered sections so **Attach** (`Upload from device`, `Attach from server`, `Attach image by URL`) sits first with icon badges and subtitles, followed by **Chat settings** and a compact 2-column MCP server switch grid (`SETUP_MENU_ORDER` updated while preserving single-DOM-node `SETUP_INLINE_SECTIONS` movement).
  - Compact `312px` width on blank chats (`data-split="1"`), `440px` full width on active chats, smooth pop animation, and `+` button accent tint + 45° rotation when open.
- **Chat Area & Blank-Chat UI/UX Polish (`public/styles.css`)**:
  - Polished `#chat-header` (full-width bottom divider, cohesive pill `.header-btn` / `.ai-title-btn`, crisp title focus).
  - Tightened `.empty-setup-body` (sleek 38×22 switches, 36px desktop / 44px touch rows, full-width responsive 3-column `#pm-mcp-builtin` grid so zero built-in server names truncate).
  - Refined transcript `.msg-head` (subtle `0.62` resting opacity, `1` on hover) and right-aligned `.msg.user .bubble` (`16px 16px 4px 16px` radius + subtle border).
  - Upgraded `#composer` to an elevated docked card with crisp focus ring and moved `.toast` to `top: 64px` so notifications never cover attachment chips or the composer.
- **Verified**:
  - `node --check` clean on `server/routes/files.js`, `public/app.js`, `test/auth.mjs`.
  - `test/auth.mjs`: **41 passed, 0 failed** (including 3 new `/attach-server` authorization checks: non-admin `403` outside workspace, cross-user `404`, admin `200` with workspace copy).
  - `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**; isolated `test/e2e.mjs` on port `3127`: **All checks passed**.
  - Headless Chrome screenshots verified blank chat + `(+)` (dark), active chat + `(+)` (dark & light), Server File Picker multi-select modal, attached server file chips with thumbnail + `SERVER` badge, and mobile `390×844` responsive popover.
- **Requires a server restart** when ready (server-side `server/routes/files.js` changed; running port-3000 & LLM servers left untouched).

### 2026-12-09 — Remember open chat on refresh and speed up loading conversations/messages
> "of page refresh it does remeber the current open chat.
> on opening a chat it takes a long time to load the messages and coversations"

Status: **done**.
- **Remember active chat across page refresh (`public/app.js`)**:
  - Persists the open chat ID in per-user `localStorage` (`risrigpt_last_conv_id:<userId>`) and syncs URL hash (`#chat=<id>` via `history.replaceState`) on `openConversation()`, clears on delete/logout, and handles `hashchange`.
  - On `afterLogin()`, restores `#chat=<id>` first, then saved `localStorage` ID (if present in `state.conversations`), falling back to `conversations[0].id`. Pre-fetches the saved chat's initial turns **in parallel** with `loadSettings`, `loadPrompts`, `loadConversations`, and `loadMcp` to eliminate cold-refresh waterfall latency.
- **Root-cause speedups for conversations & large chats (`server/db.js`, `server/routes/conversations.js`, `server/services/context.js`, `server/services/fileChanges.js`, `server/index.js`, `server/routes/settings.js`, `public/app.js`, `public/styles.css`)**:
  - **Offloaded inline base64 images**: In `data/app.db` (104.78 MB), 44.3 MB was base64 `data:` images inside `messages.image_url` (up to 14.25 MB in a single chat). `GET /api/conversations/:id` and `GET /api/conversations/:id/messages` now use SQL `CASE WHEN image_url LIKE 'data:%' THEN '__inline__' ELSE image_url END` so SQLite never reads multi-MB base64 overflow pages into JSON, rewriting them to `/api/conversations/:id/messages/:messageId/image` (ownership-checked, `Cache-Control: private, max-age=31536000, immutable`). `currentPromptTokens()` in `context.js` similarly checks `(image_url IS NOT NULL AND image_url != '') AS has_image` instead of reading raw base64 blobs.
  - **Server-side recent-turn pagination & bundled file changes**: `GET /api/conversations/:id?limit_turns=4&include_changes=1` fetches only the latest turns using indexed queries (`idx_messages_conv_role_id`, `idx_conversations_user_order`) and bundles lightweight `file_changes` in one request (eliminating the sequential `/fs/changes` waterfall). Added `GET /api/conversations/:id/messages?before_id=...&limit_turns=...` (or `all=1`) for on-demand `"Load earlier"` / `"Load all"`. Backwards-compatible when `limit_turns` is omitted.
  - **Faster sidebar list & gzip compression**: Rewrote `GET /api/conversations` with a single `LEFT JOIN system_prompts` (eliminating N+1 queries and omitting bulky `c.summary`), added zero-dependency `zlib.gzip` response compression for JSON > 1 KB in `server/index.js`, and lowered passive `/api/settings/health` timeout to 3 s so an unreachable AI server doesn't tie up a browser connection slot for 15 s.
  - **Client render optimizations**: Eliminated O(N²) loops in `renderMessages()` via single-pass `buildRenderIndex()` (`toolResultByCallId`, `lastAssistantId`, `lastAssistantInTurnIds`, `priorUserByAssistantId`, `fileChangesByMsgId`), cancelled superseded fetches with `AbortController`, replaced double full-sidebar rebuilds with O(1) `highlightActiveConv()`, and showed a lightweight `.chat-loading` spinner instead of flashing/tearing down the blank-chat inline setup panel on every chat switch.
- **Verified**:
  - `node --check` clean on `server/db.js`, `server/index.js`, `server/routes/conversations.js`, `server/routes/settings.js`, `server/services/context.js`, `server/services/fileChanges.js`, `public/app.js`.
  - Real 104.78 MB DB copy benchmark + Headless Chrome UI test:
    - `GET /api/conversations` (62 chats): **8.3 ms**, **7.2 KB** gzip.
    - Chat 203 (previously **14.25 MB** JSON): **15.9 ms** API, **27.3 KB** gzip (**534× smaller**), **56 ms** UI open; binary image endpoint returns `200` with `immutable` caching.
    - Chat 151 (2,181 messages, previously **3.22 MB** JSON): **16.3 ms** API, **209.7 KB** gzip, **65 ms** UI open; `"Load +4 turns"` fetched 446 earlier messages cleanly (`263 -> 709`).
    - Page reload (`location.reload()`) and bare `/` visit both restored chat `151` (`#chat=151`) automatically.
  - `test/auth.mjs`: **44 passed, 0 failed** (including 3 new checks for paginated messages & cached image cross-user `404` isolation); `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**; isolated `test/e2e.mjs` on port `3126`: **All checks passed**.
- **Requires a server restart** when ready (server-side changes; running port-3000 & LLM servers left untouched).

### 2026-12-09 — Auto-start LLM or confirm closing running gufo process on new message
> "on new message if any gufo process is not running, then  start llm server.  if any gufo process i running but not llm, then show a dialog to user that llm is not runing, do you want to close the running process and start llm."

Status: **done**.
- **Gufo process inspection & LLM auto-start coordinator (`server/services/builtin/gpuMedia.js`)**:
  - Added `isLocalUrl()`, `isLlmEndpointReady()` (parallel `/ready` + `/models` probe for fast-fail on closed local ports), `classifyGufoCommand()` (quote-aware positional subcommand tokenizer that distinguishes `llm`, `image`, `video`, `upscale` (SeedVR2), and `bench` without being fooled by `"llm"` inside model paths), `listGufoProcesses()` (Windows `Win32_Process`), `inspectGufoLlmState()`, and deduplicated `ensureLlmReady({ forceKillOthers, signal })`.
  - When LLM is already up (or remote/unmanaged), fast-paths in ~2 ms without spawning PowerShell.
  - When no `gufo` process is running, starts `resolveLlmStartCmd()` (`llm_model_script` / `C:\AI\gufo-build-start.cmd`) and waits until `/ready` or `/models` answers 200.
  - When an LLM `gufo` process is already booting, waits for readiness without spawning a duplicate.
  - When a non-LLM `gufo` process (video/image/upscaler/bench) is running, refuses to kill it unless `forceKillOthers: true` is confirmed.
- **API routes (`server/routes/chat.js`)**:
  - Added `GET /api/chat/llm-preflight` (scrubs full command lines for non-admins) and `POST /api/chat/ensure-llm` (`{ force_kill_others }`, returns `409 other_gufo_running` when unconfirmed, enforces admin gate `403` before starting/killing host processes, aborts wait cleanly if client disconnects).
- **UI dialog & pre-send flow (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `#dlg-gufo-conflict` modal and `ensureLlmBeforeSend()` wired into both `sendMessage()` (before creating a chat or clearing the composer draft) and `continueReply()`.
  - If no `gufo` process is running, auto-starts the LLM server with a live progress dialog (`📺 View LLM Logs` + `Cancel`) and sends the message automatically once ready.
  - If a non-LLM `gufo` process is running, opens the confirmation dialog listing the running process(es) + PID and asks whether to close the running process and start the LLM server. **Cancel** preserves the typed message and leaves the process running; **Close process & start LLM** closes the running process, starts the LLM server, and sends the message once ready.
- **Verified**:
  - `node --check` clean on `gpuMedia.js`, `chat.js`, `public/app.js`, `test/llm-preflight.mjs`.
  - New `test/llm-preflight.mjs`: **17 passed, 0 failed** (command classification for all 5 modes, `none_running` -> real `.cmd` auto-start & readiness wait, `ready` fast-path, real dummy `gufo` video process detection -> `409` guard -> Headless Chrome UI conflict dialog screenshot, Cancel preserving draft & process, and Confirm killing dummy process, starting mock LLM, and completing the chat turn).
  - `test/auth.mjs`: **44 passed, 0 failed**; `test/builtin-tools.mjs`: **59 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**; isolated `test/e2e.mjs`: **All checks passed**.
- **Requires a server restart** when ready (server-side changes; running port-3000 & LLM servers left untouched).

### 2026-12-09 — Fix duplicate last thinking block in chat conversation
> "In chat conversation the last thinking block is displaying twice."

Status: **done**.
- **Root cause (`server/services/chatService.js`)**:
  - `lastRoundReasoning` was assigned after each round (`line 700`) and persisted onto tool-calling assistant rows (`lines 755 & 774`), but was never cleared afterwards or at the start of the next round. Whenever the following round stopped, errored, or ended without new reasoning, the trailing assistant row fell back to `partialThink || lastRoundReasoning` and saved an identical second copy of the previous round's thinking block (confirmed 25 times in `data/app.db`). Additionally, an aborted trailing round with no new content/reasoning still created an empty phantom assistant row whenever earlier rounds had populated `producedFiles`.
  - **Fix**: Reset `lastRoundReasoning = ''` at the top of every round and immediately after persisting each tool-call assistant row; only insert the trailing assistant row when the final round actually produced content, segments, reasoning, or a persisted error (`hasFinalOutput`).
- **Client defensive dedupe for existing chats (`public/app.js`)**:
  - `buildRenderIndex()` now detects adjacent assistant rows within the same user turn that carry identical persisted `reasoning` (`duplicateReasoningIds`) and suppresses the duplicate `<details class="thinking">` block in `renderMessage()` / `renderSegments()` so already-persisted legacy chats also render cleanly once.
  - Also updated `reloadConversation()` to request `?limit_turns=...&include_changes=1` so post-turn reload matches `openConversation()` speed.
- **Verified**:
  - `node --check` clean on `server/services/chatService.js` and `public/app.js`.
  - Focused repro test verified: (1) Round 1 thinking + tool call followed by Round 2 upstream 500 error now stores `reasoning: null` on the error row instead of duplicating Round 1's thinking; (2) Headless Chrome opening a legacy chat with two identical persisted thinking rows renders exactly 1 `<details class="thinking">` block while preserving the error box.
  - All 4 suites passed: `test/auth.mjs` (**44 passed, 0 failed**), `test/builtin-tools.mjs` (**59 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), and isolated `test/e2e.mjs` (**All checks passed**).
- **Requires a server restart** when ready (server-side `chatService.js` changed; running port-3000 & LLM servers left untouched).

### 2026-12-09 — Persistent LLM memory with separate manual and auto stores
> "allow the llm to remember this i say in chat to remember. also allow me to clear its memory. It can also automatically remember. seperate store for auto and manual memeory."

Status: **done**.
- **Separate SQLite memory stores (`server/db.js`, `server/services/memory.js`)**:
  - Added two completely separate per-user SQLite tables: `manual_memories` (explicitly requested by the user in chat or added manually in UI) and `auto_memories` (automatically learned across chats), each with `(user_id, id)` and `(user_id, key)` indexes and `ON DELETE CASCADE`.
  - `server/services/memory.js` provides full per-user CRUD, automatic deduplication by normalized `key` or case-insensitive content within each store, `promoteAutoToManual()`, per-user `auto_memory_enabled` toggle (`settings` key `memory_auto_enabled:<userId>`, on by default), selective clearing (`manual`, `auto`, or `all`), and KV-cache-friendly `buildMemorySystemBlock()` (`id ASC` ordering, separate **Manual Memory** and **Auto Memory** sections).
- **Built-in `memory` MCP server & chat integration (`server/services/builtin/memoryServer.js`, `server/services/builtin/index.js`, `server/services/builtin/policy.js`, `server/services/chatService.js`)**:
  - Registered built-in `memory` MCP server exposing 4 tools: `memory__save_memory` (`store: "manual" | "auto"`), `memory__list_memories`, `memory__forget_memory`, and `memory__clear_memories` (destructive — prompts for confirmation in `ask` mode, with `describeCall` summaries).
  - Emits live `memory_updated` SSE events on changes so the UI badge and modal update immediately.
  - `chatService.js` injects the user's Manual + Auto memories and memory tool instructions into the system prompt across chats, and respects per-chat MCP disabling (`mcp_disabled: ['memory']`) to skip both tools and prompt injection for isolated chats.
- **REST API (`server/routes/memories.js`, `server/index.js`)**:
  - Mounted `/api/memories` behind `requireAuth`, strictly scoped to `req.user.id`: `GET /`, `POST /`, `PATCH /:store/:id`, `DELETE /:store/:id`, `DELETE /?store=manual|auto|all`, `POST /auto/:id/promote`, and `PUT /settings` (`{ auto_enabled }`).
- **Memory Manager UI (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added **🧠 Memory** header button (`#btn-header-memory`) with live total badge (`#memory-badge`) opening `#dlg-memory`.
  - Features separate **📌 Manual** and **✨ Auto** tabs with individual counts, an **Auto-remember** switch, search filter, quick-add manual memory form, inline edit/delete per card, **📌 Pin** (promote auto → manual), and separate **🗑 Clear Manual**, **🗑 Clear Auto**, and **🗑 Clear All** controls.
- **Verified**:
  - `node --check` clean on all 9 modified/added JS files.
  - New `test/memory.mjs`: **23 passed, 0 failed** (built-in `memory` server with 4 tools, chat E2E saving manual & auto memories into separate stores, injection into subsequent chats, per-chat disable isolation, key dedupe, auto-remember toggle, promote auto → manual, selective clear auto vs clear all, multi-user `alice`/`bob` auth isolation, and Headless Chrome UI checks + dark/light screenshots of both Manual and Auto tabs).
  - Regression suites: `test/auth.mjs` (**44 passed, 0 failed**), `test/builtin-tools.mjs` (**59 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), isolated `test/e2e.mjs` (**All checks passed**).
- **Requires a server restart** when ready (server-side changes; running port-3000 & LLM servers left untouched).

### 2026-12-09 — Fix message streaming issues and open file-chips videos in dialog window
> "some the messages do not stream properly
> allow file-chips click to open the video in dialog window."

Status: **done**.
- **Message streaming fixes (`server/sse.js`, `server/services/openai.js`, `server/services/runManager.js`, `server/services/chatService.js`, `server/routes/chat.js`, `public/app.js`)**:
  - **Upstream stream parsing (`openai.js`)**: Switched `consumeChatStream()` to line-by-line `/\r?\n/` SSE parsing (so single-`\n`-delimited `data:` streams emit every token immediately instead of stalling until `\n\n`), added EOF `decoder.decode()` + remaining-buffer flush so final chunks/`[DONE]` without trailing newlines are never dropped, added `delta.thinking` support alongside `reasoning_content`/`reasoning`, and added a non-SSE plain JSON fallback when an upstream ignores `stream: true`.
  - **Server SSE transport & resync resilience (`sse.js`, `runManager.js`, `chatService.js`, `routes/chat.js`)**: Disabled TCP Nagle (`res.socket?.setNoDelay?.(true)`) in `sseInit()` for immediate token flushing, added 15s SSE `: ping` keepalives while subscribers are attached, raised `MAX_EVENTS` to `100000`, tracked `completedRoundSeq`/`completedRoundMsgId` via `markRoundPersisted()` so fresh attaches after a DB load skip already-persisted tool rounds (`since_msg_id`), fixed the infinite `resync` loop (`resync` closes cleanly and passes `next_from`; client reconnects with `resynced=1`), and returned `user_message` from `POST /api/chat` so the UI attaches to `/api/chat/stream` immediately without blocking on a redundant `/conversations/:id` fetch.
  - **Client SSE lifecycle & rendering (`public/app.js`)**: Registered all missing `EventSource` listeners handled by `handleRunEvent` (`task_plan`, `subagent_start`, `subagent_thought`, `subagent_tool_call`, `subagent_tool_result`, `subagent_done`, `steer_applied`, `steer_queued`, `task_started`, `task_finished`, `task_killed`); deduplicated replayed event IDs (`id <= r.lastEventId`) with safe `JSON.parse`; preserved active `run.node` inside `renderMessages()` so mid-stream re-renders never detach the live streaming bubble; batched `delta` markdown repaints via `requestAnimationFrame` (`queueTextRender()`, flushed synchronously on `sealText()`/`finishRun()`); marked `setRunningBadge(convId, true)` immediately on send/continue; and fixed `reloadAndReattach()` to never abort on stale `runningIds`.
- **Click `.file-chips` video to open in dialog window (`public/index.html`, `public/styles.css`, `public/app.js`, `server/routes/files.js`)**:
  - Added `<dialog id="dlg-video-player" class="modal video-player-modal">` with filename header, multi-video `1 / N` counter, file size, `⬇ Save` link, `✕` close button, dark theater stage fitting both 16:9 and 9:16 vertical videos cleanly, and `‹`/`›` prev/next navigation (plus `ArrowLeft`/`ArrowRight` keyboard support).
  - Updated `videoChip()` (and `applyUpscaled()` + `VIDEO_EXT_RE` / `VIDEO_MIME` for `.mp4`/`.m4v`/`.webm`/`.mov`/`.mkv`) with `⛶ Open` button and delegated `.file-chips .file-chip-video` click handling: clicking the chip card, filename, size, `⛶ Open` button, or inline `<video>` picture area (above the native control bar) pauses the inline player, syncs `currentTime`, and opens `#dlg-video-player` while leaving `⬇ save` and `⬆ 3b`/`⬆ 7b` upscale buttons untouched. Closing the dialog pauses and unloads the video cleanly; `Esc` closes the dialog without aborting active streaming.
- **Verified**:
  - `node --check` clean on `server/sse.js`, `server/services/openai.js`, `server/services/runManager.js`, `server/services/chatService.js`, `server/routes/chat.js`, `server/routes/files.js`, `public/app.js`.
  - Automated test suites: `test/auth.mjs` (**44 passed, 0 failed**), `test/builtin-tools.mjs` (**59 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), and isolated `test/e2e.mjs` on scratch port `3133` (**All checks passed**).
  - Dedicated streaming + Headless Chrome UI test (`verify_streaming_and_video.mjs`): **16 passed, 0 failed** (single-newline SSE + EOF flush + non-SSE JSON fallback, live streaming surviving mid-stream `renderMessages()`, clicking `.file-chip-name` / inline `<video>` opening `#dlg-video-player` with playable 16:9 & 9:16 MP4s, `1 / 2` -> `2 / 2` navigation, close stopping playback, `⬇ save` not hijacked), with inspected dark 1400×900, light 1400×900, and mobile 390×844 screenshots (`overflowX: false`).
- **Requires a server restart + page reload** when ready (server-side & client-side changes; running port-3000 & LLM servers left untouched).

### 2026-12-09 — Prevent already-answered question dialog from reappearing on chat switch
> "If a question is asked and i answered already. But if i got to another chat and come back the question pops up again"

Status: **done**.
- **Root cause**:
  - `runManager.js` buffered `question_prompt` and `question_resolved` events in `run.events` and replayed them from event 0 whenever the user switched away and returned to a running (or recently finished) chat.
  - On the client (`public/app.js`), `handleRunEvent` opened `#dlg-question` on the replayed `question_prompt`, and then crashed with `ReferenceError: removeQuestionPrompt is not defined` on `question_resolved` — leaving the already-answered question modal stuck open on screen.
- **Fix (`server/services/questions.js`, `server/services/runManager.js`, `public/app.js`)**:
  - Exported `isQuestionPending(id)` in `questions.js` and updated `runManager.js`'s `subscribe()` replay loop to skip any `question_prompt` whose question is no longer pending.
  - Replaced the broken `removeQuestionPrompt(...)` call in `handleRunEvent()` with a shared `handleQuestionResolved(d)` helper (used by both `/api/chat/stream` and `/api/questions/stream`), skipped replayed `question_prompt` events in `handleRunEvent()` (`!isReplay(r)` since `openConversation()` already queries `/api/questions/pending`), made `openQuestionDialog()` idempotent for the same question ID, called `clearQuestionPrompts()` on chat switch in `openConversation()`, and guarded `loadPendingQuestions()` against stale responses after switching chats.
- **Verified**:
  - `node --check` clean on `server/services/questions.js`, `server/services/runManager.js`, `public/app.js`.
  - `test/ask-question.mjs`: **16 passed, 0 failed**.
  - Headless Chrome chat-switch repro (`verify_question_switch.mjs`): **7 passed, 0 failed** (switching away closes an unanswered prompt, returning reopens an unanswered prompt, raw SSE replay omits resolved `question_prompt`, and switching away & back after answering — both while still streaming and after completion — never reopens `#dlg-question`).
  - Core suites: `test/auth.mjs` (**44 passed, 0 failed**), `test/builtin-tools.mjs` (**59 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), isolated `test/e2e.mjs` (**All checks passed**).
- **Requires a server restart + page reload** when ready (server-side & client-side changes; running port-3000 & LLM servers left untouched).

### 2026-12-09 — Animate browser tab title when anything is in progress
> "why anything is in progree, also show progress animation in browser tab title."

Status: **done**.
- **Animated browser tab title (`public/app.js`)**:
  - Added a centralized Braille spinner animator (`TAB_SPINNER_FRAMES`, 220 ms interval while active, automatically cleared with zero background CPU when idle) driven by `updateAppBusy()` and `beginTabOp(label)` / `endTabOp(token)`.
  - Reflects **any** in-progress activity with live context:
    - Active video/image/upscale media jobs (`videoJobs`): shows live percentage (`⠋ 42% · RiSriGPT`) or mode (`Video` / `Image` / `Upscaling`).
    - Explicit long-running ops: `Starting LLM` / `Switching LLM`, `Restarting AI`, `Compacting`, `Upscaling`, `Uploading`, `Attaching`.
    - Active chat streaming / background chat generations (`state.streaming`, `runningIds`): shows live phase (`Thinking`, `Tool`, `N chats`, or `Generating`).
    - Active background tasks (`runningTasksCount`): shows `N tasks`.
  - When idle, stops the timer and restores the clean title (`<Chat title> · RiSriGPT`, or `RiSriGPT`).
- **Verified**:
  - `node --check public/app.js` clean.
  - Headless Chrome verification (`verify_tab_title.mjs`): confirmed real multi-frame spinner animation across live streaming phases (`⠋ Generating` → `⠙ Thinking` → `⠼ Generating`), clean timer stop & idle restore (`Tab Progress Test · RiSriGPT`, `timerActive: false`), media job percentage animation (`⠋ 42%` → `⠙ 42%`), and busy-op lifecycle (`⠋ Compacting` → idle).
- **Static-only change** — just reload the browser page (no server restart needed for this change alone).

### 2026-12-09 — Ensure persistent memory works across all conversations
> "the memory should be across convervation."

Status: **done**.
- Confirmed both `manual_memories` and `auto_memories` are scoped account-wide by `user_id` (never filtered by `conversation_id`), so memories saved in any chat are automatically injected into every other existing and new conversation.
- Extended cross-conversation memory to sub-agents as well (`server/services/subagentService.js` now injects `buildMemorySystemBlock(conversation.user_id, { hasMemoryTools: false })` unless `memory` is disabled for that chat).
- Clarified the prompt header (`[Persistent Memory — Shared Across All Conversations]` in `server/services/memory.js`) and added an **Across all chats** badge in `#dlg-memory` (`public/index.html`, `public/styles.css`).
- **Verified**: `node --check` clean on `memory.js` and `subagentService.js`; `test/memory.mjs`: **23 passed, 0 failed** (including saving memories in Chat 1 and confirming injection into brand-new Chat 2 & Chat 3).
- **Requires a server restart + page reload** when ready (server-side & client-side changes; running port-3000 & LLM servers left untouched).

### 2026-12-09 — Visual memory for images, faces, and objects
> "allow to remember images, faces, objects and find them or use them later."

Status: **done**.
- **Schema & account-wide media vault (`server/db.js`, `server/services/memory.js`)**:
  - Extended both `manual_memories` and `auto_memories` with `kind` (`'text' | 'image' | 'face' | 'object'`), `tags` (JSON array), `image_path`, and `image_mime` (with forward-compatible `ALTER TABLE` migrations).
  - Visual memories persist a durable copy of each image into `<dirname(DB_PATH)>/memory_media/<userId>/...` so remembered faces, objects, and images survive across all conversations even if the original chat workspace is deleted or another chat runs in restricted sandbox mode. Deleting or clearing memories automatically removes unreferenced vault files on disk; promoting an auto visual memory to manual preserves the image.
  - Added multi-token ranked search (`findVisualMemories`) and workspace staging (`stageVisualMemoryToDir` → `<chatWorkdir>/memory_refs/mem-<store>-<id>-<slug>.<ext>`), plus visual index entries (`[FACE IMAGE]` / `[OBJECT IMAGE]` / `[IMAGE IMAGE]`) in `buildMemorySystemBlock()`.
- **Built-in `memory` MCP tools & vision feedback (`server/services/builtin/memoryServer.js`, `server/services/builtin/policy.js`, `server/services/chatService.js`)**:
  - Added 3 visual tools (7 total on `memory`):
    - `memory__remember_visual`: remembers a face, object, or image from a workspace `image_path` or `"latest"` (auto-detects the most recently attached or generated image in the active chat) into the `manual` or `auto` store.
    - `memory__find_visual_memories`: searches remembered faces, objects, and images across all chats by keywords, tags, kind, or store.
    - `memory__use_visual_memory`: stages a remembered visual (by `id` or `query`) into `<chatWorkdir>/memory_refs/...` so it can be passed straight to `qwen_image` or `minimax_video`, and hooked into `extractToolImage()` in `chatService.js` so the multimodal LLM also sees the recalled image directly in its vision context.
- **REST API (`server/routes/memories.js`)**:
  - Extended `GET /api/memories` (`?kind=`) and `POST /api/memories` (accepts `image_data_url`, `image_base64`, or policy-checked `conversation_id` + `image_path`), and added `GET /api/memories/:store/:id/image` (per-user immutable binary serving), `POST /api/memories/:store/:id/attach` (stages into active chat and returns attachment + vision base64), and `GET /api/memories/visuals/search`.
- **Memory Manager & chat image UI (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added kind filter pills (`All`, `💬 Text`, `👤 Faces`, `📦 Objects`, `🖼 Images`), `🖼 + Image` upload staging tray (with Face/Object/Image selector, name, and tags), visual memory cards with clickable thumbnails, color-coded `👤 FACE` / `📦 OBJECT` / `🖼 IMAGE` badges, `#tag` pills, **`📎 Use in chat`** button (stages & attaches directly to composer), inline editing of description/tags/kind, and a 1-click **`🧠`** remember button on generated/chat image chips.
- **Verified**:
  - `node --check` clean on all 7 modified JS files.
  - `test/memory.mjs`: **25 passed, 0 failed** (7-tool `memory` MCP server, remembering attached face via `"latest"` and workspace object into separate manual/auto stores, vault surviving original file deletion, cross-chat recall & staging into a separate restricted workspace `memory_refs/` + multimodal vision feedback, promote preserving image, clear-all disk cleanup, multi-user `alice`/`bob` `404` isolation on `/image` & `/attach`, and Headless Chrome UI tests + inspected dark screenshots for thumbnails, Faces filter, and `📎 Use in chat`).
  - Core suites: `test/auth.mjs` (**44 passed, 0 failed**), `test/builtin-tools.mjs` (**59 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), isolated `test/e2e.mjs` (**All checks passed**).
- **Requires a server restart + page reload** when ready (server-side & client-side changes; running port-3000 & LLM servers left untouched).

### 2026-12-09 — Tiles view with image thumbnails and List view toggle in Server File Picker
> "when attach image from server show in tiles view and swtich to list view."

Status: **done**.
- **Backend thumbnail endpoint (`server/routes/files.js`)**:
  - Added admin-only `GET /api/fs/thumb?path=...` on `fsRouter` (mounted behind `requireAdmin`), validating that the target exists, is an image (`IMAGE_MIME`), and is `<= 25 MB`, serving the image bytes with `Content-Type` and `Cache-Control: private, max-age=300`.
  - Non-admin users safely load thumbnails through the existing policy-enforced `GET /api/conversations/:id/fs/raw?path=...&inline=1`.
- **Tiles & List view UI (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added a segmented **`⊞ Tiles` | `☰ List`** switcher (`#btn-sf-view-tiles` / `#btn-sf-view-list`) next to the search filter inside `#dlg-server-file`, defaulting to **Tiles** view and persisting the user's choice in `localStorage['risrigpt_sf_view']`.
  - Widened `.server-file-modal` to `min(860px, 95vw)` and styled `.sf-list.is-tiles` as a responsive thumbnail grid (`repeat(auto-fill, minmax(144px, 1fr))`) with 4:3 `object-fit: cover` image previews, top-left selection checkboxes, highlighted `.is-selected` borders, and distinct folder/file tile cards.
  - List view renders compact rows with 22×22 inline image mini-thumbnails (`.sf-row-thumb`).
  - Switching between Tiles and List preserves the current multi-selection (`serverFilePicker.selected`), and toggling selection updates `.is-selected` / `chk.checked` in place without re-rendering or re-fetching thumbnails.
- **Verified**:
  - `node --check server/routes/files.js` and `node --check public/app.js` clean.
  - `test/auth.mjs`: **46 passed, 0 failed** (includes 2 new checks confirming non-admin receives `403` and admin receives `200 image/png` on `/api/fs/thumb`).
  - Headless Chrome verification (`verify_sf_tiles.mjs`) + inspected screenshots (dark Tiles, dark List, light Tiles): opens in Tiles view by default, loads real image thumbnails cleanly, preserves selection & shows inline mini-thumbnails when switching to List view, and attaches selected files cleanly.
- **Requires a server restart + page reload** for the new `/api/fs/thumb` endpoint and updated client files (running port-3000 instance left untouched).

### 2026-12-09 — Repeated thinking (and text) block during tool-call streaming
> "the thinking part is being repeated."

Status: **done**.
- **Root cause**: `chatService.js` inserted `toolCallRow` (with the round's `reasoning` and intermediate `content`) into SQLite *before* executing the round's tool calls, while `runObj.markRoundPersisted()` was only called *after* the tools finished. When a user reloaded or returned to the chat while a long tool (e.g. `qwen_image__edit_image`) was running, the DB render displayed `toolCallRow`'s thinking + text, and `subscribe()` in `runManager.js` still had `completedRoundMsgId` from before the round — so it replayed all `reasoning` and `delta` events from `seq = 0` into the live bubble right below.
- **Persistence checkpoints (`server/services/runManager.js`, `server/services/chatService.js`, `public/app.js`)**:
  - Replaced single-slot round tracking in `runManager.js` with ordered `persistedCheckpoints` (`{ msgId, seq }`) so `subscribe()` skips every event covered by the highest checkpoint at or before the client's `sinceMsgId` (for both fresh attaches and `resync` attaches).
  - Recorded checkpoints in `chatService.js` at every SQLite commit point:
    1. Immediately after inserting `toolCallRow` (before `emit('tool_call')`), so mid-tool re-attaches skip already-persisted reasoning/text/tool_generating events and replay only the live `tool_call` / `tool_progress` events.
    2. After round completion (`setExtras` + tool result rows, keyed by `lastRoundMsgId`), so post-round attaches skip the entire completed round.
    3. On unavailable-tool rounds and immediately after persisting the final assistant row (before `generateTitle` / `done`).
  - Updated `openRunStream()` in `public/app.js` to also send `since_msg_id` on `resynced` attaches.
- **Verified**:
  - `node --check` clean on `server/services/runManager.js`, `server/services/chatService.js`, and `public/app.js`.
  - Headless Chrome mid-tool reload test (`verify_no_dup_thinking.mjs`) + inspected screenshot (`no_dup_thinking_mid_tool.png`): reloading while a 4s tool call is running displays exactly 1 thinking block, 1 intermediate text block, and the live running tool chip; after completion and post-reload, both Round 0 and Round 1 thinking blocks render distinctly with zero duplication.
  - Regression suites: `test/e2e.mjs` (All checks passed) and `test/builtin-tools.mjs` (59 passed, 0 failed).
- **Requires a server restart + page reload** (server-side changes in `runManager.js` & `chatService.js` plus client `app.js`; running port-3000 instance left untouched).

### 2026-12-10 — Browser back button closes open dialogs & File Browser UI/UX overhaul
> "if any dialog is opened then preessing back button on browser will close it.
>
> improve UI UX of the file browser."

Status: **done**.
- **Global Browser Back button support for all `<dialog>` modals (`public/app.js`)**:
  - Added `initDialogBackHistory()` (called in `init()`), wrapping `HTMLDialogElement.prototype.showModal()` so every modal dialog in the app — whether opened via `openModal()` or directly via `.showModal()` (including lightbox, video player, settings, files, memory, prompts, command palette, gufo conflict, etc.) — pushes a history entry preserving the exact URL / `#chat=<id>` hash.
  - Pressing the browser **Back** button (`popstate`) closes the topmost open dialog (dispatching a cancelable `cancel` event first so promise/cleanup handlers such as `#dlg-gufo-conflict`, `#dlg-question`, and `#dlg-video-progress` run cleanly) and unwinds stacked/nested dialogs one by one without leaving the app.
  - Closing a dialog normally (`✕`, `Esc`, Save, backdrop) pops its dummy history entry cleanly so subsequent Back presses never get stuck on stale states; `saveActiveConvId()` preserves `history.state`.
- **Upgraded Workspace File Browser UI/UX (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - **Header & Navigation**: Clean header with workspace item count + total size pill and quick `⬇ ZIP` button; interactive clickable **breadcrumbs** (`🏠 workspace › subfolder › file`), copy-path button, auto-disabled Up button at root, and a collapsible inline **New Folder** bar (`＋ Folder`) so browsing space stays uncluttered.
  - **Search, Type Filters, Sort & View Toggle**: Live search input with clear button, kind filter pills (`All`, `Images`, `Videos`, `Code & Docs`, `Folders`), sort selector (`Name (A–Z)`, `Newest first`, `Largest first`, `Type`), and a persisted **`⊞ Tiles` | `☰ List`** switcher (`localStorage['risrigpt_files_view']`, defaulting to Tiles).
  - **Richer Tiles & List Views**: 4:3 image thumbnails with hover zoom, color-coded file extension badges (`JS`, `JSON`, `MD`, `PNG`, `MP4`, `ZIP`), inline 30×30 image thumbnails & modified timestamps in List view, whole-row click, quick **`📎 Attach to chat`** and **`📋 Copy path`** actions, and **fixed inline Rename** so it works in both Tiles and List views (previously broken in Tiles view).
  - **Multi-file & Drag-and-Drop Upload**: Added `multiple` file selection plus a drag-and-drop overlay (`#files-dropzone`) onto the file browser stage, plus friendly empty-folder / no-matches states.
  - **Upgraded File Preview**: Hides folder-only toolbar rows while previewing (`.is-previewing`), puts `← Back` cleanly on the left, adds `📎 Attach`, `📋 Copy path`, `⬇ Download`, `🗑 Delete`, image **Fit / 100% zoom** toggle, floating stage `‹` / `›` arrows + keyboard `ArrowLeft`/`ArrowRight` navigation for both images and videos, and makes `Esc` exit preview back to the folder before closing the dialog.
- **Verified**:
  - `node --check public/app.js` clean.
  - Headless Chrome verification (`verify_back_and_file_browser.mjs`, 16/16 checks passed) + visually inspected screenshots (`fb_tiles_dark.png`, `fb_list_dark.png`, `fb_preview_img_dark.png`, `fb_tiles_light.png`): confirmed Back closes Settings, direct `.showModal()` Lightbox, File Browser, unwinds nested dialogs one-by-one, and cleans up history on normal close; confirmed breadcrumbs, search, kind pills, inline Tiles rename, new folder + empty state, List thumbnails, image preview stage + Prev/Next arrows, and Attach to chat.
- **Static-only changes** (`public/` only) — just **reload the page** in the browser (no server restart needed).

### 2026-12-10 — Show CPU and GPU temperature alongside usage percentage
> "add temp along with cpu/gpu usage percentage"

Status: **done**.
- **Backend telemetry (`server/services/gpuTelemetry.py`, `server/services/systemMetrics.js`)**:
  - **Windows GPU temperature**: Added `D3DKMTQueryAdapterInfo` (`KMTQAITYPE_ADAPTERPERFDATA = 62`) on the primary DXGI adapter LUID via `gdi32.dll` inside the existing persistent `gpuTelemetry.py` helper (zero admin privileges, zero extra dependencies, same sensor source as Windows Task Manager — works across AMD Radeon, NVIDIA, and Intel GPUs; handle opened once and closed on `close()`). NVIDIA systems using `nvidia-smi` continue reporting `temperature.gpu`.
  - **Windows CPU temperature**: Added `\Thermal Zone Information(*)\Temperature` to the existing `pdh.dll` query in `gpuTelemetry.py`, converting Kelvin to °C, filtering out static ~20°C dummy zones, and preferring CPU/package ACPI thermal zones (`thrm`, `cpu`, `pkg`, `tctl`, `core`, `soc`, `tz00`).
  - **Linux CPU temperature fallback**: Added `/sys/class/thermal/thermal_zone*/temp` reader in `systemMetrics.js`.
  - `GET /api/settings/system-metrics` now returns `cpu.temperature_c` and `gpu.temperature_c` (rounded °C) whenever available.
- **Sidebar UI (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `#sys-cpu-temp` and `#sys-gpu-temp` inline next to the CPU % and GPU % readouts inside `.sys-val-group`, with subtle thermal color cues (`is-warm` amber at `>= 75°C`, `is-hot` red at `>= 90°C`), clean auto-hide if a sensor is unavailable, and temperature included in both tile hover tooltips.
- **Verified**:
  - `node --check` clean on `server/services/systemMetrics.js` and `public/app.js`; `python -m py_compile` clean on `server/services/gpuTelemetry.py`.
  - Live verification (`verify_sys_temps.mjs`) on this host (AMD Ryzen AI Max+ 395 / Radeon 8060S) + inspected dark & light screenshots (`sys_temp_dark.png`, `sys_temp_light.png`): `cpu.temperature_c = 89°C` and `gpu.temperature_c = 89°C` both return cleanly and render alongside CPU % and GPU % with zero clipping.
- **Requires a server restart + page reload** (server-side changes in `gpuTelemetry.py` & `systemMetrics.js` plus client files; running port-3000 instance left untouched).

### 2026-12-10 — Default chat folder named `<num> - <chat title>`
> "folder name to be "<num> - <chat title>" if in default parent folder."

Status: **done**.
- **Shared default-folder helpers (`server/db.js`)**:
  - Added `sanitizeFolderTitle()`, `defaultChatWorkdir(id, title)` (`{aitemp_root}/{id} - {sanitized title}`), `isDefaultChatWorkdir(id, workdir)` (true only when the folder is a direct child of `aitempRoot()` named `{id}` or `{id} - ...`, never touching custom folders outside the default parent or other chats' folders), and `syncDefaultChatWorkdir(conversationId, newTitle)`.
  - When a chat's title changes and its folder is in `aitempRoot()`, `syncDefaultChatWorkdir()` renames the folder on disk (falling back safely without failing the rename if locked/conflicting) and updates stored path prefixes in SQLite (`conversations.workdir`, `messages.content`, `messages.files`, `file_changes.path`, and `video_batch_items.payload_json`) inside a transaction so existing attachments, generated images, diffs, and batch items keep working seamlessly.
- **Wired across every create & title-update path**:
  - `POST /api/conversations` (`server/routes/conversations.js`): creates `{aitemp_root}/{id} - {title}` when no explicit `workdir` is provided.
  - `PATCH /api/conversations/:id` & `POST /api/conversations/:id/generate-title` (`server/routes/conversations.js`): syncs the default folder name on rename or manual AI title generation.
  - First-turn `autoTitle()` (`server/routes/chat.js`) & post-turn AI titling (`server/services/chatService.js`): syncs the default folder name and includes updated `workdir` in the `/api/chat` ack and `title` SSE event.
  - Client (`public/app.js`): `applyTitle(title, workdir)`, `#chat-title` rename, `#btn-ai-title`, and `sendMessage()` immediately update `c.workdir`, `#co-workdir`, and the sidebar/composer folder display.
- **Verified**:
  - `node --check` clean on `server/db.js`, `server/routes/conversations.js`, `server/routes/chat.js`, `server/services/chatService.js`, `public/app.js`, and `test/builtin-tools.mjs`.
  - `test/builtin-tools.mjs`: **61 passed, 0 failed** (including new checks for `<id> - <title>` creation, renaming + filename sanitization + preserving files inside, and keeping custom `workdir` outside `aitemp_root` untouched).
  - `test/e2e.mjs`: **All checks passed**.
- **Requires a server restart + page reload** (server-side & client changes; running port-3000 instance left untouched).

### 2026-12-10 — Nested sub-chats (project tree view in chat list)
> "allow to create a new chat inside the chat. The main chat will be just like a project and new chat will be a sub tree of the main chat. the chat list will be tree view."

Status: **done**.
- **Schema & default-folder inheritance (`server/db.js`, `server/routes/conversations.js`)**:
  - Added `parent_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE` and `idx_conversations_parent` on `conversations`.
  - `GET /api/conversations` returns `parent_id` for tree assembly; `POST /api/conversations` accepts `parent_id` (validating ownership) and inherits the parent project's `workdir`, `prompt_id`, `model`, `reasoning_effort`, `approval_mode`, `file_access`, `shell_access`, `files_enabled`, `shell_enabled`, and `mcp_disabled` unless explicitly overridden.
  - When a parent project chat's default folder under `aitemp_root` is renamed via `syncDefaultChatWorkdir()`, all sub-chats sharing that `workdir` automatically update to the renamed folder path (along with their stored message/file/diff/batch paths).
  - `DELETE /api/conversations/:id` cascades cleanly through all descendant sub-chats and removes their `video_batch_items`.
- **Tree view sidebar & in-chat sub-chat controls (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - **Create sub-chats anywhere**: Added **`↳＋ Sub-chat`** (`#btn-new-subchat`) in `#chat-header` to create a sub-chat inside the active chat, plus a **`＋`** hover/focus button (`.conv-add-sub`) on every row in the sidebar list.
  - **Collapsible tree view**: `#conv-list` renders nested `.conv-tree-node` / `.conv-tree-children` with vertical/horizontal branch lines, expand/collapse chevrons (`.conv-tree-toggle`, persisted in `localStorage['risrigpt_tree_collapsed']`), direct sub-chat count badges (`.conv-sub-badge`), automatic ancestor expansion for the active chat or matching search results, and root Pinned/Recent grouping.
  - **Clickable project breadcrumb (`#chat-parent-crumb`)**: Viewing a sub-chat shows its parent/ancestor chain above the chat title (`📁 Project › Sub-chat ›`) so you can jump back up the tree in one click.
- **Verified**:
  - `node --check` clean on `server/db.js`, `server/routes/conversations.js`, and `public/app.js`.
  - Headless Chrome & API verification (`verify_chat_tree.mjs`) + visually inspected dark & light screenshots (`chat_tree_dark.png`, `chat_tree_light.png`): project + multi-level sub-chat creation, workspace/policy inheritance, parent rename propagation, tree indentation + connector lines + count badge + collapse toggle, `+ Sub-chat` header button, clickable ancestor breadcrumb, and cascade delete all passed.
  - Regression suites: `test/builtin-tools.mjs` (**61 passed, 0 failed**) and `test/e2e.mjs` (**All checks passed**).
- **Requires a server restart + page reload** (schema, routes, and client updates; running port-3000 instance left untouched).

### 2026-12-10 — Clicking a produced file chip opens the editor/preview dialog
> "on clicking the file here show open the editor ad dialog."

Status: **done**.
- **Clickable produced file & folder chips (`public/app.js`, `public/styles.css`)**:
  - Added `openFileInEditorDialog(f)` and made non-image/non-video `.file-chip` elements in `fileChips()` clickable (`.file-chip.is-clickable` with keyboard Enter/Space support and hover underline/highlight).
  - Clicking a file chip opens `#dlg-files` directly into `previewFile()` (syntax-highlighted editor with Edit/Save/Copy, or Markdown/HTML Preview+Code switcher) with breadcrumbs and parent folder state populated so `← Back` returns straight to its folder; clicking a folder chip opens `#dlg-files` at that folder.
  - Clicking `⬇ save` / `⬇ zip` stops propagation and downloads directly as before.
- **Verified**:
  - `node --check public/app.js` clean.
  - Headless Chrome verification (`verify_file_chip_editor.mjs`) + inspected screenshot (`file_chip_editor.png`): clicking `⬇ save` leaves the dialog closed, clicking the `dims.ps1` chip opens `#dlg-files` directly into the `dims.ps1` code editor with breadcrumbs (`🏠 work › dims.ps1`), and browser Back closes the dialog.
- **Static-only changes** (`public/`) — just **reload the page** (if you haven't restarted since the earlier server-side changes, restart the port-3000 server too).

### 2026-12-10 — Project (main chat) memory shared across sub-chats
> "also remember project(main chat) memory and shared across sub chats"

Status: **done**.
- **Project-scoped persistent memory (`server/db.js`, `server/services/memory.js`)**:
  - Added `project_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE` and indexes (`idx_manual_memories_project`, `idx_auto_memories_project`) to both `manual_memories` and `auto_memories` (`project_id IS NULL` = Global memory shared across all chats; `project_id = <root project id>` = Project memory shared across the main project chat and all descendant sub-chats, isolated from unrelated projects and auto-cleaned if the project chat is deleted).
  - Added `resolveProjectRootId(conversationId)` in `server/db.js` to walk `parent_id` up to the root project chat.
  - Updated `listMemories()`, `saveMemory()`, `findVisualMemories()`, `stageVisualMemoryToDir()`, `forgetMatchingMemories()`, `clearMemories()`, and `buildMemorySystemBlock()` to support `scope: "project" | "global" | "all"` and `projectId`, prioritizing current-project visuals on search ties and rendering dedicated `Project Memory ("<Project Title>" — shared across main chat & all sub-chats)` and `Global Memory` sections in the system prompt (passed from both `chatService.js` and `subagentService.js`).
- **Built-in `memory` MCP tools & REST API (`server/services/builtin/memoryServer.js`, `server/routes/memories.js`)**:
  - `save_memory` and `remember_visual` accept `scope: "project" | "global"` (defaulting to `"project"` when `category === "project"`, or `"global"` otherwise); `find_visual_memories`, `list_memories`, `forget_memory`, and `clear_memories` accept `scope` and automatically resolve `ctx.projectId`.
  - `GET /api/memories`, `GET /api/memories/visuals/search`, `POST /api/memories`, and `DELETE /api/memories` accept `conversation_id` / `project_id` and `scope` (`all | project | global`).
- **Memory Manager UI (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added scope filter pills (`All`, `📁 Project`, `🌐 Global`), a `#mem-new-scope` selector (`📁 This Project` / `🌐 Global`) when adding text or visual memories, `📁 Project` / `🌐 Global` badges on memory cards, project-aware badge/clear-store behavior, and automatic refresh when switching chats.
- **Verified**:
  - `node --check` clean on all 7 modified JS files (`server/db.js`, `server/services/memory.js`, `server/services/builtin/memoryServer.js`, `server/routes/memories.js`, `server/services/chatService.js`, `server/services/subagentService.js`, `public/app.js`).
  - `test/memory.mjs`: **29 passed, 0 failed** (including main chat + sub-chat + grandchild sub-chat sharing project manual & auto memories + global memory, isolation from unrelated Project Beta, sub-chat system prompt injection, and `scope=project` clear keeping Global intact).
- **Requires a server restart + page reload** (schema, routes, MCP tools, and client updates; running port-3000 instance left untouched).

### 2026-12-10 — Restore user sign-up & user list; stop auto-renaming folder after AI title; allow renaming folder & updating chat link
> "user sign up and user list is not there. 
> on chat rename do not rename the folder after AI auto names it.
> allow use to rename the folder and renaming it will auto update the chat folder link."

Status: **done**.
- **User Sign-Up & User List in Settings → Accounts (`public/index.html`, `public/app.js`)**:
  - Added the **Users** card (`#settings-users-card`) directly inside Settings → Accounts (`#accounts-section`, visible to admins) alongside the **Registration & Sign-up** toggle (`#set-allow_registration`).
  - Displays the live user list (`#settings-users-list`, with `admin` badges, chat counts, `Make admin` / `Revoke admin`, and `Delete`) and an inline **Create / sign up a user** form (`#su-username`, `#su-password`, `#su-admin`, `#su-create`), sharing `renderUsersInto()` / `renderAllUsersLists()` with `User menu → Manage users` (`#dlg-users`).
- **Keep folder name unchanged on manual chat rename (`server/routes/conversations.js`)**:
  - Removed `syncDefaultChatWorkdir()` from `PATCH /api/conversations/:id` so manual chat renames never rename the folder.
  - Restricted `POST /api/conversations/:id/generate-title` to only call `syncDefaultChatWorkdir()` if the chat was still `'New chat'`; initial first-turn AI auto-naming (`autoTitle()` / `chatService.js`) continues naming `{id} - {title}` once.
- **Explicit folder rename & automatic chat folder relinking (`server/db.js`, `server/routes/files.js`, `public/index.html`, `public/app.js`)**:
  - Extracted `relinkRenamedWorkdir(oldDir, newDir)` in `server/db.js` to update `conversations.workdir` (including sub-chats and nested subdirectories) plus stored path references in `messages`, `file_changes`, and `video_batch_items` inside a transaction.
  - Added admin-only `POST /api/fs/rename` (`{ from, to }`) in `server/routes/files.js`, renaming on disk and calling `relinkRenamedWorkdir()`.
  - Added **`✎ Rename`** (`#btn-folder-rename`) for the active folder and inline **`✎`** rename buttons on every subfolder row in `#dlg-folder` (`#folder-list`), automatically updating `state.conversations`, `#co-workdir`, `updateToolsHint()`, and the sidebar list.
- **Verified**:
  - `node --check` clean on all modified JS files (`server/db.js`, `server/routes/conversations.js`, `server/routes/files.js`, `public/app.js`, `test/builtin-tools.mjs`).
  - `test/builtin-tools.mjs`: **62 passed, 0 failed** (including manual chat rename leaving folder untouched + `/api/fs/rename` renaming on disk and updating chat + sub-chat workdir links).
  - `test/auth.mjs`: **46 passed, 0 failed**.
  - Headless Chrome verification (`verify_accounts_and_folder_rename.mjs`) + inspected screenshot (`settings_accounts_users.png`): Settings → Accounts shows registration toggle, user list, and creates users cleanly; renaming a folder in `#dlg-folder` updates disk and chat `workdir` links immediately.
- **Requires a server restart + page reload** (new `/api/fs/rename` route, `server/db.js`, `server/routes/conversations.js`, and `public/` updates; running port-3000 instance left untouched).

### 2026-12-10 — Qwen3-TTS MCP tools
> "add tts mcp tools based on https://github.com/QwenLM/Qwen3-TTS/blob/main/README.md
>
> and sample gufo script "C:\AI\gufo\run-qwen3-tts.cmd". you have full right to make change."

Status: **done**.
- **Built-in `qwen3_tts` MCP server ([ttsServer.js](server/services/builtin/ttsServer.js), [index.js](server/services/builtin/index.js), [subagentService.js](server/services/subagentService.js))**:
  - Added 5 tools covering all three Qwen3-TTS 12Hz 1.7B variants (`CustomVoice`, `VoiceDesign`, `Base`) via `gufo.exe serve ... tts`:
    - `qwen3_tts__list_voices` (`readOnlyHint`): inspects `config.json` and `<ModelLocation>/voices/*.wav` without touching the GPU, returning installed variants, built-in speakers, supported languages, and pre-registered clone voices.
    - `qwen3_tts__speak` (`CustomVoice`): predefined speakers (`Ryan`, `Vivian`, `Serena`, `Aiden`, etc.) with optional style/emotion `instruct`, language, and sampling parameters.
    - `qwen3_tts__design_voice` (`VoiceDesign`): natural-language `voice_description` / `instruct` voice creation.
    - `qwen3_tts__clone_voice` (`Base`): clones from `reference_audio` (WAV, or non-WAV converted via `ffmpeg`, with `icl` transcript or `speaker_embedding_only` / `x_vector_only` mode, auto-loading sibling `.txt`) or pre-registered named voices in `<ModelLocation>/voices/`.
    - `qwen3_tts__speak_batch`: synthesizes multiple items grouped by variant so each model is loaded at most once per GPU session.
  - Serialised inside `withGpuExclusive()`, uses `node:http` `POST /v1/audio/speech` (with long-text chunking + WAV PCM concatenation), saves `.wav` files in the chat folder, kills the child on exit/abort, and registers `stopTtsServer()` in `stopAllBuiltin()`.
- **Settings, approval UI, & inline audio player ([settings.js](server/routes/settings.js), [policy.js](server/services/builtin/policy.js), [chatService.js](server/services/chatService.js), [index.html](public/index.html), [app.js](public/app.js), [styles.css](public/styles.css))**:
  - Added `tts_model_script` setting (`#set-tts_model_script` in Settings → Local model scripts, defaulting to `C:\AI\gufo\run-qwen3-tts.cmd`).
  - Added `describeCall()` approval summaries for all `qwen3_tts__*` tools.
  - Extracted `.wav` files from `qwen3_tts__*` tool results into `producedFiles` / `file_created`, and added `audioChip()` in `public/app.js` + `.file-chip-audio` in `public/styles.css` so generated audio renders with an inline `<audio controls>` player and download link.
- **Verified**:
  - `node --check` clean on all modified JS files.
  - `test/tts.mjs`: **7 passed, 0 failed** (with mock `gufo` TTS server).
  - `test/builtin-tools.mjs`: **62 passed, 0 failed**.
  - `test/auth.mjs`: **46 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.
  - `test/e2e.mjs`: **All checks passed**.
- **Requires a server restart + page reload** (new built-in MCP server, settings key, chatService extraction, and client audio chip; running port-3000 instance left untouched).

### 2026-12-10 — Qwen3-ASR MCP tool & keep LLM running for ASR and TTS
> "add mcp tool for qwen 3 asr
> "C:\AI\gufo\run-qwen3-asr.cmd"
>
> for asr and tts , llm does not need closing and restarting."

Status: **done**.
- **Keep LLM running for ASR and TTS ([gpuMedia.js](server/services/builtin/gpuMedia.js), [ttsServer.js](server/services/builtin/ttsServer.js))**:
  - Added `manageLlm = true` option to `withGpuExclusive()`; when `manageLlm: false`, calls still serialise behind the lock and set `activeChild` for cleanup, but skip `killLlmServer()` and `restartLlmServer()`.
  - Updated `qwen3_tts` (`speak`, `design_voice`, `clone_voice`, `speak_batch`) to pass `manageLlm: false`.
- **Built-in `qwen3_asr` MCP server ([asrServer.js](server/services/builtin/asrServer.js), [index.js](server/services/builtin/index.js), [subagentService.js](server/services/subagentService.js))**:
  - Added `qwen3_asr__transcribe_audio` and `qwen3_asr__transcribe_batch` (both `readOnlyHint: true`, running with `manageLlm: false`).
  - Resolves `gufo.exe` and `C:\AI\gufo-qwen3-asr` via `asr_model_script` (`C:\AI\gufo\run-qwen3-asr.cmd`), spawns `gufo.exe serve asr -m <modelDir> --host 127.0.0.1 --port <port> --no-webui` (plus optional `--npu`), polls `/v1/models`, posts `multipart/form-data` to `/v1/audio/transcriptions` via `node:http` (converting non-WAV via `ffmpeg` if available), optionally writes `save_text_path`, and kills the child in `finally`.
- **Settings & approval UI ([settings.js](server/routes/settings.js), [policy.js](server/services/builtin/policy.js), [index.html](public/index.html), [app.js](public/app.js))**:
  - Added `asr_model_script` (`#set-asr_model_script`) and `describeCall()` summaries for `qwen3_asr__transcribe_audio` and `qwen3_asr__transcribe_batch`.
- **Verified**:
  - `node --check` clean on all modified JS files.
  - `test/asr.mjs`: **4 passed, 0 failed** (mock `gufo` ASR server).
  - `test/tts.mjs`: **7 passed, 0 failed** (mock `gufo` TTS server).
  - `test/builtin-tools.mjs`: **62 passed, 0 failed**.
  - `test/context-compress.mjs`: **34 passed, 0 failed**.
  - `test/e2e.mjs`: **All checks passed**.
- **Requires a server restart + page reload** (new `qwen3_asr` server, `withGpuExclusive` option, settings key, and UI field; running port-3000 instance left untouched).

### 2026-12-11 — MiniMax H3 face_refine fails without tools/vision/track_faces.py
> "MiniMax H3 face-refine requires tools/vision/track_faces.py. It keep failing when face_refine is on."

Status: **done**.
- Root cause: `gufo.exe`'s `FindTrackerScript()` (`C:\AI\gufo\src\models\minimax_h3\face_refine.cpp`) searches `cwd` and its parent directories for `tools/vision/track_faces.py`, but `videoServer.js` spawned `gufo.exe` with `cwd` = the app's working directory (`C:\D_Drive\Ai_chat_app`).
- Added `resolveGufoCwd(gufoExe)` in [videoServer.js](server/services/builtin/videoServer.js) to walk up from `gufoExe` (and check `RISRIGPT_GUFO_ROOT` / `C:\AI\gufo`) for `tools/vision/track_faces.py` and pass `cwd` to `spawnExecutable` in `startVideoServer()`.
- Verified: `node --check server/services/builtin/videoServer.js` clean, and `resolveGufoCwd('C:\\AI\\gufo\\build\\windows-release\\gufo.exe')` returns `C:\AI\gufo`; `python` has `cv2` 4.13.0 and `face_detection_yunet_2023mar.onnx` is present under `%USERPROFILE%\.cache\gufo\vision`.
- **Requires a server restart** (`server/services/builtin/videoServer.js` changed; running port-3000 instance left untouched).

## Open watch list

- The blank-chat setup panel must keep every control that the `+` menu has
  (except attachments). If a new control is added to `#plus-menu`, either list
  its section in `SETUP_INLINE_SECTIONS` or leave it in the popup — never
  duplicate markup.
- Attachments (`#pm-attach`, `#image-url-row`) stay in the `+` popup; the `+`
  button must remain visible and working on the blank-chat screen.
- Keep the error reason visible after reload (message row + `.error-box`).
- The Resume button in `.error-box` is only for the *last* assistant row and
  only when nothing is streaming; it must keep going through `continueReply()`
  (one request shape, no second code path), and `continueReply()` must keep
  returning a boolean so the button can recover from a failed attempt.
- Keep the thinking box's body and its "N characters" summary consistent.
- The persona / thinking chips are mirrors of the selects: always repaint them
  from the select value (`renderInlineChoices()`), and strip them when the
  sections go back into the popup.
- Per-chat MCP switching is three pieces and they must stay in step: the
  `mcp_disabled` JSON column + `disabledServers` in `normalizePolicy()`, the
  filter in `mcpManager.allTools()` (and `callTool()`), and the row switches in
  `renderPlusMcp()`. Built-in sets keep using `files_enabled` / `shell_enabled`;
  only custom servers go in `mcp_disabled`. Any new place that counts tools
  must go through `chatOffServers()` / `serverOffForChat()`.
- The automation servers are registered in `BUILTIN_SERVERS`; never add a
  second, parallel registry or a hard-coded tool list in the UI.
- `windows__type_text` / `send_keys` must keep verifying the foreground window
  before sending (`Focus-Target`). Without that check SendKeys types into
  whatever window happens to be in front — i.e. the user's own app.
- Windows are resolved by `EnumWindows` (`RWin::ListWindows`). Do not go back to
  `Get-Process.MainWindowHandle`: it returns 0 for store apps and for windows
  that stop being a process's "main" window, which broke handles mid-task.
- PowerShell for the `windows` server always goes through
  `-EncodedCommand`; stdin mode drops multi-line scripts. Errors come back as a
  single `__RI_ERROR__` line on stdout (stderr is wrapped CLIXML).
- The `chrome` / `edge` servers must keep using their own profile dirs and
  debug ports (9222 / 9223). Never point them at the user's real profile.
- `test/automation.mjs` must stay runnable on a locked desktop: the screen
  screenshot is skipped when the desktop has no foreground window, and the
  Chrome / Edge checks are skipped when a browser is not installed.
- `qwen_image` must stay one-shot: spawn → `/ready` → one POST → kill child in a
  `finally`. Never add a persistent serve mode, and never POST with `fetch`
  (undici's 300 s headers timeout kills a cold generation). Calls stay serialised
  behind the `busy` promise because each call reloads the weights. If a new
  built-in server ever needs a child process, drain its `stdout` and register a
  stop hook in `stopAllBuiltin()`.
- The SeedVR2 upscale is REST, never MCP: the buttons call
  `POST /fs/upscale` directly. `upscaleImage()` must stay serialised behind the
  `busy` promise and set `activeChild` so `stopAllBuiltin()` cleans up. When
  adding an image-size reader, compare the **full 8-byte** PNG signature —
  a 4-byte slice silently returns null and every upscale falls back to
  512×512.
- `edit_image`'s input image is the newest user-row `image_url` of the turn's
  conversation, resolved through lazily-imported `currentTurnContext` (keep it
  lazy — a static import cycles into `builtin/index.js` while `imageTools` is
  in TDZ). `conversationImageBuffer()` must keep degrading to a PolicyError
  without turn context. Never add a text multipart field **named `image`**:
  gufo decodes it as image bytes and 400s.
- Upstream image budget ([openai.js](server/services/openai.js)):
  `fitImageBudget()` keeps newest images within `RISRIGPT_MAX_REQUEST_IMAGES`
  (4) and `RISRIGPT_MAX_REQUEST_IMAGE_BYTES` (8 MB) without mutating
  `chatService`'s messages or DB rows; `requestOnce()` falls back to `maxImages:
  1` then `0` on image-budget 400s. Client `visionDataUrl()` downscales vision
  copies to <=2048 px while keeping full-resolution working-folder uploads for
  `edit_image`.
- `minimax_video` + `gpuMedia` ([gpuMedia.js](server/services/builtin/gpuMedia.js),
  [videoServer.js](server/services/builtin/videoServer.js)): all GPU media tools
  (`qwen_image`, `minimax_video`, SeedVR2 image/video upscale) must go through
  `withGpuExclusive()`, drain child `stdout`, `await killChild(child)` before
  returning so `gufo-build-start.cmd` never collides with an exiting child, and
  use `node:http` (never undici `fetch`) for video POST/download. Keep
  `RISRIGPT_LLM_MANAGE=0` (or `RISRIGPT_LLM_PROCESS_NAME`) in automated tests so
  tests never kill a live `gufo.exe` LLM server.
- Video progress reporter ([videoServer.js](server/services/builtin/videoServer.js)):
  `createProgressReporter()` must keep `currentTurnContext` lazily imported and
  always `try/finally` call `reporter.flush()` (never leak timers after
  `tool_result`/`tool_cancelled`). Frontend `videoJobs` Map keys by `callId`;
  `.tool-term-btn` stays attached on `generate_video` / `edit_video` /
  `upscale_video` `.tool-chip` summaries so users can hide/reopen the terminal
  dialog without interrupting an active run.

### 2026-12-11 — allow LLM vision to read image files when only path is provided in message
> "allow llm vision ro also be able to read files if only path is provided in message."

Status: **done**. Added `resolveMessageImagePaths()` in `server/services/chatService.js` and wired it into `buildMessages()` for `user` messages. Detects quoted, Windows-drive, relative, and bare image paths (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`), resolves them through `resolvePath(raw, { mustExist: true })` (respecting per-chat `workdir` and `file_access` policy), and attaches them as `image_url` data URLs alongside any existing `image_url` attachment.

### 2026-12-12 — LLM still trying to write script instead of using vision for image path
> "it is trying to write script. but i want the llm vision to do it.
>
> sample prompt:
> extract the text from this file 
> \"C:\\AI\\aitemp\\221 - Extract Text From Screenshot\\uploaded\\image.png\""

Status: **done**. Added an explicit inline text hint in `buildMessages()` whenever `resolveMessageImagePaths()` attaches images, instructing the model to inspect the attached image(s) directly with vision rather than writing a script to read or OCR them.

### 2026-12-14 — End-to-end Video Generation Agent
> "create a video generation agent that will generate video from start to end , create character sheet (1 close up and 4 full body from all sides and multiple sheets for different lighting conditions and dressing changes) , object sheet ( 1 close up and 2 side views), scene/location ( eenterior/ interior/ day night/ multiple weather ) as per requirement.
>
> character audio, object sounds, background music, etcs.
>
> and then plan the each shot ranging with dailogs (1 secs 5 words)
> the video will be generated with 8 secs each (it can be a continue of previous shot or once video can contain multiple shot. if continue is previous shot add last from form last view to first from of ne view)
> also reference audios as per need
>
> Minimac H3 
> variat - original
> steps - 30 steps
> cfg - 1
> teacache on
> default res 704x384 (portrait)
>
> image size 1280 x 960"

Status: **done**. Clarified with user: default portrait video resolution is `384x704` (`WIDTHxHEIGHT`) and defaults apply inside the Video Generation Agent + per-project config (preserving existing standalone `minimax_video`/`qwen_image` tool defaults).

- **Built-in `video_agent` MCP server ([videoAgentServer.js](server/services/builtin/videoAgentServer.js), [index.js](server/services/builtin/index.js))**:
  - Added 9 end-to-end production pipeline tools operating under `<workdir>/studio/` (`studio/project.json`, `studio/storyboard.md`, `studio/shots/shot_plan.json`):
    - `video_agent__init_project` & `video_agent__get_project_state`: project defaults set to MiniMax H3 `variant: "original"`, `steps: 30`, `cfg_scale: 1`, `enable_teacache: true`, `shot_seconds: 8`, `video_size: "384x704"` (portrait), `image_size: "1280x960"`, `words_per_second: 5`, `decode_audio: true`.
    - `video_agent__create_character_sheet`: generates 1 close-up + 4 full-body views (front, left, back, right) at `1280x960` per lighting condition & outfit/dressing change in one Qwen-Image-2.1 GPU session (`runImageBatchItems`), preserving facial identity across angles and sheet variants via `<image1>` edit chaining.
    - `video_agent__create_object_sheet`: generates 1 close-up + 2 side views (left & right) at `1280x960` in one Qwen-Image-2.1 session.
    - `video_agent__create_location_sheet`: generates `exterior`/`interior` plates across day/night times and multiple weather conditions at `1280x960` with layout-preserving edits.
    - `video_agent__create_audio_asset`: creates/registers `character_voice_ref` & `character_dialogue` (Qwen3-TTS `VoiceDesign`, `CustomVoice`, `Base` cloning from reference audio, enforcing 5 words/sec pacing), `object_sound` (SFX from reference audio or FFmpeg synthesis), `bgm` (BGM from reference audio or FFmpeg synthesis), and `register_reference` for user reference audio files.
    - `video_agent__plan_shots`: validates shot dialogue against `words_per_second: 5` (max 40 words per 8s shot), wires character/object/location sheets and reference audios, supports multi-cut `sub_shots` inside one 8s video or `continue_previous: true` (last-frame -> first-frame chaining), and compiles MiniMax H3 Ref2VA 6-section prompts.
    - `video_agent__generate_shots`: generates planned shots on MiniMax H3 (`original`, 30 steps, CFG 1, TeaCache ON, 8s, `384x704`), extracts the previous shot's last frame as lossless `.png` (`extractVideoFrame` with color/detail restoration) and passes it as `first_frame` when `continue_previous: true`, and mixes any attached `reference_audios` via FFmpeg (`mixAudioIntoVideo`).
    - `video_agent__assemble_final_video`: merges all generated shots via `mergeVideoFiles` with optional master BGM ducking & timeline audio cues.
- **Persona, helper reuse, sub-agents & UI ([db.js](server/db.js), [imageServer.js](server/services/builtin/imageServer.js), [videoServer.js](server/services/builtin/videoServer.js), [policy.js](server/services/builtin/policy.js), [subagentService.js](server/services/subagentService.js), [chatService.js](server/services/chatService.js), [app.js](public/app.js))**:
  - Seeded the **Video Production Agent** persona in `system_prompts` (idempotent on fresh and existing DBs).
  - Exported shared `runImageBatchItems` (`imageServer.js`) and video lifecycle/FFmpeg helpers (`videoServer.js`) with zero duplicated GPU/HTTP code.
  - Added `describeCall()` summaries for all `video_agent__*` tools, sub-agent `SERVER_ALIASES` (`video_agent`, `video_studio`, `director`, `memory`), inline audio player & vision preview extraction in `chatService.js`, and live progress/terminal support in `public/app.js`.
- **Verified**:
  - `node --check` clean across all modified/new JS files.
  - `test/video-agent.mjs`: **13 passed, 0 failed**.
  - Regression suites: `test/batch-media.mjs` (**39 passed, 0 failed**), `test/video-progress-and-prompt.mjs` (**16 passed, 0 failed**), `test/video-and-llm-lifecycle.mjs` (**49 passed, 0 failed**), `test/tts.mjs` (**7 passed, 0 failed**), `test/builtin-tools.mjs` (**62 passed, 0 failed**), `test/auth.mjs` (**46 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), and `test/e2e.mjs` (**All checks passed**).
  - Headless Chrome UI verification + inspected screenshots (dark 1400×900, light 1400×900, mobile 390×844): confirmed `Video Production Agent` persona chip and `video_agent` Built-in MCP toggle render cleanly.
- **Requires a server restart + page reload** (new built-in MCP server, DB persona seed, chatService/subagent/policy updates, and `public/app.js` updates; running port-3000 instance left untouched).

### 2026-12-16 — Single-image character/object sheets and 4-quadrant location sheets
> "Each character sheet will be one image. Whicch contains (1 close up and 3 full body from all sides) and multiple sheets for different lighting conditions and dressing changes , One image for each object sheet  Which contains ( 1 close up and 2 side views) And four qudrant image of scene/location Whic contains ( exterior/ interior/ day night/ multiple weather )"

Status: **done**. Updated `video_agent` (`create_character_sheet`, `create_object_sheet`, `create_location_sheet`, `resolveShotImageAttachments`, `buildShotRef2VaPrompt`, `get_project_state`), `Video Production Agent` persona ([db.js](server/db.js)), `chatService.js` guide, and `policy.js` approval descriptions:
- **Character sheets**: 1 single `1280x960` PNG (`studio/characters/<char_id>/<variant_id>.png`) per lighting condition and outfit/dressing change, containing 1 close-up portrait + 3 full-body views from all sides (front, side profile, back), preserving identity and layout across variants via `<image1>` edits.
- **Object sheets**: 1 single `1280x960` PNG (`studio/objects/<obj_id>.png`) containing 1 close-up + 2 side views.
- **Scene/Location sheets**: 1 four-quadrant (2×2 grid) `1280x960` PNG (`studio/locations/<loc_id>/quadrant_sheet.png`) covering exterior/interior, day/night, and multiple weather conditions; `plan_shots` points MiniMax H3 to the matching quadrant (`top_left` / `top_right` / `bottom_left` / `bottom_right`) inside the 4-quadrant image.
- **Verified**: `node --check` clean on `db.js`, `policy.js`, `videoAgentServer.js`, `chatService.js`, `test/video-agent.mjs`; `test/video-agent.mjs` (**13 passed, 0 failed**), `test/builtin-tools.mjs` (**62 passed, 0 failed**), `test/auth.mjs` (**46 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), and isolated `test/e2e.mjs` (**All checks passed**).
- **Requires a server restart** (`server/` changes; running port-3000 instance left untouched).

### 2026-12-16 — Studio grey background for all character sheets
> "All character sheets will be in studio grey background"

Status: **done**. Updated `create_character_sheet` ([videoAgentServer.js](server/services/builtin/videoAgentServer.js)), the `Video Production Agent` persona ([db.js](server/db.js)), `videoAgentGuide` ([chatService.js](server/services/chatService.js)), and [test/video-agent.mjs](test/video-agent.mjs) so all character sheets (initial and lighting/outfit variants) are generated on a solid flat studio grey background.
- **Verified**: `node --check` clean on `db.js`, `videoAgentServer.js`, `chatService.js`, `test/video-agent.mjs`; `test/video-agent.mjs` (**13 passed, 0 failed**) and `test/builtin-tools.mjs` (**62 passed, 0 failed**).
- **Requires a server restart** (`server/` changes; running port-3000 instance left untouched).

### 2026-12-16 — Main character appearance rules & fix character generation timeout
> "Main Male characters will always be muscular and sexy looking and handsome
> Main female character will always be super model goddess like and large breasts and hips. Very beautiful. And shows cleavage when not nude. 
> There is timeout issue with character generation"

Status: **done**.
- Fixed the character-generation / multi-turn LLM timeout root cause (observed on messages `13568`/`13569` failing at `600031 ms` with `DOMException [TimeoutError]: The operation was aborted due to timeout`):
  - `server/services/openai.js`: replaced `fetch(..., { signal: AbortSignal.timeout(600000) })` (and undici's 300s `headersTimeout`) in `requestOnce()` with `postChatRequest()` over `node:http` / `node:https` using a **reset-on-chunk inactivity watchdog** (`UPSTREAM_IDLE_TIMEOUT_MS` / `RISRIGPT_UPSTREAM_IDLE_TIMEOUT_MS`, default `1800000` ms = 30 min) that resets on response headers and every streamed chunk, while preserving `TimeoutError` on genuinely stalled streams, `AbortError` on Stop, and `RETRY_NET_CODES` retries.
  - `server/services/subagentService.js`: removed the `AbortSignal.timeout(120000)` 2-minute hard cap on `roundSignal`.
  - `server/services/builtin/imageServer.js`: raised default startup `/ready` timeout in `startImageServer()` from `300000` ms to `600000` ms (`RISRIGPT_IMAGE_READY_TIMEOUT_MS`).
- Enforced main-character appearance directives:
  - `server/services/builtin/videoAgentServer.js`: added `role` (`'main' | 'supporting'`, default `'main'`) and `gender` (`'male' | 'female' | 'other'`, auto-inferred from description when omitted) to `video_agent__create_character_sheet`; `buildMainTraitDirective()` injects muscular/athletic/sexy/handsome traits for main males and supermodel goddess-like/very beautiful/large full breasts/wide curvy hips (plus cleavage when not nude) for main females, storing `role`, `gender`, and `appearance_directive` on each character and carrying `appearance_directive` into `resolveShotImageAttachments()`.
  - `server/db.js` & `server/services/chatService.js`: updated the `Video Production Agent` persona and `videoAgentGuide` prompt instructions with the studio grey background + main male/female character appearance rules.
- Verified:
  - `node --check` clean on `server/db.js`, `server/services/openai.js`, `server/services/subagentService.js`, `server/services/chatService.js`, `server/services/builtin/imageServer.js`, `server/services/builtin/videoAgentServer.js`, and `test/video-agent.mjs`.
  - Isolated idle-watchdog check (`RISRIGPT_UPSTREAM_IDLE_TIMEOUT_MS=900`): active slow stream survived `1385ms` (>900ms cap) cleanly; stalled stream aborted with `TimeoutError`.
  - `test/video-agent.mjs`: 14 passed, 0 failed.
  - `test/upstream-retry.mjs`: 16 passed, 0 failed.
  - `test/builtin-tools.mjs`: 62 passed, 0 failed.
  - `test/auth.mjs`: 46 passed, 0 failed.
  - `test/context-compress.mjs`: 34 passed, 0 failed.
  - `test/e2e.mjs`: All checks passed (exit code `0` on isolated scratch server/temp DB).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-16 — Mandatory filename on character generation tool to prevent overwrites
> "when character generation tool is called, make to also pass the filename mandatory, as the tool is create same name file and overwriting all files."

Status: **done**.
- Root cause confirmed in `data/app.db` (`227 - Wife System Roman Script`): calling `video_agent__create_character_sheet` without `variant_id`/`lighting`/`outfit` defaulted all sheets to `neutral_signature.png`, causing variants to overwrite each other on disk.
- `server/services/builtin/videoAgentServer.js`: made `filename` mandatory on `create_character_sheet` (`required: ['name', 'description', 'filename']`) and mandatory on every entry in `sheets[]` (`sheets.items.required: ['filename']`) when multiple sheets are generated; added safe filename normalization (`normalizeSheetFilename()`), duplicate-filename rejection within the same batch, and an overwrite guard (`overwrite: false` by default, throwing a `PolicyError` if the target file already exists unless `overwrite: true` is passed).
- `server/services/builtin/policy.js`: updated `describeCall` for `video_agent__create_character_sheet` to show the target `filename`.
- `server/db.js` & `server/services/chatService.js`: updated the `Video Production Agent` system persona (plus auto-upgrade check) and `videoAgentGuide` to require unique mandatory `filename` arguments on `create_character_sheet`.
- Verified:
  - `node --check` clean on `server/db.js`, `server/services/chatService.js`, `server/services/builtin/policy.js`, `server/services/builtin/videoAgentServer.js`, and `test/video-agent.mjs`.
  - `test/video-agent.mjs`: 14 passed, 0 failed (covers schema requirements, rejecting missing top-level `filename`, rejecting missing `sheets[i].filename`, rejecting duplicate filenames in the same batch, and rejecting collisions with an existing file unless `overwrite: true`).
  - `test/builtin-tools.mjs`: 62 passed, 0 failed.
  - `test/auth.mjs`: 46 passed, 0 failed.
  - `test/context-compress.mjs`: 34 passed, 0 failed.
  - `test/upstream-retry.mjs`: 16 passed, 0 failed.
  - `test/e2e.mjs` (isolated scratch port & temp DB): All checks passed (exit code `0`).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-16 — Default race to European / White and add `race` flag to character generation
> "character as by default european descent/race white people by defualt when not mentioned. add a flag in character gen for race."

Status: **done**.
- `server/services/builtin/videoAgentServer.js`: added optional `race` string parameter to `video_agent__create_character_sheet` inputSchema, stored `race` on `project.characters[charId]` and returned it in tool JSON output; when `race` is omitted and no racial/ethnic descriptor is mentioned in `description` (ignoring clothing/hair/eye color words like `"black"`, `"brown"`, `"white"` unless paired as racial terms), defaults `race` to `'European / White'` and injects `'White European descent'` into the character sheet prompt and `appearance_directive` (used in shot generation); when `race` is passed (e.g. `'East Asian'`), injects `${race} descent`.
- `server/services/builtin/policy.js`: displays `race: <value>` in `describeCall` when `race` is provided.
- `server/db.js` & `server/services/chatService.js`: updated the `Video Production Agent` system persona (plus auto-upgrade check) and `videoAgentGuide` to document the `race` flag and `'European / White'` default.
- Verified:
  - `node --check` clean on `server/db.js`, `server/services/chatService.js`, `server/services/builtin/policy.js`, `server/services/builtin/videoAgentServer.js`, and `test/video-agent.mjs`.
  - `test/video-agent.mjs`: 14 passed, 0 failed (covers `race` schema flag, default `European / White` + `White European descent` injection even with `"black rain jacket"` in outfit, and explicit `race: "East Asian"` override).
  - `test/builtin-tools.mjs`: 62 passed, 0 failed.
  - `test/auth.mjs`: 46 passed, 0 failed.
  - `test/context-compress.mjs`: 34 passed, 0 failed.
  - `test/e2e.mjs` (isolated scratch port & temp DB): All checks passed (exit code `0`).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-17 — Separate first-frame and last-frame parameters for MiniMax H3 video generation and batch
> "minimax h3 mcp video gen and add batch when first fram is used from last video last frame, it treats the first frame as last frame. to fix it add a serparte parameter for the first and another parameter for last frame. first frame of current video can use the last frame from the last generated video. do not mix up. inspect the issue and plan it first."

Status: **done**.
- Root cause:
  1. `add_to_video_batch` / `insert_to_video_batch` previously exposed a confusingly named `use_prev_last_frame` boolean, while `generate_video` / `edit_video` lacked a dedicated boolean to pull the last generated video's last frame into `first_frame` vs `last_frame`.
  2. Prompt instructions (`MINIMAX_H3_PROMPT_RULES`) did not forbid writing `"<Picture N> is the last frame of the previous shot"` when chaining into `first_frame`, causing MiniMax H3 Ref2VA to treat the chained opening frame as the ending frame.
- `server/services/builtin/videoServer.js`:
  - Exposed strictly separate `first_frame`, `first_frame_from_last_video`, `last_frame`, and `last_frame_from_last_video` parameters on `generate_video`, `edit_video`, `add_to_video_batch`, and `insert_to_video_batch`, and removed `use_prev_last_frame` from advertised MCP schemas while keeping `use_prev_last_frame` internally as a backward-compatible alias in `normalizeVideoItemAliases()`, `resolveStandaloneMediaInputs()`, and `process_video_batch`.
  - Updated `resolveStandaloneMediaInputs()` and `process_video_batch` (`seq > 1` via `$PREV_LAST_FRAME`, `seq === 1` via `extractVideoFrame({ video: undefined, which: 'last' })`) so `first_frame_from_last_video` binds exclusively to `first_frame` and `last_frame_from_last_video` binds exclusively to `last_frame`, with unique `.png` temp filenames in `extractVideoFrame()` to prevent sub-second overwrites.
  - Updated `MINIMAX_H3_PROMPT_RULES`, `sanitizeSingleBatchItemInput()`, and `summarizeBatchItemLine()`.
- `server/services/chatService.js` & `server/services/builtin/policy.js`: updated `videoSystemGuide` (including requiring `<Picture N> is the first frame of [Shot 1]` even when continuing from the previous video's last frame) and `videoCallExtra()` approval summaries.
- `test/batch-media.mjs`: added schema, `describeCall`, standalone `generate_video`/`edit_video`, and batch `add_to_video_batch`/`insert_to_video_batch`/`process_video_batch` separation tests.
- Verified:
  - `node --check` clean on `server/services/builtin/videoServer.js`, `server/services/chatService.js`, `server/services/builtin/policy.js`, and `test/batch-media.mjs`.
  - `test/batch-media.mjs`: 41 passed, 0 failed.
  - `test/video-and-llm-lifecycle.mjs`: 49 passed, 0 failed.
  - `test/video-progress-and-prompt.mjs`: 16 passed, 0 failed.
  - `test/video-agent.mjs`: 14 passed, 0 failed.
  - `test/builtin-tools.mjs`: 62 passed, 0 failed.
  - `test/auth.mjs`: 46 passed, 0 failed.
  - `test/context-compress.mjs`: 34 passed, 0 failed.
  - `test/e2e.mjs` (isolated scratch server on port 3199 + temp DB): All checks passed (exit code `0`).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-17 — Update video agent lighting, portrait 416x768, 35 steps, BGM, dialogue pacing, and close-up camera rules
> "fix the video agent , to alway use high mordern lighting or day light, potrait mode 768×416, 35 steps, background music, use dialogues always at 3-5 words per secs rate and no dialogue when necessary. and camera to close up most to the time and on long dialogues focus to character and then cut other characters and back to main characters."

Status: **done**.
- Confirmed with user that portrait `WIDTHxHEIGHT` is `416x768` (416 wide × 768 tall, vertical).
- `server/services/builtin/videoAgentServer.js`:
  - Updated `VIDEO_AGENT_DEFAULTS` (`steps: 35`, `video_size: '416x768'`, `min_words_per_second: 3`, `words_per_second: 5`) and `defaultProject().style` (bright high modern lighting or crisp natural daylight, close-up intimate framing, shallow depth of field).
  - Updated `analyzeDialoguePacing()` to track `min_words`, `actual_words_per_second`, `within_target_rate`, and `pacing_status` (`'silent'`, `'sparse'`, `'optimal'`, `'over_budget'`), allowing silent 0-word shots and validating spoken dialogue at 3–5 words/sec (max 40 words per 8s shot).
  - Updated `buildShotRef2VaPrompt()`: guarantees high modern lighting or crisp natural daylight in visual style, defaults camera framing to tight close-up, automatically compiles a 3-cut shot/reverse-shot cutaway on long dialogues (`[Shot 1]` tight close-up on speaking character -> `[Shot 2]` close-up reaction of other character -> `[Shot 3]` back to tight close-up on main character), omits dialogue tags on silent shots, and sets a non-empty cinematic background music default for `non_diegetic_music:` (never `N/A`).
  - Updated `init_project`, `plan_shots`, `generate_shots`, `create_audio_asset`, and `writeStoryboardMarkdown()` accordingly.
- `server/db.js` & `server/services/chatService.js`: updated the `Video Production Agent` system persona (plus auto-upgrade conditions on existing DBs) and `videoAgentGuide` with `steps: 35`, `video_size: "416x768"`, `3-5 words/sec` (or silent when unnecessary), bright high modern lighting or natural daylight, background music, close-up framing, and long-dialogue shot/reverse-shot cutaways.
- `test/video-agent.mjs`: updated assertions for `416x768`, `35` steps, `min_words_per_second: 3`, and persona text, and added tests for silent shots, `3-5 words/sec` pacing, lighting, non-empty BGM, close-up default, and 3-cut reaction sequences on long dialogue.
- Verified:
  - `node --check` clean on `server/services/builtin/videoAgentServer.js`, `server/db.js`, `server/services/chatService.js`, and `test/video-agent.mjs`.
  - `test/video-agent.mjs`: 15 passed, 0 failed.
  - `test/builtin-tools.mjs`: 62 passed, 0 failed.
  - `test/auth.mjs`: 46 passed, 0 failed.
  - `test/context-compress.mjs`: 34 passed, 0 failed.
  - `test/e2e.mjs` (isolated scratch server on port 3199 + temp DB): All checks passed (exit code `0`).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-18 — Add Maya2-Native TTS, ACE-Music V1, and fix MiniMax H3 pause/resume
> "add maya2-native tts and acemusic v1 support. they need the llm server to be closed and restarted after done.
>
> Minimax h3 when paused there is no way to resume and on pausing the tool call ends. the tool call should not end.
> Pause currebt = will pause instantly the gufo engine pause
> Pause after current = will pause the next video. it will start the llm server but the tools call will wait for resume and on resume the llm will be close and the video mdodel will restart and resume the video generation"

Status: **done**.
- **Maya2-Native TTS (`maya2_tts`) & ACE-Music V1 (`acemusic`)**:
  - `server/services/builtin/ttsServer.js`: exported shared helpers (`postJsonBinary`, `splitSpeechText`, `parseWavBuffer`, `encodeWav`, `optionalNum`, `loadReferenceAudioBuffer`, `defaultOutPath`).
  - `server/services/builtin/maya2TtsServer.js`: built-in `maya2_tts` MCP server (`list_voices`, `speak`, `clone_voice`, `speak_batch`) with `resolveMaya2Config`, `isMaya2ModelDir`, `loadMaya2Voices`, `normalizeMaya2Language`, `stopMaya2TtsServer`, supporting 12 Indian/English languages, 20 voices, zero-shot voice cloning via multipart `POST /api/tts`, and `withGpuExclusive(..., { manageLlm: true })` so the LLM server stops before generation and restarts after completion.
  - `server/services/builtin/aceMusicServer.js`: built-in `acemusic` MCP server (`get_status`, `generate_music`, `generate_music_batch`) with `resolveAceMusicConfig`, `isAceMusicModelDir`, `stopAceMusicServer`, launching via `gufo.exe serve ... tts --model <dir>`, calling `POST /v1/audio/speech` (with `3000 -> 3001` token nudge for 120s duration), and `withGpuExclusive(..., { manageLlm: true })`.
  - Registered both servers in `server/services/builtin/index.js` (`BUILTIN_SERVERS`, `stopAllBuiltin()`), classified `tts` (`music` vs `tts`) and `asr` in `server/services/builtin/gpuMedia.js` (`classifyGufoCommand()`), added `describeCall()` summaries in `server/services/builtin/policy.js`, enabled inline audio extraction in `server/services/chatService.js` (`extractToolAudioFiles()`), added `SERVER_ALIASES` in `server/services/subagentService.js`, added `maya2_tts_model_script` / `acemusic_model_script` settings validation in `server/routes/settings.js`, and added Settings UI fields (`#set-maya2_tts_model_script`, `#set-acemusic_model_script`) in `public/index.html` / `public/app.js`.
- **MiniMax H3 Pause & Resume**:
  - `server/services/builtin/videoServer.js` & `server/routes/chat.js` (`POST /api/chat/video-batch/pause`): replaced `activeVideoBatches` with `activeVideoRuns` supporting both `process_video_batch` and standalone `generate_video` / `edit_video`.
  - **Pause current**: instantly sends `POST /v1/videos/:id/pause` inside `pollVideoJob`, keeps the tool call alive in `waitForResume` while paused, and on Resume sends `POST /v1/videos/:id/resume` to continue generation.
  - **Pause after current**: lets the current clip finish cleanly, exits `withGpuExclusive` to stop Gufo and restart the LLM server, keeps `process_video_batch` waiting in `waitForResume` (`paused_between_clips`), and on Resume re-enters `withGpuExclusive` (stopping the LLM server, restarting MiniMax H3, and completing remaining clips/upscaling/merge).
  - `public/index.html`, `public/styles.css`, `public/app.js`: added `#btn-vp-resume` (`▶ Resume`) in `#dlg-video-progress` and inline `.tool-resume-btn` on active paused tool chips, kept Cancel available while paused, and refreshed LLM health on `paused_between_clips`/`resuming`.
- **Verified**:
  - `node --check` clean on all created/modified `.js`/`.mjs` files (`syntax-ok:True`).
  - `test/maya2-acemusic.mjs`: 10 passed, 0 failed.
  - `test/batch-media.mjs`: 42 passed, 0 failed.
  - Sequential suites (`RISRIGPT_LLM_MANAGE=0` where applicable): `test/tts.mjs` 7 passed, `test/asr.mjs` 4 passed, `test/llm-preflight.mjs` 17 passed, `test/video-and-llm-lifecycle.mjs` 49 passed, `test/video-progress-and-prompt.mjs` 16 passed, `test/video-agent.mjs` 15 passed, `test/builtin-tools.mjs` 62 passed, `test/auth.mjs` 46 passed, `test/context-compress.mjs` 34 passed, `test/e2e.mjs` All checks passed (exit code `0`).
  - Headless Chrome UI test (`run-e2e-and-ui.mjs`): 9 passed, 0 failed + visual screenshot verification of Settings (`02-settings-scripts.png`), Video Progress running/Pause buttons (`03-running-modal.png`), `Paused (Gufo)` modal & Resume (`04-paused-gufo-modal.png`), paused tool chip with inline Resume (`05-paused-chip.png`), and `Paused (LLM ready)` modal & Resume (`06-paused-after-modal.png`).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-18 — Play audio files in Files explorer and chat messages
> "in files and chat message allow to play audio files."

Status: **done**.
- **Server audio streaming & chat detection/persistence**:
  - `server/routes/files.js`: added `AUDIO_MIME` (`.wav`, `.mp3`, `.ogg`, `.oga`, `.flac`, `.m4a`, `.aac`, `.opus`, `.weba`), updated `conversationFsRouter.get('/raw')` to serve audio inline with `Content-Type`, `Accept-Ranges: bytes`, and HTTP `206 Partial Content` range seeking (keeping `?download=1` as attachment), and updated `/attach-server` MIME resolution.
  - `server/services/chatService.js`: added `AUDIO_EXT_RE` and included audio files in `findNewImages()` so audio files created on disk during a turn emit `file_created` and persist on the assistant message (`audioChip`).
  - `server/routes/chat.js`: imported `sanitizeUserAttachedFiles()` (policy-validated via `runWithPolicy` + `resolvePath`, capped at 20 files), accepted optional `files` on `POST /api/chat`, and persisted valid workspace attachments in `messages.files` for user messages.
- **Files explorer UI** (`public/index.html`, `public/app.js`, `public/styles.css`):
  - Added `<button class="fb-kind-pill" data-kind="audio">Audio</button>` filter pill in `#files-kind-pills`.
  - Extended `PREVIEW_AUDIO`, `AUDIO_EXT_RE`, `fileTypeMeta()`, `renderFilesEntries()`, Server File Picker icons, and composer `renderAttachments()` icons (`🎵`).
  - Added `previewFile()` handler for `PREVIEW_AUDIO` with centered `.file-preview-audio-card`, `<audio controls preload="metadata">`, and `‹ Prev` / `Next ›` (`ArrowLeft`/`ArrowRight`) navigation across folder audio files.
  - Added `#dlg-files` `close` listener to pause active `<audio>` / `<video>` elements when closing the modal.
  - Updated `sendMessage()` in `public/app.js` to include non-primary uploaded/attached workspace files in `POST /api/chat` (`files`) so user-attached audio renders inline as a playable `audioChip`.
- **Chat message Markdown audio embeds** (`public/markdown.js`, `public/styles.css`):
  - Extended `FILE_EXT_RE`, added `AUDIO_EXT_RE`, `isLocalAudioPath()`, `audioPlayUrl()`, and `renderAudioEmbed()` for both `[label](audio)` and `![alt](audio)` links pointing to local workspace or `http(s)` audio files, protecting generated HTML in `codes` so underscores in filenames never get mangled by italic formatting.
  - Added `.md-audio-embed` and `.file-preview-audio*` / `.fb-ext-badge.is-aud` / `.file-grid-media.is-audio` styles across dark/light themes and desktop/mobile viewports.
- **Verified**:
  - `node --check` clean on `server/routes/files.js`, `server/routes/chat.js`, `server/services/chatService.js`, `public/app.js`, `public/markdown.js`.
  - `verify-audio-playback.mjs` (API + headless Chrome UI on scratch server/temp DB): `16 passed, 0 failed` (real `206` range requests, out-of-policy file rejection, `findNewImages` disk `.wav` `file_created` & persistence, Files `Audio` filter, `tone_one.wav` playback, `Next ›` navigation to `tone_two.wav`, pause-on-dialog-close, user-attached `.wav` chip playback & reload persistence, Markdown `[...]` / `![...]` / ``[`...`]`` audio embeds without underscore mangling, and dark desktop + light mobile screenshots inspected).
  - Sequential regression suites (`RISRIGPT_LLM_MANAGE=0`): `test/builtin-tools.mjs` (`62 passed, 0 failed`), `test/auth.mjs` (`46 passed, 0 failed`), `test/context-compress.mjs` (`34 passed, 0 failed`), `test/maya2-acemusic.mjs` (`10 passed, 0 failed`), and `test/e2e.mjs` (`All checks passed`, exit code `0` on scratch port 3109).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-18 — Fix ACE-Music V1 PowerShell `$ModelDir` resolution error
> "Access denied: ACE-Music V1 model directory not found or incomplete at \"$ModelDir\" (set RISRIGPT_ACEMUSIC_MODEL_DIR or ACE-Music script in Settings)."

Status: **done**.
- Root cause: `C:\AI\gufo\start_music_ui.ps1` defines `[string]$ModelDir = "C:\AI\gufo-acemusic-v1-Models"` and launches `gufo.exe serve tts --model "$ModelDir"`. `parseScriptVars()` extracted `--model "$ModelDir"` into `cliModel = "$ModelDir"` without expanding PowerShell variables, so `resolveAceMusicConfig()` picked literal `"$ModelDir"` ahead of `$ModelDir` assignment fallback.
- `server/services/builtin/gpuMedia.js` (`parseScriptVars`): added `psVars` (`PSSCRIPTROOT` default, `Join-Path $PSScriptRoot ...`, `[type]$Var = "..."` / `$env:VAR = "..."` assignments), expanded `$Var` / `${Var}` / `$env:VAR` inside `expand()`, and made `pickFlag()` drop values still containing unexpanded `%VAR%` or `$Var` tokens.
- `server/services/builtin/aceMusicServer.js` (`resolveAceMusicConfig`): filtered candidate paths against unexpanded `%VAR%` / `$Var` tokens before selecting the resolved model directory.
- `test/maya2-acemusic.mjs`: added PowerShell `$ModelDir` expansion & unexpanded-var filtering regression test.
- Verified:
  - `node --check` clean on `server/services/builtin/gpuMedia.js`, `server/services/builtin/aceMusicServer.js`, `test/maya2-acemusic.mjs`.
  - Direct host script resolution check (`resolveAceMusicConfig()` + `isAceMusicModelDir()`): `modelDir: 'C:\\AI\\gufo-acemusic-v1-Models'`, `valid: true`.
  - Sequential suites (`RISRIGPT_LLM_MANAGE=0`): `test/maya2-acemusic.mjs` (`11 passed, 0 failed`), `test/video-and-llm-lifecycle.mjs` (`49 passed, 0 failed`), `test/builtin-tools.mjs` (`62 passed, 0 failed`).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-19 — Mid-conversation model change uses old model ID
> "mid conversation if model is changed, then it is not working. it is only trying to use the old model id."

Status: **done**.
- Root cause: `newConversation()` in `public/app.js` sent `model: state.settings.model || null` when creating a chat, pinning the old global model onto `conversations.model`. Since there is no per-chat model picker in the UI, changing the model in Settings (`PUT /api/settings`) updated `settings.model` while `turnConfig()` in `server/routes/chat.js` still forced `if (conversation.model) cfg.model = conversation.model`.
- Fixes:
  - `public/app.js`: stopped sending `model` from `newConversation()` so new chats inherit `settings.model` dynamically, and cleared `c.model = null` on `state.conversations` after `saveSettings()`.
  - `server/routes/settings.js`: imported `db` and cleared `conversations.model = NULL` whenever `PUT /api/settings` updates `model`, so existing conversations also switch to the new Settings model immediately.
  - `server/routes/chat.js`: updated `turnConfig()` to respect an explicit `body?.model` override before falling back to `conversation.model`.
- Verified:
  - `node --check` clean on `server/routes/settings.js`, `server/routes/chat.js`, `public/app.js`.
  - Targeted verification (`verify-model-switch.mjs` on scratch server + temp DB): `old-model-id` -> `new-model-id` (on a pinned existing chat) and `new-model-id` -> `third-model-id` (on an unpinned new chat) all passed.
  - Test suites (`RISRIGPT_LLM_MANAGE=0`): `test/builtin-tools.mjs` (`62 passed, 0 failed`), `test/auth.mjs` (`46 passed, 0 failed`), `test/context-compress.mjs` (`34 passed, 0 failed`), and `test/e2e.mjs` (`All checks passed` on scratch port 3109).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-19 — Resume still refers to old model ID
> "i am trying to resume. it still refers to old model id."

Status: **done**.
- Root cause: `data/app.db` already had `settings.model = 'GUFO-MODEL'`, while existing conversations (`231`, `230`, `228`, ...) still had old model IDs (`mistral5`, `qwen3.8-flash-next-unsloth-q4-k-xl`, etc.) stored in `conversations.model`. Because the earlier fix only cleared `conversations.model` on `PUT /api/settings`, resuming an existing conversation after restarting (without re-saving Settings) still hit `if (!body?.model && conversation.model) cfg.model = conversation.model;` in `server/routes/chat.js`.
- Fixes:
  - `server/routes/chat.js`: removed the `conversation.model` override in `turnConfig()` so send, resume/continue, regenerate, and compact always use `body?.model` or the current `getSetting('model')`.
  - `server/routes/conversations.js`: removed the `full.model` override in `POST /:id/generate-title` so title generation also uses the current `getSetting('model')`.
- Verified:
  - `node --check` clean on `server/routes/chat.js` and `server/routes/conversations.js`.
  - `verify-model-switch.mjs` (scratch server + temp DB): confirmed stale pinned conversations use current Settings `model` on turn 1 and on `continue: true` resume without re-saving Settings, and explicit `body.model` overrides still work (`[ 'new-model-id', 'new-model-id', 'third-model-id', 'third-model-id' ]`).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-21 — Inbuilt Python support with per-chat venv and optional global mode
> "allow inbuilt python support and all python will run in env for each chat. if user want the python can can run globally as well."

Status: **done**.
- **Shared Python environment manager (`server/services/builtin/pythonEnv.js`)**:
  - Manages isolated per-chat virtual environments at `<chat_workdir>/.venv` (lazy creation with in-flight promise deduplication, `cleanBaseEnv()` stripping inherited `VIRTUAL_ENV`/`PYTHONHOME`/`__PYVENV_LAUNCHER__`, UTF-8 defaults `PYTHONIOENCODING=utf-8` / `PYTHONUTF8=1` / `PYTHONUNBUFFERED=1`, case-insensitive Windows `Path` handling).
  - `detectGlobalPython()` honors the optional `builtin_python_executable` setting or probes `py -3` / `python` / `python3` (Windows) / `python3` / `python` (POSIX), spawning the resolved `executable` directly (no leftover `-3` flag).
  - `prepareShellEnvForPython()` activates `<chat_workdir>/.venv` in `shell__run_command` / `shell__start_command` (creating it lazily only when the command invokes Python tooling at command position or reusing an existing `.venv`), and strips `VIRTUAL_ENV` when `python_env_mode === 'global'`.
- **Built-in `python` MCP server (`server/services/builtin/pythonServer.js`, registered in `server/services/builtin/index.js`)**:
  - 8 tools: `env_info` (read-only), `run_python`, `run_python_file`, `install_packages`, `uninstall_packages`, `list_packages` (read-only), `create_venv`, `reset_venv`.
  - Runs multiline code via temp `.py` file (cleaned up in `finally`), respects `resolveCwd()` / `resolvePath()` / `shellTimeoutMs()`, enforces user-controlled `python_env_mode` (tools cannot override `venv` to `global`), refuses `create_venv` / `reset_venv` in `global` mode, and rejects leading `-` flag injection in `packages`.
  - Tracks active foreground Python child processes and kills them via `stopAllPythonProcesses()` in `stopAllBuiltin()`.
- **Shell Windows quoting fix (`server/services/builtin/shellServer.js`)**:
  - Exported `killTree`, integrated `prepareShellEnvForPython()`, and passed `windowsVerbatimArguments: true` with outer `"..."` wrapping for `cmd.exe /d /s /c` so quoted `python -c "..."` commands run cleanly on Windows.
- **Per-chat policy, DB migration, settings, sub-agent & prompt integration**:
  - `server/db.js`, `server/routes/conversations.js`, `server/services/builtin/policy.js`, `server/services/mcpManager.js`, `server/routes/settings.js`, `server/services/subagentService.js`, `server/services/chatService.js`: added `python_enabled` (default `1`) and `python_env_mode` (`'venv'` default | `'global'`) to `conversations` (with sub-chat inheritance, API validation, and `mcpManager.allTools()` filtering), added `builtin_python_executable` setting with validation and cache invalidation, added `python__*` approval descriptions (`Chat .venv` vs `Global Python`), added `SERVER_ALIASES` in `subagentService.js`, and added a concise Python environment note in `chatService.js`.
- **UI controls (`public/index.html`, `public/app.js`)**:
  - Added `#co-python-mode` (`Env` | `Global`) and `#co-python-on` switch inside `#chat-options` (shared between the blank-chat inline panel and the `+` popup), synced with the `python` row in Built-in MCP (`chatOffServers()`, `setServerEnabled()`).
  - Added optional **Python executable (optional)** input (`#set-builtin_python_executable`) in Settings → Tools.
- **Verified**:
  - `node --check` clean on all 13 modified/created JS/MJS files.
  - `test/python.mjs`: **32 passed, 0 failed** (including offline `.whl` install/import/list/uninstall, Chat A vs Chat B isolation, `restricted` file access, `reset_venv`, `.venv` skipped by recursive listing, global mode, shell activation + non-Python skip + Windows quoted `python -c`, approval prompts labeling `Chat .venv` vs `Global Python`, read-only `env_info`, and `python_enabled=0`).
  - Regression suites (`RISRIGPT_LLM_MANAGE=0`): `test/builtin-tools.mjs` (`64 passed, 0 failed`), `test/auth.mjs` (`46 passed, 0 failed`), `test/context-compress.mjs` (`34 passed, 0 failed`), and `test/e2e.mjs` (`All checks passed` on scratch port `3109`, temp DB removed).
  - Headless Chrome UI verification + inspected screenshots: blank-chat inline panel (`1400×900` dark & light, `390×844` mobile), `Global` persistence across reload, Built-in MCP switch sync with `#co-python-on`, Settings → Tools `#set-builtin_python_executable`, and `+` popup after sending a message.
- **Requires a server restart + page reload** of the running port-3000 instance for the server-side and client changes to take effect.
> "when creating chat folder, the naming will be alway using underscore in place of special characters."

Status: **done**.
- `server/db.js` (`sanitizeFolderTitle()`): updated to normalize to `NFC`, replace all non-letter/non-combining-mark/non-number runs (`/[^\p{L}\p{M}\p{N}]+/gu`) — covering Windows-reserved characters, punctuation, symbols, hyphens, whitespace, and existing underscores — with a single `_`, trim leading/trailing underscores, and slice to 80 code points before trimming trailing underscores.
  - Applies automatically to `defaultChatWorkdir()` (`{aitemp_root}/{id} - {sanitized_title}`, or `{aitemp_root}/{id}` if empty) and `syncDefaultChatWorkdir()` (initial first-turn auto-title and AI title generation).
  - Keeps the `<num> - <title>` prefix format and `isDefaultChatWorkdir()` matching existing legacy spaced folders untouched.
  - Preserves Unicode scripts with combining marks (e.g. Devanagari `"नमस्ते दुनिया!"` → `"नमस्ते_दुनिया"`).
- `test/builtin-tools.mjs`: added checks verifying special characters become underscores (`My: Cool/Chat? (v2.1) & notes!` → `<id> - My_Cool_Chat_v2_1_notes`) and symbol-only titles fall back to `<id>`.
- Verified:
  - `node --check` clean on `server/db.js` and `test/builtin-tools.mjs`.
  - Direct unit check (`sanitizeFolderTitle`, `defaultChatWorkdir`, `isDefaultChatWorkdir`, `syncDefaultChatWorkdir`): 18 passed (including Unicode combining marks, Windows-reserved chars, ellipsis/em-dash, collapsing/trimming underscores, 80-char cutoff, and legacy spaced folder sync).
  - Test suites (`RISRIGPT_LLM_MANAGE=0`): `test/builtin-tools.mjs` (`64 passed, 0 failed`), `test/auth.mjs` (`46 passed, 0 failed`), `test/context-compress.mjs` (`34 passed, 0 failed`), and `test/e2e.mjs` (`All checks passed` on scratch port 3109, temp DB removed).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.


### 2026-12-21 — Add support for restart self
> "add support for restart self."

Status: **done**.
- **Self-restart coordinator (`server/services/selfRestart.js`)**:
  - Exports `BOOT_ID` (UUID per server boot), `STARTED_AT`, `isRestarting()`, `serverBootInfo()`, `registerShutdownHandler()`, `prepareSelfRestart({ force, logFile, exitCode })`, and `triggerSelfRestart({ exitCode, delayMs })`.
  - Checks `activeRuns()` and `backgroundTasks.runningCount()` before restarting; returns `{ conflict: true, active_runs, active_tasks }` when work is running unless `force: true` is passed.
  - Spawns a tiny detached Node waiter (`process.execPath -e ...`, inheriting `process.env` and passing only the small JSON spec via `RISRIGPT_RESTART_SPEC`) that waits until `parentPid` exits before launching the replacement process with the same binary, args (stripping `--watch`), cwd, environment, and (on Windows) elevation / interactive desktop session — avoiding `EADDRINUSE`, pipe leaks, UAC prompts, and Windows env-var size limits.
  - Writes replacement startup lines to `RISRIGPT_LOG_FILE` (or `logs/server.log` when `NODE_ENV === 'production'`); supports external supervisor mode via `RISRIGPT_RESTART_EXIT_CODE=<0..255>`.
- **Server lifecycle & health identity (`server/index.js`, `server/services/builtin/index.js`, `server/routes/settings.js`)**:
  - `GET /api/health` now includes `pid`, `boot_id`, `started_at`, `restarting`, `restarted_from`, and `restart_count`.
  - Graceful `shutdown()` in `server/index.js` guards against re-entry, runs `stopAll()` (with 2s bound; also calls `stopGpuChild()` in `stopAllBuiltin()`), closes SSE/keep-alive connections promptly via `server.closeIdleConnections?.()` / `server.closeAllConnections?.()`, closes SQLite cleanly, and logs resumed PID on startup when `RISRIGPT_RESTARTED_FROM` is set.
  - Added admin-only `POST /api/settings/restart-self` (`requireAdmin`, optional `{ force }`): returns `409` with `needs_confirm: true` if runs/tasks are active without `force`, `409` if already restarting, `500` if waiter spawn fails, and `200` before triggering shutdown on response `finish`/`close` (with 500ms fallback).
- **UI controls (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Relabeled `#btn-restart-server` to `🔄 Restart AI` for clarity and added admin-only full-width `🔁 Restart App` (`#btn-restart-app`) in the sidebar footer (`.side-link-span`).
  - Added **App Server** card in Settings → **Tools & Workspace** (`#settings-app-server-card`) showing live `PID · up <duration>` and `🔁 Restart RiSriGPT` (`#btn-settings-restart-app`), plus `Restart RiSriGPT app` in the Command Palette (`Ctrl+K`) for admins.
  - `restartSelfApp()` confirms when `409 needs_confirm` is returned, polls `/api/health` until a new `boot_id` (and `!restarting`) responds, then automatically reloads the browser page.
- **Verified**:
  - `node --check` clean on `server/services/selfRestart.js`, `server/index.js`, `server/routes/settings.js`, `server/services/builtin/index.js`, `public/app.js`, and `test/self-restart.mjs`.
  - `test/self-restart.mjs`: **22 passed, 0 failed** (401 unauth, 403 non-admin, two consecutive real self-restarts with session & DB persistence, `restarted_from` / `restart_count`, log file continuity, active background task conflict check, and `RISRIGPT_RESTART_EXIT_CODE=42` supervisor mode).
  - Headless Chrome UI test (`verify-self-restart-ui.mjs`) + inspected screenshots (dark sidebar, mobile 390px sidebar, dark & light Settings → Tools & Workspace): **10 passed, 0 failed** (non-admin hiding/disabling, admin controls & live PID/uptime, real click-to-restart + automatic page reload staying signed in as `alice`).
  - Regression suites (`RISRIGPT_LLM_MANAGE=0`): `test/builtin-tools.mjs` (**64 passed, 0 failed**; first run hit a 1s UTC second-boundary flake on `updated_at`), `test/auth.mjs` (**46 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), `test/e2e.mjs` (**All checks passed** on scratch port 3109).
- **Requires a one-time manual server restart** of the running port-3000 instance (`restart-server.bat`) to load the new self-restart feature; future restarts can then be triggered from inside RiSriGPT.

### 2026-12-21 — Allow Chrome tools to open currently signed-in profiles
> "in chrome tools allow to open current signed prodiles as well."

Status: **done**.
- Because Chrome 136+ blocks `--remote-debugging-port` on the default User Data directory and Chrome 144+ exposes opt-in remote debugging via `chrome://inspect/#remote-debugging` (`DevToolsActivePort`, WebSocket-only), added two sanctioned paths for `chrome` while keeping the private automation profile (port 9222) as the default and keeping `edge` untouched (11 tools):
  - **`server/services/builtin/cdp.js`**:
    - Added `browserSupportsProfiles()`, `findUserDataDir()` (respects `RISPRIGPT_CHROME_USER_DATA_DIR`), `listBrowserProfiles()` (reads `Local State` metadata only — directory, display name, `signedIn`, `lastUsed`, `activeTime`; skips deleted dirs; never reads cookies, passwords, tokens, or emails), `resolveBrowserProfile()` (exact dir/name, keywords `last_used`/`default`/`signed_in`, unique substring, clear errors on ambiguous/missing matches), `openBrowserProfile()` (spawns Chrome with `--profile-directory=<dir>` without `--remote-debugging-port`, passing `--user-data-dir` only when `RISPRIGPT_CHROME_USER_DATA_DIR` is explicitly set; never tracked in `running`, so `stopBrowsers()` never kills the user's Chrome).
    - Added `readDevToolsActivePort()`, `BrowserSession` (browser-level WebSocket multiplexing `sessionId` via `Target.getTargets` / `Target.createTarget` / `Target.closeTarget` / `Target.attachToTarget` with `flatten: true` + `Target.detachFromTarget`), `attachBrowser()`, `getAttachedInfo()`, and `detachBrowser()`. `stopBrowsers()` closes attached WebSockets only and never kills Chrome.
  - **`server/services/builtin/browserServer.js`**:
    - Added read-only `chrome__list_profiles` (Chrome now exposes 12 tools; Edge stays at 11).
    - Extended `chrome__open` with optional `profile` and `attach` (`true` attaches CDP to running signed-in Chrome via `DevToolsActivePort`; `false` detaches and returns to the private automation profile). Rejects unsafe combinations (`profile` + `headless`/`port`, `attach` + `headless`/`port`, `javascript:`/`vbscript:` URLs on OS launch). When attached, `list_pages` and all page tools (`navigate`, `page_text`, `evaluate_js`, `click`, `fill`, `press_key`, `wait_for_selector`, `screenshot`, `close_page`) route transparently through the cached browser-level WebSocket session so the user only approves Chrome's prompt once.
  - **`server/services/builtin/policy.js`**: updated `describeCall()` for `chrome__open`/`edge__open` to show distinct approval titles for signed-in profile launch, attach, and open+attach.
  - **`server/services/builtin/index.js`**: updated the `chrome` built-in server description.
  - **`test/automation.mjs`**: updated `chrome` expected tool count to 12, wired `RISPRIGPT_CHROME_USER_DATA_DIR` to a fake `Local State` directory, and added checks for `list_profiles`, `open` validations, and real Chrome `DevToolsActivePort` WebSocket attach/detach.
- **Verified**:
  - `node --check` clean on `cdp.js`, `browserServer.js`, `policy.js`, `index.js`, and `test/automation.mjs`.
  - Isolated unit & real-Chrome 159 `DevToolsActivePort` attach script (`verify-chrome-profiles.mjs`): **8 passed, 0 failed** (including real `Local State` discovery without leaking emails, full attach/reuse/`navigate`/`page_text`/`click`/`fill`/`evaluate_js`/`press_key`/`wait_for_selector`/`screenshot`/`close_page`/`stopBrowsers`/detach lifecycle without killing Chrome, and invalid/missing/stale error paths).
  - Regression suites (`RISRIGPT_LLM_MANAGE=0`): `test/builtin-tools.mjs` (**64 passed, 0 failed**), `test/auth.mjs` (**46 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), `test/e2e.mjs` (**All checks passed** on scratch port 3109), plus live HTTP API Chrome checks (`list_profiles`, `open({ attach: true })`, `navigate`, `page_text`, `close_page`, `open({ attach: false, port: 9444 })`).
  - Not run: full `test/automation.mjs` (avoided connecting to and closing tabs in the already-running port-9222 Chrome PID 26780); visible OS profile launch via `open({ profile })` was not triggered on the live desktop; `chrome://inspect/#remote-debugging` manual UI prompt was not clicked.
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-21 — Enable Settings-disabled MCP tools for a single chat
> "if i switch off mcp tools from settings, allow to enabled them in chat for that chat only."

Status: **done**.
- **Per-chat override column & policy (`server/db.js`, `server/services/builtin/policy.js`)**:
  - Added `conversations.mcp_enabled TEXT` (JSON array of MCP server names explicitly enabled for that chat only even when switched off in Settings; default `null`).
  - Added `enabledServers` to `BASE_POLICY` / `normalizePolicy()`, plus `hasPolicyContext()` and `chatEnabledServer()`.
- **On-demand connection, scoping & cleanup (`server/services/mcpManager.js`, `server/routes/conversations.js`, `server/routes/mcp.js`, `server/services/chatService.js`, `server/services/subagentService.js`)**:
  - `mcpManager.js`: deduplicated concurrent `connectServer()` calls, guarded stale `client.onclose`, added `isServerGloballyEnabled()`, `countChatsEnablingServer()`, `ensureServerConnected()`, `ensureChatServersConnected()`, `disconnectIfUnused()`, and `updateServerInChatOverrides()`.
  - `allTools(conversation, { ignoreChatDisabled })` exposes globally enabled connected servers plus Settings-off servers in `conversation.mcp_enabled` (without leaking them to other chats or global `allTools()`). `callTool()` enforces the same guard whenever a policy context is active.
  - `statusList()` keeps `status: 'disabled'` for globally off servers while returning `live_status`, `error`, `tools`, and `active_chat_count` only to admins (`includeSecrets`).
  - `routes/conversations.js`: added `mcp_enabled` to `POLICY_COLUMNS`, `GET /`, `POST /` (including sub-chat inheritance), and `PATCH /:id`; rejects invalid/unknown/conflicting names with `400` and non-admin attempts to enable Settings-off servers with `403`; keeps `mcp_enabled`/`mcp_disabled` disjoint and syncs `files_enabled`/`shell_enabled`/`python_enabled`; connects newly added Settings-off servers on create/patch and disconnects unused ones on disable or chat delete.
  - `routes/mcp.js`: clears stale `mcp_enabled` overrides when a server is switched back on globally, renames/removes them on rename/delete, and reconnects edited Settings-off servers that are still active in a chat.
  - `chatService.js` and `subagentService.js`: call `ensureChatServersConnected(conversation)` before listing tools so overrides recover after restart, and scope sub-agent candidates to `allTools(conversation, { ignoreChatDisabled: true })`.
- **UI (`public/app.js`, `public/styles.css`)**:
  - Admins can toggle Settings-off built-in and custom MCP servers on for one chat (both in the blank-chat setup panel and the `+` popup, and synced with `#co-files-on` / `#co-shell-on` / `#co-python-on`).
  - Shows `Settings off` when off, green/red live dot + `this chat` badge (plus tool count on desktop setup) when enabled for that chat only, `N chat-only` in the footer hint, and `on in N chat(s)` next to `disabled` in Settings → MCP Servers.
  - Non-admins see Settings-off switches disabled (including `#co-*-on`, dimmed via `.pm-row.off .switch:disabled`).
  - Compact `.plus-menu` hides `.pm-mcp-count` when `.chat-only` so server names stay readable next to `this chat`.
- **Verified**:
  - `node --check` clean on all modified server/client/test JS files.
  - New `test/mcp-chat-override.mjs`: **36 passed, 0 failed** (built-in & custom stdio connect on demand, Chat A vs Chat B isolation, sub-chat inheritance, disconnect on disable/delete, editing disabled server in use, clearing stale override when globally enabled, validation/conflicts, `AUTH_DISABLED=0` non-admin `403` and scrubbing, sub-agent isolation, and `callTool` guard).
  - Regression suites (`RISRIGPT_LLM_MANAGE=0`): `test/builtin-tools.mjs` (`64 passed, 0 failed`), `test/auth.mjs` (`46 passed, 0 failed`), `test/context-compress.mjs` (`34 passed, 0 failed`), and `test/e2e.mjs` (`All checks passed` on scratch port 3109).
  - Headless Chrome UI verification + inspected screenshots (dark, light, 390px mobile, Settings → MCP Servers `on in 1 chat`, `+` popup with `this chat`, and non-admin disabled state): **6 passed, 0 failed**.
- **Requires a server restart + page reload** of the running port-3000 instance for the changes to take effect.

### 2026-12-21 — Fix Chrome open profile / remote debugging attach
> "chrome open profile not working. it is not able to acces. i enabled remote debbuging but still when allowed it is not able to work."

Status: **done**.
- **Root causes found** (verified against conv 230 in `data/app.db`, live Chrome 159.0.8154.108, and `DevToolsActivePort`):
  1. **Passing `port: 9222` broke live attached sessions**: `chrome__open({ attach: true })` and `chrome__list_pages` actually succeeded after the user clicked Allow, **but** subsequent calls (`chrome__navigate`, `chrome__evaluate_js`) passed `port: 9222` (advertised in the tool schema as `"DevTools port. Default 9222."`). `ensureBrowser()` skipped `curAttach` whenever `hasPort` was true, hit HTTP `http://127.0.0.1:9222/json/version` (which returns `404 Not Found` on Chrome 144+/159's WebSocket-only `chrome://inspect/#remote-debugging` server), spawned a second Chrome on `9222`, and timed out after 20s (`"Google Chrome did not open its debugging port 9222 in time."`). `open` also detached `curAttach` whenever `explicitPort` was set.
  2. **Stale `DevToolsActivePort` detection missing**: when Chrome exited or was launched with `--remote-debugging-port=9222` on the default `User Data` dir (which Chrome 136+ blocks and suppresses `chrome://inspect/#remote-debugging`), `DevToolsActivePort` stayed on disk pointing to a closed port, and `list_profiles` / `open` falsely reported `"Remote debugging is enabled"`.
  3. **Cold-launch race & error detail**: `open({ profile, attach: true })` only waited a fixed 600ms; `BrowserSession.open()` rejected on `error` before `close` could report the WebSocket close code/reason; `withPage()` picked `chrome://inspect/#remote-debugging` ahead of normal web tabs if it appeared first.
- **Fixes (`server/services/builtin/cdp.js`, `server/services/builtin/browserServer.js`)**:
  - `ensureBrowser()` now reuses an active attached session when `attach === undefined && !headless` and `port` is omitted, equals `curAttach.port`, or equals `def.defaultPort`. `open` only detaches on `attach: false`, `headless: true`, or a different non-default port.
  - Updated `PORT_ARG` descriptions on Chrome tools to tell models to omit `port` when attached to a signed-in profile (and `open` reminds after attaching).
  - Added TCP loopback check `isPortReachable()` and `checkRemoteDebuggingStatus(kind)` (never sends an HTTP/WS Upgrade, so never triggers Chrome's Allow dialog). Used in `list_profiles`, `list_pages`, `open({ profile })`, and `attachBrowser()` to detect stale `DevToolsActivePort` files and fail fast with clear Chrome 136+ guidance (do not launch Chrome with `--remote-debugging-port` on the default `User Data` dir).
  - `ensureBrowser()` now detects an already-occupied WebSocket-only port immediately (suggesting `attach: true` or another port) instead of spawning a doomed Chrome and waiting 20s.
  - `open({ profile, attach: true })` polls up to 5s for `DevToolsActivePort` to become reachable instead of a hardcoded 600ms sleep.
  - `BrowserSession.open()` captures the `close` event code/reason and elapsed seconds; `withPage()` skips `chrome://` and `chrome-extension://` tabs when choosing the default tab.
- **Verified**:
  - `node --check` clean on `server/services/builtin/cdp.js`, `server/services/builtin/browserServer.js`, and `test/chrome-profile-attach.mjs`.
  - New `test/chrome-profile-attach.mjs` (raw RFC 6455 WebSocket-only Chrome 144+/159 mock returning 404 on `/json/*`): **12 passed, 0 failed**.
  - Live real Chrome 159 headless `DevToolsActivePort` check (isolated temp user-data dir): `list_profiles`, `open({ attach: true })`, `navigate({ port: attachPort })`, `evaluate_js({ port: 9222 })`, `close_page({ port: 9222 })`, and `detachBrowser` all passed without killing Chrome.
  - Regression suites (`RISRIGPT_LLM_MANAGE=0`): `test/builtin-tools.mjs` (**64 passed, 0 failed**), `test/auth.mjs` (**46 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), and `test/e2e.mjs` (**All checks passed** on scratch port 3109).
- **Action needed**: restart the port-3000 RiSriGPT server, AND close the currently running Chrome launched with `--remote-debugging-port=9222` on the default `User Data` dir, reopen Chrome normally, confirm `chrome://inspect/#remote-debugging` is enabled, then attach via `open` with `attach: true`.

### 2026-12-21 — Add YouTube video upload feature using Chrome profile
> "add video upload to youtube feature using chrome profile. it will ask me select the profile."

Status: **done**.
- **Shared YouTube upload engine (`server/services/builtin/youtubeUpload.js`)**:
  - Uses `cdp.js` (`listBrowserProfiles`, `resolveBrowserProfile`, `checkRemoteDebuggingStatus`, `openBrowserProfile`, `attachBrowser`, `listTargets`, `withPage`, `evaluate`, `waitForReady`) — never reads cookies, passwords, tokens, or emails, never launches `--remote-debugging-port` on the default `User Data` dir, and never kills the user's Chrome.
  - Validates video (`.mp4/.m4v/.webm/.mov/.mkv/.avi`) and optional thumbnail (`.png/.jpg/.jpeg/.webp`) through `resolvePath()` under the active chat policy (`restricted` vs `full`).
  - Defaults `visibility` to `'private'` and `made_for_kids` to `false`; supports `title` (clamped 100 chars), `description` (5000 chars), `tags`, `thumbnail_path`, `visibility` (`private`/`unlisted`/`public`), `made_for_kids`, and `save_as_draft`.
  - Walks open Shadow DOM roots (resetting the visited `Set` per call) to open Create → Upload videos, sets files via CDP `DOM.setFileInputFiles`, fills title/description/tags, selects audience & visibility, detects Google sign-in / missing channel / stale `DevToolsActivePort`, emits live progress updates, and returns `videoUrl` + `studioUrl`.
  - Checks `AbortSignal` between steps so cancelling stops cleanly without touching Chrome.
- **Built-in MCP tool (`server/services/builtin/browserServer.js`, `server/services/builtin/policy.js`, `server/services/builtin/index.js`, `server/services/subagentService.js`)**:
  - Added `chrome__upload_youtube_video` (`destructive: true`; Chrome now exposes **13** tools; updated `test/automation.mjs`).
  - When `profile` is omitted (as instructed in the tool description), the handler dynamically imports `currentTurnContext()` from `../chatService.js` (avoiding circular ESM TDZ) and calls `requestQuestion()` to open RiSriGPT's interactive profile picker (`#dlg-question`) listing all Chrome profiles (`Name (Dir)`, `Signed in` / `Not signed in`, `last used`) before uploading. Cancellation aborts without launching Chrome.
  - Added `describeCall()` approval summary for `chrome__upload_youtube_video` showing file, title, visibility, and profile (or `"will prompt to select Chrome profile"`), plus `youtube`/`yt` aliases in `subagentService.js`.
- **Admin-only HTTP routes (`server/routes/youtube.js`, `server/index.js`)**:
  - Mounted at `/api/conversations/:id/youtube` behind `requireAdmin` (single-user `AUTH_DISABLED=1` users are admin): `GET /profiles`, `POST /open-profile` (`debug` or `studio`), and SSE `POST /upload` (requires explicit `profile`, verifies ownership + `chrome` enabled for the chat + `resolvePath()` policy).
- **UI (`public/index.html`, `public/app.js`, `public/styles.css`)**:
  - Added admin-only `▲ YouTube` buttons in chat video chips (`.file-chip-video`, excluded from the click-to-open-video-dialog handler), Files explorer video preview (`.file-preview-upscale`), and the video player dialog (`#vp-dlg-yt`).
  - Added `#dlg-youtube-upload` modal: **no Chrome profile pre-selected** (submit and `Open debug page` stay disabled until you pick a profile), live remote-debugging status bar (`active` / `stale` / `off`) with `Refresh` + `Open debug page`, title + live counter, description, visibility (`Private` default), audience (`Not made for kids` default), tags, optional thumbnail path, `Save as draft` checkbox, SSE progress bar + **Allow** reminder, Stop/Cancel support, and clickable YouTube/Studio result links.
- **Verified**:
  - `node --check` clean on all modified and created JS/MJS files.
  - `test/youtube-upload.mjs`: **26 passed, 0 failed** (validation, Shadow-DOM real headless Chrome 159 upload with `DOM.setFileInputFiles` for video + thumbnail + all fields + `saveAsDraft` + stale `DevToolsActivePort`, auth/admin/chat-policy HTTP gates, and interactive profile picker prompt via `requestQuestion`).
  - `test/chrome-profile-attach.mjs`: **12 passed, 0 failed**.
  - Regression suites (`RISRIGPT_LLM_MANAGE=0`): `test/builtin-tools.mjs` (`64 passed, 0 failed`), `test/auth.mjs` (`46 passed, 0 failed`), `test/context-compress.mjs` (`34 passed, 0 failed`), and `test/e2e.mjs` (`All checks passed` on scratch port 3109).
  - Headless Chrome UI verification + inspected screenshots (Files explorer preview button, modal dark unselected/selected, light selected, 390px mobile): **3 passed, 0 failed**.
- **Action needed**: restart the port-3000 RiSriGPT server and reload the browser page for the server-side and client changes to take effect.

### 2026-12-21 — Optimize the coding agent
> "optimize the coding agent"

Status: **done**.
- **`files` tools ([filesServer.js](server/services/builtin/filesServer.js))**:
  - Fixed `verifySyntax()` for ESM `.js`/`.mjs` files (`vm.Script` previously rejected every `import`/`export`), adding `node --input-type=module --check` fallback while keeping fast `vm.Script` validation for CJS and classic JS.
  - Upgraded `checkDelimiters()` to handle Python `#` comments & triple quotes, PowerShell `#` / `<# #>` comments, here-strings & backtick escapes, JS/TS/TSX regex literals, template literal `${...}` nesting, JSX apostrophes, escaped backslashes, and exact `line, col` errors.
  - Enhanced `files__edit_file`: atomic multi-edit `edits` array support, CRLF/LF-tolerant matching preserving original line endings, closest-line diagnostic hints, binary/size guards, line-delta summaries, and placeholder blocking for target/replacement elision strings.
  - Updated `files__read_file` to default to `250` lines with a `12000`-char line-boundary budget and explicit `offset=<nextLine>` continuation hint.
  - Fixed `globToRegExp` (`**/` matches root and nested files), path-glob matching in `search_files`/`search_text`, raised `search_text` scan cap from 200 KB to 2 MB, added whole-file pre-check before splitting lines, hoisted `query.toLowerCase()`, added `max_depth` to `list_directory`, and added non-blocking syntax warnings to `write_file`. Kept exactly 14 `files` tools.
- **Approvals, abort cleanup & shell/Python ([policy.js](server/services/builtin/policy.js), [factory.js](server/services/builtin/factory.js), [shellServer.js](server/services/builtin/shellServer.js), [pythonServer.js](server/services/builtin/pythonServer.js))**:
  - Added `files__edit_file` single/multi-edit diff preview in `describeCall()`.
  - Forwarded MCP `extra.signal` in `factory.js` so cancelling `shell__run_command` or `python__*` immediately kills the child process tree instead of leaving orphans.
  - Added `StringDecoder('utf8')`, accurate head+tail truncation tracking, UTF-8 PowerShell encoding setup, PowerShell temp-script support in `start_command`, compact timeout output (no duplicated `summary`), and aligned `timeout_seconds` docs.
- **Context & compaction ([context.js](server/services/context.js))**:
  - Fixed `clampToGroup()` bug where `rows.find()` jumped back to message #1 instead of the exact owning assistant row for `tool_call_id` (preventing compaction on long tool-heavy chats).
  - Extended `pruneToolCallPayload()` to also elide bulky `files__edit_file` `target` and `edits[]` entries while keeping `path`; included `has_image` in `chooseCompressCutoff()`; accounted for `system` tokens in `trimMessagesInPlace()` and avoided redundant `estimateTokens` calls.
- **Chat loop & sub-agents ([chatService.js](server/services/chatService.js), [subagentService.js](server/services/subagentService.js), [subagentServer.js](server/services/builtin/subagentServer.js))**:
  - Fixed `extractRawToolCalls()` to parse ALL `<parameter=...>` tags (previously `.exec()` dropped every parameter after the first) and preserve raw string fields; exported `clampText`, `extractRawToolCalls`, and `normalizeToolCall` for reuse by `subagentService.js`.
  - Applied `pruneToolCallPayload()` in `buildMessages()` so cross-turn prompts match `context.js` and preserve KV-cache prefix consistency.
  - Raised `MAX_TOOL_RESULT_CHARS` to `12500` with line-boundary clamping, injected a concise coding guide with `Working folder:` and safe capped `AGENTS.md` / `RISRIGPT.md` / `.risrigpt.md` loading (<= 8 KB inline, pointer when larger), parallelized contiguous read-only `files__*` tool calls in order, skipped `findNewImages()` recursive walks on read-only rounds, and added identical-call loop detection (warns at 3, stops at 5).
  - Fixed sub-agent `file_changes` tracking by forwarding `turnMessageId` from `subagentServer.js` (previously `runObj?.turnMessageId` was `undefined`), clamped tool outputs, pruned completed write/edit payloads, ran `trimMessagesInPlace()`, throttled `subagent_tool_generating`, passed `prompt_cache_key`/`reasoning_effort`/`max_tokens`, and reported invalid JSON arguments explicitly.
- **Verified**:
  - `node --check` clean on all 9 modified server files and `test/coding-agent-opt.mjs`.
  - `test/coding-agent-opt.mjs`: **33 passed, 0 failed**.
  - `test/builtin-tools.mjs`: **64 passed, 0 failed**; `test/subagent.mjs`: passed (exit 0); `test/context-compress.mjs`: **34 passed, 0 failed**; `test/auth.mjs`: **46 passed, 0 failed**; `test/tool-cancel.mjs`: **7 passed, 0 failed**; `test/python.mjs`: **32 passed, 0 failed**; isolated `test/e2e.mjs` (port 3117 / mock 8897, temp DB removed): **All checks passed**.
  - Note: `public/styles.css` showed pre-existing/unrelated modifications in `git status` and was left untouched.
  - Not run: `test/gui-agent-fix.mjs` (launches Notepad/Calculator on the live desktop) and browser UI tests (no UI files edited by this task).
- **Requires a server restart** of the running port-3000 instance for the server-side changes to take effect.

### 2026-12-21 — Access the current browser used to access RiSriGPT
> "add support to acces the current browser used to acces risrigpt."

Status: **superseded** by 2026-12-23 request removing `browser` tools and disallowing existing user profiles.
- **Client browser tracking (`server/services/browserClient.js`, `server/routes/browser.js`, `server/index.js`)**:
  - Tracks per-user, per-tab client identity (`client_id`, `browser` / `User-Agent`, URL/origin, `conversation_id`, and loopback `isLocal` flag) — zero cookies, passwords, tokens, or emails.
  - Detects Chrome (including `HeadlessChrome/`), Edge, Brave, Vivaldi, Opera, Firefox, Safari; marks remote LAN/phone clients as `isLocal: false` so host CDP is never misdirected.
  - Mounted `/api/browser`: `POST /session` and `GET /current` (non-admins see only their own client info; host `installed` / `remoteDebugging` / `attached` / tab details are admin-only), plus admin-only `POST /current/attach`, `POST /current/detach`, and `POST /current/open-debug`.
  - Forwarded `X-RiSriGPT-Client-Id` / `userAgent` through `POST /api/chat` → `startRun()` → `runChatTurn()` (`turnCtx`) so MCP tools know which exact browser tab sent the message even when RiSriGPT is open in multiple browsers at once.
- **Multi-Chromium CDP & tab/context matching (`server/services/builtin/cdp.js`, `server/services/builtin/youtubeUpload.js`)**:
  - Enabled `supportsProfiles: true` and `userDataCandidates` on Microsoft Edge (`edge://inspect/#remote-debugging`), plus added Brave, Vivaldi, and Opera definitions (with `inspectUrl`, `envPath`, and `envUserDataDir`).
  - Added `browserInspectUrl()`, `isSupportedBrowserKind()`, `listSupportedBrowsers()`, `openBrowserInspectPage()`, `setAttachedClientContext()`, and `findClientTabInSession()` (matches `window.__risrigptClient.clientId` → exact URL → origin, capturing the target's `browserContextId`).
  - `listTargets()` preserves `browserContextId`; `newTab()` creates tabs inside the matched `browserContextId` (profile window) with automatic fallback if unsupported.
  - Parameterized `youtubeUpload.js` and `server/routes/youtube.js` by `browserKind` (`chrome`, `edge`, `brave`, `vivaldi`, `opera`), defaulting to `'chrome'` for backwards compatibility.
- **Built-in `browser` MCP server (`server/services/builtin/browserServer.js`, `server/services/builtin/index.js`, `server/services/builtin/policy.js`, `server/services/subagentService.js`)**:
  - Registered new built-in `browser` server (**15** tools: `status`, `attach`, `open_url`, `list_profiles`, `list_pages`, `navigate`, `page_text`, `evaluate_js`, `click`, `fill`, `press_key`, `wait_for_selector`, `screenshot`, `close_page`, `upload_youtube_video`) that dynamically targets whichever Chromium browser and profile context is currently accessing RiSriGPT.
  - Edge now shares `list_profiles` and `upload_youtube_video` (**13** tools; updated `test/automation.mjs`).
  - Added `describeCall()` approval summaries for `browser__*` / `edge__upload_youtube_video` and aliases (`current_browser`, `active_browser`, `this_browser`) in `subagentService.js`.
- **UI (`public/index.html`, `public/app.js`, `public/styles.css`)**:
  - `public/app.js` detects the active browser (including `HeadlessChrome/`), persists an opaque `clientId` in `sessionStorage`, sets `window.__risrigptClient`, attaches `X-RiSriGPT-Client-Id` on `api()` calls, and reports in on settings load, chat switch, and tab visibility change.
  - Added **Current Browser** card (`#settings-browser-card`) in **Settings → Tools & Workspace** with live browser/debug/attach status and admin-only `↻ Refresh`, `Open debug page`, `Connect browser`, and `Detach` buttons, plus `Connect current browser` in Command Palette (`Ctrl+K`).
  - Updated `#dlg-youtube-upload` to default to the current supported browser (Chrome/Edge/Brave/Vivaldi/Opera) and display the actual browser label in profile prompts.
- **Verified**:
  - `node --check` clean on all modified and new JS/MJS files.
  - `test/current-browser.mjs`: **28 passed, 0 failed** (UA/hint detection, `clientId`/`conversationId` priority, Edge profiles & `edge://` URL, real headless Microsoft Edge `DevToolsActivePort` attach + `clientId` tab match + `open_url`/`wait_for_selector`/`click`/`evaluate_js`/`close_page`/`detach`, auth/admin/scrubbing gates on `/api/browser/*`, and `browser` 15 / `edge` 13 tool registration).
  - `test/youtube-upload.mjs`: **26 passed, 0 failed**.
  - Regression suites (`RISRIGPT_LLM_MANAGE=0`): `test/builtin-tools.mjs` (`64 passed, 0 failed`), `test/auth.mjs` (`46 passed, 0 failed`), `test/context-compress.mjs` (`34 passed, 0 failed`), and `test/e2e.mjs` (`All checks passed` on scratch port 3109).
  - Headless Chrome & Edge UI verification + inspected screenshots (`chrome-dark`, `chrome-light`, `chrome-mobile` 390px, `edge-dark`): **2 passed, 0 failed**.
- **Action needed**: restart the port-3000 RiSriGPT server and reload the browser page for the server-side and client changes to take effect.

### 2026-12-22 — video gen original variant as default
> "video gen original variant as default"

Status: **done**.
- **`server/services/builtin/videoServer.js`**:
  - Switched default `variant` from `'s3'` to `'original'` in `buildVideoRequest()`, `startVideoServer()` (manifest selects `vcfg.manifestS3` only when `variant === 's3'`, otherwise `vcfg.manifestOrig`), and `process_video_batch`.
  - Updated `variant` enum/descriptions on `BATCH_ITEM_PROPS` (`add_to_video_batch` / `insert_to_video_batch`), `generate_video`, `edit_video`, and `process_video_batch` to list `['original', 's3']` with `'original'` documented as default.
- **`server/services/chatService.js`**:
  - Updated `videoSystemGuide` to note default `variant: "original"` (FP8/INT8) and pass `variant: "s3"` only when Sulphur-3 INT8 is requested.
- **Tests**:
  - Updated `test/batch-media.mjs` and `test/video-progress-and-prompt.mjs` to set `RISRIGPT_VIDEO_MANIFEST_ORIG` alongside `RISRIGPT_VIDEO_MANIFEST` for their temp mock manifests.
  - Added default-`original` / explicit-`s3` checks in `test/video-and-llm-lifecycle.mjs`.
- **Verified**:
  - `node --check` clean on all modified JS/MJS files.
  - `test/video-and-llm-lifecycle.mjs` (`50 passed, 0 failed`), `test/video-progress-and-prompt.mjs` (`16 passed, 0 failed`), `test/batch-media.mjs` (`42 passed, 0 failed`), `test/video-agent.mjs` (`15 passed, 0 failed`).
  - `test/builtin-tools.mjs` (`64 passed, 0 failed` on rerun; first run hit a 1s clock-tick boundary on `updated_at`), `test/auth.mjs` (`46 passed, 0 failed`), `test/context-compress.mjs` (`34 passed, 0 failed`), and `test/e2e.mjs` (`All checks passed` on scratch port 3109).
- **Action needed**: restart the port-3000 RiSriGPT server for the server-side changes to take effect.

### 2026-12-22 — restart app must restart the node app
> "restart app must restart the node app"

Status: **waiting**. Verified from `logs/server.log` that clicking **Restart App** (`POST /api/settings/restart-self`) *did* restart the Node server (`PID 51020` → `PID 52596` at `2026-12-21T19:57:10.051Z`, and earlier `PID 56480` → `PID 18036` at `15:57:17.503Z`), and `test/self-restart.mjs` passed `22 passed, 0 failed`. At `01:27:24` IST (14 s later), `cmd.exe` (`PID 56996`) started a fresh `node.exe` (`PID 31808`, `restarted_from: null`), which already has the `videoServer.js` update live. Asking the user what symptom they saw or what behavior they want changed (e.g. invoking `restart-server.bat`, stopping lingering processes, or showing a post-reload PID-change confirmation) before editing `selfRestart.js` / `app.js`.

### 2026-12-23 — make original variant as default for video gen
> "make original variant as default for video gen."

Status: **done** (already in place from 2026-12-22 and live on port 3000).
- Audited all video generation paths in the workspace:
  - `server/services/builtin/videoServer.js`: `buildVideoRequest()`, `startVideoServer()` (manifest selects `manifestOrig` unless `variant === 's3'`), `SINGLE_BATCH_ITEM_PROPS`, `generate_video`, `edit_video`, and `process_video_batch` all default to `'original'`.
  - `server/services/builtin/videoAgentServer.js`: `VIDEO_AGENT_DEFAULTS.variant`, `init_project`, `plan_shots`, and `generate_shots` all default to `'original'`.
  - `server/services/chatService.js`, `server/db.js`, and `server/services/builtin/policy.js` all instruct/display `'original'` as default.
  - Confirmed running port-3000 Node server (`PID 32712`, started `2026-12-22 02:43:31`) is newer than the `2026-12-22 01:19:41` edits and ran `MiniMax H3 (original)` in conversation 236 on `2026-12-23`.
  - Noted that external standalone script `C:\AI\gufo\run-minimax-h3-ref2va-int8.cmd` still defaults its 5s interactive menu to Sulphur-3 (`[1]`); left untouched outside workspace unless user asks.
- **Verified**: `node --check` clean on `videoServer.js`, `videoAgentServer.js`, `chatService.js`; `test/video-and-llm-lifecycle.mjs` (`50 passed, 0 failed`), `test/video-agent.mjs` (`15 passed, 0 failed`). No server files changed, so no restart needed.

### 2026-12-23 — Chrome YouTube upload with C:\AI\ChromeProfile, no existing profiles, remove browser tools
> "on video upload using chrome, use user dir as C:\AI\ChromeProfile.
> do not allow to use existing created user profile. remove all tool asking so. also comletely remove browser tools."

Status: **done**.
- **Dedicated YouTube Chrome profile (`server/services/builtin/cdp.js`, `server/services/builtin/youtubeUpload.js`, `server/routes/youtube.js`)**:
  - Chrome YouTube uploads now always launch/reuse Chrome with `--user-data-dir=C:\AI\ChromeProfile` (on its own DevTools port `9229`, overridable via `RISRIGPT_YOUTUBE_CHROME_USER_DATA_DIR` / `RISRIGPT_YOUTUBE_CHROME_PORT` for isolated tests) and leave Chrome open on completion/error/cancel.
  - Added `isDefaultBrowserUserDataDir()` / `assertNotDefaultUserDataDir()` guards refusing Chrome/Edge's default User Data directories and subdirectories.
  - Removed all existing-profile discovery/attach/picker code (`listBrowserProfiles`, `resolveBrowserProfile`, `openBrowserProfile`, `openBrowserInspectPage`, `attachBrowser`, `detachBrowser`, `readDevToolsActivePort`, `buildProfileQuestion`, `extractProfileChoice`, `/youtube/profiles`, `/youtube/open-profile`).
  - Replaced `/api/conversations/:id/youtube` routes with `GET /status`, `POST /open-studio`, and `POST /upload` (rejects any `profile` argument with 400).
  - Fixed `driver.evaluate` -> `drv.evaluate` bug in `youtubeUpload.js` so real (non-mocked) Shadow-DOM uploads execute cleanly.
  - In `cdp.js`, `ensureBrowser()` auto-picks a free DevTools port when the default port is occupied by another non-HTTP-DevTools process (e.g., personal Chrome) and no explicit port was requested.
- **Removed `browser` tools & existing-profile tools (`server/services/builtin/browserServer.js`, `server/services/builtin/index.js`, `server/services/builtin/policy.js`, `server/services/subagentService.js`, `server/db.js`, `server/index.js`, `server/routes/chat.js`, `server/services/runManager.js`, `server/services/chatService.js`)**:
  - Completely removed built-in `browser` MCP server (`currentBrowserTools`, `server/routes/browser.js`, `server/services/browserClient.js`, `/api/browser`, `clientId`/`userAgent` tracking, `test/current-browser.mjs`, `test/chrome-profile-attach.mjs`).
  - Updated `ensureBuiltinServers()` in `server/db.js` to prune removed built-in rows (so stale `browser` rows in existing SQLite DBs are cleaned on boot).
  - Removed `list_profiles` from `chrome` and `edge`, removed `upload_youtube_video` from `edge`, removed `profile`/`attach` from `open` and `profile` from `chrome__upload_youtube_video` (explicitly rejecting them at runtime). `chrome` now exposes **12** tools; `edge` exposes **11** tools.
- **UI (`public/index.html`, `public/app.js`, `public/styles.css`)**:
  - Removed `#settings-browser-card`, `Connect current browser` palette action, `window.__risrigptClient` / `X-RiSriGPT-Client-Id`, and `.browser-card-actions`.
  - Simplified `#dlg-youtube-upload` to display `Chrome profile: C:\AI\ChromeProfile`, `↻ Refresh`, and `Open YouTube Studio`, removing the profile picker radio list and obsolete remote-debugging prompt note; submit is enabled immediately when Chrome is enabled for the chat.
- **Verified**:
  - `node --check` clean on all modified server, client, and test JS/MJS files.
  - `test/youtube-upload.mjs`: **32 passed, 0 failed** (dedicated `C:\AI\ChromeProfile` default & default-User-Data refusal, real headless Chrome Shadow-DOM upload + draft + sign-in detection, auth/admin/policy gates, 404 on removed routes, stale `browser` DB row pruning).
  - `test/automation.mjs`: **62 passed, 0 failed, 1 skipped** (screen screenshot skipped on locked desktop; Chrome 12 tools, Edge 11 tools, Windows 13 tools, `browser` absent, existing profile args rejected, full Chrome & Edge headless automation).
  - `test/builtin-tools.mjs`: **64 passed, 0 failed**; `test/auth.mjs`: **46 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**; `test/e2e.mjs`: **All checks passed** (on scratch port 3109).
  - Headless Chrome UI checks + inspected screenshots (`settings-tools.png`, `settings-mcp.png`, `yt-modal-dark.png`, `yt-modal-light.png`, `yt-modal-mobile.png`).
- **Action needed**: restart the port-3000 RiSriGPT server and reload the browser page for the server-side and client changes to take effect.

### 2026-12-23 — Share the same Chrome login session across every chat
> "the ssion should be same for every chat. i logged into google in chat but not able to access the login in another chat."

Status: **done**.
- **Root cause**: `chrome__*` automation tools previously created a separate profile folder per port (`%LOCALAPPDATA%\RiSriGPT\browser\chrome-<port>`, e.g. `chrome-9224` in chat 240 where Gmail was signed in), while `chrome__upload_youtube_video` used `C:\AI\ChromeProfile` on port `9229`. Logging in inside one chat therefore did not carry over to YouTube uploads or another chat using a different port.
- **Unified shared session (`server/services/builtin/cdp.js`, `server/services/builtin/browserServer.js`, `server/services/builtin/youtubeUpload.js`, `server/services/builtin/index.js`)**:
  - `resolveBrowserProfileDir('chrome')` and `resolveYoutubeChromeUserDataDir()` now share one single persistent profile directory: `C:\AI\ChromeProfile` (never port-suffixed; overridable via `RISRIGPT_CHROME_PROFILE_DIR` / `RISRIGPT_YOUTUBE_CHROME_USER_DATA_DIR` for isolated tests, always blocked from using default system User Data dirs).
  - `resolveBrowserProfileDir('edge')` likewise uses one non-port-suffixed persistent directory (`%LOCALAPPDATA%\RiSriGPT\browser\edge`).
  - Added `findRunningBrowserPort()` / `readDedicatedActivePort()` (reading only our own dedicated profile's `DevToolsActivePort` and probing HTTP `/json/version`) so `ensureBrowser()` and `ensureYoutubeChrome()` ALWAYS reuse the exact same running Chrome instance across every chat, every tool (general automation + YouTube upload), stale `port` arguments, and RiSriGPT restarts.
  - Default Chrome automation port unified to `9229`, `--disable-sync` removed by default so Google logins persist cleanly, and visible shared-profile browsers (`keepOpen: !headless`) are left open by `stopBrowsers()`.
- **Verified**:
  - `node --check` clean on all modified files.
  - `test/youtube-upload.mjs`: **33 passed, 0 failed** (confirms `resolveBrowserProfileDir('chrome') === 'C:\\AI\\ChromeProfile'` and `ensureBrowser('chrome')` reuses the exact same Chrome session & port as YouTube upload).
  - `test/automation.mjs`: **64 passed, 0 failed, 1 skipped** (confirms cookies & `localStorage` logged in from Chat 1 are immediately available in Chat 2 even with a stale `port: 9224` argument).
  - `test/builtin-tools.mjs`: **64 passed, 0 failed**; `test/auth.mjs`: **46 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**; `test/e2e.mjs`: **All checks passed** (on scratch port 3115).
- **Action needed**: restart the port-3000 RiSriGPT server for the server-side changes to take effect (note: existing login in `%LOCALAPPDATA%\RiSriGPT\browser\chrome-9224` was in the old port-keyed folder; once restarted, sign in once in the shared `C:\AI\ChromeProfile` window and every chat + YouTube upload will share it).

### 2026-12-23 — Chrome-only YouTube upload and Ask Gemini using top model
> "only in chrome implement youtuve video upload.
> also implement ask gemini using top model."

Status: **done**.
- **Confirmed Chrome-only YouTube upload**:
  - `upload_youtube_video` and `/api/conversations/:id/youtube/*` exist strictly for Google Chrome (`C:\AI\ChromeProfile`); `edge` has neither `upload_youtube_video` nor `ask_gemini` (11 tools).
- **Implemented `chrome__ask_gemini` (`server/services/builtin/geminiWeb.js`, `server/services/builtin/browserServer.js`, `server/services/builtin/index.js`, `server/services/builtin/policy.js`, `server/services/subagentService.js`)**:
  - Uses the shared Chrome session (`C:\AI\ChromeProfile`) to open `https://gemini.google.com/app` (fresh tab by default, or reuses an open Gemini tab with `new_chat: false`), checks for Google sign-in without touching personal Chrome profiles, and leaves Chrome open on completion/error/cancel.
  - Automatically opens Gemini's model switcher (`bard-mode-switcher` / menu overlay), scores all enabled non-upsell model items (`Ultra / Deep Think > Pro > Thinking > Fast / Flash`, version number tie-breaking, skipping disabled/locked/upgrade/non-model entries), and selects the **top available model** (with optional explicit `model` override).
  - Supports optional file/image attachments (`files`, validated via `resolvePath()`), enters prompts via CDP `Input.insertText` (with JS fallback), waits for response streaming to complete (Stop button gone + stable text / response action bar, respecting `AbortSignal` and `timeout_seconds`), and returns Gemini's response with the selected model label.
  - Registered exclusively on `chrome` (now **13** tools), added `describeCall('chrome__ask_gemini')`, and added `gemini: 'chrome'` alias in `subagentService.js`.
- **Verified**:
  - `node --check` clean on all modified and new JS/MJS files.
  - `test/ask-gemini.mjs`: **18 passed, 0 failed** (top-model ranking & upgrade/disabled skipping, version preference, explicit override, workdir policy, Chrome 13 / Edge 11 tool counts, approval summary, real headless Chrome E2E against Gemini Web mock with Pro selection + CDP file attach + streamed answer + sign-in detection + `stopBrowsers` keeping Chrome open).
  - `test/youtube-upload.mjs`: **33 passed, 0 failed**; `test/automation.mjs`: **64 passed, 0 failed, 1 skipped**; `test/builtin-tools.mjs`: **64 passed, 0 failed**; `test/auth.mjs`: **46 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**; `test/e2e.mjs`: **All checks passed** (on scratch port 3118).
- **Action needed**: restart the port-3000 RiSriGPT server for the server-side changes to take effect.

### 2026-12-23 — Fix YouTube upload staying in draft only
> "youtibe video upload did not work. it video is in draft only."

Status: **done**.
- **Root causes found in `server/services/builtin/youtubeUpload.js`** (confirmed via `data/app.db` run `msg 15093 -> 15094` which finished in 12s for a 21.8 MB video and returned two mismatched old dashboard video IDs):
  1. `ytcp-button#done-button` was clicked via outer `.click()` without checking `aria-disabled="true"` or the inner Shadow-DOM `<button>` disabled state, and without waiting for the raw file upload (`Uploading X%`) to finish first.
  2. Audience (`Made for kids`) and Visibility (`PRIVATE`/`UNLISTED`/`PUBLIC`) `tp-yt-paper-radio-button` elements were clicked once without verifying `aria-checked="true"` / `[checked]` or using CDP mouse click fallback for Polymer handlers.
  3. After clicking Save/Publish, the code slept 1.2s and immediately returned success without verifying that YouTube Studio actually saved (confirmation/share dialog appeared or upload wizard closed).
  4. `readLinksExpr` scanned the whole `document`, picking up old video URLs from the YouTube Studio dashboard behind the modal instead of scoping to `ytcp-uploads-dialog` / `ytcp-video-share-dialog`.
  5. `_allEls(root)` didn't descend into `root.shadowRoot` when `root` itself was a shadow host (fixed in both `youtubeUpload.js` and `geminiWeb.js`).
- **Fixes (`server/services/builtin/youtubeUpload.js`, `server/services/builtin/geminiWeb.js`)**:
  - Scoped wizard queries and URL extraction to `_dialogRoot()` (`ytcp-uploads-dialog`, `ytcp-video-share-dialog`, `tp-yt-paper-dialog`), with `_allEls` traversing `root.shadowRoot`.
  - Added `_isBtnEnabled()`, `_clickEl()` (targeting inner Shadow-DOM button / `#radioContainer`), `cdpClickPoint()` (`Input.dispatchMouseEvent`), and `selectStudioRadio()` (verifies `aria-checked="true"` / `checked` with CDP click retry).
  - Waits for raw upload (`Uploading X%`) to finish before clicking Save, waits for `#done-button` to be truly enabled, retries with a real CDP mouse click if needed, and **requires Save confirmation** (`ytcp-video-share-dialog`, `ytcp-uploads-still-processing-dialog`, `#done-button` gone, or confirmation text) — throwing a `PolicyError` if the wizard stays open in Draft instead of reporting false success.
- **Verified**:
  - `node --check` clean on `youtubeUpload.js`, `geminiWeb.js`, and `test/youtube-upload.mjs`.
  - `test/youtube-upload.mjs`: **34 passed, 0 failed** (Polymer `<ytcp-uploads-dialog>` Shadow DOM + `<ytcp-button id="done-button">` inner button + `aria-disabled` during `Uploading 45%` -> `Upload complete` + `<ytcp-video-share-dialog>` confirmation + ignoring old dashboard links + stuck-in-draft throws `PolicyError`).
  - `test/ask-gemini.mjs`: **18 passed, 0 failed**; `test/automation.mjs`: **64 passed, 0 failed, 1 skipped**; `test/builtin-tools.mjs`: **64 passed, 0 failed**; `test/auth.mjs`: **46 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**; `test/e2e.mjs`: **All checks passed** (on scratch port 3121).
- **Action needed**: restart the port-3000 RiSriGPT server for the server-side changes to take effect.

### 2026-12-23 — Wrong YouTube video URL returned (scraped old dashboard video)
> "and showing this is as the video. https://www.youtube.com/watch?v=TLqvQ-dc6I8
>
> it is not."

Status: **done**.
- **Root cause**: `readLinksExpr` previously matched any `youtube.com/watch?v=...` link across the whole `document`, which grabbed an unrelated YouTube help/tutorial or dashboard link (`https://www.youtube.com/watch?v=TLqvQ-dc6I8`) and a different dashboard video (`vdPrGx7R9Co`) for `studioUrl`.
- **Fix (`server/services/builtin/youtubeUpload.js`)**:
  - Replaced `makeReadLinksExpr` with `readDialogLinksExpr`, which searches **strictly** inside YouTube Studio's upload/share dialogs (`ytcp-video-share-dialog`, `ytcp-uploads-still-processing-dialog`, `ytcp-uploads-dialog`, `tp-yt-paper-dialog`) with zero `document` fallback.
  - Prioritizes `ytcp-video-info` / `.video-url-fadeable` / `#share-url` and matches ONLY the uploaded video's `youtu.be/<11-char-id>` or `youtube.com/shorts/<11-char-id>` link (never `youtube.com/watch?v=...` help/tutorial or dashboard links).
  - Derives `studioUrl` directly from that same extracted video ID (`https://studio.youtube.com/video/<id>/edit`), and refreshes links both after raw upload finishes and after Save confirmation.
- **Verified**: `node --check` clean; `test/youtube-upload.mjs`: **34 passed, 0 failed** (explicitly places `https://www.youtube.com/watch?v=TLqvQ-dc6I8` inside `ytcp-uploads-dialog` and old dashboard links outside, verifying both are ignored and only the uploaded `youtu.be/<id>` + matching `studio.youtube.com/video/<id>/edit` are returned).
- **Action needed**: restart the port-3000 RiSriGPT server for this fix (along with the draft/Save fix) to take effect.

### 2026-12-23 — Plan Antigravity IDE control feature
> "Is it possible to add feature that will control antigravity IDE. It will be a seperate feature and will be accessed by pressing a button.
> it should query list of IDE opened, open new IDE with folder or workspace file. and then write message to Antigravity IDE agent window. it should also be able to change the chat conversation, continue with conversation and create new conversation.
>
> plan it."

Status: **done**.
- **Backend (`server/services/antigravityIde.js`, `server/services/antigravityIdeLib.ps1`, `server/routes/ide.js`, `server/index.js`)**:
  - Mounted admin-only `/api/ide/*` (`requireAuth` + `requireAdmin`): `GET /status`, `GET /instances`, `POST /open`, `GET /instances/:hwnd/state`, `GET /instances/:hwnd/conversations`, `POST /instances/:hwnd/conversations/new`, `POST /instances/:hwnd/conversations/select`, `POST /instances/:hwnd/send`, `POST /instances/:hwnd/cancel`, `POST /instances/:hwnd/focus`.
  - Queries open Antigravity IDE windows via Win32 (`RWin::ListWindows()`), maps workspace folders from official `antigravity-ide.cmd --status`, and reads Agent panel state/transcripts (`Document Agent`, active conversation, idle/running status, model, permission preset, files changed, recent messages) via non-blocking async PowerShell + Windows UI Automation (dot-sourced from `antigravityIdeLib.ps1` to stay well under Windows' command-line length limit).
  - Opens new/reused IDE windows for folders or `.code-workspace` files via `antigravity-ide.cmd -n/-r` and persists recent workspaces in SQLite `settings` (`ide_recent_workspaces`).
  - Mutating actions (open, focus, switch conversation via sidebar + Search Conversations fallback, new conversation, send/continue via Unicode clipboard paste with clipboard restore, cancel) are serialized through an in-process async queue (`enqueueIdeAction`) with all user text passed strictly via `RI_*` environment variables.
- **Frontend (`public/index.html`, `public/app.js`, `public/styles.css`)**:
  - Added standalone admin-only header button `#btn-header-ide` (`🚀 IDE`) and `Ctrl+K` command palette entry opening `#dlg-ide-control`.
  - Two-pane control modal: open IDE window list with live status pills, inline Open Folder / `.code-workspace` bar with server folder/workspace browser (`/api/fs/browse`) and recent chips, conversation switcher & `＋ New Conversation`, live auto-syncing Agent transcript preview, and composer (`Send to IDE` to continue active conversation, `＋ New Chat & Send` to start fresh, `⏹ Stop` when running).
- **Verified**:
  - `node --check` clean on all new and modified JS/MJS files.
  - `test/ide-control.mjs`: **12 passed, 0 failed** (parser, path validation, serialized queue, recents persistence, 401/403 auth & admin gating, input validation, and live read-only `/status`, `/instances`, `/state`, `/conversations` against open Antigravity IDE windows).
  - `test/e2e.mjs`: **All checks passed**; `test/builtin-tools.mjs`: **64 passed, 0 failed**; `test/auth.mjs`: **46 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**.
  - Headless Chrome UI screenshots verified (zero console exceptions) across desktop dark (`1400×900`), desktop light (`1400×900`), and mobile (`390×844`) with mobile header/conversation wrapping polished.
  - Live mutating actions (`open`, `select`, `new`, `send`, `cancel`) were not triggered against the user's active IDE windows during automated testing to avoid interrupting your live sessions; they are ready to use once restarted.
- **Action needed**: restart the port-3000 RiSriGPT server for the new `/api/ide/*` routes and UI to take effect.

### 2026-12-23 — MiniMax H3 & Video Agent multi-segment long video and terminal prompt viewer
> "implement the above feature in C:\D_Drive\Ai_chat_app. in Minimax video gen and  video agent add support for long video.
>
> the tool call will be . Init long video, add segment and then process long video. (not a single tool call, but split into multiple tool call). Also option to add view edit and delete. 
>
> on tool call terminal allow to view the prompts."

Status: **done**.
- **Dedicated Long Video module (`server/services/builtin/longVideo.js`, `server/services/builtin/videoServer.js`)**:
  - Kept strictly separate from single-shot `/v1/videos` and batch video queues, targeting gufo's dedicated `/v1/long-videos` API (`POST /v1/long-videos`, `GET /v1/long-videos/{id}`, `GET /v1/long-videos/{id}/content`, `POST /v1/long-videos/{id}/pause`, `POST /v1/long-videos/{id}/resume`, `DELETE /v1/long-videos/{id}`).
  - Added 6 split tools to `minimax_video` (persisted per-chat in SQLite `long_video_plans` & `long_video_segments`):
    - `init_long_video`: shared settings (`size`, `variant`, `preset`, `steps`, `cfg_scale`, `seed`, `negative_prompt`, `audio_continuation` ON by default with `overlap_frames` `0|17|34` default `17`, optional `ace_music` ACE-Music V1 + lip-sync OFF by default, optional `driving_audio`, shared `first_frame`/`last_frame`, and separate shared `reference_images` `<=9` & `reference_audios` `<=3`). Explicitly rejects `s3_corrector` and conflicting `ace_music` + `driving_audio`.
    - `add_long_video_segment`: adds ONE segment per call (rejects monolithic `segments` array; supports optional 1-based `index` insert) with Ref2VA 6-section `prompt`, `seconds` (`5..14.375` or `1` for dev), optional per-segment `negative_prompt`, `seed`, `cut_transition`, `first_frame`/`last_frame`, and additional separate `reference_images`/`reference_audios`; enforces 10-minute (`600s` / `14,400` frames), 120-segment, and combined reference (`<=9` images, `<=3` audios, `<=12` total) limits.
    - `view_long_video` (`readOnly: true`): views shared config and every segment's prompt, negative prompt, duration, and separate references (or a single segment by `index`).
    - `edit_long_video`: edits shared settings (when `index` omitted) or an existing segment at 1-based `index` (including `move_to` reordering).
    - `delete_long_video`: deletes one segment by 1-based `index`, clears all segments (`segments_only: true`), or deletes the entire plan (`all: true`).
    - `process_long_video`: runs behind `withGpuExclusive`, passes `--music-model <aceMusicDir>` to `gufo.exe serve video` when `ace_music.enabled` is true, supports live Pause/Resume/Cancel, emits structured `prompts` + `prompt_meta` over `tool_progress`, saves the stitched MP4, and restarts the LLM server.
- **Video Agent Long Video support (`server/services/builtin/videoAgentServer.js`, `server/db.js`)**:
  - Added the matching 6 split long-video tools to `video_agent` (now 15 tools) stored in `studio/project.json` (`project.long_video`) and mirrored to `studio/storyboard.md` & `get_project_state`: `init_long_video`, `add_long_video_segment` (resolving project `character_refs`, `object_refs`, `location_ref`, `audio_refs`, validating dialogue pacing, and compiling Ref2VA prompts), `view_long_video`, `edit_long_video`, `delete_long_video`, and `process_long_video` (with optional SeedVR2 upscale into `studio/final/`).
  - Updated `policy.js` (`describeCall`), `index.js`, `chatService.js` (`videoSystemGuide`, `videoAgentGuide`, `LOOP_EXEMPT_TOOLS`), and seeded `Video Production Agent` persona.
- **Tool Call Terminal Prompt Viewer (`public/index.html`, `public/app.js`, `public/styles.css`, `server/services/builtin/gpuMedia.js`, `server/routes/chat.js`)**:
  - Added `Terminal Output` | `Prompts (N)` tabs inside `#dlg-video-progress` (the tool call terminal modal) with context-aware `Copy logs` / `Copy prompts` button and per-card `Copy` buttons.
  - Displays summary pills (`Size`, segment count, total duration, `Audio cont`, `ACE-Music V1`), ACE-Music caption & lyrics card, and per-segment cards showing full prompts, negative prompts, `Cut`/seed/duration badges, and separate image/audio reference pills.
  - Works live via `tool_progress` SSE (`prompts` / `prompt_meta`), from chip args for single/batch calls, and after page reloads via `GET /api/chat/:id/long-video`.
- **Verified**:
  - `node --check` clean on all 12 modified/created JS/MJS files.
  - New `test/long-video.mjs`: **9 passed, 0 failed** (registration, defaults, `s3_corrector` rejection, 10-min limit, separate image/audio ref limits, add/insert/view/edit/delete, multipart `/v1/long-videos`, `--music-model` ACE-Music V1, `video_agent` split pipeline, live SSE `tool_progress` prompts, and `GET /api/chat/:id/long-video`).
  - `test/video-agent.mjs`: **15 passed, 0 failed**; `test/video-progress-and-prompt.mjs`: **16 passed, 0 failed**; `test/batch-media.mjs`: **42 passed, 0 failed**; `test/video-and-llm-lifecycle.mjs`: **50 passed, 0 failed**; `test/builtin-tools.mjs`: **64 passed, 0 failed**; `test/auth.mjs`: **46 passed, 0 failed**; `test/context-compress.mjs`: **34 passed, 0 failed**.
  - Headless Chrome UI check + inspected screenshot (`long-video-terminal-prompts-dark.png`): verified `Prompts (3)` tab, ACE-Music V1 & segment cards, negative prompts, separate ref pills, and switching back to `Terminal Output`.
- **Action needed**: restart the port-3000 RiSriGPT server and reload the browser page for the server-side and UI changes to take effect.

### 2026-12-24 — Fix IDE message formatting and opening new Antigravity IDE
> "messages are not formatted as per antigravity. it comes in one single line for each message.
> opening new antigravity IDE is not working."

Status: **done**.
- **Fixed opening new Antigravity IDE (`server/services/antigravityIde.js`)**:
  - Root cause: spawning `cmd.exe /d /s /c "\"...Antigravity IDE\bin\antigravity-ide.cmd\" -n \"<path>\""` triggered Windows `cmd.exe /s` outer-quote stripping, breaking on the space in `Antigravity IDE`, while `stdio: 'ignore'` silently swallowed the error.
  - Added `runIdeCli()` which resolves sibling `Antigravity IDE.exe` + `resources/app/out/cli.js` and invokes them directly with `ELECTRON_RUN_AS_NODE=1` (matching `antigravity-ide.cmd` with zero `cmd.exe` quoting issues), captures exit code/stderr to surface any real launch error, and also powers `--status` workspace folder discovery cleanly.
- **Fixed message formatting (`server/services/antigravityIdeLib.ps1`, `public/app.js`, `public/styles.css`)**:
  - Root cause: `Read-AgentSnapshot` previously flattened all `Text` nodes with `-join ' '` + `-replace '\s+', ' '` and `renderIdeTranscript` rendered plain text, crushing every reply onto one line.
  - Rewrote the `Conversation Log` UIA reader using `TreeWalker.ControlViewWalker` to preserve Markdown structure: headings (`###`), bullet/nested lists (`ListItem`), tables (`Table` → Markdown pipe tables), blockquotes (`>`), inline code & file chips (merging wrapped split code spans), fenced code blocks, and paragraph breaks (`14px` vertical-gap threshold, 12,000-char limit).
  - Updated `renderIdeTranscript()` to render assistant turns with `renderMarkdown()` and user turns with `white-space: pre-wrap`, with full dark/light styling for headings, lists, blockquotes, tables, and inline code.
- **Verified**:
  - `node --check` clean on all modified files.
  - Live `openIdeWorkspace()` verified against a temporary folder: launched a brand new Antigravity IDE window (`totalInstances: 4 -> 5`), detected its `hwnd`, and cleanly closed the scratch window back to 4.
  - `test/ide-control.mjs`: **12 passed, 0 failed** (including `runIdeCli(['--version'])` check).
  - Standing suites: `test/e2e.mjs` (**all passed**), `test/builtin-tools.mjs` (**64 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), `test/auth.mjs` (**46 passed, 0 failed**).
  - Headless Chrome screenshots verified in dark & light modes (0 console exceptions) showing multi-paragraph, inline-code, and rich Markdown-rendered Agent turns.
- **Action needed**: restart the port-3000 RiSriGPT server and reload the page for both fixes to take effect.

### 2026-12-24 — Allow closing an Antigravity IDE instance
> "allow to close antigravity ide instance."

Status: **done**.
- **Backend (`server/services/antigravityIde.js`, `server/routes/ide.js`)**:
  - Added `closeIdeWindow(rawHwnd)` (serialized via `enqueueIdeAction`) and `POST /api/ide/instances/:hwnd/close` (admin-only).
  - Sends graceful `WM_CLOSE` (`0x0010`) strictly to the target window handle (`Assert-IdeWindow`) instead of killing the shared Electron PID, so other open Antigravity IDE windows stay untouched and unsaved-file prompts are respected. Polls up to 4 s to confirm closure, invalidates status cache, and returns `{ ok, hwnd, title, closed, instances }`.
- **Frontend (`public/index.html`, `public/app.js`, `public/styles.css`)**:
  - Added **✕ Close IDE** button (`#btn-ide-close-window`) in the selected IDE detail header and a compact `✕` close button (`.ide-card-close`) on every IDE window card in the left list.
  - Prompts for confirmation before closing, refreshes the open IDE list and badges, switches selection to the next remaining window (or shows the Open Folder panel if none remain), and reports if the window stayed open for an unsaved-files prompt.
- **Verified**:
  - `node --check` clean on all modified files.
  - Live end-to-end verification: opened a temporary workspace in a new Antigravity IDE window (`4 → 5`), closed only that window via `closeIdeWindow(hwnd)` (`closed: true`, `remaining: 4`), and cleaned up temporary recents.
  - `test/ide-control.mjs`: **12 passed, 0 failed** (including 403 non-admin, 400 invalid hwnd, and 404 stale hwnd checks on `/close`).
  - Standing suites: `test/e2e.mjs` (**all passed**), `test/builtin-tools.mjs` (**64 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), `test/auth.mjs` (**46 passed, 0 failed**).
  - Headless Chrome screenshots verified in desktop (`1400×900`) and mobile (`390×844`) with zero console errors.
- **Action needed**: restart the port-3000 RiSriGPT server and reload the page for the new `/close` endpoint and buttons to take effect.

### 2026-12-24 — Show dialog of changed files when clicking ide-sel-files
> "show a dialog of list of the files changes made when "ide-sel-files" is clicked."

Status: **done**.
- **Backend (`server/services/antigravityIdeLib.ps1`, `server/services/antigravityIde.js`, `server/routes/ide.js`)**:
  - Added `Read-ChangedFiles` in `antigravityIdeLib.ps1` to extract each modified file (`name`, `path`, `added`, `removed`) directly from the UIA rows above `N Files With Changes` (included in `Read-AgentSnapshot` / `getIdeState()` and available via `GET /api/ide/instances/:hwnd/changes` with optional `?expand=1` fallback).
  - Added `getIdeFileDiff(path)` and admin-only `GET /api/ide/file-diff?path=...` to inspect unstaged/staged `git diff` (or untracked file preview) for any changed file.
- **Frontend (`public/index.html`, `public/app.js`, `public/styles.css`)**:
  - Converted `#ide-sel-files` into a clickable button (`📄 N Files With Changes`) that opens `<dialog id="dlg-ide-files">` stacked cleanly over `#dlg-ide-control`.
  - Shows total file count, aggregate `+added` / `-removed` line stats, live filter search, **↻ Refresh**, each changed file with its path & line diff stats, and an inline color-coded **Diff** viewer when clicking any row or its **Diff** button.
- **Verified**:
  - `node --check` clean on all modified files.
  - `test/ide-control.mjs`: **13 passed, 0 failed** (including 403 non-admin, 400/404 validation, live read-only `/changes` parsing, and `/file-diff`).
  - Standing suites: `test/e2e.mjs` (**all passed**), `test/builtin-tools.mjs` (**64 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), `test/auth.mjs` (**46 passed, 0 failed**).
  - Headless Chrome screenshots verified clicking `#ide-sel-files` opens `#dlg-ide-files` in dark & light themes (`1400×900`, 0 console errors) with populated file rows and color-coded inline git diff.
- **Action needed**: restart the port-3000 RiSriGPT server and reload the page for the new `/changes` and `/file-diff` endpoints and dialog UI to take effect.

### 2026-12-24 — Maximize and normalize IDE dialogs
> "allow the dialog to be maximized and normalized."

Status: **done**.
- **UI (`public/index.html`, `public/app.js`, `public/styles.css`)**:
  - Added Maximize / Restore toggle buttons (`#btn-ide-maximize` in `#dlg-ide-control` and `#btn-ide-files-maximize` in `#dlg-ide-files`, switching `⛶` ↔ `❐` with `aria-pressed` and tooltip updates), plus double-clicking either dialog's `.ide-head` title bar to toggle maximize/normalize.
  - Added `.is-maximized` CSS rules expanding either dialog cleanly to `100vw × 100dvh` (`inset: 0`, `border-radius: 0`, `border: 0`) and restoring to its normal centered dimensions when toggled off.
- **Verified**:
  - `node --check public/app.js` clean.
  - Headless Chrome verification (`verify-ide-maximize.mjs`): `#dlg-ide-control` `1240×860` → `1400×900 (0,0)` → `1240×860`; `#dlg-ide-files` `860×680` → `1400×900 (0,0)` → `860×680`; 0 console errors; screenshot verified.
- **Action needed**: static-only change — just reload the browser page (no server restart needed if already running the latest backend).

### 2026-12-24 — Add Terminal section to execute commands via Antigravity IDE
> "add a terminal section to execute command via antigravity IDE.allow change folder in terminal in case of workspace."

Status: **done**.
- **Backend (`server/services/antigravityIdeLib.ps1`, `server/services/antigravityIde.js`, `server/routes/ide.js`)**:
  - Added `Find-TerminalTextarea`, `Test-IdeWorkspaceTrustPrompt`, `Run-IdeCommandPalette`, and `Ensure-IdeTerminalFocused` in `antigravityIdeLib.ps1`: detects Restricted Mode (`Yes, I trust the authors`) cleanly instead of hanging, switches directly to an open Terminal tab (`xterm-helper-textarea` / `Terminal*` tab) or uses VS Code's `Terminal: Focus Terminal` / `Terminal: Create New Terminal` (handling multi-root folder Quick Pick when creating a new terminal).
  - Added `runIdeTerminalCommand()`, `changeIdeTerminalFolder()`, `openNewIdeTerminal()`, `interruptIdeTerminal()`, `psSingleQuote()`, and `buildIdeTerminalRunnerScript()` in `antigravityIde.js`, exposed via admin-only routes `POST /api/ide/instances/:hwnd/terminal/{run,cd,new,interrupt}`.
  - In **Capture output** mode (default), dot-sources a temp `.ps1` in Antigravity IDE's Integrated Terminal so `cd` / `Set-Location` changes persist, output prints live inside Antigravity IDE AND is captured back with exit code and updated `cwd`; unchecking **Capture output** sends the raw command verbatim.
- **Frontend (`public/index.html`, `public/app.js`, `public/styles.css`)**:
  - Added **💬 Agent | 💻 Terminal** mode tabs inside `#dlg-ide-control`.
  - Terminal section includes a **Folder** dropdown populated with all workspace folders of the selected IDE (for multi-root `.code-workspace` switching), an inline subfolder **📂 Browse** picker (`/api/fs/browse`), **`cd`** button, **＋ New** terminal button, **Ctrl+C** interrupt, **Clear**, per-window persistent output log & `cwd`, `↑`/`↓` command history, and **Capture output** toggle.
- **Verified**:
  - `node --check` clean on all modified JS/MJS files.
  - Live end-to-end Integrated Terminal verification (`verify-ide-terminal-live.mjs`): opened a trusted scratch workspace with two folders (`folder_alpha`, `folder_beta`), executed a command inside Antigravity IDE's Integrated Terminal (`exitCode: 0`, captured `HELLO_ANTIGRAVITY_TERMINAL`), switched folder to `folder_beta` via `changeIdeTerminalFolder()`, confirmed `folder_beta` persisted on the next command without passing `cwd`, and cleanly closed the scratch IDE window back to 4.
  - `test/ide-control.mjs`: **14 passed, 0 failed** (including runner script execution, CWD persistence, 403 non-admin, and 400/404 validation on all terminal endpoints).
  - Standing suites: `test/e2e.mjs` (**all passed**), `test/builtin-tools.mjs` (**64 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), `test/auth.mjs` (**46 passed, 0 failed**).
  - Headless Chrome UI screenshots verified (0 console errors) in dark (`1400×900`), light (`1400×900`), and mobile (`390×844`) showing all 5 folders of a multi-root workspace in the folder switcher.
- **Action needed**: restart the port-3000 RiSriGPT server and reload the page for the new `/terminal/*` routes and UI tab to take effect.

### 2026-12-24 — Add Chat History section for old Antigravity IDE chats
> "also a chat history section for old chats."

Status: **done**.
- **Backend (`server/services/antigravityIdeLib.ps1`, `server/services/antigravityIde.js`, `server/routes/ide.js`)**:
  - Added `Read-HistoryList` and `Open-SearchConversations` (polls cleanly while a newly opened Agent panel renders its header buttons), parsing Antigravity IDE's **Search Conversations** `ListItem` rows into `{ index, title, project, time, active }` plus `hasMore` / `moreLabel` (`Show N more...`).
  - Added `listIdeChatHistory(hwnd, { query, more })` and admin-only `GET /api/ide/instances/:hwnd/history?q=...&more=...` (opens Search Conversations, optionally pastes filter query and clicks `Show N more...`, closes overlay with `Esc`).
  - Upgraded `selectIdeConversation()` to open **Search Conversations**, match from `Read-HistoryList` (with search-input filter fallback), click the matching row, wait for the active title to update, and return fresh state.
  - **Bug fixed during live testing**: replaced all 4 non-existent `[RWin]::MouseClick(...)` calls across `antigravityIdeLib.ps1` and `antigravityIde.js` with a new `Click-AtPoint` helper built on `[RWin]::SetCursorPos` + `[RWin]::mouse_event`.
- **Frontend (`public/index.html`, `public/app.js`, `public/styles.css`)**:
  - Added **🕘 History** tab (`#ide-tab-history`) alongside **💬 Agent** and **💻 Terminal** in `#dlg-ide-control`.
  - Includes live filter/search input (`Enter` or **Search** button queries Antigravity IDE), **↻ Load** refresh button, **This workspace only** checkbox filter, project & relative-time badges, single-row `Active` highlight derived from `activeTitle`, click-to-switch-and-open-in-Agent, **Show N more…** pagination footer, and syncs loaded items into the Agent drawer conversation list.
- **Verified**:
  - `node --check` clean on all modified JS/MJS files; zero stale `MouseClick` references remain.
  - `test/ide-control.mjs`: **14 passed, 0 failed** (including 403 non-admin, 400 invalid hwnd, and 404 stale hwnd on `/history`).
  - Live `verify-ide-history-live.mjs`: opened a scratch Antigravity IDE window, loaded 30 real conversations with `title`/`project`/`time` + `Show 237 more...`, ran `more: 1` pagination and `query: 'Plan'` search cleanly, and closed the scratch window cleanly (user's 4 original IDE windows untouched). Note: if `Show N more...` is scrolled off-screen inside the IDE overlay, coordinate clicking may not advance the page; search filtering works across the full history regardless.
  - Standing suites: `test/e2e.mjs` (**all passed**), `test/builtin-tools.mjs` (**64 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), `test/auth.mjs` (**46 passed, 0 failed**).
  - Headless Chrome UI screenshots verified (0 console errors) in dark desktop (`1400×900`), light desktop (`1400×900`), and mobile (`390×844`), confirming single `Active` highlight, workspace filter toggle, project/time chips, and pagination button.
- **Action needed**: restart the port-3000 RiSriGPT server and reload the page for the new `/history` route, `Click-AtPoint` fix, and History tab to take effect.

### 2026-12-24 — Maximize/normalize terminal windows, clear button, and preserve logs between runs
> "allow to maximiza and normalize terminal windows. add a clear terminal window.
> do not auto clear terminal logs between runs, i will manually clear it."

Status: **done**.
- **Media / Tool Call & LLM Server Terminal (`#dlg-video-progress` in `public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `#btn-vp-maximize` (`⛶` ↔ `❐`, `aria-pressed` & tooltip updates) inside `.vp-head-actions` and double-click on `.modal-head` reusing `toggleDialogMaximize()`. Added `.is-maximized` CSS so the dialog, form, `.vp-body`, `.vp-term-wrap`, `.vp-terminal`, and `.vp-prompts` expand cleanly to `100vw × 100dvh` and restore on toggle.
  - Added `#btn-vp-clear` (**Clear**) beside `Copy logs` in `.vp-term-bar-actions` (hidden on the **Prompts** tab). For tool/media/upscale runs it clears the shared log buffer (`sharedTerminalLogs`). For **LLM Server Terminal** it calls the existing admin-only `POST /api/settings/llm-logs/clear` (disabled with `"Admin only"` tooltip for non-admins) and marks the view cleared until new logs arrive.
  - Preserved terminal logs across runs with a shared cumulative buffer (`sharedTerminalLogs`, cap `5000`) and timestamped divider lines (`─── [HH:MM:SS] <Tool Title> ───`) before subsequent runs; starting a new tool/upscale run no longer replaces the terminal view with an empty log buffer. `Copy logs` copies the visible buffer (and toasts `"Terminal is empty"` when blank). Server-side `llmLogs` in `gpuMedia.js` already preserves logs across restarts until manually cleared.
- **Antigravity IDE Integrated Terminal (`#dlg-ide-control` / `#ide-pane-terminal`)**:
  - Added `#btn-ide-term-maximize` (`⛶` ↔ `❐`) in `.ide-term-acts` toggling `.is-term-maximized` on `#dlg-ide-control` (fills `100vw × 100dvh`, hides sidebar, detail head, open panel, and banner; removes `max-height` cap on `.ide-term-pre`). Switching away from the Terminal tab resets `.is-term-maximized`; clicking `#btn-ide-maximize` clears `.is-term-maximized` cleanly before toggling dialog maximize.
  - Kept `#btn-ide-term-clear` (now with `"Terminal cleared"` toast feedback) and raised per-window retained command entry limit from `60` to `200` (`t.entries`).
- **Verified**:
  - `node --check public/app.js` clean.
  - Standing suites: `test/e2e.mjs` (**All checks passed**), `test/builtin-tools.mjs` (**64 passed, 0 failed**), `test/auth.mjs` (**46 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**).
  - Headless Chrome UI checks (`verify-terminals.mjs`, run against scratch server + temp DB): **21/21 functional/layout checks passed** covering cross-run log preservation + separator + clean restart after manual clear, `#dlg-video-progress` maximize/restore (button + header dblclick) at `1400×900` and `390×844`, Prompts-tab hiding of **Clear**, LLM terminal **Clear**, and IDE terminal maximize/restore/clear/tab-switch/handoff; dark, light, and mobile screenshots visually inspected. One pre-existing `AUTH_DISABLED=1` startup console error (`UNIQUE constraint failed: users.username`) appeared on the second run only; zero page errors and zero console errors on the first run.
- **Action needed**: static-only changes — **reload the page** on port 3000 to pick up the updated terminal controls. No server restart needed.

### 2026-12-24 — Fix slow MiniMax H3 defaults (TeaCache ON, BF16 VisualVAE) & add optional Turbo mode
> "also a normal 10 secs video gen takes 30 mins and the same long video with 2 segments took 55 mins. is there any solution. ... The user has approved this document [implementation_plan.md]."

Status: **done** (Phases 1–3 complete and verified on Strix Halo gfx1151; uncommitted as requested).
- **`server/services/builtin/videoServer.js` & `server/services/builtin/longVideo.js`**:
  - Defaulted TeaCache **ON** (`disable_teacache: false`) unless `disable_teacache: true` or `enable_teacache: false` is explicitly passed.
  - Decoupled `vae_fp32` from `high_quality` so `vae_fp32` stays `false` (fast BF16 WMMA VisualVAE) unless explicitly `vae_fp32: true`.
  - Added optional `turbo: true` flag (off by default) on `generate_video`, `edit_video`, `init_long_video`, and `video_agent` attaching `minimax_h3_turbo_v4_step600_ema.safetensors` with `steps: 8` and `cfg_scale: 1.0`.
- **`server/services/builtin/videoAgentServer.js`**: Added `turbo`, `vae_fp32`, and `disable_teacache` to `AGENT_LONG_SHARED_PROPS` with updated descriptions.
- **`server/services/chatService.js`**: Updated `videoSystemGuide` to reflect TeaCache ON default, BF16 WMMA VisualVAE default, `steps: 30-35`, `cfg_scale: 1` default (`2.5-3` only when negative prompt guidance is needed), and `turbo: true`.
- **Verified**: `node --check` clean on all 4 JS files; `test/long-video.mjs` (9/9), `test/video-agent.mjs` (15/15), `test/video-progress-and-prompt.mjs` (16/16), `test/batch-media.mjs` (42/42), `test/video-and-llm-lifecycle.mjs` (52/52). Live `c:\AI\gufo` `320×576` 2×5s GPU benchmark (`long_video_a0cc1b9d38b192c8d74cc32b`, 35 steps, TeaCache ON, BF16 VisualVAE) completed in `626.5 s` (`10.4 min` vs `55.5 min` previously — `5.32×` faster) with `reused_dit_session: true` on Segment 1 and seamless seam continuity (`f=123 → f=124` `MAE = 4.47` vs `35.07` previously; zero ghosting, jump, or skipped frames). Turbo LoRA file confirmed present on disk.
- **Action needed**: restart the port-3000 RiSriGPT server to pick up the new server-side defaults and `turbo` flag.

### 2026-12-24 — Fix mobile UI of the Antigravity IDE dialog
> "Fix mobile ui of the antigravity ide dialog"

Status: **done**.
- **Root causes found in mobile before-screenshots (`390×844` and `360×780`)**:
  1. Vertical stacking of top header (2–3 rows) + pinned `OPEN IDE WINDOWS` pane (30% height) + 7-line wrapped `.ide-detail-head` left **~0 px** for the Agent transcript preview and ~1 line for Terminal output.
  2. Workspace name collided with `↗ Focus` at `360 px` and header `✕` wrapped onto a 3rd row.
  3. Terminal `PS folder>` prompt crowded out the command input to ~90 px.
  4. `#dlg-ide-files` stayed floating with inset gaps and `Hide diff` wrapped onto 2 lines.
- **Fixes (`public/index.html`, `public/app.js`, `public/styles.css`)** — desktop (`> 820 px`) completely unchanged:
  - Added single-pane **Master / Detail** layout on mobile (`≤ 820 px`) with a `← IDEs` button (`#btn-ide-mob-back`) toggling `.is-mob-list` to show the full-screen window list; tapping any IDE card opens it full-screen.
  - Compact single-row modal header (abbreviated mobile labels via `.ide-mob-hide`/`.ide-mob-only`; hides redundant Maximize button on fullscreen mobile).
  - Compact 2-row detail header (`display: contents` on `.ide-detail-meta` + `flex: 1 1 0; min-width: 0` on `.ide-detail-title-row`): row 1 = `← IDEs` + truncated workspace name + `↗` `↻` `✕`, row 2 = horizontally scrollable single-line chip strip (`Idle`, model, mode, clickable `N Files With Changes`), redundant folder path hidden on narrow screens.
  - Equal-width touch-friendly **Agent / History / Terminal** tabs, compact composer with `safe-area-inset-bottom`, full-width Terminal command input with the `PS folder>` prompt line stacked cleanly above it (`#ide-term-prompt` + `#ide-term-prompt-desk`), clean 2-row Open Folder / Workspace bar, and true edge-to-edge fullscreen `#dlg-ide-files` with single-line `Hide diff`.
  - Preserved user's `#btn-ide-term-maximize` and `.is-term-maximized` rules intact.
- **Verified**:
  - `node --check public/app.js` clean.
  - Headless Chrome mobile audit (`audit-ide-mobile.mjs`, 0 console errors): inspected before & after screenshots for Agent (`390×844` and `360×780`), Open Folder bar, History tab, Terminal tab, `← IDEs` window list, Changed Files dialog (`390×844`), and Desktop (`1400×900`) confirming desktop layout is unchanged.
- **Action needed**: static-only change — just reload the browser page.

### 2026-12-24 — New conversation fails with "pc locked" over RDP
> "New conversation is not working, it says pc locked. The pc is locked but it should work. I am connecting to the pc via rdp."

Status: **done**.
- **Root cause**: `createIdeConversation()` (and `cancelIdeTurn`, `listIdeConversations`, `getIdeChangedFiles`, `listIdeChatHistory`, `selectIdeConversation`) unconditionally called `Focus-IdeWindow`, which throws `desktop_locked` whenever `GetForegroundWindow() == 0` (common on locked/disconnected RDP sessions) — even though Antigravity IDE's buttons expose UIA `InvokePattern` and work completely in the background without foreground focus!
- **Fixes (`server/services/antigravityIdeLib.ps1`, `server/services/antigravityIde.js`)**:
  - Added `Try-FocusIdeWindow` (best-effort focus that never throws `desktop_locked` for UIA-pattern actions), `Try-SetUiaValue` (attempts `ValuePattern.SetValue` and **reads back `ValuePattern.Current.Value`** to verify the text actually stuck instead of reporting false success), and added `-NoMouseFallback` + `SelectionItemPattern` + `[RWin]::Foreground() -ne 0` guard in `Invoke-UiaElement`.
  - Updated `createIdeConversation`, `cancelIdeTurn`, `listIdeConversations(expand)`, `getIdeChangedFiles(expand)`, `listIdeChatHistory`, and `selectIdeConversation` to run directly via UIA patterns so they work even while `Foreground hwnd == 0` over RDP.
  - Updated `sendIdeMessage` to try verified `ValuePattern.SetValue` + `InvokePattern` on `Send message` first, falling back to `Focus-IdeWindow` + clipboard paste only when Chromium ignores `ValuePattern` (confirmed live on the rich-text composer when unfocused).
  - Updated `Focus-IdeWindow` error message to note keeping the RDP window active.
- **Verified**:
  - Live probe confirmed `Foreground hwnd == 0` and UIA `InvokePattern` support on `New Conversation`, `Search Conversations`, and `Send message`.
  - Live `verify-ide-rdp-locked.mjs` against a scratch IDE window while **`Foreground hwnd: 0`**: `createIdeConversation` succeeded (`ok: true`, zero `pc locked` error) and `listIdeChatHistory` loaded 30 conversations cleanly; scratch window closed cleanly.
  - Live `verify-ide-rdp-send.mjs` honestly caught that Chromium's rich-text `Message input` ignores `ValuePattern.SetValue` while unfocused (`{ value: '', sendEnabled: false }`), so `Try-SetUiaValue` was hardened to read back the value and never report fake success.
  - `node --check server/services/antigravityIde.js` clean; `test/ide-control.mjs`: **14 passed, 0 failed** (all 4 user IDE windows intact).
- **Action needed**: restart the port-3000 RiSriGPT server for the backend changes to take effect.

### 2026-12-24 — Require all parameters on video gen tool calls with accepted & default error messages
> "video gen tool call must supply all paramaters also the defaults one. if anyhing parameter is missing it will send an error message along with accepted values and deafult value."

Status: **done**.
- **Centralized strict parameter spec & validator (`server/services/builtin/videoParamSpecs.js`)**:
  - Added `assertRequiredVideoParams(toolName, args, specs)`, `requiredParamNames(specs)`, and alias-aware `buildDefaultVideoParams(specs, overrides)`.
  - Every parameter in each video generation tool's spec list must be explicitly supplied as an own non-`undefined` key (`null`, `""`, `false`, `0`, and `[]` count as explicitly provided; documented aliases like `cfg`/`cfg_scale`, `resolution`/`size`, `duration`/`seconds`, `disable_teacache`/`enable_teacache`, `use_prev_last_frame`/`first_frame_from_last_video`, `ref_images`/`reference_images` are accepted).
  - If any parameter is omitted, throws a `PolicyError` listing every missing parameter along with its **accepted** values/type/range and **default** value (`- <name> (aliases: ...): accepted: <accepted> | default: <default>`).
- **Wired into all video generation tools (`server/services/builtin/videoServer.js`, `longVideo.js`, `videoAgentServer.js`, `server/db.js`)**:
  - `minimax_video`: `generate_video`, `edit_video`, `upscale_video`, `add_to_video_batch`, `insert_to_video_batch`, `process_video_batch`, `init_long_video`, `add_long_video_segment`, `process_long_video`.
  - `video_agent`: `generate_shots`, `init_long_video`, `add_long_video_segment`, `process_long_video`.
  - Updated every tool's `inputSchema.required` and description to advertise all required canonical parameters (with nullable JSON Schema types where `null` is a valid default), preserved batch default inheritance when queued items explicitly pass `null`, fixed `Number(null) === 0` seed coercion in `runUpscaleVideoOnce`, and updated the `Video Production Agent` system persona in `server/db.js`.
- **Verified**:
  - `node --check` clean on all modified/new JS/MJS files.
  - Video suites (with new missing-parameter tests across direct handlers & live MCP/SSE): `test/video-and-llm-lifecycle.mjs` **57/57**, `test/video-progress-and-prompt.mjs` **17/17**, `test/long-video.mjs` **9/9**, `test/batch-media.mjs` **44/44**, `test/video-agent.mjs` **15/15**.
  - Standing regression suites: `test/e2e.mjs` all checks passed, `test/builtin-tools.mjs` **64/64**, `test/context-compress.mjs` **34/34**, `test/auth.mjs` **46/46**.
  - Scratch test servers and temp databases cleaned up; changes left uncommitted.
- **Action needed**: restart the port-3000 RiSriGPT server to load the updated video tool schemas and strict parameter validation.

### 2026-12-25 — Handle string "null" in optional video tool path parameters
> "minimax_video__generate_video ... \"pose_continuation_image\": \"null\", \"first_frame\": \"null\", \"last_frame\": \"null\" ... Access denied: Path does not exist: C:\\AI\\aitemp\\247 - Bagger_s_Secret_CEO_Identity\\null"

Status: **done**.
- **Root cause**: Optional string/path properties (`pose_continuation_image`, `first_frame`, `last_frame`, `negative_prompt`, `path`, etc.) declared `type: 'string'` instead of `['string', 'null']`, causing schema-following models to serialize `null` as the literal string `"null"`, which was then resolved as a file path `<workdir>\null`.
- **Fixes (`server/services/builtin/videoParamSpecs.js`, `videoServer.js`, `longVideo.js`, `videoAgentServer.js`)**:
  - Added `cleanOptionalString()` and `cleanOptionalRefValue()` treating `null`, `undefined`, empty strings, and literal sentinel strings (`"null"`, `"none"`, `"undefined"`, `"n/a"`, `"nil"`, case-insensitive) as empty across `resolveStandaloneMediaInputs`, `buildVideoRequest`, `sanitizeSingleBatchItemInput`, `upscale_video`, `process_video_batch`, `longVideo.js`, and `videoAgentServer.js`.
  - Updated `inputSchema.properties` across `generate_video`, `edit_video`, `SINGLE_BATCH_ITEM_PROPS`, `longVideo.js`, and `videoAgentServer.js` so optional string/number fields declare nullable JSON Schema types (`['string', 'null']`, `['number', 'null']`, or `oneOf: [..., { type: 'null' }]`).
- **Verified**: `node --check` clean on all 4 files; `test/video-and-llm-lifecycle.mjs` **58/58** (including explicit `"null"`/`"none"` path checks), `test/video-progress-and-prompt.mjs` **17/17** (live MCP/SSE `generate_video` call passing `"pose_continuation_image": "null"`, `"first_frame": "null"`, `"last_frame": "null"`), `test/long-video.mjs` **9/9**, `test/video-agent.mjs` **15/15**, `test/batch-media.mjs` **44/44**. Changes left uncommitted.
- **Action needed**: restart the port-3000 RiSriGPT server to load the updated schemas and path normalization.

### 2026-12-25 — Remove duplicate and redundant params from video gen tool calls
> "remove duplicate and redundant params from video gen tool calls."

Status: **done**.
- **Removed duplicate alias parameters** from all video generation tool schemas & strict specs (`videoParamSpecs.js`, `videoServer.js`, `longVideo.js`, `videoAgentServer.js`, `chatService.js`):
  - `cfg` (kept `cfg_scale`)
  - `disable_teacache` (kept `enable_teacache`)
  - `resolution` (kept `size`)
  - `duration` (kept `seconds`)
- **Removed redundant / overlapping / diagnostic parameters**:
  - `frames` (redundant with `seconds`)
  - `preset` (redundant when `size` and `steps` are explicitly supplied)
  - `high_quality` (overlapping shorthand for `ref_token_upscale` + `dense_attention`, which are explicit booleans)
  - `step_reuse` (overlapping shorthand for `active_blocks` + `reuse_interval`)
  - `output_format` (tools always output `.mp4`)
  - `selected_frame` (single-frame debug output)
  - `save_latents` (internal F32 debug dump)
  - `use_prev_pose_continuation` (redundant with `pose_continuation_image` accepting `"$PREV_LAST_FRAME"` or batch index)
- **Result**: Every video generation tool now has an exact 1-to-1 match between `inputSchema.properties` and `inputSchema.required` with zero duplicate or redundant parameters (`generate_video`: 42→33, `edit_video`: 43→34, `add_to_video_batch`: 36→28, `insert_to_video_batch`: 37→29, `process_video_batch`: 37→30, `init_long_video`: 36→31, `video_agent__init_long_video`: 31→29). Updated `chatService.js` `videoSystemGuide` to match.
- **Verified**: `node --check` clean on all modified files; `test/video-and-llm-lifecycle.mjs` **58/58** (including automated 1-to-1 `properties === required` check across all 13 video gen tools), `test/video-progress-and-prompt.mjs` **17/17**, `test/long-video.mjs` **9/9**, `test/video-agent.mjs` **15/15**, `test/batch-media.mjs` **44/44**. Changes left uncommitted.
- **Action needed**: restart the port-3000 RiSriGPT server to load the cleaned video tool schemas.

### 2026-12-25 — restart-server.bat not staying live on port 3000
> "restart-server.bat is not staying live. 3000 port is inaccessible after few secs"

Status: **done**.
- **Root causes identified**:
  1. `start-server-hidden.vbs` launched `cmd /c ... && node server\index.js >> logs\server.log 2>&1` via `WScript.Shell.Run`, which stays inside the caller's Windows Job Object (so closing `restart-server.bat` or an IDE/terminal job after ~5s terminates `cmd.exe` + `node.exe`) and opens `logs\server.log` via `cmd.exe >>` without `FILE_SHARE_WRITE` (causing silent startup failure if a lingering `cmd.exe` or reader holds the log file).
  2. `restart-server.bat` used an IPv4-only `findstr` regex, slept a fixed 2s instead of waiting for port release, didn't preserve `%PORT%` or `-Wait` on self-elevation, and never verified `/api/health` stayed alive.
  3. `server/index.js` and `server/services/mcpManager.js` had no `client.onerror` / `transport.onerror` or `unhandledRejection` / `uncaughtException` handlers, so transient remote MCP errors (e.g. `Exa` HTTP transport) could crash Node 24.
- **Fixes**:
  - Created `scripts/launch-server.mjs`: opens `logs/server.log` with shared-append Node fd, writes a timestamped startup line, spawns `node server/index.js` directly (`detached: true`, `windowsHide: true`, no `cmd.exe` wrapper), records `logs/server.pid`, and exits cleanly.
  - Updated `start-server-hidden.vbs`: resolves `node.exe` explicitly and launches `scripts/launch-server.mjs` via WMI `Win32_Process.Create` (`ShowWindow = 0`), running completely outside any parent console or Job Object (with `WScript.Shell.Run` fallback).
  - Updated `restart-server.bat`: preserves `%PORT%` + `-Wait` on elevation, stops IPv4 & IPv6 listeners + legacy `cmd.exe` wrappers, polls until the port is freed, launches via `start-server-hidden.vbs`, verifies `/api/health` returns 200 and remains live 3s later with the same PID, and dumps the last 25 lines of `logs/server.log` on any failure.
  - Hardened `server/index.js` (`server.on('error')`, `unhandledRejection`, `uncaughtException`, timestamped boot log) and `server/services/mcpManager.js` (`client.onerror`, `transport.onerror`).
- **Verified**:
  - `node --check` clean on `scripts/launch-server.mjs`, `server/index.js`, `server/services/mcpManager.js`.
  - Live scratch test on port `3198` (temp DB + temp log) launched from a transient `cmd.exe` that immediately exited: `node.exe` started directly with `ParentExists=False`, answered `/api/health` on `127.0.0.1:3198` and LAN `192.168.0.195:3198`, stayed live past 8s (`uptime 9.34s`), and cleaned up cleanly. Port-3000 instance left untouched.
- **Action needed**: run the updated `restart-server.bat` once so port 3000 picks up the hardened `server/index.js`, `mcpManager.js`, and cleaned video tool schemas.

### 2026-12-25 — Clear long video, remove/insert segments, and add long video to video batch
> "Allow to cleaR love video and to remove/insert segments. 
> Also allow To Add long video in Video batch"

Status: **done**.
- **Dedicated long-video clear / remove / insert tools** (registered on both `minimax_video` and `video_agent`, keeping `delete_long_video` intact for backward compatibility):
  - `clear_long_video`: clears the entire long-video plan and all segments by default (`segments_only: false`), or clears only segments while keeping shared settings (`segments_only: true`). Backed by exported `clearLongVideoPlan()` in `server/services/builtin/longVideo.js` (and `project.long_video` in `server/services/builtin/videoAgentServer.js`).
  - `remove_long_video_segment`: removes ONE segment by required 1-based `index` and renumbers remaining segments `#1..#N`.
  - `insert_long_video_segment`: inserts ONE segment at a required 1-based `index` (`1..segment_count+1`), shifting subsequent segments down and enforcing strict 1-to-1 parameter specs (`INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS` / `VIDEO_AGENT_INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS` in `server/services/builtin/videoParamSpecs.js`) and the 10-min / 120-segment limits.
- **Long video support inside the Video Batch queue** (`server/services/builtin/videoServer.js` & `server/services/builtin/videoAgentServer.js`):
  - Added `minimax_video__add_long_video_to_batch` and `video_agent__add_long_video_to_batch` (backed by exported `enqueueLongVideoIntoBatch()`), snapshotting the initialized multi-segment long-video plan (`config` + `segments`) into `video_batch_items` with `item_type: 'long_video'` — either appending or inserting at 1-based `index`, with optional `id`, `path`, `first_frame` / `first_frame_from_last_video`, `last_frame` / `last_frame_from_last_video`, `restore_last_frame`, and `clear_plan: true` (to clear the draft plan immediately after queuing).
  - Updated `view_video_batch`, `getVideoBatchStatus`, and `summarizeBatchItemLine` to display queued `[LONG VIDEO]` items with segment count, total seconds, `audio_continuation`, `ACE-Music`, frame overrides, and segment previews.
  - Updated `process_video_batch` to run mixed queues of regular clips (`/v1/videos`) and long videos (`/v1/long-videos`) sequentially on **one** `gufo.exe serve video` session: pre-collects LoRAs (including Turbo LoRA) across both item types, passes `--music-model` when any pending long-video item has `ace_music.enabled: true`, resolves batch frame references (`$PREV_LAST_FRAME`, `$<id>_LAST_FRAME`, serial indices, `first_frame_from_last_video`) on shared and per-segment refs, sets `ctrl.apiPrefix` per item for mid-run Pause/Resume, expands long-video segments into `#dlg-video-progress` prompt cards, and supports Phase 2 SeedVR2 upscaling + Phase 3 FFmpeg merging across all outputs.
- **Approval summaries & system guides**: updated `describeCall()` in `server/services/builtin/policy.js` and `videoSystemGuide` / `videoAgentGuide` in `server/services/chatService.js`.
- **Verified**:
  - `node --check` clean on all 8 modified JS/MJS files.
  - `test/long-video.mjs`: **11/11** passed (including `insert_long_video_segment`, `remove_long_video_segment`, `clear_long_video`, `add_long_video_to_batch` on both `minimax_video` and `video_agent`, and a mixed 3-item `process_video_batch` combining regular clip + 2 long videos with frame chaining, ACE-Music `--music-model`, single gufo session, and merged MP4).
  - `test/batch-media.mjs`: **44/44** passed.
  - `test/video-and-llm-lifecycle.mjs`: **58/58** passed (including 1-to-1 `properties === required` check across all video gen tools including `insert_long_video_segment`).
  - `test/video-agent.mjs`: **15/15** passed.
  - `test/video-progress-and-prompt.mjs`: **17/17** passed.
  - Changes left uncommitted as requested.
- **Action needed**: restart the port-3000 RiSriGPT server to pick up the new server-side tools and batch processing support.

### 2026-12-26 — Make `--no-s3-corrector` the default
> "make \"--no-s3-corrector\" as default."

Status: **done**.
- **`server/services/builtin/videoServer.js`**:
  - Updated `startVideoServer({ variant = 'original', s3Corrector = false, ... })` so `--no-s3-corrector` is passed to `gufo.exe serve video` by default for **all** variants (including `variant: "s3"`), and is only omitted if `s3Corrector: true` is explicitly supplied.
  - Updated the spawn log line to show `--no-s3-corrector` (or `+s3-corrector` if explicitly enabled).
- **Verified**:
  - `node --check` clean on `server/services/builtin/videoServer.js` and `test/long-video.mjs`.
  - `test/long-video.mjs`: **11/11** passed (including explicit verification that `startVideoServer({ variant: 'original' })` and `startVideoServer({ variant: 's3' })` both pass `--no-s3-corrector`, while `s3Corrector: true` omits it).
  - `test/video-and-llm-lifecycle.mjs`: **58/58** passed.
  - Changes left uncommitted as requested.
- **Action needed**: restart the port-3000 RiSriGPT server to pick up the updated `startVideoServer()` default.



### 2026-12-26 — Instant loading of conversation messages and running tool terminal logs on browser reload
> "Reloading the browser it takes a very long for the entire messages of a conversation yo load. It seems like it loads one by one. Same for the terminal logs of a running terminal Of a tool call. It looks like the terminal logs are synced one by one. It should load instantly."

Status: **done**.
- **Root causes fixed**:
  1. **Uncompacted per-token / per-log SSE replay (`server/services/runManager.js`)**: Reconnecting to `/api/chat/stream` replayed thousands of individual `delta`, `reasoning`, `tool_generating`, `subagent_thought`, and `tool_progress` events via thousands of separate `res.write()` calls, and the client ran O(N²) `sharedTerminalLogs.join('\n')` + `term.textContent` + forced synchronous layout reflows (`scrollHeight`/`scrollTop`) on every replayed event — visibly crawling logs and messages one by one.
  2. **HTTP/1.1 6-connection browser pool starvation (`server/routes/events.js`, `server/index.js`, `public/app.js`, `public/markdown.js`, `server/routes/files.js`)**: Every tab opened 2 permanent SSE streams (`/api/approvals/stream` + `/api/questions/stream`) *before* fetching conversation data, `afterLogin()` blocked opening the saved chat until settings/prompts/conversations/MCP all finished and waited until after `openConversation()` to check `/api/chat/running`, and every `<video>`/`<audio>` chip (including hidden ones inside collapsed `.agent-steps`) used `preload="metadata"` with no `Cache-Control`/`ETag` — firing 10–30 simultaneous media range requests that starved API calls and SSE streams across the remaining sockets.
  3. **Eager rendering of huge collapsed `<details>` subtrees (`public/app.js`)**: Collapsed `.agent-steps` drawers (up to hundreds of historical tool turns) and collapsed `.thinking` boxes (up to 1+ MB of reasoning) were eagerly parsed and inserted into live DOM one node at a time on every reload.
- **Server changes**:
  - `server/services/runManager.js`: Added exported `compactReplayEvents()` using binary-search start offset to coalesce consecutive `delta` / `reasoning` / `subagent_thought` / `notice` events, drop superseded `tool_generating` events, and merge all `tool_progress` events per call into **1 single snapshot** preserving latest progress/stage/prompts and concatenating `logs` (capped at 5,000 lines) with strictly monotonically increasing IDs. Flushes `hello` + compacted events + `replay_end` in a **single `res.write()`** burst (live events after attach remain untouched).
  - `server/routes/events.js` + `server/index.js`: Added unified `GET /api/events/stream` multiplexing both tool approvals and interactive questions onto one SSE connection (existing `/api/approvals/stream` and `/api/questions/stream` preserved for compatibility).
  - `server/routes/files.js`: Added `ETag`, `Last-Modified`, `Cache-Control: private, max-age=300`, and `304 Not Modified` handling for inline video/audio/image `/fs/raw` responses.
- **Client changes (`public/app.js`, `public/markdown.js`)**:
  - **Fast-path `afterLogin()`**: Prefetches saved chat + `/api/chat/running` in parallel while all HTTP/1.1 sockets are free, paints the restored conversation and attaches to any active run immediately without waiting for settings/prompts/MCP/health, and starts the single unified `/api/events/stream` and passive pollers right after.
  - **Replay batching & rAF-coalesced terminal rendering**: Handles `replay_end` outside the sticky HTML5 `EventSource.lastEventId` duplicate filter (alongside `resync`/`idle`), accumulates replayed state and flushes DOM/terminal/scroll/title ONCE at `replay_end`, tracks monotonic `sharedTerminalVersion`/`job.logVersion` keys to skip O(N) `join('\n')`/`textContent` work when logs haven't changed, and rAF-batches live terminal updates (`scheduleVideoProgressRender()`) and scrolling (`scheduleScrollBottom()`).
  - **Lazy DOM & media hydration**: Uses `DocumentFragment` in `appendMessagesGrouped()`, lazily hydrates closed `.agent-steps` and persisted closed `.thinking` boxes synchronously on first `toggle` expand (live `sealThinking()` remains synchronous), and sets `<video>`/`<audio>` to `preload="none"` with an `IntersectionObserver` (`observeLazyMedia`) that upgrades only visible media near the viewport to `preload="metadata"`.
- **Verified**:
  - `node --check` clean on `server/services/runManager.js`, `server/routes/events.js`, `server/index.js`, `server/routes/files.js`, `public/app.js`, `public/markdown.js`.
  - Regression suites: `test/auth.mjs` (**46 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**), `test/builtin-tools.mjs` (**64 passed, 0 failed**), `test/video-progress-and-prompt.mjs` (**17 passed, 0 failed**), and isolated `test/e2e.mjs` (**All checks passed**).
  - Real-DB copy + Headless Chrome reload verification (**21 passed, 0 failed**, 0 JS console errors, inspected dark screenshots):
    - `compactReplayEvents()`: 7,202 raw events → 5 snapshot events in 18.9 ms.
    - Conv 247 (163 msgs, 1.07 MB reasoning, 12 videos): full browser reload in **321 ms**; collapsed thinking & `.agent-steps` hydrate cleanly on expand.
    - Conv 34 (824 msgs in 4 turns): opens in **166 ms** (898 DOM nodes).
    - Mid-run reload during active `generate_video` with **2,506 buffered terminal log lines**: server compacted all 2,506 lines into **1 `tool_progress` SSE frame**; full browser reload hydrated all 2,506 lines + 62% progress + Prompts tab in **241 ms**.
  - Changes left uncommitted as requested.
- **Action needed**: **restart the port-3000 RiSriGPT server** and reload the browser page so both server-side SSE compaction / `/api/events/stream` / media caching and client-side reload optimizations take effect.

### 2026-12-26 — Video generation: show only gufo progress/logs, no project-generated progress terminal logs
> "video generation only show from gufo regarding progress. do not generate progress terminal logs from this project."

Status: **done**.
- **Server (`server/services/builtin/gpuMedia.js`, `videoServer.js`, `longVideo.js`, `videoAgentServer.js`, `server/routes/files.js`)**:
  - Added `rawLogs: true` option to `createProgressReporter()` so video generation tools forward `gufo.exe` stdout/stderr lines verbatim (ANSI-stripped only) without prepending project-generated timestamps or default `"Preparing…"` status.
  - Removed all project-generated terminal log lines (`[video]`, `[long-video]`, `[video-batch]`, `[video-agent]`, `[upscale]`, `[merge_videos]`) and dropped `onLog` from `withGpuExclusive(...)` across all video generation / long-video / batch / video-agent / video-upscale flows so `[gpu] ...` lines are not injected into video terminals. Only `child.stdout` and `child.stderr` piped directly from `gufo.exe` reach `reporter.log()`.
  - Forwarded `gufo`'s exact progress fields (`progress`, `checkpoint_stage`/`stage`, `checkpoint_step`/`step`, `checkpoint_total`/`total`, `message`/`status`, `eta_ms`) directly in `pollVideoJob()`, `pollLongVideoJob()`, `runUpscaleVideoOnce()`, `process_video_batch`, `merge_videos`, and `generate_shots` — removing synthetic project progress percentages (`2%`, `5%`, `10%`, `[10, 96]` clamping, `96%` on completed, `98%` on download, and batch/shot percentage remapping). Pause/resume control state (`phase`, `pause_mode`, `pause_state`) continues to sync cleanly without generating terminal logs or fake percentages.
- **Client (`public/app.js`)**:
  - Added `VIDEO_GEN_TOOLS` / `isVideoGenTool()` for video generation tools (`generate_video`, `edit_video`, `upscale_video`, `process_video_batch`, `process_long_video`, `merge_videos`, `generate_shots`).
  - Skipped synthetic divider lines (`─── [...] ───`), client-added timestamps, synthetic `[cancelled]`/`[error]` log appends, and dumping tool return text into `#vp-terminal` for video generation tools; shows `"Waiting for gufo…"` / `"Waiting for gufo output…"` until `gufo` reports progress/output.
- **Verified**:
  - `node --check` clean on `server/services/builtin/gpuMedia.js`, `server/services/builtin/videoServer.js`, `server/services/builtin/longVideo.js`, `server/services/builtin/videoAgentServer.js`, `server/routes/files.js`, and `public/app.js`.
  - Updated `test/video-progress-and-prompt.mjs` to assert strictly gufo-only progress values (no synthetic 2/5/10/96/98) and strictly gufo-only terminal logs (zero `[video]`/`[long-video]`/`[video-batch]`/`[gpu]`/`[upscale]`/`[cancelled]` lines) across both normal runs and mid-flight cancellation: **18 passed, 0 failed**.
  - Video suites: `test/long-video.mjs` (**11 passed, 0 failed**), `test/video-and-llm-lifecycle.mjs` (**58 passed, 0 failed**), `test/video-agent.mjs` (**15 passed, 0 failed**).
  - Core suites (isolated scratch instance): `test/e2e.mjs` (**All checks passed**), `test/builtin-tools.mjs` (**64 passed, 0 failed**), `test/auth.mjs` (**46 passed, 0 failed**), `test/context-compress.mjs` (**34 passed, 0 failed**).
  - Changes left uncommitted as requested.
- **Action needed**: **restart the port-3000 RiSriGPT server** and reload the browser page so both server-side and client-side video progress changes take effect.


### 2026-12-26 — Tool call not ending immediately after video generation completes
> "the tool call is not ending immediately after video gen in complete."

Status: **done**.
- **Root causes identified** (confirmed against live DB/log timestamps from today's conv 247 runs: video saved at `11:58:20` while tool call didn't end until `12:03:21` = +301s; second run saved at `13:08:55` and stayed stuck until user cancelled at `13:10:49`):
  1. `withGpuExclusive()` awaited `restartLlmServer()` -> `waitLlmReady(300000)` inside its `finally` block **before returning**, blocking video tool completion (`tool_result`, `file_created`, UI chip/modal Done state) for the entire LLM startup time (26s–300s).
  2. Immediately after `killChild(child)` killed `gufo.exe serve video`, `withGpuExclusive` spawned `gufo-build-start.cmd` with 0ms VRAM-release settle delay, and `waitLlmReady()` never checked whether the spawned LLM process exited early — causing a 300-second blind hang whenever the LLM failed to come up.
- **Fixes**:
  - `server/services/builtin/gpuMedia.js`:
    - Added tracked non-blocking background LLM restart (`scheduleLlmRestart`, `hasPendingLlmRestart`, `waitForPendingLlmRestart`, `cancelPendingLlmRestart`) and `awaitLlmRestart` option on `withGpuExclusive()` (default `true` for legacy callers, `false` for video tools).
    - Added `LLM_KILL_WAIT_MS` VRAM-release settle delay before spawning the LLM after GPU worker exit, fail-fast exit monitoring in `waitLlmReady()` (plus one automatic retry on early non-zero exit), cleaner `killChild()`/`killLlmServer()`, and `inspectGufoLlmState()`/`ensureLlmReady()` integration so concurrent requests attach instead of spawning duplicate LLM processes.
  - `server/services/builtin/videoServer.js`, `server/services/builtin/longVideo.js`, `server/services/builtin/videoAgentServer.js`:
    - Passed `awaitLlmRestart: false` to `withGpuExclusive()` across `runVideoJob` (`generate_video`/`edit_video`), `upscaleVideo`, `process_video_batch`, `merge_videos` (with upscale), `executeLongVideoJob` (`process_long_video`), and `generate_shots`, plus `agent: false` on localhost MP4 downloads.
    - In `process_video_batch`, `Pause after current` (`pausedBetweenClips`) awaits `waitForPendingLlmRestart()` (interruptible immediately by Resume or Cancel) so `Paused (LLM ready)` still waits for LLM readiness while normal completion ends immediately.
  - `server/services/chatService.js`:
    - Before starting the next LLM round (`chatCompletion`), checks `hasPendingLlmRestart()`, emits a `"Waiting for LLM server to restart…"` notice, and awaits `waitForPendingLlmRestart(abortSignal)` — after `tool_result` and `file_created` have already been persisted and streamed to the UI.
- **Verified**:
  - `node --check` clean on all modified files.
  - `test/video-and-llm-lifecycle.mjs`: **61 passed, 0 failed** (including `awaitLlmRestart: false` immediate return, `waitForPendingLlmRestart()`, and fail-fast on crashing LLM script).
  - `test/video-progress-and-prompt.mjs`: **22 passed, 0 failed** (including end-to-end chat turn with `RISRIGPT_LLM_MANAGE=1` and a 2.2s delayed mock LLM proving `tool_result` arrives immediately after `phase=done` while the LLM restarts in background and the turn finishes cleanly).
  - `test/long-video.mjs`: **11/11**, `test/batch-media.mjs`: **44/44**, `test/video-agent.mjs`: **15/15**, `test/llm-preflight.mjs`: **17/17**.
  - Core suites (isolated scratch servers, cleaned up): `test/e2e.mjs` (**All checks passed**), `test/builtin-tools.mjs` (**64/64**), `test/auth.mjs` (**46/46**), `test/context-compress.mjs` (**34/34**).
  - Changes left uncommitted as requested.
- **Action needed**: **restart the port-3000 RiSriGPT server** to pick up these server-side changes.

### 2026-12-27 — Flutter Android app with full access to RiSriGPT
> "Create a flutter android that will connect to risrigpt and will have full access"

Status: **done**.
- Created a complete native Flutter Android client under `android_app/` (`com.risrigpt.risrigpt_android`) with full access to every RiSriGPT API without altering the existing server or web app security model:
  - **Connection & Auth (`lib/core/api_client.dart`, `lib/core/storage.dart`, `lib/screens/connect_screen.dart`)**: Configurable server URL (LAN / Tailscale / HTTP / HTTPS with cleartext traffic allowed in `AndroidManifest.xml` + `network_security_config.xml`), saved recent servers list, persistent `aic_session` cookie per server, first-time admin account setup, login/register/logout, change password, and admin user management.
  - **Live Chat, Streaming & Steering (`lib/state/chat_controller.dart`, `lib/screens/home_screen.dart`, `lib/widgets/message_widgets.dart`)**: Full SSE streaming (`/api/chat/stream`) with compacted replay (`hello`/`replay_end`), Markdown rendering, collapsible Thinking boxes, compact Tool Call chips (args, result, duration, live progress, per-tool cancel), inline media & file chips, mid-flight steering (`auto`/`agent`/`subagent`), LLM preflight (`llm-preflight`/`ensure-llm`), context compaction, Resume button on failed turns, pagination (`Load earlier`/`Load all`), user-only Edit/Regenerate/Delete actions, and per-message file change summaries + diff/revert (`lib/screens/diff_viewer_screen.dart`).
  - **Flat One-Click Setup & Sidebar (`lib/widgets/chat_setup_panel.dart`, `lib/widgets/app_drawer.dart`)**: Inline blank-chat setup panel (workspace folder picker, approval mode, file/shell/python access & switches, persona chips, thinking effort chips, MCP master toggle + per-server switches), nested sub-chat sidebar with search/pin/rename/AI title/delete, live System Hardware Monitor (CPU/RAM/GPU/VRAM + temps), AI status pill, and quick Restart AI / LLM Logs controls.
  - **Global Approvals & Questions (`lib/state/app_controller.dart`, `lib/widgets/approval_question_dock.dart`)**: Unified `/api/events/stream` SSE listener surfacing live tool approval cards (Allow once / This chat / Always / Deny) and interactive `ask_question` multi-choice/free-text forms above the composer.
  - **Workspace File Explorer, Media, Diffs & Terminal (`lib/screens/files_screen.dart`, `media_viewer_screen.dart`, `tool_terminal_screen.dart`, `youtube_upload_screen.dart`)**: Full workspace browser (upload, mkdir, rename, delete, download, ZIP folder, attach), syntax-colored code viewer/editor (`lib/widgets/code_viewer.dart`), Markdown & HTML Preview/Code toggles, admin server disk folder/file picker, fullscreen image zoom + video/audio players + SeedVR2 live SSE Upscale, YouTube Upload (admin), and Tool/Video Progress Terminal (+ Prompts tab + Pause Now / Pause After Current / Resume) + Integrated LLM Server Terminal.
  - **Memory, Tasks, IDE Control & Settings (`lib/screens/memory_screen.dart`, `tasks_screen.dart`, `ide_control_screen.dart`, `settings_screen.dart`)**: Full Manual/Auto & Text/Visual Memory manager, Background Tasks viewer & kill, Antigravity IDE Control (windows list, open workspace, Agent chat, History search, Integrated Terminal, Changed Files & Git Diff), and 4-tab Settings (Server/Models/Scripts/Actions, Personas CRUD, MCP Servers CRUD + direct test call, Account/Theme/Users).
- **Verified**:
  - `flutter analyze`: **0 issues found**.
  - `flutter test`: **4/4 passed** (URL normalization, model deserialization, live loopback HTTP cookie auth + SSE streaming, and `RiSriGptApp` widget render).
  - `flutter build apk --release`: **Succeeded** — built `android_app/build/app/outputs/flutter-apk/app-release.apk` (57.9 MB).
  - No server/web files were modified; changes left uncommitted as requested.

### 2026-12-30 — Complete all features and Chat UI in Flutter Android app
> "add all the features and the chat ui is not complete"

Status: **done**. Audited `public/index.html`, `public/app.js`, `public/remote.js`, and all `server/routes/*.js` endpoints and brought `android_app/` to full feature and Chat UI parity:
- **Complete Chat UI (`lib/widgets/message_widgets.dart`, `lib/screens/home_screen.dart`, `lib/screens/media_viewer_screen.dart`, `lib/widgets/command_palette.dart`)**:
  - Ordered `segments` rendering (`r`/`t`/`tc`/`f`) for both persisted messages and live SSE streaming turns.
  - Collapsible multi-step **Agent Steps Drawer** (`N steps · M tool calls · K files`, collapsed for completed history, open while streaming or awaiting final reply).
  - Avatars + local timestamps (tap for exact UTC timestamp), expandable **Token Breakdown** (`token_detail` + prompt/completion/pp/tg tok/s/duration), and per-turn **File Changes** placed once at the end of each turn with **Compare** and inline 2-step **Revert**.
  - Custom Markdown code block cards with language badge and 1-tap **Copy**.
  - Rich inline media cards: inline **Audio Player** (play/pause/scrub/save right inside chat), inline **Image cards** with swipeable prev/next gallery lightbox + SeedVR2 Upscale + Save, inline **Video cards** with prev/next gallery playback + Upscale + Admin YouTube Upload + Save, and downloadable file chips.
  - Live tool chips with ticking elapsed timer, progress bar, **Terminal**, **Pause / After current / Resume** (video tools), and **Cancel** directly inline.
  - **Message Queue Dock** (`Queued (N)`) above the composer: typing & queueing while streaming, **Steer** immediately, **Edit**, **Remove**, and auto-send on turn completion.
  - **Composer Hint Footer Bar**: clickable working folder pill, active MCP tools summary (`N tools · M MCP`), context token meter, and inline **Compact level (`Auto`/`Low`/`Med`/`High`) + Compact** control.
  - Parent chat breadcrumb (`← Parent Chat`) in AppBar for sub-chats, quick-jump vertical **Pill Scroll Rail** on multi-turn chats, auto-follow streaming scroll + jump-to-latest FAB, and **Command Palette** (`Search` button in AppBar) searching all chats and commands.
- **Remote Desktop & Screenshots (Admin, `lib/screens/remote_desktop_screen.dart`, `lib/core/api_client.dart`)**:
  - Live MJPEG stream (`/api/remote/stream`) with custom SOI/EOI JPEG frame parser, Monitor (`primary`/`all`/displays), FPS (`1..30`), Quality (`Low`/`Balanced`/`Sharp`), Width (`640..1600`/`Native`), Cursor toggle, live FPS stats, lock-screen detection & 2s auto-poll, and `.rdp` download/share.
  - Full mouse/keyboard control (`Control: On/Off`, `Direct tap` & `Touchpad` with virtual cursor dot, zoom `1x..2x`, quick keys `R-Click`/`2×Click`/`Esc`/`Tab`/`Enter`/`Ctrl+C/V/A/Z`/`Alt+Tab`/`Win`/`Win+D`/`Task Mgr`/`Ctrl+Alt+Del` SAS/arrows, open window switcher, text typing bar, fullscreen).
  - Dedicated **Screenshots** tab: capture with Monitor/PNG|JPEG/Delay (0/3/5s countdown)/Cursor, preview gallery, attach to chat, download/share, and delete.
- **Upgraded Feature Screens**:
  - **Files & Server Picker (`lib/screens/files_screen.dart`)**: search filter, kind pills (`All`/`Images`/`Videos`/`Audio`/`Code & Docs`/`Folders`), sort (`Name`/`Newest`/`Largest`/`Type`), **Tiles/List** toggle with thumbnails, copy path, chat root button; multi-select server file picker with `/api/fs/thumb` thumbnails, drive chips, home shortcut, and folder rename.
  - **Memory (`lib/screens/memory_screen.dart`)**: Manual/Auto count badges, category selector, kind pills (`Text`/`Faces`/`Objects`/`Images`), scope pills, and Clear Manual / Clear Auto / Clear All.
  - **Tasks (`lib/screens/tasks_screen.dart`)**: Active vs All filter toggle + live running count.
  - **Antigravity IDE (`lib/screens/ide_control_screen.dart`)**: 3s Auto-sync toggle, model & mode tags, New Chat & Send, workspace-only history filter + Show more, terminal folder browse/`cd`/New tab, and changed files filter + diff totals.
  - **Settings & Drawer (`lib/screens/settings_screen.dart`, `lib/widgets/app_drawer.dart`)**: 5-tab layout (`AI Server`, `Model Scripts` including `ming_image_model_script`, `MCP Servers` with full Edit/Policy/Connect/Disconnect/Test dialog, `Personas`, `Account`), plus **Restart RiSriGPT Server** (with 409 force-confirm), **Remote Desktop**, and **IDE** shortcuts in the sidebar drawer.
- **Verified**:
  - `flutter analyze`: **0 issues found**.
  - `flutter test`: **5/5 passed** (URL normalization, segments/token_detail/remote status models, `buildTranscriptItems` agent-steps grouping & per-turn file changes, live loopback cookie auth + SSE + MJPEG stream parsing, message queue + `ConnectScreen` widget render).
  - `flutter build apk --release`: **Succeeded** — built `android_app/build/app/outputs/flutter-apk/app-release.apk` (58.6 MB).
  - No server/web files were modified; changes left uncommitted as requested.

### 2026-12-30 — Mandatory qwen_image MCP parameters, accepted-value errors, and 1280x800 default resolution
> "for qwen image make all parameters to pass mandatory to mcp tool even if it is has default values. In error message show the accepted values. make default resolution to 1280x800"

Status: **done**.
- **Strict parameter specs & validators (`server/services/builtin/imageParamSpecs.js`)**:
  - Added `DEFAULT_IMAGE_SIZE = '1280x800'`, `assertRequiredImageParams()`, `assertRequiredImageBatchItems()`, `requiredParamNames()`, `buildDefaultImageParams()`, and `cleanOptionalNumber()` (reusing `cleanOptionalString()` from `videoParamSpecs.js` so `"null"`/`"none"` sentinels in optional fields are treated as unset).
  - Defined complete parameter specs for all 6 `qwen_image` MCP tools: `GENERATE_IMAGE_PARAM_SPECS`, `EDIT_IMAGE_PARAM_SPECS`, `SCALE_IMAGE_PARAM_SPECS`, `CROP_IMAGE_PARAM_SPECS`, `DETECT_FACES_PARAM_SPECS`, `GENERATE_IMAGES_BATCH_PARAM_SPECS`, and `GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS`.
  - Omitting any parameter (including defaults) throws a `PolicyError` listing every missing parameter along with its **accepted** values and **default** value.
- **Updated `qwen_image` server & policy (`server/services/builtin/imageServer.js`, `server/services/builtin/policy.js`)**:
  - Changed `DEFAULT_SIZE` from `'512x512'` to `'1280x800'` across `commonArgs()`, `runImageBatchItems()`, and all tool descriptions/schemas.
  - Made every `qwen_image` tool's `inputSchema.required` match `inputSchema.properties` 1-to-1 (including every batch item's `items.items.required` in `generate_images_batch`), switched nullable fields to nullable JSON Schema types, and removed the duplicate `guidance` alias property from the schemas (keeping `guidance_scale` canonical; updated `imageCallExtra()` in `policy.js` to display `guidance_scale`).
  - Tightened value validation in `commonArgs()`, `scaleImage()`, `cropImage()`, `detectFaces()`, `edit_image`, and `runImageBatchItems()` — including rejecting invalid `size` strings or non-multiples-of-32 instead of silently falling back — with every `PolicyError` stating the **accepted** values.
- **Verified**:
  - `node --check` clean on `imageParamSpecs.js`, `imageServer.js`, `policy.js`, `test/batch-media.mjs`, and `test/video-and-llm-lifecycle.mjs`.
  - `test/video-and-llm-lifecycle.mjs`: **72 passed, 0 failed** (including 1-to-1 schema checks, missing-param errors with accepted values & `"1280x800"` default across all 6 tools, invalid-value accepted errors, and `"null"`/`"none"` sentinel handling).
  - `test/batch-media.mjs`: **46 passed, 0 failed** (including missing item param errors and verifying mock `gufo` receives `size: "1280x800"` on all 3 batch items).
  - `test/video-agent.mjs`: **15 passed, 0 failed**.
  - Core suites (isolated scratch servers, cleaned up): `test/e2e.mjs` (**All checks passed**), `test/builtin-tools.mjs` (**64/64**), `test/auth.mjs` (**46/46**), `test/context-compress.mjs` (**34/34**).
  - Changes left uncommitted as requested.
- **Action needed**: **restart the port-3000 RiSriGPT server** to pick up the updated `qwen_image` tool schemas, strict validation, and `1280x800` default resolution.

### 2026-12-30 — List Qwen Image LoRAs from `C:\AI\gufo-image-models-int8\loras`
> "allow to list qwen image loras. from C:\AI\gufo-image-models-int8\loras"

Status: **done**.
- **Qwen Image LoRA discovery & `list_loras` tool (`server/services/builtin/imageServer.js`, `imageParamSpecs.js`, `policy.js`)**:
  - Added `IMAGE_LORA_DIR` defaulting to `C:\AI\gufo-image-models-int8\loras` (overrideable via `RISRIGPT_IMAGE_LORA_DIR` or a sibling `loras/` directory resolved by `resolveImageConfig()`).
  - Added exported `discoverImageLoras(dir)` recursively scanning `*.safetensors` files and sanitizing adapter names.
  - Added read-only MCP tool `qwen_image__list_loras` (annotated `readOnly: true`, `inputSchema: { type: 'object', properties: {}, required: [] }`) returning all discovered LoRA names and full file paths, plus `describeCall('qwen_image__list_loras')` in `policy.js`.
  - Upgraded `loraSpecs()` and `IMAGE_LORA_SCHEMA` (used by `generate_image`, `edit_image`, and `generate_images_batch`) so LoRAs can be passed either by discovered `name` (from `list_loras`, as `{ name, scale? }` or a name string) or by `.safetensors` file `path`.
- **Verified**:
  - `node --check` clean on `imageServer.js`, `imageParamSpecs.js`, `policy.js`, and `test/video-and-llm-lifecycle.mjs`.
  - `test/video-and-llm-lifecycle.mjs`: **77 passed, 0 failed** (including `IMAGE_LORA_DIR === 'C:\\AI\\gufo-image-models-int8\\loras'`, recursive `discoverImageLoras()`, `qwen_image__list_loras` populated & empty output, and resolving discovered LoRAs by name in `commonArgs()`).
  - `test/batch-media.mjs`: **46 passed, 0 failed**.
  - Core suites (isolated scratch servers, cleaned up): `test/e2e.mjs` (**All checks passed**), `test/builtin-tools.mjs` (**64/64**), `test/auth.mjs` (**46/46**), `test/context-compress.mjs` (**34/34**).
  - Changes left uncommitted as requested.
- **Action needed**: **restart the port-3000 RiSriGPT server** to expose the new `qwen_image__list_loras` tool and LoRA name resolution.


### 2026-12-30 — Separate remote desktop and screenshot feature (unlocked only) + Windows 11 remote unlock inquiry
> "add a separate remote desktop feature and screenshot feature only when the pc in unlocked.
> if possible also add option to unlock the pc remote with password or PIN. (windows 11)"

Status: **done**.
- **Persistent Windows 11 worker & service (`server/services/remoteWorker.ps1`, `server/services/remoteDesktop.js`)**:
  - Single persistent PowerShell STA worker with compiled C# 5 (`Add-Type`), Per-Monitor DPI Awareness v2 (`SetProcessDpiAwarenessContext(-4)`), `Format32bppRgb` GDI+ capture with optional cursor overlay, JPEG/PNG encoding, and Win32 `SendInput` mouse/keyboard/Unicode typing.
  - Strict unlocked-desktop enforcement inside C# before **and** after `CopyFromScreen`, and before every input command (`OpenInputDesktop` == `"Default"`, no `LogonUI` in current session, `WTSConnectState != WTSDisconnected`). Locked state fails closed with HTTP `423` (`code: 'desktop_locked'`).
  - Per-worker `pending` map (so stopping an old worker cannot reject requests sent to a newly spawned worker), 60s idle auto-stop, and shutdown hook in `server/index.js`.
  - Saved screenshots live in `path.join(path.dirname(DB_PATH), 'screenshots')` with strict filename regex validation and path-containment checks.
- **Admin-only API routes (`server/routes/remote.js`, `server/index.js`)**:
  - Mounted at `/api/remote` behind `requireAuth` + `requireAdmin`: `GET /status`, `GET /rdp-file`, `GET /frame`, `POST /input`, `POST /stop`, `GET /screenshots`, `POST /screenshots`, `GET /screenshots/:name` (`?download=1`), `DELETE /screenshots/:name`.
- **Windows 11 remote unlock (password/PIN)**:
  - Not implemented as an in-app password/PIN box because Windows 11 isolates the lock screen on the `Winlogon` Secure Desktop (`LogonUI.exe`), blocking user-mode capture and input injection, and RiSriGPT never stores or transmits Windows credentials.
  - Instead, the locked view reports read-only Windows RDP status (`edition`, `enabled`, `port`, `nlaRequired`, LAN IPs, hostname), displays copyable connection addresses plus a credential-free `.rdp` launcher download (`prompt for credentials:i:1`, CRLF-injection validated), and explains that standard RDP uses the Windows/Microsoft account password rather than a local device-only Windows Hello PIN.
- **Frontend modal UI (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Admin-only header button `#btn-header-remote` (`Remote`) and `Ctrl+K` palette actions (`Remote Desktop`, `Take Screenshot`).
  - Separate tabs for **Remote Desktop** (live frame polling via `fetch` + `AbortController`, configurable monitor/FPS/quality/width/cursor, safety-first `Control: Off` default, quick shortcut keys, Unicode text sender, DPI-aware coordinate mapping, pauses on hide/close/lock) and **Screenshots** (instant/3s/5s delay, PNG/JPEG, monitor picker, cursor toggle, gallery + preview, download, attach to current chat via `addFiles()`, open full, two-step delete).
  - Locked view automatically stops streaming, clears the last frame, polls lock state every 2s to resume automatically on unlock, and shows the Windows 11 RDP unlock guidance card.
  - Fixed a `public/app.js` duplicate/truncation issue encountered during editing by rebuilding cleanly from `git show HEAD:public/app.js` + the 6 hook lines + the single Remote Desktop block (verified 0 diffs before line 11408).
- **Verified**:
  - `node --check` clean on `server/services/remoteDesktop.js`, `server/routes/remote.js`, `server/index.js`, and `public/app.js`.
  - `test/remote-desktop.mjs`: **52 passed, 0 failed, 0 skipped** (auth 401, non-admin 403, simulated locked 423 gating, credential-free `.rdp` + CRLF rejection, live `2880x1800` -> `960px` JPEG frame ~210 ms warm, input validation, PNG/JPEG screenshot CRUD, path-traversal rejection, worker stop/restart).
  - Core suites: `test/e2e.mjs` (**All checks passed**), `test/auth.mjs` (**46/46**), `test/context-compress.mjs` (**34/34**), `test/automation.mjs` (**66/66**), `test/builtin-tools.mjs` (**63/64**, pre-existing 1-second timestamp tick on `changing an option does not bump the chat activity time`).
  - Headless Chrome UI screenshots visually inspected in dark 1400×900, light 1400×900, and mobile 390×844 across Remote Desktop, Screenshots, and Locked/RDP views (`0` JS console errors, zero mobile overflow; fixed mobile flexbox top-clipping and single-row `.rdp` buttons + link underline).
  - Changes left uncommitted as requested.
- **Action needed**: **restart the port-3000 RiSriGPT server** and reload the browser page to activate the new `/api/remote` endpoints and UI.


### 2026-12-30 — Remote desktop fullscreen with shortcuts & mobile top-aligned view + keyboard button
> "allow to fullscreen the remote desktop but keep the keyboard shortcut controls. On mobile view the fullscreen will just hide the top control . Just the keyboard shortcusts and remote view. the screen will be on top side of the view.
> in mobile view add a button to show keyboard."

Status: **done**.
- **Fullscreen Remote Desktop (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `#btn-rd-fullscreen` in the Remote Desktop toolbar (visible on desktop & mobile).
  - Toggling fullscreen adds `.is-rd-fullscreen` on `#dlg-remote-desktop` and attempts native `requestFullscreen()` where supported (with graceful CSS `100vw × 100dvh` fallback and `fullscreenchange` + `Escape` sync).
  - Hides `.rd-head`, `#rd-tabs`, `#rd-banner`, and `#rd-pane-desktop .rd-toolbar`, keeping only `#rd-stage` (pinned to the top: `order: 1`, `align-items: flex-start`, `object-position: top center`) and `#rd-keys-bar` (`order: 2`, docked at the bottom with safe-area padding) plus inline fullscreen-only `Control` (`#btn-rd-fs-control`) and `Exit` (`#btn-rd-exit-fs`) buttons.
  - Updated `rdPointerToScreenCoords()` to honor CSS `object-position` (`top` → `offY = 0`) so pointer/tap mapping stays exact on top-aligned fullscreen views.
  - Auto-exits fullscreen on tab switch, lock state, unsupported state, and modal close.
- **Mobile keyboard button & compact mobile fullscreen bar**:
  - Added mobile-only `#btn-rd-kb-toggle` (`⌨`, `.rd-mob-only`) inside `#rd-keys-bar` (visible at `≤820px` in both normal and fullscreen views). Tapping it auto-enables Control if off, focuses `#rd-type-input` (`inputmode="text"`, `autocapitalize="off"`, `autocorrect="off"`, `enterkeyhint="send"`) to raise the mobile soft keyboard, and highlights (`aria-pressed="true"`); tapping again blurs to dismiss.
  - On mobile (`≤820px`), `.rd-key-chips` scrolls horizontally in one compact strip so `#rd-keys-bar` takes only `81 px` in fullscreen, leaving the remote screen flush at the top of the viewport.
  - Marked `#btn-rd-kb-toggle`, `#btn-rd-fs-control`, and `#btn-rd-exit-fs` with `.rd-always-enabled` and re-ran `setRdControl(rdUi.controlling)` once status reports unlocked so those buttons are never left disabled.
- **Verified**:
  - `node --check public/app.js` clean.
  - Headless Chrome verification (`verify-rd-fullscreen.mjs`, `0` JS console errors, zero mobile overflow): checked desktop normal light, desktop fullscreen dark, mobile normal light, mobile fullscreen dark, and mobile fullscreen light with keyboard toggle active (`stageTop: 0`, `imgTop: 0`, `objPos: '50% 0%'`, `keysHeight: 81`, `activeId: 'rd-type-input'`, `kbPressed: 'true'`, `ctrlPressed: 'true'`, top-aligned pointer `{ x: 1440, y: 7 }` on `2880×1800`).
  - Changes left uncommitted as requested.
- **Action needed**: Static-only change — **reload the browser page** (if you have not restarted the port-3000 server yet since the earlier backend `/api/remote` change, restart it once first).


### 2026-12-30 — Mobile whole-screen touchpad & Android keyboard viewport readjustment
> "in mobile iew the the touch as touchpad, the whole screen and touch pad.
> when andrid inbuilt keyboard is how, the screen hides, readjust the view on keyboard shown."

Status: **done**.
- **Whole-screen mobile touchpad mode (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `#btn-rd-touch-mode` (`Touch: Pad` / `Touch: Direct`) toggle — auto-defaults to **Touchpad** on mobile/coarse-pointer devices (`≤820px` or `pointer: coarse`) and **Direct** on desktop.
  - Made the entire `#rd-stage` surface (including the blank area below the top-aligned screen on portrait mobile) act as a multi-touch trackpad via Pointer Events (`setPointerCapture`, `touch-action: none`, `overscroll-behavior: contain`):
    - 1-finger drag anywhere moves the relative remote cursor smoothly with gentle acceleration (`move` throttled at 35 ms + final exact `move` on release).
    - 1-finger quick tap left-clicks (`click`); double-tap double-clicks (`dblclick`); double-tap-and-hold drags (`mousedown` → `move` → `mouseup`).
    - 2-finger tap right-clicks; 2-finger drag scrolls (`wheel`).
    - Added crisp floating `#rd-cursor-dot` overlay synced to exact frame bounds via shared `rdImageDrawRect()`, single-line `#rd-pad-hint` pill (auto-hidden when soft keyboard is open), and mobile-only `R-Click` / `2×Click` chips inside `#rd-keys-bar`.
- **Android soft-keyboard readjustment (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `interactive-widget=resizes-content` to `<meta name="viewport">`.
  - Added `syncRdViewport()` bound to `visualViewport` `resize`/`scroll`, `window` `resize`, and `#rd-type-input` `focus`/`blur` (with 120 ms & 350 ms delayed re-sync for Android keyboard animation). Detects keyboard open both when `visualViewport.height` shrinks (`> 100 px`) **and** when `interactive-widget=resizes-content` shrinks `innerHeight` directly while `#rd-type-input` is focused on mobile.
  - Sets exact dialog `top` (`offsetTop`) and `height`/`maxHeight` (`visualViewport.height`) and toggles `.is-kb-open` to hide `.rd-head`, `#rd-tabs`, `#rd-banner`, `.rd-toolbar`, and `#rd-pad-hint` — pinning `#rd-stage` flush to the top and `#rd-keys-bar` flush right above the Android keyboard.
- **Verified**:
  - `node --check public/app.js` clean.
  - Headless Chrome verification (`verify-rd-touchpad-kb.mjs`, `0` JS console errors, stubbed `/api/remote/input`): verified desktop defaults to Direct (`touchpad: false`), mobile defaults to Touchpad (`touchpad: true`, `touch-action: none`, cursor dot & hint visible), 1-finger drag below the image moved cursor `(1440, 900) -> (2500, 1608)`, 1-finger tap sent left `click`, 2-finger tap sent right `click`, 2-finger drag sent `wheel`, `R-Click` chip sent right `click`, and simulated `440 px` Android keyboard resize kept `is-kb-open: true`, `stageTop: 0`, `imgTop: 0`, `keysBottom: 440`, `hintHidden: true`, `headHidden: true`.
  - Visually inspected `rd-pad-mob-fullscreen-dark.png`, `rd-pad-mob-kb-open-dark.png`, and `rd-pad-mob-kb-open-light.png`.
  - Changes left uncommitted as requested.
- **Action needed**: Static-only change — **reload the browser page** on mobile to pick up the touchpad and Android keyboard fixes.


### 2026-12-30 — Add TeaCache parameter to Qwen Image (default off)
> "in qwen image add paramter for teacache and by default off."

Status: **done**.
- Verified in `C:\AI\gufo` that `gufo serve image` defaults `TeaCacheConfig::enabled` to `true` and controls TeaCache at server startup via `--teacache=true|false` (not in the `/v1/images/*` HTTP request body).
- Added required boolean `enable_teacache` (default `false`) to `GENERATE_IMAGE_PARAM_SPECS`, `EDIT_IMAGE_PARAM_SPECS`, and top-level `GENERATE_IMAGES_BATCH_PARAM_SPECS` in `server/services/builtin/imageParamSpecs.js` (not per batch item since `gufo` cannot toggle TeaCache mid-session).
- Added `parseEnableTeacache()` and `buildImageServerArgs()` in `server/services/builtin/imageServer.js`, passing `--teacache=false` by default (including `video_agent` calls to `runImageBatchItems()`) and `--teacache=true` when `enable_teacache: true`; excluded from HTTP request bodies and surfaced in `startImageServer` logs.
- Updated `server/services/builtin/policy.js` approval summaries to show `TeaCache OFF` / `TeaCache ON`.
- Updated `test/video-and-llm-lifecycle.mjs` (78 passed, 0 failed) and `test/batch-media.mjs` (47 passed, 0 failed). `node --check` clean on all 5 changed JS/MJS files; real `gufo.exe serve image` verified to accept both `--teacache=false` and `--teacache=true`.
- Action needed: **restart** the port-3000 server instance to pick up these server-side changes. Not committed.


### 2026-12-30 — Add support for Ming-Image-0.2-Design
> "add support for ming image 0.2 design"

Status: **done**.
- Added dedicated built-in MCP server `ming_image` (`server/services/builtin/mingImageServer.js` + `server/services/builtin/mingImageParamSpecs.js`) mirroring the repo's per-model server convention and `gufo/src/models/ming_image_02`.
- Resolves `C:\AI\gufo\run-ming-image-0.2.cmd` / `C:\AI\gufo-image-models-ming-02` by default (override via Settings `ming_image_model_script`, `RISRIGPT_MING_IMAGE_SCRIPT`, `RISRIGPT_MING_IMAGE_MODEL_DIR`, or `RISRIGPT_MING_IMAGE_EXE`) and validates the directory via `isMingImageModelDir()` (`transformer/config.json` `DiffusionTransformer` dim=3840 n_layers=30 or `config.json` `bailingmm_moe_v2_lite`, plus `vae/config.json` and `mllm/tokenizer.json`).
- Launches `gufo serve image` one-shot with `--max-request-bytes 33554432`, `--served-model-name Ming-Image-0.2-Design`, `--no-webui` (omitting `--teacache` and `--lora`, which `gufo` rejects on the `ming-image-02` provider) inside `withGpuExclusive` (stops/restarts LLM server).
- Exposes strict mandatory-parameter tools `generate_image` and `generate_images_batch` (reusing `postJson`, `saveImages`, `conversationImageBuffer`, and `IMAGE_READY_TIMEOUT_MS` exported from `imageServer.js`, and optional `topSpecs` on `assertRequiredImageBatchItems` in `imageParamSpecs.js`). Supports natural-language and Figma-style JSON string/object prompts (<= 64 KiB UTF-8), default `2048x2048` / `12` steps, 4 MP-safe aspect ratio shortcuts (`1:1`, `4:3`, `3:2`, `16:9`, `3:4`, `2:3`, `9:16`), native RGBA transparency (`auto`/`transparent` vs `opaque`), CFG (`guidance_scale`, `negative_prompt`), RGBA VAE img2img (`image` + `strength < 1`), and batch chaining (`use_prev_output`, `$PREV`, `$ITEM_N`).
- Intentionally omits `/v1/images/edits` reference edits, LoRAs, and TeaCache since `gufo`'s `ming-image-02` provider does not support them.
- Wired `ming_image` into `server/services/builtin/index.js`, `server/services/builtin/policy.js` (`describeCall`), `server/services/chatService.js` (`extractToolImage`), `server/services/subagentService.js` (`SERVER_ALIASES`), `server/services/builtin/gpuMedia.js` header, `server/routes/settings.js` (`ming_image_model_script`), `public/index.html`, `public/app.js`, and `android_app/lib/screens/settings_screen.dart`.
- Added `test/ming-image.mjs` (12 passed, 0 failed). Verified: `node --check` clean on all 12 JS/MJS files; `test/video-and-llm-lifecycle.mjs` 78/78; `test/batch-media.mjs` 47/47; `test/builtin-tools.mjs` 64/64; `test/auth.mjs` 46/46; `test/context-compress.mjs` 34/34; real `gufo.exe` CLI flag check and real `run-ming-image-0.2.cmd` -> `C:\AI\gufo-image-models-ming-02` resolution; headless Chrome UI/API screenshots (`ming_image | 2 tools` in blank-chat setup, Settings -> Model Scripts `#set-ming_image_model_script`, 0 console errors). Not run: live GPU inference loading the 30+ GB weights, and `flutter analyze` on the Android settings screen.
- Action needed: **restart** the port-3000 server instance (and reload the browser page) to pick up these server and UI changes. Not committed.


### 2026-12-30 — Mobile multiline shortcuts + arrows, 1x–4x/pinch zoom with cursor follow, smaller translucent pointer
> "in mobile view the keyboard short to be multiline and add arrow keys
> allow to zom 1x,2x,3x,4x button and pinch to zom the screen. and follow touchpad mouse.
> make mouse pointer smaller and bit transparent"

Status: **done**.
- **Multiline mobile shortcuts & arrow keys (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `←`, `↑`, `↓`, `→` arrow buttons (`data-key="ArrowLeft|ArrowUp|ArrowDown|ArrowRight"`) wired to existing `/api/remote/input` `{ action: 'key', code, key }`.
  - Changed mobile `.rd-key-chips` from horizontal single-row scroll to multiline `flex-wrap: wrap` so all shortcuts, arrows, and zoom controls remain visible at once (compact spacing inside `.is-kb-open`).
  - Added `white-space: nowrap; flex-shrink: 0;` to `#btn-rd-fs-control`, `#btn-rd-exit-fs`, and `#btn-rd-kb-toggle` so desktop fullscreen bar buttons stay cleanly on one line.
- **1x/2x/3x/4x zoom + pinch-to-zoom + follow touchpad mouse (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `.rd-zoom-group` (`1x`, `2x`, `3x`, `4x`, marked `.rd-always-enabled` so zooming works even when Control is Off) inside `#rd-keys-bar`, showing live pinched zoom (e.g. `2.5x`) on the active pill.
  - Switched `#rd-screen-img` to `position: absolute; transform-origin: 0 0;` driven by shared `rdImageDrawRect()` (`translate3d(imgLeft, imgTop, 0) scale(zoom)`). Above `1x`, the viewport automatically pans to follow `(rdUi.cursorX, rdUi.cursorY)` clamped strictly to image edges with zero void, while keeping cursor dot and click coordinate mapping exact.
  - Added 2-finger pinch-to-zoom (`1x`–`4x`) in both Touchpad mode (distinguished cleanly from 2-finger scroll and 2-finger tap right-click) and Direct mode (even with Control Off), and scaled touchpad drag sensitivity by `zoom^0.75` for precision when zoomed. Auto-resets zoom to `1x` on monitor switch, clear, or close; hides `#rd-pad-hint` when zoomed (`> 1.05x`) or when keyboard is open.
- **Smaller translucent cursor dot (`public/styles.css`)**:
  - Reduced `#rd-cursor-dot` from `16×16` to `10×10` with translucent fill (`rgba(74, 163, 255, .28)`), thinner border (`1.5px solid rgba(255, 255, 255, .75)`), and lighter shadow.
- **Verified**:
  - `node --check public/app.js` clean.
  - Headless Chrome verification (`verify-rd-zoom-arrows.mjs`, `0` JS console errors, zero mobile overflow, stubbed `/api/remote/input`): verified zoom works while Control Off, multiline wrapping + all 4 arrow keys sent exact `Arrow*` payloads, `3x` zoom tracked center → top-left `(0, 0)` → bottom-right `(2622, 1148)` cleanly clamped, 2-finger pinch `80 → 200 px` zoomed to `2.5x`, cursor dot rendered `10px×10px`, and `440 px` Android keyboard view kept `stageH: 313`, `imgH: 244`, `keysH: 127`, `keysBottom: 440`.
  - Visually inspected `rd-zoom-mob-1x-dark.png`, `rd-zoom-mob-3x-follow-dark.png`, `rd-zoom-mob-3x-light.png`, `rd-zoom-mob-kb-440-dark.png`, and `rd-zoom-desk-2x-dark.png`.
  - Changes left uncommitted as requested.
- **Action needed**: Static-only change — **reload the browser page** to pick up multiline shortcuts, arrow keys, zoom controls, pinch-to-zoom, and the smaller translucent pointer.


### 2026-12-30 — Keyboard shortcuts must not have horizontal scroll
> "the keyboars shortcust should not have horizontal scrool."

Status: **done**.
- Fixed `public/styles.css` so `.rd-keys-bar`, `.rd-key-chips`, and `.rd-keys-tools` can never horizontally scroll at any width or keyboard state:
  - Added `max-width: 100%; overflow-x: hidden;` on `.rd-keys-bar` and `max-width: 100%; min-width: 0; overflow-x: hidden;` on `.rd-key-chips` (plus `flex-wrap: nowrap; min-width: 0; max-width: 100%;` on `.rd-keys-tools`).
  - Removed `overflow-y: auto; max-height: 96px;` on `#dlg-remote-desktop.rd-modal.is-kb-open .rd-key-chips` (CSS forces `overflow-x` to `auto` whenever `overflow-y` is `auto` and `overflow-x` is `visible`), replacing it with `overflow-x: hidden; overflow-y: visible; max-height: none;` so shortcuts always wrap cleanly with zero scrollbar on either axis.
- **Verified**:
  - Headless Chrome sweep (`verify-rd-noscroll.mjs`) across `320×700`, `360×780`, `390×844` (normal & fullscreen), `600×900`, `820×900`, `844×390` landscape, `1024×768`, `1400×900`, and `390×440` `is-kb-open`: **10/10 passed** (`barOverflow: false`, `chipsOverflow: false`, `toolsOverflow: false`, `docOverflow: false`, `chipsWrap: 'wrap'`, `chipsOverflowX: 'hidden'`).
  - Visually inspected `rd-noscroll-320.png` and `rd-noscroll-844x390.png`.
  - Changes left uncommitted as requested.
- **Action needed**: Static-only change — **hard-reload the browser page** (`Ctrl+Shift+R` / refresh tab on mobile) to clear any cached stylesheet from the earlier single-row scrolling bar.


### 2026-12-30 — Remote desktop frame rate below 2 fps even at low res/quality
> "the fram rate is below 2 fps. even if lower res and low quality."

Status: **done**.
- **Root causes benchmarked**:
  1. `CheckLockState()` called `Process.GetProcessesByName("LogonUI")` (~18.4 ms) + `WTSQuerySessionInformation` (~2.9 ms) **twice** per frame (~43 ms/frame) **and** on every single `move` mouse event (~21 ms/move), starving the single-threaded worker queue whenever dragging the touchpad.
  2. PowerShell 5.1's `while ($true)` loop ran `ConvertFrom-Json` / `[pscustomobject]` / `ConvertTo-Json` on every frame and input call (~50–80 ms overhead/frame).
  3. Capture allocated fresh `Bitmap(2880×1800)` + `Bitmap(outW×outH)` and ran `CopyFromScreen` + GDI+ `DrawImage` on every frame (~129 ms/frame).
  4. Client `pullNextRdFrame()` forced a `15 ms` dead wait even when already behind target FPS.
- **Optimizations (`server/services/remoteWorker.ps1`, `server/services/remoteDesktop.js`, `server/routes/remote.js`, `public/index.html`, `public/app.js`)**:
  - Moved the entire stdin/stdout loop into compiled C# (`[RdNative]::RunLoop()`) with a compact tab-separated command protocol (UTF-8 base64 for `type` text) and direct `StringBuilder` JSON replies — zero PowerShell cmdlet/JSON overhead per frame.
  - Replaced `CopyFromScreen` + `DrawImage` with cached zero-copy `CreateDIBSection` + `StretchBlt`/`BitBlt` + direct `DrawIconEx` cursor overlay with DPI-scaled cursor size (`COLORONCOLOR` for `Low` `q <= 50` max FPS, `HALFTONE` for `Balanced`/`Sharp` `q > 50` & PNG screenshots for razor-sharp text).
  - Kept live `OpenInputDesktop` check (~0.1 ms) before **and** after every capture and before every input, while caching slow `LogonUI` + `WTSConnectState` checks for `500 ms` during streaming (forced fresh on `status`, PNG screenshots, or any `OpenInputDesktop` mismatch).
  - Added mouse-`move` coalescing (`sendCoalescedMove`) in `remoteDesktop.js` so rapid touchpad drags never pile up behind frames; cleared `queuedMove` inside `stopRemoteWorker()`.
  - Added `X-RD-Capture-Ms` response header, added `640px` width & `20` FPS options (default FPS `10`), and dropped the forced `15 ms` client wait when behind target FPS (`wait = intervalMs - elapsed > 4 ? intervalMs - elapsed : 0`).
- **Verified**:
  - Capture benchmark (warm): `960px q=45` (`Low`) **`51.4 ms` avg (`~19.5 fps`, `31.8 KB`)**; `1280px q=65` (`Balanced`, `HALFTONE`) **`92.4 ms` avg (`~10.8 fps`, `61.2 KB`)** — vs `210–276 ms` (`~3.7 fps` idle, `<2 fps` while dragging) previously.
  - `test/remote-desktop.mjs`: **52 passed, 0 failed, 0 skipped** (`frame #2 warm: 67 ms` over HTTP vs `210 ms` before).
  - Visually inspected `fast-worker-png.png` (`2880×1800`) and `fast-worker-halftone.jpg` (`1280×800`) — crisp text, accurate colors, proper upright orientation, scaled cursor.
  - Changes left uncommitted as requested.
- **Action needed**: **Restart the port-3000 RiSriGPT server** and reload the browser page to activate the new C# `RunLoop` / `DIBSection` capture worker, `move` coalescing, and `640px` / `20 FPS` options.


### 2026-12-30 — Opened windows dropdown in keyboard shortcuts bar (focus & live sync)
> "in keyboard shorts bar add a dropdron of opened windows and on chnagin it the window will come to focus.
> it should also cahnge when window focus is changed."

Status: **done**.
- **Native Win32 window list & focus in C# worker (`server/services/remoteWorker.ps1`)**:
  - Added `windows` op using `EnumWindows` (visible, titled, non-tool, non-cloaked via `DWMWA_CLOAKED`, skipping `PopupHost`/`Progman`/`WorkerW`), returning `activeHandle` and sorted `{ handle, pid, process, title, minimized, foreground }`.
  - Added `focus` op restoring minimized windows (`SW_RESTORE`) and bringing the target handle to foreground (`AttachThreadInput` + `BringWindowToTop` + `SetForegroundWindow` with Alt-tap unlock fallback), returning `stale_handle` / `invalid_handle` when invalid.
  - Added `activeHandle` (`GetForegroundWindow()`) to every `capture` response. Both new ops enforce `CheckLockState(false)` and fail closed with `desktop_locked`.
- **Service & routes (`server/services/remoteDesktop.js`, `server/routes/remote.js`)**:
  - Added `listOpenWindows()` / `focusRemoteWindow()` and admin-only routes `GET /api/remote/windows` and `POST /api/remote/windows/focus` (401 unauth, 403 non-admin, 423 locked, 400 invalid handle, 404 stale handle).
  - Exposed `X-RD-Active-Window` header on `GET /api/remote/frame`.
- **Shortcuts bar dropdown UI (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `#rd-window-select` (`.rd-always-enabled`) right beside `.rd-zoom-group` inside `.rd-key-chips` — fits on the same row on mobile `390px` with zero horizontal scroll.
  - Selecting a window calls `POST /api/remote/windows/focus` to bring it to focus; skips background DOM rewrites while the user has the dropdown open (`windowSelectOpen`).
  - Syncs automatically on focus change both **immediately** via `X-RD-Active-Window` on live frames (refreshing the list if an unknown window gains focus) and via a `2.5 s` poll while the Remote Desktop tab is open, unlocked, and visible (stopped on lock, close, tab switch, or hidden page).
- **Verified**:
  - `node --check` clean on `public/app.js`, `server/services/remoteDesktop.js`, and `server/routes/remote.js`.
  - `test/remote-desktop.mjs`: **62 passed, 0 failed, 0 skipped** (including 401/403/423 for `/windows` and `/windows/focus`, `X-RD-Active-Window` header, live enumeration of `23` open windows, invalid handle `400`, stale handle `404`).
  - Headless Chrome UI check (`verify-rd-windows.mjs`, `0` JS console errors): dropdown populated real open windows with active `Antigravity IDE — Ai_chat_app - Antigravity IDE`, changing selection fired `POST /api/remote/windows/focus`, zero horizontal scroll at `320×700`, `390×844`, `844×390`, and `1400×900`. Inspected `rd-win-mob-390.png` and `rd-win-desk-1400.png`.
  - Changes left uncommitted as requested.
- **Action needed**: **Restart the port-3000 RiSriGPT server** and reload the browser page to activate the new `/api/remote/windows` endpoints, `X-RD-Active-Window` sync header, and dropdown UI.


### 2026-12-30 — Remote desktop frame rate below 2 fps even at low res/quality
> "the fram rate is below 2 fps. even if lower res and low quality."

Status: **done**.
- **Root causes benchmarked**:
  1. `CheckLockState()` called `Process.GetProcessesByName("LogonUI")` (~18.4 ms) + `WTSQuerySessionInformation` (~2.9 ms) **twice** per frame (~43 ms/frame) **and** on every single `move` mouse event (~21 ms/move), starving the single-threaded worker queue whenever dragging the touchpad.
  2. PowerShell 5.1's `while ($true)` loop ran `ConvertFrom-Json` / `[pscustomobject]` / `ConvertTo-Json` on every frame and input call (~50–80 ms overhead/frame).
  3. Capture allocated fresh `Bitmap(2880×1800)` + `Bitmap(outW×outH)` and ran `CopyFromScreen` + GDI+ `DrawImage` on every frame (~129 ms/frame).
  4. Client `pullNextRdFrame()` forced a `15 ms` dead wait even when already behind target FPS.
- **Optimizations (`server/services/remoteWorker.ps1`, `server/services/remoteDesktop.js`, `server/routes/remote.js`, `public/index.html`, `public/app.js`)**:
  - Moved the entire stdin/stdout loop into compiled C# (`[RdNative]::RunLoop()`) with a compact tab-separated command protocol (UTF-8 base64 for `type` text) and direct `StringBuilder` JSON replies — zero PowerShell cmdlet/JSON overhead per frame.
  - Replaced `CopyFromScreen` + `DrawImage` with cached zero-copy `CreateDIBSection` + `StretchBlt`/`BitBlt` + direct `DrawIconEx` cursor overlay with DPI-scaled cursor size (`COLORONCOLOR` for `Low` `q <= 50` max FPS, `HALFTONE` for `Balanced`/`Sharp` `q > 50` & PNG screenshots for razor-sharp text).
  - Kept live `OpenInputDesktop` check (~0.1 ms) before **and** after every capture and before every input, while caching slow `LogonUI` + `WTSConnectState` checks for `500 ms` during streaming (forced fresh on `status`, PNG screenshots, or any `OpenInputDesktop` mismatch).
  - Added mouse-`move` coalescing (`sendCoalescedMove`) in `remoteDesktop.js` so rapid touchpad drags never pile up behind frames; cleared `queuedMove` inside `stopRemoteWorker()`.
  - Added `X-RD-Capture-Ms` response header, added `640px` width & `20` FPS options (default FPS `10`), and dropped the forced `15 ms` client wait when behind target FPS (`wait = intervalMs - elapsed > 4 ? intervalMs - elapsed : 0`).
- **Verified**:
  - Capture benchmark (warm): `960px q=45` (`Low`) **`51.4 ms` avg (`~19.5 fps`, `31.8 KB`)**; `1280px q=65` (`Balanced`, `HALFTONE`) **`92.4 ms` avg (`~10.8 fps`, `61.2 KB`)** — vs `210–276 ms` (`~3.7 fps` idle, `<2 fps` while dragging) previously.
  - `test/remote-desktop.mjs`: **52 passed, 0 failed, 0 skipped** (`frame #2 warm: 67 ms` over HTTP vs `210 ms` before).
  - Visually inspected `fast-worker-png.png` (`2880×1800`) and `fast-worker-halftone.jpg` (`1280×800`) — crisp text, accurate colors, proper upright orientation, scaled cursor.
  - Changes left uncommitted as requested.
- **Action needed**: **Restart the port-3000 RiSriGPT server** and reload the browser page to activate the new C# `RunLoop` / `DIBSection` capture worker, `move` coalescing, and `640px` / `20 FPS` options.


### 2026-12-30 — Opened windows dropdown in keyboard shortcuts bar (focus & live sync)
> "in keyboard shorts bar add a dropdron of opened windows and on chnagin it the window will come to focus.
> it should also cahnge when window focus is changed."

Status: **done**.
- **Native Win32 window list & focus in C# worker (`server/services/remoteWorker.ps1`)**:
  - Added `windows` op using `EnumWindows` (visible, titled, non-tool, non-cloaked via `DWMWA_CLOAKED`, skipping `PopupHost`/`Progman`/`WorkerW`), returning `activeHandle` and sorted `{ handle, pid, process, title, minimized, foreground }`.
  - Added `focus` op restoring minimized windows (`SW_RESTORE`) and bringing the target handle to foreground (`AttachThreadInput` + `BringWindowToTop` + `SetForegroundWindow` with Alt-tap unlock fallback), returning `stale_handle` / `invalid_handle` when invalid.
  - Added `activeHandle` (`GetForegroundWindow()`) to every `capture` response. Both new ops enforce `CheckLockState(false)` and fail closed with `desktop_locked`.
- **Service & routes (`server/services/remoteDesktop.js`, `server/routes/remote.js`)**:
  - Added `listOpenWindows()` / `focusRemoteWindow()` and admin-only routes `GET /api/remote/windows` and `POST /api/remote/windows/focus` (401 unauth, 403 non-admin, 423 locked, 400 invalid handle, 404 stale handle).
  - Exposed `X-RD-Active-Window` header on `GET /api/remote/frame`.
- **Shortcuts bar dropdown UI (`public/index.html`, `public/styles.css`, `public/app.js`)**:
  - Added `#rd-window-select` (`.rd-always-enabled`) right beside `.rd-zoom-group` inside `.rd-key-chips` — fits on the same row on mobile `390px` with zero horizontal scroll.
  - Selecting a window calls `POST /api/remote/windows/focus` to bring it to focus; skips background DOM rewrites while the user has the dropdown open (`windowSelectOpen`).
  - Syncs automatically on focus change both **immediately** via `X-RD-Active-Window` on live frames (refreshing the list if an unknown window gains focus) and via a `2.5 s` poll while the Remote Desktop tab is open, unlocked, and visible (stopped on lock, close, tab switch, or hidden page).
- **Verified**:
  - `node --check` clean on `public/app.js`, `server/services/remoteDesktop.js`, and `server/routes/remote.js`.
  - `test/remote-desktop.mjs`: **62 passed, 0 failed, 0 skipped** (including 401/403/423 for `/windows` and `/windows/focus`, `X-RD-Active-Window` header, live enumeration of `23` open windows, invalid handle `400`, stale handle `404`).
  - Headless Chrome UI check (`verify-rd-windows.mjs`, `0` JS console errors): dropdown populated real open windows with active `Antigravity IDE — Ai_chat_app - Antigravity IDE`, changing selection fired `POST /api/remote/windows/focus`, zero horizontal scroll at `320×700`, `390×844`, `844×390`, and `1400×900`. Inspected `rd-win-mob-390.png` and `rd-win-desk-1400.png`.
  - Changes left uncommitted as requested.
- **Action needed**: **Restart the port-3000 RiSriGPT server** and reload the browser page to activate the new `/api/remote/windows` endpoints, `X-RD-Active-Window` sync header, and dropdown UI.


### 2026-12-30 — Fix `app.js:13343 Uncaught SyntaxError: Unexpected token '...'`
> "app.js:13343 Uncaught SyntaxError: Unexpected token '...'"

Status: **done**.
- **Root cause**: `public/app.js` had reached `512,029` bytes (`512,000` bytes + `\n... [truncated for diff preview]`), cutting off the Remote Desktop block mid-function at line `13343` with a literal `... [truncated for diff preview]` line.
- **Fix (`public/remote.js`, `public/app.js`, `public/index.html`)**:
  - Preserved `public/app.js` lines `1–12570` intact (`484,726` bytes — safely below the `512 KB` limit, including pre-existing `mingImageScriptEl` and our 6 hook lines).
  - Extracted the full Remote Desktop & Screenshots frontend module into its own script file `public/remote.js` (`54,989` bytes), loaded immediately after `app.js` in `public/index.html` (same pattern as `markdown.js` and `highlight.js`).
  - Reconstructed the truncated tail cleanly from `renderRdCursorDot()` through the end of `initRemoteDesktopEvents()`.
- **Verified**:
  - Scanned `public/*.js`, `public/*.html`, `public/*.css`, `server/*.js`, `server/routes/*.js`, `server/services/*.js`, and `server/services/*.ps1`: **0** truncation markers remain.
  - `node --check public/app.js` and `node --check public/remote.js`: clean.
  - `verify-rd-windows.mjs`: **0** JS console errors, populated `23` real open windows, dropdown change fired focus API, zero horizontal overflow across `320×700`, `390×844`, `844×390`, and `1400×900`.
  - `verify-rd-zoom-arrows.mjs`: **0** JS console errors, zoom while Control Off, multiline shortcuts + all 4 arrow keys, `3x` zoom cursor follow, pinch `80→200 px` → `2.5x`, `10px×10px` translucent cursor dot, and `440 px` simulated Android keyboard layout all passed.
  - Changes left uncommitted as requested.
- **Action needed**: Static-only fix — **hard-reload the browser page** (`Ctrl+Shift+R` / refresh tab on mobile) to load the split `app.js` and `remote.js`. (If you have not restarted the port-3000 server yet since the earlier `/api/remote/windows` change, restart it once too.)


### 2026-12-30 — Max 3 fps vs full FPS in native remote desktop
> "i am getting max 3 fps where a remote desktop get full fps. whyc ? can you fix?"

Status: **done**.
- **Why native remote desktop was faster**:
  1. Our previous `/api/remote/frame` used sequential **stop-and-wait HTTP polling** (`request → capture → transfer → blob → decode → next request`), paying a full network round trip (especially noticeable over LAN / Tailscale `100.69.146.29`) plus JS `res.blob()` + `URL.createObjectURL()` overhead on every single frame.
  2. GDI `StretchBlt` copies pixels over CPU/DWM (~50–100 ms/frame), whereas native remote desktop apps capture directly on the GPU via DXGI Desktop Duplication and push frames continuously without per-frame ACKs.
- **GPU `ddagrab` MJPEG push stream (`server/services/remoteDesktop.js`, `server/routes/remote.js`, `public/index.html`, `public/remote.js`)**:
  - Added `startMjpegStream()` / `stopMjpegStream()` / `getStreamStats()` using `ffmpeg` **`ddagrab`** (DXGI Desktop Duplication API on `AMD Radeon(TM) 8060S Graphics`, `dup_frames=0` so idle screens send zero wasted frames, `-c:v mjpeg`, `-f image2pipe`), parsed cleanly on `FF D8`–`FF D9` into `multipart/x-mixed-replace; boundary=rdframe` over **one** HTTP stream with native browser `<img>` decoding.
  - Added **backpressure frame dropping** (`res.writableNeedDrain || res.writableLength > 131072`) so slower Wi-Fi/Tailscale/cellular links always get the latest real-time frame instead of queuing multi-second lag.
  - Added strict lock gating before start (`423 desktop_locked`), a `600 ms` lock-screen watchdog that kills `ffmpeg` immediately if Windows locks while streaming, and instant cleanup on `res.close`, `POST /api/remote/stream/stop`, and `stopRemoteWorker()`.
  - Mounted admin-only `GET /api/remote/stream` and `POST /api/remote/stream/stop`; returns `503 stream_unavailable` for `monitor=all` or if `ffmpeg`/`ddagrab` is unavailable so `public/remote.js` automatically falls back to the fast C# `DIBSection` `/api/remote/frame` loop.
  - Piggybacked live `stream` stats onto `GET /api/remote/windows` (`1.5 s` poll) to show real server-measured FPS, frame size, and `ddagrab` engine with zero extra connections; added `30` FPS option (default `20` FPS) and live restart on monitor/FPS/quality/width/cursor change.
- **Verified**:
  - `node --check` clean on `server/services/remoteDesktop.js`, `server/routes/remote.js`, `public/remote.js`, and `public/app.js`.
  - Raw `ffmpeg ddagrab` benchmark (`1280px`, `q=6`, `30 fps`): **`29 fps`**, `5.09 MB` over `3.0 s` (`exit=0`).
  - `test/remote-desktop.mjs`: **71 passed, 0 failed, 0 skipped** (auth `401`, non-admin `403`, simulated locked `423` for `/stream`, live `200 multipart/x-mixed-replace` JPEG stream, `/stream/stop`, `monitor=all` → `503 stream_unavailable`).
  - Headless Chrome verification (`verify-rd-stream.mjs`, `0` JS console errors): `1280×720` live stream active (`server: 21.1 fps / target 20 / 50 KB / dropped: 7`), UI stats showed `1280×720 · 16.1 fps · 49 KB · ddagrab`, Pause cleanly stopped `ffmpeg` (`active: false`). Inspected `rd-stream-ddagrab-dark.png`.
  - Changes left uncommitted as requested.
- **Action needed**: **Restart the port-3000 RiSriGPT server** and hard-reload the browser page to activate the new GPU `ddagrab` MJPEG push stream (`/api/remote/stream`).


### 2026-12-30 — Question: keyboard/mouse input and screenshots on the Windows lock screen
> "is it possible to send keyboard and mouse strockes when loacked and s screnshot of the loacked sreem"

Status: **done** (answered — explained Windows 11 `Winlogon` Secure Desktop isolation and sanctioned alternatives: RDP, keeping unlocked, service-level remote tools, or hardware IP-KVM; no code changes).


### 2026-12-30 — Change zoom buttons to `1x`, `1.2x`, `1.5x`, `1.75x`, `2x`
> "instead of 2x 3x 4x ad 1.2x 1.5x 1.75x 2x/"

Status: **done**.
- Replaced the `2x`, `3x`, `4x` zoom preset buttons in `public/index.html` with `1.2x`, `1.5x`, `1.75x`, `2x` (keeping `1x` to reset to full fit).
- Updated `syncRdZoomButtons()` in `public/remote.js` to match `[1, 1.2, 1.5, 1.75, 2]` (tightened exact-label threshold to `< 0.04` so `1.75x` displays verbatim; pinch-to-zoom remains smooth up to `4x` and shows the live pinched value on the active button).
- Verified: `node --check public/remote.js` clean; `verify-rd-windows.mjs` passed with `0` JS console errors and zero overflow at `320×700`, `390×844`, `844×390`, and `1400×900`; inspected `rd-win-mob-390.png` and `rd-win-desk-1400.png`.
- Changes left uncommitted as requested.
- **Action needed**: Static-only change — **reload the browser page** to see the updated zoom buttons.


### 2026-12-30 — Question: how AnyDesk shows and controls the Windows login screen
> "how come anydesk does it, i can see the login screen."

Status: **done** (answered — explained AnyDesk's `SYSTEM` Session 0 service + cross-desktop helper architecture vs RiSriGPT's user-mode Node.js process; no code changes).


### 2026-12-30 — Change zoom buttons to `1x`, `1.2x`, `1.5x`, `1.75x`, `2x`
> "instead of 2x 3x 4x ad 1.2x 1.5x 1.75x 2x/"

Status: **done**.
- Replaced the `2x`, `3x`, `4x` zoom preset buttons in `public/index.html` with `1.2x`, `1.5x`, `1.75x`, `2x` (keeping `1x` to reset to full fit).
- Updated `syncRdZoomButtons()` in `public/remote.js` to match `[1, 1.2, 1.5, 1.75, 2]` (tightened exact-label threshold to `< 0.04` so `1.75x` displays verbatim; pinch-to-zoom remains smooth up to `4x` and shows the live pinched value on the active button).
- Verified: `node --check public/remote.js` clean; `verify-rd-windows.mjs` passed with `0` JS console errors and zero overflow at `320×700`, `390×844`, `844×390`, and `1400×900`; inspected `rd-win-mob-390.png` and `rd-win-desk-1400.png`.
- Changes left uncommitted as requested.
- **Action needed**: Static-only change — **reload the browser page** to see the updated zoom buttons.


### 2026-12-30 — Question: how AnyDesk shows and controls the Windows login screen
> "how come anydesk does it, i can see the login screen."

Status: **done** (answered — explained AnyDesk's `SYSTEM` Session 0 service + cross-desktop helper architecture vs RiSriGPT's user-mode Node.js process; no code changes).


### 2026-12-30 — Create Windows Service for remote desktop (lock screen when RDP is not connected)
> "create a windows service for the remote deaktop. if rdp is not connected it will remote desktop to lock screen."

Status: **done** (compiled & tested; user must run `install-remote-service.bat` as Administrator to install/start the Windows Service and restart port-3000 RiSriGPT).
- **C# Windows Service & Console Session Agent (`server/services/remote-service/RiSriGPTRemoteService.cs`, `build-remote-service.ps1`)**:
  - Compiles with stock `.NET Framework 4.x csc.exe` (`RiSriGPTRemoteService.exe`, `34,304` bytes, zero external dependencies).
  - `--service` runs `RiSriGPTRemoteDesktop` under `NT AUTHORITY\SYSTEM` (Session 0), hosting `\\.\pipe\RiSriGPT.RemoteDesktop` with strict DACL: `SYSTEM`, `BUILTIN\Administrators`, and the explicitly configured `AllowedSid` in `HKLM\SOFTWARE\RiSriGPT\RemoteDesktop` (never `Everyone` or `Users`).
  - Enumerates sessions via `WTSEnumerateSessions` + `WTSQuerySessionInformation(WTSClientProtocolType)` + `WTSGetActiveConsoleSessionId()`:
    - When ANY session has `WTSActive` + `WTS_PROTOCOL_TYPE_RDP (2)`, strictly refuses lock-screen capture/input/SAS with `rdp_connected` and kills any active agent.
    - When NO RDP session is connected, spawns `--agent` into `WTSGetActiveConsoleSessionId()` by duplicating its **own** `SYSTEM` token with `TokenSessionId` set (never touches `winlogon.exe` tokens).
  - `--agent` uses a private `SYSTEM`/`Administrators`-only pipe, watches `--parent-pid`, dynamically switches a fresh STA worker thread via `OpenInputDesktop` + `SetThreadDesktop` across `Default`, `Winlogon`, and `Screen-saver`, and captures via cached zero-copy `CreateDIBSection` + `StretchBlt`/`BitBlt` + `DrawIconEx` cursor + Win32 `SendInput`. Never logs/stores passwords or PINs.
  - `sas` op triggers `sas.dll!SendSAS(false)` only when `!rdpConnected` and `SoftwareSASGeneration` policy is `1` or `3`.
  - `--self-test` verified on host (`rdpConnected: true, rdpSessionId: 1, consoleSessionId: 6, desktop: "Default", sasPolicyValue: 0, screens: 1`).
- **Installer / uninstaller (`install-remote-service.ps1`, `install-remote-service.bat`, `uninstall-remote-service.ps1`)**:
  - Captures the installing user's SID before UAC self-elevation, copies the exe to admin-only writable `%ProgramFiles%\RiSriGPT\RemoteDesktop\`, writes `AllowedSid` to `HKLM\SOFTWARE\RiSriGPT\RemoteDesktop`, registers auto-start + failure-restart recovery for `RiSriGPTRemoteDesktop`, and supports `-EnableSas` (opt-in only — does not silently modify OS policy) and `-Remove`.
- **Node.js integration (`server/services/remoteServiceClient.js`, `server/services/remoteDesktop.js`, `server/routes/remote.js`)**:
  - Zero-dep named-pipe client (`net.createConnection`, `RISRIGPT_REMOTE_PIPE` override for isolated tests).
  - Routes `frame`, `input`, `screenshots`, and new admin-only `POST /api/remote/sas` through the Windows Service when locked **and** `!rdpConnected` **and** `!AUTH_DISABLED` (strictly refuses lock-screen service access whenever `AUTH_DISABLED=1`).
  - Returns `503 stream_unavailable` for `GET /api/remote/stream` in lock-screen service mode so the UI polls cleanly via `/api/remote/frame`, and returns `{ lockScreen: true, windows: [] }` for `GET /api/remote/windows`.
  - Exposes `X-RD-Via-Service` and `X-RD-Desktop` headers on `/api/remote/frame`.
- **UI updates (`public/index.html`, `public/styles.css`, `public/remote.js`)**:
  - Amber `🔒 Lock Screen (Service)` pill when viewing the lock screen through the Windows Service, hides `#rd-window-select`, shows `#btn-rd-sas` (`Ctrl+Alt+Del`) when `sasAvailable` is true, and seamlessly transitions between `ddagrab` (unlocked) and service polling (locked).
  - Shows explicit `RDP session connected` card when `service.rdpConnected` is true, and points to `install-remote-service.bat` when the service is not installed.
- **Verified**:
  - `csc.exe` compile clean (`34,304` bytes) + `--self-test` matched live `qwinsta` (`rdpSessionId: 1`, `consoleSessionId: 6`).
  - PowerShell parser clean on `install-remote-service.ps1`, `uninstall-remote-service.ps1`, and `build-remote-service.ps1`; `node --check` clean on all changed JS files.
  - `test/remote-desktop.mjs`: **88 passed, 0 failed, 0 skipped** (auth `401`, non-admin `403`, simulated locked `423`, live `ddagrab` stream, plus real named-pipe mock service tests for `!rdpConnected` allowed, `AUTH_DISABLED=1` denied, and `rdpConnected=true` blocked with `423 rdp_connected`).
  - Headless Chrome UI (`verify-rd-service-ui.mjs`, `0` JS console errors): inspected `rd-svc-lockscreen-dark.png` and `rd-svc-rdp-paused-dark.png`.
  - Changes left uncommitted as requested.
- **Not tested**: actually installing/starting the `SYSTEM` service via UAC or signing into a physical console lock screen with RDP disconnected (requires user running `install-remote-service.bat` as Administrator).
- **Action needed**: Run **`install-remote-service.bat`** (as Administrator — optionally `install-remote-service.bat -EnableSas` for `Ctrl+Alt+Del`), **restart the port-3000 RiSriGPT server** (`AUTH_DISABLED` must stay `0`), and hard-reload the browser page.


### 2026-12-30 — Delay in mouse movement
> "there is delay in mouse movement now."

Status: **done**. Fixed four root causes of input lag plus an empty-200 stream-error bug caught during verification:
- **`public/remote.js`**: Added client-side 1-in-flight `move` coalescing (`sendRdMove()` / `flushRdMove()` / `clearRdPendingMove()`) using raw `fetch('/api/remote/input', ...)` with 0 ms first-move delay, ~60 Hz (16 ms) pacing cap, and guaranteed delivery of final resting coordinates in both touchpad and direct modes (so bursty mouse moves never saturate the browser's 6 HTTP/1.1 slots alongside SSE + MJPEG). Clicks/mousedown/mouseup/dblclick and `setRdControl(false)` cancel stale pending moves. Bumped `startRdWindowPoll()` to 2500 ms and skips polling while moving (`lastMoveSentAt < 800 ms`).
- **`server/services/auth.js`**: Throttled synchronous SQLite `UPDATE sessions SET expires_at = ...` in `getUserByToken()` to at most once per 5 min per token (`SESSION_SLIDE_INTERVAL_MS`, cleared on logout/delete/expiry) so high-frequency mouse moves no longer block the event loop with disk writes.
- **`server/services/remoteWorker.ps1`**: Added a 10 s `ProcNameOf(pid)` cache for `HandleWindows` and a lightweight `lockcheck` op (`CheckLockState(false)`, ~0.1 ms `OpenInputDesktop`).
- **`server/services/remoteDesktop.js`**: Switched `stream.watchdog` from full `getRemoteStatus()` to `lockcheck`; added low-latency `ffmpeg` flags (`-fflags nobuffer -flags low_delay -probesize 32 -analyzeduration 0 -avioflags direct`); fixed `stopMjpegStream({ endResponse })` + `failStart()` + startup watchdog so pre-header failures return `503`/`423` JSON instead of calling `res.end()` and emitting an empty `200 OK`.
- **Verified**: `node --check` clean on `server/services/auth.js`, `server/services/remoteDesktop.js`, `public/remote.js`, `public/app.js`; PowerShell parser clean on `server/services/remoteWorker.ps1` (`0` errors); `test/auth.mjs` **46 passed, 0 failed**; `test/remote-desktop.mjs` **85 passed, 0 failed, 1 skipped** (live `ddagrab` stream returned `503 stream_unavailable` due to transient RDP `Desktop duplication access denied` instead of empty `200 OK`; `ffmpeg` low-latency flags + `pipe:1` verified directly in standalone Node run: 3 frames / 183 KB in 1691 ms, and `lockcheck` returned `{ unlocked: true, desktop: "Default" }`); VM check on actual `public/remote.js` passed all 5 `sendRdMove`/window-poll checks (`maxInFlight=1`, 0 ms first move, final coords preserved, click drops stale move, control-off cancels timer, window poll paused during movement). Only port `3000` listening, no orphan `ffmpeg` processes, `public/app.js` `484,726` bytes.
- **Not verified**: live interactive browser drag feel over Wi-Fi/mobile after restart (user must restart port-3000 server and hard-reload browser).
- **Action needed**: Restart the port-3000 RiSriGPT server and hard-reload the browser page (`Ctrl+Shift+R`).

### 2026-12-30 — Remote client says Windows Service not installed
> "and remote client says windows server not installed."

Status: **done**. Verified the service genuinely is not installed yet (`sc.exe query RiSriGPTRemoteDesktop` returned error `1060`, no files in `%ProgramFiles%\RiSriGPT\RemoteDesktop`, no `HKLM:\SOFTWARE\RiSriGPT\RemoteDesktop` key, no `\\.\pipe\RiSriGPT.RemoteDesktop` pipe); did **not** auto-elevate or silently install it.
- While checking `install-remote-service.ps1`, caught and fixed a real PowerShell 5.1 quoting bug on `$binPath`: changed ``"`"$installedExe`" --service"`` (which PS 5.1 split across `C:\Program` and `Files\...`) to `'\"' + $installedExe + '\" --service'` so `sc.exe create`/`config` receives the single quoted path intact.
- Verified with `node` argv check (`CommandLineToArgvW`) and PowerShell parser (`0` errors on `install-remote-service.ps1` and `uninstall-remote-service.ps1`).
- **Action needed**: User must run `install-remote-service.bat` (right-click → Run as administrator, or `install-remote-service.ps1 -EnableSas` if `Ctrl+Alt+Del` on the lock screen is wanted), make sure `AUTH_DISABLED` is `0` on port 3000, and refresh the Remote Desktop modal.

### 2026-12-30 — Verify Windows Service installation
> "i ran it   install-remote-service.ps1. please check if the service is indatlled"

Status: **done**. Verified installed, running (`AUTO_START`, `LocalSystem`), properly quoted `BINARY_PATH_NAME`, binary copied to `%ProgramFiles%\RiSriGPT\RemoteDesktop\RiSriGPTRemoteService.exe` (`34,304` bytes), named pipe `\\.\pipe\RiSriGPT.RemoteDesktop` active, and live `probeRemoteService({ fresh: true })` succeeded (`installed: true, running: true, version: "1.0.0", rdpConnected: true, rdpSessionId: 1, consoleSessionId: 6, lockScreenAvailable: false`). Lock-screen access is currently paused as designed because RDP session `1` (`rdp-tcp#0`) is active; once RDP disconnects, it switches to ready. No `SoftwareSASGeneration` flag (`-EnableSas`) was set (`sasAvailable: false`).

### 2026-12-30 — Check auth status in restart-server.bat
> "restart-server.bat i use to restart the server. check auth is disabled or not . if not fix."

Status: **done**. Verified auth is **enabled** (`AUTH_DISABLED` is NOT set anywhere in `restart-server.bat`, `start-server-hidden.vbs`, `scripts/launch-server.mjs`, `start-server.bat`, or User/Machine env vars; live `GET http://127.0.0.1:3000/api/auth/status` returned `authenticated: false, needs_setup: false, open_registration: true`, and unauthenticated `GET /api/remote/status` returned `401`). Made **no changes** to `restart-server.bat` (and did **not** set `AUTH_DISABLED=1`, because keeping auth enabled is required by both the security model and the Windows Service lock-screen guard). Also flagged `open_registration: true` in case the user wants to close public sign-ups in Settings.

### 2026-12-30 — Remote client still says Windows Service not running when PC is locked
> "it still saya windows service not running. when pc is locked."

Status: **done**. Found the real crash in Windows Event Log (`.NET Runtime` + `Application Error`, `30-12-2026 17:32:11`):
- **Root cause (`RiSriGPTRemoteService.cs`)**: `HandleClient` (and the same pattern in `SessionAgent.Run`) wrapped `StreamWriter` in a `using (...)` block over a `NamedPipeServerStream` with no `try/catch` around `Dispose()`. Whenever a client disconnected or timed out (`restart-server.bat`, `stopRemoteServiceClient()`, etc.), `StreamWriter.Dispose()` called `Flush()` → `PipeStream.CheckWriteOperations()` → unhandled `System.IO.IOException` on a ThreadPool thread, **crashing the entire `RiSriGPTRemoteDesktop` service**. While SCM restarted it (or after repeated crashes), `probeRemoteService` failed with `ENOENT`.
- **Additional issues fixed**:
  - `server/services/remote-service/RiSriGPTRemoteService.cs`: Replaced `using (StreamReader ...)` / `using (StreamWriter ...)` in both `HandleClient` and `SessionAgent.Run` with guarded `try / catch / finally` disposal so broken pipes can never crash the service or agent; recompiled `RiSriGPTRemoteService.exe` (`34,304` bytes).
  - `server/services/remoteServiceClient.js`: Raised `status` timeout from `3500 ms` to `8000 ms` (so first lock-screen cold start of `--agent`, whose connect wait is `5000 ms`, does not prematurely time out), reset socket on `service_timeout`, and set `installed: !missing` so timeouts/dropped pipes report `installed: true, running: false` with the real error instead of pretending the service is not installed.
  - `public/remote.js`: Displayed `"Windows Service unreachable"` (with `svc.reason` in `#rd-service-note`) when `svc.installed && !svc.running`, reserving `"Windows Service not installed"` for when the pipe is truly absent.
  - `test/remote-desktop.mjs`: Isolated `PORT_MAIN` and `PORT_LOCKED` with a nonexistent `RISRIGPT_REMOTE_PIPE` so tests remain deterministic even when the real Windows Service is installed on the host.
- **Verified**: `build-remote-service.ps1` clean (`34,304` bytes) + `--self-test` OK (`rdpConnected: true, rdpSessionId: 1, consoleSessionId: 6, desktop: "Default"`); `node --check` clean on `remoteServiceClient.js` and `public/remote.js`; private `--agent` pipe rejected non-elevated connect with `EPERM` (DACL intact); `remoteServiceClient` error-classification check passed (`ENOENT -> installed:false`, dropped pipe -> `installed:true, running:false`); `test/remote-desktop.mjs` **88 passed, 0 failed, 0 skipped** (including live `ddagrab` MJPEG stream + section 5 mock service tests). Only port `3000` (and RDP `3389`) listening.
- **Not verified**: replacing `%ProgramFiles%\RiSriGPT\RemoteDesktop\RiSriGPTRemoteService.exe` on the live `SYSTEM` service (requires user running installer as Admin) and testing a physical console lock screen with RDP disconnected.
- **Action needed**: Re-run **`install-remote-service.bat`** (as Administrator) to deploy the rebuilt `RiSriGPTRemoteService.exe` into Program Files and restart the service, then run **`restart-server.bat`** and **hard-reload** the browser page (`Ctrl+Shift+R`). Note: while RDP session `1` is connected, lock-screen access via the service stays paused as designed; disconnect RDP to test console lock-screen access.


### 2026-12-30 — Add LoRA load and list tools for Ming-Image-0.2-Design
> "add lora load and list tools for ming. lora folder in C:\AI\gufo-image-models-ming-02\lora"

Status: **done** (app side; `gufo` backend blocker reported).
- Exported `sanitizeLoraName()` from `server/services/builtin/imageServer.js` for reuse.
- Added `MING_IMAGE_LORA_DIR` (`C:\AI\gufo-image-models-ming-02\lora`, override via `RISRIGPT_MING_IMAGE_LORA_DIR`), `loraDir` resolution in `resolveMingImageConfig()`, header-only `inspectMingLoraHeader()` (format, rank, tensor count, `ss_base_model_version`, and cached Ming transformer shape compatibility check), `discoverMingImageLoras()`, `resolveMingLoraSpecs()`, `extractMingLoraArgs()`, and optional `loraArgs` (`--lora <name>=<path>`) in `buildMingImageServerArgs()` (still omitting `--teacache`) in `server/services/builtin/mingImageServer.js`.
- Added strict `MING_LOAD_LORA_PARAM_SPECS` and required `loras` (default `[]`) on `MING_GENERATE_IMAGE_PARAM_SPECS` and `MING_GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS` in `server/services/builtin/mingImageParamSpecs.js`.
- Added read-only tools `list_loras` and `load_lora` to `ming_image` (now 4 tools total) and wired `loras` through `generate_image` and `generate_images_batch` (deduplicating `--lora` flags across batch items).
- Updated `describeCall()` in `server/services/builtin/policy.js` (`ming_image__list_loras`, `ming_image__load_lora`, and `formatLorasExtra` in `mingImageCallExtra`) and the `ming_image` description in `server/services/builtin/index.js`.
- **Upstream `C:\AI\gufo` findings (not modified — separate repo with uncommitted edits)**: `C:\AI\gufo\src\models\ming_image_02\image.cpp:193-195` and `provider.cpp:61-66` still throw `"Ming-Image-0.2-Design LoRA adapters are not supported yet"`. All 12 files in `C:\AI\gufo-image-models-ming-02\lora` were verified read-only: 8 `lora_A/B` (240/240 exact shape match), 3 `lokr` `w1=4x4` (240/240 match; `gufo`'s `src/core/lora/adapter.cpp` does not support LoKr), and 1 `diff+diff_b+lora_down/up` (`lora-porn-master`: 309 matched, 0 mismatched, 142 missing due to fused `qkv`/`out`/`k_norm`/`q_norm` naming). `list_loras` and `load_lora` report this clearly; `generate_image` / `generate_images_batch` pass `--lora` + `payload.loras` through once `gufo` adds support.
- Updated `test/ming-image.mjs` (13 passed, 0 failed). Verified: `node --check` clean on all 6 changed JS/MJS files; `test/video-and-llm-lifecycle.mjs` 78/78; `test/batch-media.mjs` 47/47; live `list_loras` & `load_lora` against all 12 real files in `C:\AI\gufo-image-models-ming-02\lora`. Not run: `e2e`/`builtin-tools`/`auth`/`context-compress` (unrelated suites) and live GPU LoRA inference (blocked by `gufo`).
- Action needed: **restart** the port-3000 server instance to pick up the new `ming_image` tools (`list_loras`, `load_lora`) and `loras` parameter. Not committed.


### 2026-12-31 — Check Ming LoRA support and fix
> "check ming lora support and fix"

Status: **done**.
- Audited `C:\AI\gufo\src\models\ming_image_02` and `C:\AI\gufo\build\windows-release\gufo.exe` (rebuilt `2026-12-30 23:53:38`): Ming LoRA support **is now implemented and compiled** in `gufo.exe` (`lora.cpp` / `lora.hpp`, `hip/kernels.hip`, `hip/pipeline.cpp`, `provider.cpp`, `image.cpp`) — verified old error string absent and `event=lora_merge_started` + `.lokr_w1` present in `gufo.exe`. Supports `lora_A/B`, `lora_down/up`, `.alpha`/`.scale`, full-rank `lokr` (ignoring `1e10` sentinel `.alpha`), `.diff`/`.diff_b`, and ComfyUI ↔ Diffusers key remapping (including fused `.attention.qkv` splits) in BF16/F16/F32. All transformer weights in `C:\AI\gufo-image-models-ming-02` are `BF16` (Diffusers layout).
- Fixed outdated/buggy Ming LoRA reporting in `server/services/builtin/mingImageServer.js`:
  - Replaced stale `MING_LORA_RUNTIME_NOTE`, `MING_LORA_SCHEMA`, `MING_PROMPT_RULES`, and `load_lora` descriptions that falsely claimed `gufo` rejects Ming LoRAs / lacks LoKr & `diff_b`.
  - Updated `inspectMingLoraHeader()` to mirror `gufo/src/models/ming_image_02/lora.cpp` (`canonicalMingModule`, `resolveMingTargetShapes` with fused `.attention.qkv` splitting, `BF16`/`F16`/`F32` dtype checks, and text-encoder / unsupported LyCORIS warnings), so `lora-porn-master.safetensors` now reports `diff+diff_b+lora_down/up+qkv` with `451/451` matches (`0` mismatched, `0` missing) instead of `142` missing.
  - Updated `load_lora` to compute `gufo_runtime_supported` and `ready_for_request` from header warnings + transformer compatibility (now `true` for all 12 installed LoRAs, `false` with warnings for incompatible files like `hada_` / `F8_E4M3` / `lora_te`).
- Noted without editing `C:\AI\gufo` (active `gufo.exe` PID `22888` left untouched):
  - Minor latent edge case in `C:\AI\gufo\src\models\ming_image_02\hip\kernels.hip` (`AddKronKernel` lines 693–709) omits `p->first_row`, which would only matter for a future fused-`qkv` LoKr adapter (none of the 3 installed LoKr files use `qkv`).
  - Cosmetic help text in `gufo serve image --help` still says `--lora` is for Qwen-Image-2.1, though `ImageService` passes it to `ming-image-02`.
- Updated `test/ming-image.mjs` (13 passed, 0 failed), including synthetic unsupported `hada_`/`F8_E4M3`/`lora_te` and real `lora-porn-master` `451/451` assertions. `node --check` clean on both edited files. Verified live `list_loras` and `load_lora` across all 12 files in `C:\AI\gufo-image-models-ming-02\lora` (all `ready: true, gufo: true, warn: 0, mismatched: 0, missing: 0`). Not run: live GPU inference with `gufo.exe` (left active `gufo.exe` PID `22888` untouched).
- Action needed: **restart** the port-3000 server instance to pick up the updated `ming_image` LoRA note/inspector/flags. Not committed.
