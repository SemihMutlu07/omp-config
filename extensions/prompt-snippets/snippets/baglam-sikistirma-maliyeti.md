---
name: Bağlam sıkıştırma maliyetini ölç
description: Cache ve gerçek birim fiyatla tasarrufu ve görev başarısını karşılaştır
placement: prepend
order: 60
sticky: false
alias: baglam
---
Bu kod tabanındaki çok turlu model döngüsünde, bağlam sıkıştırmanın görev başarısını düşürmeden gerçek maliyeti azaltıp azaltmayacağını araştır. İlk aşama salt okunur. Çok turlu döngü yoksa söyle ve dur. Canlı ayarlara, model veya sağlayıcı seçimine dokunma; özel oturumları dışarı aktarma. Prototip ve ücretli deneme öncesinde ayrı onay al.

1. Bağlamın nerede büyüdüğünü, mevcut sıkıştırma ve cache davranışını bul. Tipik ve yüksek kullanımda önbelleksiz girdi, cache okuma/yazma, çıktı ve varsa uzun bağlam ek ücretini ayrı hesapla. Ölçümü, gerçek birim fiyatı ve tahmini ayır. Yeniden başlatmanın ucuz cache okumasını pahalı girdiye çevirebileceğini hesaba kat.
2. Ölçmeye değerse varsayılanı kapalı, izole bir deney öner. Sistem mesajı ve araç tanımları dahil önce 36K/48K, sonra 24K/32K eşik/sert sınır çiftini karşılaştır. Eşiğe gelince kullanıcı kısıtlarını, doğrulanmış bulguları, değişiklikleri, başarısız denemeleri, sıradaki adımı ve bitiş ölçütünü kısa bir özete al. Yeni oturumu aynı sistem mesajı, özgün görev metni ve bu özetle başlat. Özet sert sınıra sığmazsa denemeyi başarısız say.
3. Aynı model ve ayarlarla, otomatik geçer/kalır kontrolü olan 10–30 eşlenmiş görev öner. Başarı oranını, görev başı gerçek maliyeti, süreyi ve en yüksek bağlamı referans koşulla karşılaştır. Başarı düşüyorsa veya maliyet farkı belirsizse kazanç ilan etme.

Çıktı: eldeki kanıt, eksik ölçümler, deney bütçesi ve önerin. Onay olmadan deney başlatma veya canlıya alma.

Esin kaynağı: [cover-your-ais · Context Compaction Cost Check](https://github.com/jdpru/cover-your-ais/blob/bd870c527c24c5bd8b6793cac559189cf38f45c1/prompts/context-compaction-cost-check.md).
