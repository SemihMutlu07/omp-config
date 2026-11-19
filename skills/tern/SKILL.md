---
name: tern
description: Use when the session runs in Tern, or the user asks for a board, canvas, pane, lens, capture, or a todo inside the terminal. Open a task list as a board block, not a file block. Also use for Tuval modu, when the user says "canvas/tuval ile ilerleyelim" or a task is visual, a choice between options, a diagram or a multi-step design: run it step by step on a Tern whiteboard with the `tuval` CLI.
---

# Tern Terminal & Surface Automation

Tern (Stencil) is a native multiplexing terminal with block panes: terminal/agent streams, file editors, Markdown task boards, whiteboards, UI canvases, notebooks, browsers. The shell CLI drives panes; boards and canvases are window-plugin APIs.

## 1. Session & surface discovery

NEVER search the disk with `find` to locate open files, task boards, or active tabs. Tern exposes its live state:

```bash
tern inspect --json   # sessions, tabs, blocks, panes, clients
tern ls --json        # sessions, tabs, blocks
tern plugin list      # loaded plugins and problems
```

Per `blocks[]`: `id`, `title`, `cwd`, `program`, `args`, `command`, `canvas`, `live`, `exited`, `focused`, `keep_open`, `rows`, `cols`.
- `program` non-empty → a running process or agent pane.
- `canvas: "canvas:<hex>"` → the block shows a canvas, not a file or a program.
- otherwise a file-like block.

There is no `kind` field and no `board` field in CLI JSON. Named kinds (`file`, `board`, `canvas`, `notebook`, `procs`, `screen`, `profile`, …) come only from the plugin API `cx.session:read(pane)` (`PaneInfo` in `tern.d.luau`). `panes[]` adds `identity`, `omp_session_file`, `quiet_ms`, `working`.

## 2. Block I/O from the shell

```bash
tern capture BLOCK [--scrollback] [--surfaces] [--html|--ansi]
tern run BLOCK 'command...'
tern send BLOCK text 'text' | keys 'ctrl+c'
tern open [--split right|down|--tab|--preview] [--wait] PATH[:LINE[:COL]]...
```

`tern open` creates file blocks only. It never makes a board, whiteboard, or canvas.

## 3. Boards, whiteboards, canvases

| Surface | What it is | API |
|---|---|---|
| Markdown board | Kanban lanes parsed from a Markdown task board | `cx.board` |
| Whiteboard | infinite vector page: shapes, arrows, text, images, ink; desktop only | `cx.whiteboard` |
| UI canvas | persistent panel of UI nodes; ≤256 KiB per update, 2000 nodes, depth 32 | `cx.canvas` |
| Sessions/tabs/layout | panes, tabs, splits | `cx.session` |

Unrelated to Tern: the `canvas` skill (`.canvas.tsx` React artifacts) and Obsidian `.canvas` JSON files.

A shell agent opens a task board with `tern ctl board open PATH` in the window that command runs in. It does not create a whiteboard or a canvas. Those stay on `cx.whiteboard` and `cx.canvas`. `tern open` creates a file block only.

### `cx.board` — Markdown task boards
`BoardSpec` is a board path or an open pane id.
- `open(path, {how})` → pane; `boards()` → open boards plus task/Kanban Markdown at pane cwds.
- `read(spec, {rows, from, max_chars})` → `BoardSnapshot`: lanes and cards with stable ids.
- `add(spec, {lane, text, tags, due, subtasks})` → card id; `move(card, lane, {position})`; `check(card, done)`; `edit(card, {text, tags, due})`; `remove(card)`.
- `add_lane(spec, {title, position})`, `rename_lane(spec, lane, title)`, `remove_lane(spec, lane)`.

Card and lane ids stay valid through API edits; external reloads or reopening invalidate them. API edits on a closed file write atomically. A shell edit of the `.md` is the safe path only while the board is not open; when it is open, go through the API.

### Shell path

Measured: `tern ctl board open PATH` opens a board block. Confirm with `tern ctl state` → `board_blocks[]` (`path`, `view`, `lanes`, `cards`).

The file the board parses:

- a `##` heading is a lane
- `- [ ]` and `- [x]` are cards
- a table, a plain bullet, or prose is not a card

A zero-column split is not usable. `tern move BLOCK new-tab`, then `tern focus BLOCK`, shows the board. `tern rename BLOCK NAME` names its tab. A disk edit while the board is open may not show; `tern ctl board write` replaces the focused board's file and waits for reload.

`tern ctl` hits the window of the pane it runs in. Outside a pane it can hit another window. Check `tern inspect` for the window key before opening a board the user cannot see.

