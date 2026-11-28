---
name: Bütün seti canlı doğrula
description: Rapor bırakma; tüm N öğeyi onar, canlı ekranı gör
placement: append
order: 15
sticky: false
alias: canli
---
Yalnız hata raporu yazıp durma ve yalnız tek örnek yamayıp "bitti" deme:
1. Bir öğede (ders, kapak, ekran, bileşen) hata bulursan tüm N öğelik seti tara ve aynı hatayı tek turda hepsinde onar.
2. UI veya görsel işlerde birim test yetmez: taze ekran görüntüsü al, açıp gözünle kontrol et (boş ekran, taşma, kırpma 0).
3. Teslim klasöründe yalnız izinli dosya uzantıları kalsın; eski uyarı veya rastgele ekran görüntüsü kalmasın.
4. En fazla 2 onarım turunda çözülmezse ham kanıtı ve tek karar sorusunu verip dur.
