---
name: Nerede kaldık
description: Git, kirli işler ve son oturumlardan 10 sn nabız çıkar
placement: prepend
order: 10
sticky: false
alias: nerede
---
Bana tek bir soru sormadan önce bu klasörün güncel durumunu yerelden çıkar:
1. `git status`, aktif worktree'ler ve son commit'lere bak.
2. Klasördeki en güncel `DURUM.md`, `CHECKPOINT*.md`, `NEXT_SESSION*.md` veya `MEMORY.md` dosyasını oku.
3. Bu projeye ait son 3 yerel oturum kaydındaki (Pi/AGY/Claude/OMP) son kullanıcı niyetini tara.
4. Çıktıyı en fazla 5 satırda ver: (a) doğrulanmış bitenler, (b) şu an kirli/yarım olanlar, (c) not-dosya çelişkisi varsa tek satır, (d) sıradaki tek somut hamle.
5. Bu dosyalarda cevabı zaten olan hiçbir şeyi bana tekrar sorma.
