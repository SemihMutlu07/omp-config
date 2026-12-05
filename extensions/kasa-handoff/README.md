# kasa-handoff

Tur kaydını sessizce Kasa'ya yazan OMP eklentisi. Kullanıcıya giden yanıtın zorunlu
bir biçimi yoktur. `AGENTS.md` içindeki "Tur kapanışı" kuralı yalnız şunu ister: ilk
cümle sonuçtur, etiket yoktur. Eklenti kaydı kendisi türetir ve modelden hiçbir satır istemez.

Kasa bağlamı oturum başında `handoff/YYYY-MM-DD.md` dosyasının ilk 1500 baytını
enjekte eder. Bu yüzden kayıt dosyanın **başına**, frontmatter'dan hemen sonra
işaretli bir blok olarak yazılır.

## Davranış

- `tool_call` (yalnız ana ajan): yalnız gözler. Yazma türü araçların (`edit`, `write`,
  `patch` vb.) `path` değerini ve `command` taşıyan çağrı sayısını koşu boyunca tutar.
- `turn_end`: araç sonucu sayısını tutar. `tool_call` gelmezse koşu yine iş koşusu sayılır.
- `session_stop`, ana ajan:
  - Koşu araç kullandıysa kaydı türetir ve `$KASA_ROOT/handoff/YYYY-MM-DD.md` içindeki
    `<!-- kasa-handoff:auto:begin -->` bloğunun başına ekler. Blok yoksa frontmatter'dan
    sonra ekler. Dosya `KASA_ROOT` altında yoksa hiçbir şey yazmaz.
  - Türetme: `Yaptım` son yanıtın ilk cümlesidir (markdown ve kod blokları atılır).
    `Kanıt` koşuda yazılan gerçek dosyalardır (en çok son 4). `proc://`, `agent://`, `local://`
    gibi iç adresler ve komut sayısı kanıt sayılmaz; dosya yoksa commit/pano değişikliği sayısı,
    o da yoksa `kanıt yok` yazılır. `Sırada` önce son cümledir, ama yalnız kullanıcıdan bir şey
    istiyorsa (soru, onay, karar, cihaz veya kimlik işi); aksi halde `yok`.
  - Jev geçişi: satır yazıldıktan sonra son 12 cümle Jev'e (TypeSafe) seçenek olarak gider.
    İki soru: "yanıt sonraki oturum için somut bir iş söylüyor mu?" (Noul) ve "hangi cümle?"
    (Choice). Karar kodda (`pickNext`): 0.7 üstü → o cümle `Sırada` olur, 0.3 altı → `yok`,
    arası → ilk satır kalır. Aynı satır yerinde güncellenir. Anahtar `TYPESAFE_API_KEY` ya da
    `~/.pi/agent/auth.json`; anahtar yoksa, `KASA_HANDOFF_JEV=off` ise ya da çağrı hata verirse
    ilk satır kalır (hata "hayır" sayılmaz).
  - Yanıtta hâlâ etiketli `Yaptım:` / `Kanıt:` / `Sırada:` satırları varsa onlar aynen kullanılır.
  - Hiçbir zaman `decision: "block"` veya gizli devam turu döndürmez.
  - Araçsız sohbet koşusu kayıt yazmaz. Alt ajanlar dokunulmaz.
- Yeni kullanıcı girişi koşu sayaçlarını sıfırlar.
- Kayıt biçimi: `- HH:MM [omp] [proje] Yaptım: … | Kanıt: … | Sırada: …`. `[proje]`, çalışma dizininin `~/dev/<repo>` adıdır (yoksa `$HOME` altındaki ilk klasör). `[omp]` durur; Kasa betikleri eski jetonu okumaya devam eder. Her alan 240 karakterle sınırlı. Satır en çok 450 bayttır. Satır sığmazsa önce `Yaptım` ve `Kanıt` kısalır. `Sırada` en çok 200 bayt korunur.
- Blok **birikir**: en yeni satır üstte, toplam 1000 bayta kadar. Sığmayan eski kapanış satırları düşer. En yeni satır hiç düşmez.
- `input` (yalnız ana ajan, oturum başına bir kez): kullanıcının ilk gerçek isteğini (`/` ve `!` ile başlamayan) `- HH:MM [omp] [proje] Niyet: "…"` satırı olarak yazar, 160 karakterle sınırlı. En yeni 2 niyet satırı kapanış satırlarından sonra düşer.
- Yazma atomiktir (aynı dizinde geçici dosya + `rename`). Aynı kayıt ikinci kez
  geldiğinde dosya değişmez.

## Claude Code

`scripts/claude-kasa-handoff.py` aynı sözleşmeyi Claude Code Stop kancası olarak uygular:
transkriptten son yanıtı ve son kullanıcı isteğinden bu yana `Edit`, `Write`, `MultiEdit`,
`NotebookEdit` ve `command` taşıyan araç çağrılarını okur, kaydı türetip yazar. Hiçbir
zaman `decision: "block"` basmaz.

## Sınırlar

- Blok yalnız bugünün devir dosyasına yazılır; geçmiş günler değişmez.
- Kasa yoksa veya `handoff/` dizini yoksa sessizce atlar.
- Eklenti yeni oturumda yüklenir; açık oturumlar değişikliği almaz.

## Kontroller

```bash
bun test ./extensions/kasa-handoff/test-kasa-handoff.ts
python3 tests/test_agents_neutrality.py
python3 tests/test_claude_kasa_handoff.py
```

## Concurrent writers

`writeLine` and `scripts/claude-kasa-handoff.py` take the same `handoff/.kasa-handoff.lock` directory lock around read-modify-write. Two sessions closing a turn together keep both lines. A lock older than 10 s is broken. A lock held longer than 3 s is skipped so a turn never hangs.
