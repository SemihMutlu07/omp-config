---
name: tldraw bağlamlı akış
description: Dörtgen + elbow ok + yan .md bağlamı + stil & ekran kanıtı
placement: append
order: 25
sticky: false
alias: pano
---
`main.tldraw` üzerinde başka oturumun aktif sayfasını ezmeden (yeni tarihli sayfa veya boş Stage frame) çalış:
1. `UI-03d`: yalnız `sans`/`serif`/`mono` (`draw` yasak), en az `m` boyut, tek tip beyaz `geo` dörtgen (≤85 kar, ≤14 kelime), sol durum şeridi, ajan sticky (`note`) yok.
2. Gerçek akış ve bağımlılıkları bağlı dik açılı (`elbow`) gri oklarla bağla; ≥4 kartlı akış sayfasını 0 okla bırakma.
3. Panoda bağlamsız kod/kısaltma (S3, K5 vb.) bırakma; tam açıklamayı yan `.md` dosyasına yazıp yolunu panoda `mono` ver.
4. Bitti demeden `helpers.getLints()`, `style-check.mjs --since`, `helpers.saveDoc()` koş ve taze ekran görüntüsünü açıp doğrula.
5. Sohbet yanıtını 1–2 kısa cümlede tut.
