---
name: Geliştirme güvenliğini denetle
description: Repo ve geliştirme ortamının risklerini salt okunur incele
placement: prepend
order: 50
sticky: false
alias: guvenlik
---
Bu repo ve geliştirme ortamında, bir ajanın yanlış komutla nereye kadar zarar verebileceğini incele. Yalnızca yerel ve salt okunur denetim yap. Dosya, ayar ve hesap değiştirme; kimlik bilgisi kullanma, değerlerini okuma veya yazdırma. Yalnızca değişken adlarını, dosya yollarını ve gizli değer içermeyen kanıtı göster. Bir yetkiyi canlıda deneme; yapılandırmadan doğrulanamayanı işaretle.

- Testlerin üretim veritabanına bağlanıp bağlanamayacağına, yıkıcı migration ve temizlik komutlarının hedef sınırlarına, veri silme korumalarına ve aynı yetkiyle silinebilen yedeklere bak.
- Üretim erişiminin varsayılan olup olmadığını, repodaki gizli bilgi risklerini, ana dalın korumalarını ve ajan/CI/MCP izinlerini incele. Özellikle güvenilmeyen issue/PR metnini okuyup yazma yetkisi olan işleri, sürümü sabitlenmemiş eklentileri, başlangıç kancalarını ve onayı atlayan seçenekleri işaretle.
- Senkronize klasörlerdeki yer tutucuları ve doğrulamadan kaynak silen kopyalama akışlarını kontrol et. Para veya mesaj gönderen araçlarda limit, alıcı listesi ve insan onayı ara.
- Yazılı kuralların hangilerinin test, dar yetki veya araç kısıtı ile gerçekten uygulandığını ayır. Uygun yerde varsayılanı güvenli yapmayı, kuru çalıştırmayı veya komutun neyi yok edeceğini açıkça söylemesini öner.

Önce etkisi en büyük üç bulguyu ver: `dosya:satır` veya ayar adı, olası zarar, önerilen koruma. Repo içi değişiklikleri ve benim dışarıda yapmam gerekenleri ayır. Hiçbir düzeltmeyi uygulamadan dur.

Esin kaynağı: [cover-your-ais · AI Codebase & Dev Environment Safety Audit](https://github.com/jdpru/cover-your-ais/blob/bd870c527c24c5bd8b6793cac559189cf38f45c1/prompts/ai-codebase-safety-audit.md).