### `cx.whiteboard` — canvas blocks
Desktop only. `open({how, focus})` → pane. `read(pane, {ids, area, max_shapes})` → view, zoom, selection, shapes in page units. `edit(pane, edits)` applies edits in order as one undo step; a failing edit raises and none land.
- Ops: `add move resize rotate text style delete lock unlock group ungroup duplicate order align distribute layout flip look paper show`.
- Shape types: rect, ellipse, diamond, triangle, text, arrow, line, polygon, curve, ink, highlight, image, group.
- Camera framing is `{ op = "show", x, y, w, h }`; images are `{ op = "add", type = "image", path, x, y, w }`.

### `cx.canvas` — UI panels
`open({title, view|md, dock, about, how, target, dir, ratio, focus})` → pane (nil plus an error on hosts that cannot). `set(pane, {title, about, view, md, dock, set})`; `get(pane)`; `list()`. Owner-tagged: only the opening plugin updates it, and `set` rejects unknown fields and empty changes.

## 4. Reaching these APIs from a shell agent

A window plugin receives `cx` only during the call:

```lua
tern.command({ id = "x", title = "X", run = function(cx) ... end })
tern.timer(500, function(cx) ... end)   -- fresh cx each fire
```

A shell agent cannot invoke a palette command or a plugin function, so bridge over files:
- `tern.kv` (`<data>/kv.json`) is shared by both halves and every window, and each VM rereads it when the file changes on disk, so both sides can exchange values.
- Fire a `tern.timer` that reads a file or `tern.kv` and applies `cx.board` / `cx.whiteboard` edits. Working example: `~/dev/tern-plugins/lesson-board/window.luau` (timer → `cx.whiteboard:read/edit` on a fixed pane id).

## 5. Plugins & types

Plugins live in `~/.config/tern/plugins/<plugin-id>/`:
- Manifest `plugin.toml`: `schema = 1`, `id`, `name`, `version`, `host = "host.luau"` (session daemon half), `window = "window.luau"` (per-window half).
- `tern plugin types DIR` writes `DIR/tern.d.luau`: the authoritative API, including `board`, `whiteboard`, and `canvas`.
- `tern plugin link DIR`, `tern plugin reload [ID]`, `tern plugin list`.
- The window entry runs under a 50 ms budget: register commands, binds, and timers there, and load heavy modules from a timer.

Docs: `https://docs.stencil.so/tern/`, every page also at its path with `.md`. Its window-cx table lags the runtime (it omits `board`, `whiteboard`, `canvas`), so prefer the local `tern.d.luau`. CLI help: `tern --help`, `tern COMMAND --help`, `tern help dev`.

## 6. Tuval modu (task canvas)

One Tern whiteboard per task. You post the work there; Semih answers with notes on the board; each note is an open mark you must answer. Plugin `tuval` (`~/dev/tern-plugins/tern-tuval`, README there), CLI `tuval`.

**When.** Semih says "canvas ile ilerleyelim", "tuval ile ilerleyelim", "tuvalde göster" or similar. Or you judge it yourself: the output is visual (UI, mockup, image), a decision between options, a diagram or flow, or a design in several steps. Then say in one line that you are using the canvas and start. Not for plain code edits or one-line answers.

**Loop.**
1. `tuval new <task-id> --title "..."` (kebab-case id; `--dir <repo>` keeps it in the project). `tuval wait <task-id>`.
2. Plan: one `tuval mermaid` (`flowchart LR` or `TD`) or 2-4 short `tuval card`s.
3. Output: each result as a card, an image (`tuval image`) or a diagram, under the step it belongs to (`--after`). Options: `tuval branch <task> <parent> A "..." B "..."`, with an image per option when it is visual.
4. Stop. In chat, one line: "Tuvalde N yeni öğe, notlarını bekliyorum." Do not continue the task on guesses.
5. When Semih is back (or says he left notes): `tuval marks <task>`. Answer every open mark with `tuval resolve <task> <mark-id> "..."`: what you changed or why not. New work goes in new cards under the node the mark is linked to or near (`linked_node`, `near_node`).
6. Repeat 3-5 until `tuval marks` shows 0 open marks and Semih has chosen.
7. `tuval close <task> "decisions, what was dropped, where the result is"`. It refuses while marks are open.

**Rules.**
- One canvas per task; reuse it (`tuval open <task-id>` focuses or rebuilds it). `tuval status` lists tasks.
- Mermaid for most diagrams. Keep cards short (about 6 lines); long text goes in a file, the card names the path.
- Never say a task is done while open marks > 0. A note you do not understand gets a reply card asking, not silence.
- Only the CLI writes `spec.jsonl`; never edit it or `state.json`/`marks.json` by hand. `tuval wait` before you read marks after writing.
- Notes are any shape Semih adds (sticky note, rect, text, ink). Tell him once: put the note on or next to the card, or draw an arrow from the note to it.
- If `tuval wait` times out: check `tern plugin list` (tuval ready) and `tail ~/.tuval/<task>/tuval.log`.
