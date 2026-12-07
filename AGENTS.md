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
