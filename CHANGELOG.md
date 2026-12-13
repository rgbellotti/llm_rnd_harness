# Changelog

All notable changes to this project are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project's versioning is `MAJOR.MINOR` while pre-1.0.

## [Unreleased]

### Changed

- `project_mem` now keeps its checkbox preference in the same persisted
  tool policy as the other tools. Enabling it defaults Tool Calls and Tool
  Outputs to `Allow all`, and that choice survives restarts while a project
  is selected.

- The config page now leads with the tool switches, Vim keys, and prompt
  autosave. Session information follows, then the system prompt and its
  workspace option, with the color editor last. The read-only comment-tag
  explanation is gone from config; the system prompt already carries it.

- The work pane now has an editable, saved workspace path, with a **save**
  button, Enter-to-save, and **Harness root** reset. It shares the same
  `/role` payload as config, so config, the work listing, and the next run's
  system prompt stay in step. New workspace listings start with every
  directory condensed; right-click still expands or condenses one.

## [0.1.2] — 2026-12-13

### Added

- Provider streaming now has explicit budgets: 8 MiB per SSE/NDJSON line,
  64 MiB per response, per-round and per-run content/thinking limits, and
  bounded tool-call counts and payloads. Ollama also gets connect and
  request timeouts. Exceeding a budget ends the run with a terminal error
  while preserving the text already streamed.

- `/generate` has its own 32 MiB request-body cap, so a curated multi-session
  prompt is not rejected by Axum's smaller default and cannot be buffered
  without limit.

### Changed

- The page now serves the UI assets compiled into the binary by default.
  Debug builds can opt into workspace-backed assets with
  `HARNESS_DEV_ASSETS=1`; the previous silent disk-read behavior is gone.

- The history boot note and session list use the bounded `/history/page`
  API. The explicit legacy `/history` endpoint and full-record
  `GET /history/{id}` remain available.

- Stream provenance matching moved out of the tool loop into
  `src/stream/provenance.rs`, with its tests moved alongside it.

- The OpenCode User-Agent follows `CARGO_PKG_VERSION`, so future version
  bumps do not leave a stale header behind.

### Security

- Pre-approval file reads now use bounded, non-blocking regular-file access:
  `O_NONBLOCK | O_NOFOLLOW`, `fstat`, and a read capped at the caller's
  limit plus one byte. FIFOs, devices such as `/dev/zero`, sockets, and
  oversized files are refused without blocking or unbounded allocation.
  Existing symlinks are canonicalized and preserved.

- `write_file` validates edit batches before touching the filesystem, writes
  through a unique `O_EXCL` temporary file, applies the exact existing mode
  (or `0600` for new files), and renames atomically. Large edit arrays,
  total edit bytes, intermediate content, and image decode dimensions are
  bounded. The work runs on the blocking pool.

### Fixed

- Markdown math-delimiter handling is linear for repeated unclosed `\(` and
  display delimiters. Rendering also has source, line-count, and table
  expansion budgets, so a large response cannot multiply into an
  unbounded HTML tree or stall an async worker.

- Invalid UTF-8 in provider streams is drained in one pass rather than
  repeatedly shifting the receive buffer.

## [0.1.1] — 2026-12-05

### Added

- Long thinking and response blocks now render incrementally and keep a
  bounded tail in the browser. Older text is paged from a new live-block
  range API (and from recorded history), with a **load earlier** control
  on the block. History round windows can also return only block tails,
  so opening a long transcript no longer pulls every full block into the
  page. Large tool calls and outputs use the same paging with **load
  full**, and a long response's rendered HTML is built only when the
  reader asks for it. Copy, export, and continue hydrate the full text on
  demand.

- Config's workspace directory is saved by the harness and restored on the
  next launch, so the harness can be aimed at another project. **Harness
  root** sets it back to the launch directory. The work pane lists that
  selected directory, and relative tool paths and shell commands start
  there. The web tool and registered corpora stay with the harness root.

- The Thinking / Waiting line now shows elapsed seconds, plus an
  **end-wait** link during tool waits and a **skip-thinking** link during
  thinking. Either ends only that phase, asks for a short note, and sends
  the note to the model before continuing the same run.

- Project creation can link up to 8 earlier projects from a checklist.
  The next Generate reads their current HOT/WARM/COLD state as reference
  data only while the new project has no memory entries of its own. The
  model records this project's own layers from what is relevant. After
  the first entry, Generate is a normal project. `recall_linked` can
  still read one linked project for a specific debugging detail.

- The **history** tab now loads 20 session summaries per page with
  First / Previous / Next / Last controls, a page-range summary, and the
  total recorded count. Returning from an open session keeps the current
  page; deleting the last row on a page moves back to the new final page.
  A **HID** sub-tab recalls a stored event by numeric id, shows its text
  and metadata, and copies the block text without sending it to the model.

