# Prompt Cockpit

Unified selector for prompt modifiers (Prepend & Append) and curated skills, mirroring the Pi cockpit.

## Usage

- Press **alt+s** or run **/snippets** (or **/cockpit**) to open the cockpit menu.
  - `↑`/`↓` or `1`-`3` navigate across sections (1: Prepend, 2: Append, 3: Skills).
  - `Space` toggles items.
  - `c` clears active selections (press again to restore sticky defaults; none by default).
  - `Tab` previews snippet markdown or skill path.
  - `Enter` assembles prompt around editor text and sends it.
  - `Esc` cancels without sending.

Active selections appear as badge pills above the editor (e.g. `[Kanıtla]`).

### Alias typing

A message that starts with `;alias` is expanded when you send it, without opening the cockpit:

| Type | Expands to |
|---|---|
| `;sv` | **Kanıtla** body (append) |
| `;dele` | **Delege et** body (append) |
| `;route` | **Route First** body (prepend) |

The typed remainder stays outside the body: after a prepend snippet, before an append snippet. An unknown alias is left untouched.

## Collapsed pastes

A paste longer than 10 lines or 1000 characters stays in the composer as a chip
(`📄 #1`, 21 lines); the text itself lives only inside the editor, keyed by that token.
`getEditorText()` returns the raw buffer, so it yields the chip token — not the pasted
text. Sending assembled text from it would deliver the token and drop the paste.

When the composer holds a chip, Enter in the cockpit does not send. It keeps the
selection, leaves the composer untouched, and notifies `Yapıştırma korunuyor`. The
next Enter in the editor submits the real text — OMP expands the chip before the
`input` event — and the input handler wraps the selection around it: skill lines
first, prepend modifiers above the text, append modifiers below. Image chips
(`📷 #1`) take the same path, so attached images are not dropped either. Sticky
snippets are added by the input handler and are not repeated.

Chip glyphs follow the active symbol set: unicode `📄 📷 🎬`, nerd `\uF15C \uF03E \uF008`,
ascii `txt img vid`. Detection is deliberately loose: a false positive costs one extra
Enter, a false negative would lose the pasted text.

## Cockpit Sections

### 1. ↑ Prepend Modifiers
- **Route First** (`;route`): Before the first tool call, one line `Route: direct | primary — <reason>`.

### 2. ↓ Append Modifiers
- **Kanıtla** (`;sv`): Smallest disproving command with quoted output; for UI work also loading/empty/error states at both extreme viewports.
- **Delege et** (`;dele`): Tekrarlı okuma, tarama ve mekanik düzenlemeyi alt ajana ver; karar, review ve commit ana oturumda kalır.

### 3. 🧩 Skills
Curated launcher, not a full skill browser. No skill appears in two rows:
- **plan → kur → kanıtla**: Loads `grill` and `gauntlet-loop`. `ask-pocock` is not injected.
- **fikir doğrula** (`grill`): Planı/kararı formla sıkı sorgula; tasarım ağacı, tur tur sorular, önerilen cevaplar.
- **research-before-build**: "X yapmak istiyorum" → önce mevcut örnekler ve seçenekler, sonra seçileni uyarla.
- **delege et** (`delegate-wave`): Okuma/taramayı alt ajana dağıt, sonucu ana oturumda doğrula.

## Sticky Snippets

Şu an hiçbir snippet sticky değil. Otomatik ekleme kapalı. Snippet'i her mesaja eklemek için
frontmatter'a `sticky: true` yaz.

Snippets with `sticky: true` in their frontmatter remain active across sessions and submissions:
1. Appear in the badge widget above the editor (`[Kanıtla]`).
2. Checked (`[x]`) by default in the cockpit menu.
3. Reach every typed user message via `pi.on("input")`.
4. Can be toggled off in the cockpit via `Space` or `c`.

## Development

```bash
NODE_PATH=~/dev/pi-dictate/node_modules bun extensions/prompt-snippets/test-render.ts
```
