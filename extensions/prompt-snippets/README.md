# Prompt Cockpit

Unified selector for prompt modifiers (Prepend & Append) and curated skills, mirroring the Pi cockpit.

## Usage

- Press **alt+s** or run **/snippets** (or **/cockpit**) to open the cockpit menu.
  - `↑`/`↓` or `1`-`4` navigate across sections (1: Prepend, 2: Append, 3: Akışlar, 4: Skills).
  - `Space` toggles items.
  - `c` clears active selections (press again to restore sticky defaults; none by default).
  - `Tab` previews snippet markdown or skill path.
  - `Enter` assembles prompt around editor text and sends it.
  - `Esc` cancels without sending.

Active selections appear as badge pills above the editor (e.g. `[Kanıtla]`).

### Alias typing

A message that starts with `;alias` is expanded when you send it, without opening the cockpit:

| `;route` | **Route First** body (prepend) |
| `;nerede` | **Nerede kaldık** body (prepend) |
| `;cek` | **Yerelden kendin çek** body (prepend) |
| `;lead` | **Sen lead, ucuz ekip** body (prepend) |
| `;maliyet` | **Maliyet kanıtı çıkar** body (prepend) |
| `;guvenlik` | **Geliştirme güvenliğini denetle** body (prepend) |
| `;baglam` | **Bağlam sıkıştırma maliyetini ölç** body (prepend) |
| `;sv` | **Kanıtla** body (append) |
| `;canli` | **Bütün seti canlı doğrula** body (append) |
| `;dele` | **Delege et** body (append) |
| `;pano` | **tldraw bağlamlı akış** body (append) |
| `;sifir` | **Sıfırdan anlat** body (append) |
| `;ciz` | **Çizerek anlat** body (append) |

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
- **Nerede kaldık** (`;nerede`): Git, kirli iş ve son oturumlardan soru sormadan 5 satır nabız.
- **Yerelden kendin çek** (`;cek`): Ekran görüntüsü isteme; disk ve yerel API'den al.
- **Sen lead, ucuz ekip** (`;lead`): Tarama ve yazmayı alt ajana böl; "devam et" deyince plan modunda kalma.
- **Maliyet kanıtı çıkar** (`;maliyet`): Oturum logundan fatura ile kota tahminini ayır.
- **Geliştirme güvenliğini denetle** (`;guvenlik`): Salt okunur risk taraması; düzeltme uygulama.
- **Bağlam sıkıştırma maliyetini ölç** (`;baglam`): Sıkıştırmanın maliyetini ve görev başarısını karşılaştır; canlı ayara dokunma.

### 2. ↓ Append Modifiers
- **Kanıtla** (`;sv`): Smallest disproving command with quoted output; for UI work also loading/empty/error states at both extreme viewports.
- **Bütün seti canlı doğrula** (`;canli`): Tek örnekle bitirme; tüm seti onar, ekranı gör.
- **Delege et** (`;dele`): Tekrarlı okuma, tarama ve mekanik düzenlemeyi alt ajana ver; karar, review ve commit ana oturumda kalır.
- **tldraw bağlamlı akış** (`;pano`): UI-03d dörtgen, elbow ok, yan `.md`, stil kontrolü.
- **Sıfırdan anlat** (`;sifir`): En küçük gerçekten başla, tek okumada anlaşılsın.
- **Çizerek anlat** (`;ciz`): Her karede tek değişim, son karede bütün resim.

### 3. ⚡ Akışlar
Pi kokpitindeki iş akışları. Seçilince gövde ve varsa skill yolu gönderilir. `delegate-wave` satırı, `~/.agents/skills/delegate-wave/SKILL.md` yoksa gizlenir.

### 4. 🧩 Skills
Curated launcher, not a full skill browser. No skill appears in two rows:
- **plan → kur → kanıtla**: Loads `grill` and `gauntlet-loop`. `ask-pocock` is not injected.
- **fikir doğrula** (`grill`): Planı/kararı formla sıkı sorgula; tasarım ağacı, tur tur sorular, önerilen cevaplar.
- **research-before-build**: "X yapmak istiyorum" → önce mevcut örnekler ve seçenekler, sonra seçileni uyarla.
- **delege et** (`delegate-wave`): Okuma/taramayı alt ajana dağıt, sonucu ana oturumda doğrula.

## Sticky Snippets

Şu an hiçbir snippet sticky değil. Otomatik ekleme kapalı. `dil` ve `short-visual` 2026-11-16'da
bilerek çıkarıldı (9c85656): her mesaja yapışıyorlardı ve aynı davranış `AGENTS.md` düz dil / kısa rapor kuralında. Snippet'i her mesaja eklemek için
frontmatter'a `sticky: true` yaz.

Snippets with `sticky: true` in their frontmatter remain active across sessions and submissions:
1. Appear in the badge widget above the editor (`[Kanıtla]`).
2. Checked (`[x]`) by default in the cockpit menu.
3. Reach every typed user message via `pi.on("input")`.
4. Can be toggled off in the cockpit via `Space` or `c`.

## Development

```bash
bun test extensions/prompt-snippets/test-render.ts
```