- OpenCode Console pay-as-you-go inference is available as the `OPENCODE`
  selector group. Add credits and create an API key in the
  [OpenCode Console](https://opencode.ai/console), store it as
  `OPENCODE_API_KEY`, then choose an `opencode/<model>` entry. The gateway
  uses OpenAI Chat Completions, sends a stable `x-opencode-session` header,
  and reports dollar cost in `usage.cost`. Free-tier chat models are not
  offered because Console rejects them for external harnesses.

### Changed

- The work pane lists nine path levels instead of six, so right-click
  collapse/expand reaches three more directory layers. Names at a level
  are listed before descent, and the listing cap rose with the depth, so
  a deep first folder does not hide later siblings.

- The config view no longer has **Review run_cmd output**. That checkbox
  duplicated the `run_cmd` **Tool Outputs** menu. Approve only still opens
  the output dialog; Allow all still submits the capture.

- The dashboard's **session options** submenu now keeps only its controls;
  provider-key, reasoning-effort, and export explanatory hints were removed.
  The reasoning selector follows the selected provider: enabled and named
  for Grok or Beam, or disabled with a model-default note for Ollama and
  OpenCode. OpenCode also points to its direct reasoning controls.

- History scroll-arrow proximity areas are now full-width click bands.
  The arrow appears anywhere within the top or bottom band, and clicking
  anywhere in the band jumps to that edge of the text.

### Security

- The per-launch user comment marker is now the first 20 hex characters
  of the 256-bit comment key (80 bits, up from 48). The marker tells the
  model which span of a tool result is you speaking; a longer space
  makes it harder to guess for content that wants to forge that voice.
  The page still accepts the older 12-hex marker when replaying runs
  recorded before this change, and the project-memory guard refuses
  both shapes.

### Fixed

- Tab in the prompt box inserts four spaces instead of moving focus to the vim keys switch. A selection indents the touched lines. Shift+Tab removes one indent.

- A `write_file` edit above the preview cap no longer reports `+0 -0`
  lines. The write still lands. The approval dialog shows an excerpt of
  the change, and the tool result reports byte and line sizes instead of
  a line diff that was not computed.

- Pressing Shift during Vim Visual mode no longer cancels the selection,
  so shifted `$` and `G` motions extend it to the line or text end.

- Upward Vim Visual selections now keep the active caret on the moving
  cursor, so the textarea keeps scrolling instead of pinning the bottom
  edge of the selection.

- Condensing a long history card from the link at its bottom now brings
  the shortened card back into view when it would otherwise be off-screen.
  The condense link near the card's head keeps the current viewing position.

- History session links open transcripts again in browsers, where the
  tab shell reuses an `HTMLCollection` rather than a test array. The HID
  input starts blank and the history content sits closer to the dashboard.

- Manual `web_fetch` tests in the **tools** tab now show browser stderr and
  non-zero or missing exit status in a separate diagnostics panel below the
  editable result. Quiet runs show no empty panel, and starting another test
  clears stale diagnostics. A missing web-tool entrypoint is caught at startup
  and reports the exact `uv sync` / Playwright setup commands.

- Long command lines in `run_cmd` tool-call cards wrap inside the card
  again. The dual pretty/raw shell view is a pair of `pre` blocks, and
  the browser's own `white-space: pre` for `pre` outranks anything the
  card passes down by inheritance — so a long command ran past the
  card's right edge in live sessions and history replay. The wrap
  contract is now stated on the blocks themselves (`web/style.css`).

## [0.1.0] — 2026-11-24

First public release.

### Added

- Chain-able tool-calling sessions with a human gate: every tool call
  opens an approval dialog — Accept, Edit Command, or Alternate Tool
  Call — and captured output passes a second review before the model
  reads it.
- Providers as first-class model sources: local Ollama models, the
  Ollama catalog, xAI (Grok), and Reflection, each with the same
  approval and history path. Grok reasoning effort is per-run
  adjustable, including from an approval dialog.
- Encrypted secrets: an age-encrypted `harness-keys` file behind a
  password typed at each start, with a first-startup wizard
  (`--setup-keys` re-runs it), a `help` menu at the prompt, and
  `set_key` / `set_unreg_keys` / `change_password` maintenance words.
- Permanent session history in a SQLCipher database, with read-only
  recall, exports (text/HTML/JSON), and session-only history for plain
  unencrypted starts.
- Built-in tools: `run_cmd` (bounded capture, process-tree kills,
  provenance notes), `write_file` (atomic writes, red/green diffs),
  `web_search` / `web_fetch` (two-stage review, extracted-text display),
  `read_pdf`, `ask_user`, `view_img` (normalize to PNG, drag-select
  highlight or crop-and-send), and `run_sudo_cmd_relay` for root
  commands the person runs themselves.
- RAG corpus search: any `*.rag.db` in the workspace root registers as
  a search tool; `tools/build_rag.py` is the reference builder for
  building your own corpora.
- Project memory (HOT/WARM/COLD, `project_mem`) — experimental,
  developer-facing; see the README's feature status table.
- The work pane (workspace directory listing with click-to-copy paths),
  the tools pane with manual tool testing inner tab, the decision tab
  (bool/rating/choice queries against a separate decision model), a vim
  keymap for the prompt editor, context compaction (HID / `[ctx
  compacted]`), and per-round context budget pacing.

### Security

- Per-launch bearer token on a loopback-only server; strict CSP with a
  per-launch nonce; the process re-execs to scrub secrets from its
  environment and marks itself non-dumpable; tool children are started
  without API keys and with their environment scrubbed; secrets never
  reach the page, the transcript, or the repository. The threat model
  and its review history are in `docs/security/`.
