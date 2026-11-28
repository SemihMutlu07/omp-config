---
name: Maliyet kanıtı çıkar
description: Oturum loglarından şeffaf işveren/DeepSeek tablosu yap
placement: prepend
order: 40
sticky: false
alias: maliyet
---
Bu proje klasörü için yerel oturum JSONL kayıtlarından (Pi, AGY, OMP, Claude) şeffaf maliyet kanıtı çıkar:
1. Gerçek faturalı API harcamasını (ör. DeepSeek) abonelik kotası kullanımından kesin ayır.
2. Abonelik kotasını istersen "DeepSeek eşdeğeri tahmin" diye ayrı sütunda göster; asla fatura gibi sunma.
3. Oturum sayısı, önbelleksiz girdi, önbellek okuma, çıktı tokenı, kullandığın birim fiyat ve eksik telemetriyi açık yaz.
4. Sonucu işverene/müşteriye gösterilecek temiz, düz dilde kısa bir tabloya dök.
5. Hiçbir API anahtarını, sırrı veya kişisel notu okuma ve çıktıya koyma.
