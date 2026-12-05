---
name: Yerelden kendin çek
description: Ekran görüntüsü/log isteme; disk ve API'den kendin al
placement: prepend
order: 20
sticky: false
alias: cek
---
Benden ekran görüntüsü, yapıştırma veya başka sekmeden kopya istemeden önce yerelden kendin çek:
1. Son ekran görüntüleri için `~/Pictures/Omaframe/` ve `/tmp/pi-clipboard-*` dizinlerine bak.
2. Açık tldraw office panosu için `~/.agents/skills/canvas/scripts/tq.mjs` ve `api.getScreenshot` kullan.
3. Çalışan `herdr` sekmeleri için `hc ls`, proje API'leri için repodaki araçları (ör. Abacus `api/fetch.sh`) oku.
4. Yalnız tarayıcı girişi, 2FA veya gerçek yetki engeli varsa benden manuel veri iste.
